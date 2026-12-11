import { spawn } from "node:child_process";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

/** What each removed directory held at removal: what a run interrupted at that point would leave behind. */
const removed = vi.hoisted(() => new Map<string, string[]>());
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    rm: async (...args: Parameters<typeof fs.rm>) => {
      const listing = await fs.readdir(args[0]).catch(() => undefined);
      if (listing) removed.set(String(args[0]), listing);
      return fs.rm(...args);
    },
  };
});

import { datasetBlobPath } from "@dohc/app-backend-runtime/dataset-blobs";
import { initializeRelayDeployment, openRelayDeployment } from "./relayDeployment";
import { checkRelayBackup, restoreRelayDeployment } from "./relayDeploymentRecovery";
import {
  openRelaySnapshot,
  relayDatasetBlobDirectory,
  saveRelaySnapshot,
  signS3Request,
  uploadRelaySnapshot,
  withRelaySnapshot,
  type SnapshotStorage,
} from "./relaySnapshot";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "dohc-relay-snapshot-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const input = {
    configPath: join(root, "control", "deployment.json"),
    relayPath: join(root, "relay", "relay.sqlite"),
    continuityDirectory: join(root, "continuity"),
  };
  initializeRelayDeployment(input);
  const state = join(root, "snapshots"),
    key = randomBytes(32);
  const options = {
    relayPath: input.relayPath,
    stateDirectory: state,
    key,
    release: "r",
    space: async () => ({ free: 1024 * gib, total: 1024 * gib }),
  };
  return { ...input, root, state, key, options };
}
const afterRun = ["snapshot.lock"];
const gib = 1024 ** 3;
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** Commits marker and evidence together, the way relay writes advance their stamp. */
const writerScript = `
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv[1]);
db.exec("PRAGMA busy_timeout=5000");
const step = db.prepare("UPDATE sync_relay_continuity SET stamp=stamp+1 RETURNING stamp");
const evidence = db.prepare("INSERT INTO evidence VALUES (?, randomblob(512))");
let stopped = false;
process.stdin.on("end", () => { stopped = true; }).resume();
(function write() {
  if (stopped) { db.close(); return; }
  for (let i = 0; i < 1; i++) { db.exec("BEGIN IMMEDIATE"); const { stamp } = step.get(); evidence.run(stamp); db.exec("COMMIT"); }
  console.log(db.prepare("SELECT stamp FROM sync_relay_continuity").get().stamp);
  setImmediate(write);
})();`;

function startWriter(relayPath: string) {
  const child = spawn(process.execPath, ["-e", writerScript, relayPath], {
    stdio: ["pipe", "pipe", "inherit"],
    windowsHide: true,
  });
  const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
  cleanups.push(async () => {
    if (child.exitCode === null) {
      child.kill();
      await exited;
    }
  });
  const lines = createInterface({ input: child.stdout! });
  let latest = 0;
  const waiters: { above: number; resolve: () => void }[] = [];
  lines.on("line", (line) => {
    latest = Number(line);
    for (const waiter of waiters.splice(0))
      if (latest > waiter.above) waiter.resolve();
      else waiters.push(waiter);
  });
  return {
    reached: (above: number) =>
      latest > above
        ? Promise.resolve()
        : new Promise<void>((resolve) => waiters.push({ above, resolve })),
    stop: async () => {
      child.stdin!.end();
      expect(await exited).toBe(0);
    },
  };
}

interface StoredObject {
  body: Buffer;
  headers: IncomingMessage["headers"];
}
const skew = 15 * 60 * 1000;
const amzTime = (value: string) =>
  Date.parse(value.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z"));

/**
 * Multipart S3 as the upload uses it. Each request is checked against its signature, its body
 * checksums, and a clock that advances 10 minutes per request.
 */
async function fakeS3(
  behavior: { dropAfterBytes?: number; failPart?: number; completeBody?: string } = {},
) {
  const objects = new Map<string, StoredObject>(),
    uploads = new Map<string, Map<number, Buffer>>(),
    methods: string[] = [],
    received: Buffer[] = [];
  let clock = Date.parse("2026-10-17T00:00:00Z");
  const server: Server = createServer((request, response) => {
    const url = new URL(request.url!, "http://s3.invalid");
    const query = Object.fromEntries(url.searchParams);
    methods.push(`${request.method} ${Object.keys(query).sort().join(",")}`);
    const chunks: Buffer[] = [];
    let length = 0;
    request.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      length += chunk.length;
      if (behavior.dropAfterBytes !== undefined && length >= behavior.dropAfterBytes) {
        received.push(Buffer.concat(chunks));
        request.socket.destroy();
      }
    });
    request.on("end", () => {
      const body = Buffer.concat(chunks),
        headers = request.headers;
      const signed: Record<string, string> = {
        host: headers.host!,
        "x-amz-content-sha256": String(headers["x-amz-content-sha256"]),
        "x-amz-date": String(headers["x-amz-date"]),
      };
      if (headers["content-md5"]) signed["content-md5"] = String(headers["content-md5"]);
      const expected = signS3Request({
        method: request.method!,
        path: url.pathname,
        query,
        headers: signed,
        ...credentials,
      });
      const date = amzTime(signed["x-amz-date"]!),
        now = clock;
      clock += 10 * 60 * 1000;
      const fail = (status: number, code: string) =>
        response.writeHead(status).end(`<Error><Code>${code}</Code></Error>`);
      if (headers.authorization !== expected) return fail(403, "SignatureDoesNotMatch");
      if (!(Math.abs(date - now) <= skew)) return fail(403, "RequestTimeTooSkewed");
      // A bucket with Object Lock requires Content-MD5 on every part.
      if (
        sha256(body) !== signed["x-amz-content-sha256"] ||
        (body.length > 0 &&
          createHash("md5").update(body).digest("base64") !== signed["content-md5"]) ||
        body.length !== Number(headers["content-length"])
      )
        return fail(400, "BadDigest");
      const upload = uploads.get(query.uploadId!);
      if (request.method === "POST" && "uploads" in query) {
        // Upload ids may hold +, / and =, which the query must encode.
        const id = `${randomBytes(6).toString("base64")}+/=`;
        uploads.set(id, new Map());
        return response
          .writeHead(200)
          .end(
            `<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
          );
      }
      if (!upload) return fail(404, "NoSuchUpload");
      if (request.method === "PUT") {
        const part = Number(query.partNumber);
        if (part === behavior.failPart) return fail(500, "InternalError");
        upload.set(part, body);
        return response.writeHead(200, { etag: `"${md5Hex(body)}"` }).end();
      }
      if (request.method === "DELETE") {
        uploads.delete(query.uploadId!);
        return response.writeHead(204).end();
      }
      if (behavior.completeBody !== undefined)
        return response.writeHead(200).end(behavior.completeBody);
      const listed = [
        ...body.toString().matchAll(/<PartNumber>(\d+)<\/PartNumber><ETag>([^<]+)<\/ETag>/g),
      ];
      if (
        listed.length !== upload.size ||
        listed.some(([, part], index) => Number(part) !== index + 1) ||
        listed.some(([, part, etag]) => etag !== `"${md5Hex(upload.get(Number(part))!)}"`)
      )
        return fail(400, "InvalidPart");
      objects.set(url.pathname, {
        body: Buffer.concat(listed.map(([, part]) => upload.get(Number(part))!)),
        headers,
      });
      uploads.delete(query.uploadId!);
      // S3 holds a slow completion open with whitespace before the result.
      response
        .writeHead(200)
        .end("  \n<CompleteMultipartUploadResult></CompleteMultipartUploadResult>");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address() as { port: number };
  const storage: SnapshotStorage = {
    endpoint: new URL(`http://127.0.0.1:${address.port}`),
    bucket: "dohc-snapshots",
    ...credentials,
  };
  return { storage, objects, uploads, methods, received, now: () => new Date(clock) };
}
const md5Hex = (bytes: Uint8Array) => createHash("md5").update(bytes).digest("hex");
const credentials = {
  region: "auto",
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "secret-example",
};

describe("online relay snapshots", () => {
  it("captures one consistent transaction while another process keeps writing", async () => {
    const f = fixture();
    const setup = new DatabaseSync(f.relayPath);
    setup.exec("CREATE TABLE evidence(stamp INTEGER PRIMARY KEY, padding BLOB)");
    setup.close();
    const writer = startWriter(f.relayPath);
    await writer.reached(2);
    const output = join(f.root, "verified");
    const manifest = await withRelaySnapshot(
      { ...f.options, release: "test-release" },
      async (snapshot) => {
        await writer.reached(snapshot.manifest.stamp + 2);
        return openRelaySnapshot(
          await saveRelaySnapshot(snapshot, join(f.root, "saved")),
          f.key,
          output,
        );
      },
    );
    await writer.stop();
    expect(manifest.stamp).toBeGreaterThan(2);
    expect(manifest.release).toBe("test-release");
    const copy = new DatabaseSync(join(output, "relay.sqlite"), { readOnly: true });
    try {
      const evidence = copy
        .prepare("SELECT count(*) AS count, max(stamp) AS latest FROM evidence")
        .get();
      expect(evidence).toEqual({ count: manifest.stamp, latest: manifest.stamp });
    } finally {
      copy.close();
    }
    expect(readdirSync(f.state)).toEqual(afterRun);
  });

  it("restores through today's restore when continuity matches, and refuses once it advances", async () => {
    const f = fixture(),
      live = openRelayDeployment(f.configPath);
    let snapshotPath: string;
    try {
      live.storage.workspaces.claim({ workspaceId: "w", ownerUserId: "owner", createdAtMs: 1 });
      snapshotPath = await withRelaySnapshot(f.options, (snapshot) =>
        saveRelaySnapshot(snapshot, join(f.root, "saved")),
      );
    } finally {
      live.storage.close();
    }
    const verified = join(f.root, "verified");
    await openRelaySnapshot(snapshotPath, f.key, verified);
    writeFileSync(f.relayPath, "damaged database");
    await restoreRelayDeployment(f.configPath, verified);
    const reopened = openRelayDeployment(f.configPath);
    try {
      expect(
        reopened.storage.workspaces.claim({
          workspaceId: "w",
          ownerUserId: "owner",
          createdAtMs: 1,
        }),
      ).toBe("owned");
    } finally {
      reopened.storage.close();
    }
    const next = openRelayDeployment(f.configPath);
    next.storage.workspaces.claim({ workspaceId: "second", ownerUserId: "owner", createdAtMs: 2 });
    next.storage.close();
    await expect(checkRelayBackup(f.configPath, verified)).rejects.toThrow(/continuity/);
  });
});

describe("Collection files in snapshots", () => {
  /** A row naming `bytes`, and the bytes where the relay keeps them unless `stored` is false. */
  function addFile(
    relayPath: string,
    workspaceId: string,
    bytes: Buffer,
    { table = "sync_relay_dataset_files", stored = true } = {},
  ) {
    const db = new DatabaseSync(relayPath),
      sha = sha256(bytes);
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS ${table}(workspace_id TEXT, metadata TEXT)`);
      db.prepare(`INSERT INTO ${table} VALUES (?,?)`).run(
        workspaceId,
        JSON.stringify({ sha256: sha, byteLength: bytes.length }),
      );
    } finally {
      db.close();
    }
    const path = datasetBlobPath(relayDatasetBlobDirectory(relayPath), workspaceId, sha);
    if (stored) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, bytes);
    }
    return path;
  }
  const files = (root: string) =>
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => relative(root, join(entry.parentPath, entry.name)))
      .sort();

  it("seals only the files the copy names, and opens them beside the database for restore", async () => {
    const f = fixture(),
      live = openRelayDeployment(f.configPath),
      store = relayDatasetBlobDirectory(f.relayPath),
      pending = datasetBlobPath(store, "w", sha256(Buffer.from("pending")));
    let path: string;
    try {
      live.storage.workspaces.claim({ workspaceId: "w", ownerUserId: "owner", createdAtMs: 1 });
      const receipt = randomBytes(3 * 1024 * 1024);
      addFile(f.relayPath, "w", receipt);
      // A recovery import holding the same bytes, and another workspace's file.
      addFile(f.relayPath, "w", receipt, { table: "sync_relay_dataset_import_files" });
      addFile(f.relayPath, "other", Buffer.from("%PDF-other"));
      // An upload whose row never committed.
      mkdirSync(dirname(pending), { recursive: true });
      writeFileSync(pending, "pending");
      path = await withRelaySnapshot(f.options, (snapshot) =>
        saveRelaySnapshot(snapshot, join(f.root, "saved")),
      );
    } finally {
      live.storage.close();
    }
    const verified = join(f.root, "verified");
    await openRelaySnapshot(path, f.key, verified);
    const named = files(store).filter((file) => !file.includes(sha256(Buffer.from("pending"))));
    expect(files(join(verified, "dataset-blobs"))).toEqual(named);
    // Hashes, since comparing 3 MiB buffers element by element takes seconds.
    for (const file of named)
      expect(sha256(readFileSync(join(verified, "dataset-blobs", file)))).toBe(
        sha256(readFileSync(join(store, file))),
      );
    await checkRelayBackup(f.configPath, verified);

    // Restore puts back a lost file and keeps what the replaced database named beside it.
    const [lost, kept] = named.map((file) => join(store, file)) as [string, string];
    rmSync(lost);
    writeFileSync(kept, "changed on disk");
    writeFileSync(f.relayPath, "damaged database");
    const { preservedDirectory } = await restoreRelayDeployment(f.configPath, verified);
    for (const file of named)
      expect(sha256(readFileSync(join(store, file)))).toBe(
        sha256(readFileSync(join(verified, "dataset-blobs", file))),
      );
    expect(
      readFileSync(join(preservedDirectory, "dataset-blobs", relative(store, kept)), "utf8"),
    ).toBe("changed on disk");
    expect(files(join(preservedDirectory, "dataset-blobs"))).toContain(relative(store, pending));
  });

  it("takes no snapshot when a file the copy names is gone, and still opens a package without files", async () => {
    const f = fixture(),
      live = openRelayDeployment(f.configPath);
    try {
      live.storage.workspaces.claim({ workspaceId: "w", ownerUserId: "owner", createdAtMs: 1 });
      // As if its delete committed after the copy and unlinked the bytes before the seal read them.
      addFile(f.relayPath, "w", Buffer.from("gone"), {
        stored: false,
      });
      await expect(withRelaySnapshot(f.options, async () => undefined)).rejects.toThrow(
        /changed during the snapshot.*Try again/,
      );
      expect(readdirSync(f.state)).toEqual(afterRun);
    } finally {
      live.storage.close();
    }

    // A package sealed before files were included: manifest and database only.
    const plain = fixture(),
      opened = join(plain.root, "opened");
    const relay = openRelayDeployment(plain.configPath);
    try {
      relay.storage.workspaces.claim({ workspaceId: "w", ownerUserId: "owner", createdAtMs: 1 });
      await withRelaySnapshot(plain.options, async (snapshot) =>
        openRelaySnapshot(snapshot.path, plain.key, opened),
      );
    } finally {
      relay.storage.close();
    }
    const iv = randomBytes(12);
    const header = Buffer.from(
      JSON.stringify({
        format: "dohc-relay-snapshot-package",
        version: 1,
        cipher: "aes-256-gcm",
        iv: iv.toString("base64url"),
        key: createHash("sha256")
          .update("dohc-relay-snapshot-key\0")
          .update(plain.key)
          .digest("hex")
          .slice(0, 16),
      }),
    );
    const length = Buffer.alloc(4);
    length.writeUInt32BE(header.length);
    const prefix = Buffer.concat([Buffer.from("DOHCSNAP"), length, header]);
    const manifest = readFileSync(join(opened, "manifest.json"));
    const manifestLength = Buffer.alloc(4);
    manifestLength.writeUInt32BE(manifest.length);
    const cipher = createCipheriv("aes-256-gcm", plain.key, iv);
    cipher.setAAD(prefix);
    const body = Buffer.concat([
      cipher.update(
        Buffer.concat([manifestLength, manifest, readFileSync(join(opened, "relay.sqlite"))]),
      ),
      cipher.final(),
    ]);
    const older = join(plain.root, "older.dohc-snapshot");
    writeFileSync(older, Buffer.concat([prefix, body, cipher.getAuthTag()]));
    const reopened = join(plain.root, "reopened");
    expect(await openRelaySnapshot(older, plain.key, reopened)).toEqual(
      JSON.parse(manifest.toString()),
    );
    expect(readdirSync(reopened).sort()).toEqual(["manifest.json", "relay.sqlite"]);
  });
});

describe("sealed snapshot packages", () => {
  async function sealed(f: ReturnType<typeof fixture>) {
    const live = openRelayDeployment(f.configPath);
    try {
      live.storage.workspaces.claim({ workspaceId: "w", ownerUserId: "owner", createdAtMs: 1 });
      return await withRelaySnapshot(f.options, (snapshot) =>
        saveRelaySnapshot(snapshot, join(f.root, "saved")),
      );
    } finally {
      live.storage.close();
    }
  }

  it("refuses changed ciphertext, changed format metadata, truncation and the wrong key", async () => {
    const f = fixture(),
      path = await sealed(f),
      original = readFileSync(path);
    const attempt = async (bytes: Buffer, key = f.key) => {
      const changed = join(f.root, `changed-${randomBytes(4).toString("hex")}.dohc-snapshot`),
        output = join(f.root, `out-${randomBytes(4).toString("hex")}`);
      writeFileSync(changed, bytes);
      const result = openRelaySnapshot(changed, key, output);
      await expect(result).rejects.toThrow();
      expect(existsSync(output)).toBe(false);
      return result.catch((error: Error) => error.message);
    };
    const body = Buffer.from(original);
    body[body.length - 100] ^= 1;
    expect(await attempt(body)).toMatch(/could not be decrypted/);
    // The whole plaintext was written before the tag check failed, and never under the name restore reads.
    expect([...removed.values()].at(-1)).toEqual(["relay.sqlite.partial"]);
    const tag = Buffer.from(original);
    tag[tag.length - 1] ^= 1;
    expect(await attempt(tag)).toMatch(/could not be decrypted/);
    const headerLength = original.readUInt32BE(8);
    const header = JSON.parse(original.subarray(12, 12 + headerLength).toString());
    const iv = Buffer.from(header.iv, "base64url");
    iv[0] ^= 1;
    const metadata = Buffer.from(original);
    metadata.write(JSON.stringify({ ...header, iv: iv.toString("base64url") }), 12);
    expect(await attempt(metadata)).toMatch(/could not be decrypted/);
    // Same fields, different bytes: only the authenticated header can notice.
    const spaced = Buffer.from(JSON.stringify(header, null, 1));
    const respaced = Buffer.concat([
      original.subarray(0, 8),
      Buffer.from([0, 0, spaced.length >> 8, spaced.length & 255]),
      spaced,
      original.subarray(12 + headerLength),
    ]);
    expect(await attempt(respaced)).toMatch(/could not be decrypted/);
    const version = Buffer.from(original);
    version.write(JSON.stringify({ ...header, version: 3 }), 12);
    expect(await attempt(version)).toMatch(/unsupported format/);
    expect(await attempt(original.subarray(0, original.length - 4096))).toMatch(
      /could not be decrypted/,
    );
    expect(await attempt(original, randomBytes(32))).toMatch(/different snapshot key/);
    expect(await attempt(Buffer.from("not a snapshot"))).toMatch(/not a dohc relay snapshot/);
  });
});

/** Uploads one fresh package in about three parts. */
async function uploadInParts(
  s3: Awaited<ReturnType<typeof fakeS3>>,
  f = fixture(),
  saved?: string,
) {
  const live = openRelayDeployment(f.configPath);
  try {
    live.storage.workspaces.claim({ workspaceId: "w", ownerUserId: "owner", createdAtMs: 1 });
    return await withRelaySnapshot(f.options, async (snapshot) => {
      const partBytes = Math.ceil(statSync(snapshot.path).size / 3);
      const key = await uploadRelaySnapshot(snapshot, s3.storage, "daily", {
        now: s3.now,
        partBytes,
      });
      return { key, saved: saved && (await saveRelaySnapshot(snapshot, saved)) };
    });
  } finally {
    live.storage.close();
  }
}

describe("off-site upload", () => {
  it("uploads the same package that --directory saves, under a unique name, and never deletes", async () => {
    const f = fixture(),
      s3 = await fakeS3(),
      live = openRelayDeployment(f.configPath),
      saved = join(f.root, "saved");
    const keys: string[] = [],
      paths: string[] = [];
    try {
      for (const createdAtMs of [1, 2]) {
        live.storage.workspaces.claim({
          workspaceId: `w${createdAtMs}`,
          ownerUserId: "owner",
          createdAtMs,
        });
        await withRelaySnapshot(f.options, async (snapshot) => {
          keys.push(await uploadRelaySnapshot(snapshot, s3.storage, "hourly", { now: s3.now }));
          paths.push(await saveRelaySnapshot(snapshot, saved));
        });
      }
    } finally {
      live.storage.close();
    }
    expect(new Set(keys).size).toBe(2);
    expect(keys.every((key) => key.startsWith("hourly/"))).toBe(true);
    expect(s3.methods.filter((method) => method.startsWith("DELETE"))).toEqual([]);
    expect(readdirSync(saved).sort()).toEqual(
      paths.map((path) => path.slice(saved.length + 1)).sort(),
    );
    const stamps: number[] = [];
    for (const [index, key] of keys.entries()) {
      const object = s3.objects.get(`/dohc-snapshots/${key}`)!;
      expect(object.body.equals(readFileSync(paths[index]!))).toBe(true);
      const uploaded = join(f.root, `uploaded-${index}.dohc-snapshot`);
      writeFileSync(uploaded, object.body);
      stamps.push(
        (await openRelaySnapshot(uploaded, f.key, join(f.root, `verified-${index}`))).stamp,
      );
    }
    expect(stamps[1]).toBeGreaterThan(stamps[0]!);
  });

  it("sends a package of three parts whole, dating each request when it is sent", async () => {
    const s3 = await fakeS3(),
      f = fixture();
    const { key, saved } = await uploadInParts(s3, f, join(f.root, "saved"));
    expect(key).toMatch(/^daily\/[a-f0-9-]{36}\/dohc-relay-.+\.dohc-snapshot$/);
    // Five requests span 40 minutes of the storage clock, past the 15-minute signature window.
    expect(s3.methods).toEqual([
      "POST uploads",
      ...Array(3).fill("PUT partNumber,uploadId"),
      "POST uploadId",
    ]);
    const object = s3.objects.get(`/dohc-snapshots/${key}`)!;
    expect(object.body.equals(readFileSync(saved!))).toBe(true);
    const uploaded = join(f.root, "uploaded.dohc-snapshot");
    writeFileSync(uploaded, object.body);
    await openRelaySnapshot(uploaded, f.key, join(f.root, "verified"));
  });

  it("aborts after a failed part and stores nothing", async () => {
    const s3 = await fakeS3({ failPart: 2 });
    await expect(uploadInParts(s3)).rejects.toThrow(/HTTP 500 InternalError/);
    expect(s3.methods).toEqual([
      "POST uploads",
      "PUT partNumber,uploadId",
      "PUT partNumber,uploadId",
      "DELETE uploadId",
    ]);
    expect(s3.objects.size).toBe(0);
    expect(s3.uploads.size).toBe(0);
  });

  it.each([
    ["an error", "<Error><Code>InternalError</Code></Error>"],
    ["whitespace, then an error", "   \n  <Error><Code>SlowDown</Code></Error>"],
    ["an empty body", ""],
  ])("fails and aborts when completion succeeds with %s", async (_, completeBody) => {
    const s3 = await fakeS3({ completeBody });
    await expect(uploadInParts(s3)).rejects.toThrow(/refused the upload/);
    expect(s3.methods.at(-1)).toBe("DELETE uploadId");
    expect(s3.objects.size).toBe(0);
    expect(s3.uploads.size).toBe(0);
  });

  it("leaves no stored object after an interrupted upload, and the partial bytes do not verify", async () => {
    const s3 = await fakeS3({ dropAfterBytes: 1024 }),
      f = fixture();
    await expect(uploadInParts(s3, f)).rejects.toThrow();
    expect(s3.objects.size).toBe(0);
    expect(s3.uploads.size).toBe(0);
    expect(s3.methods.at(-1)).toBe("DELETE uploadId");
    const partial = join(f.root, "partial.dohc-snapshot");
    writeFileSync(partial, s3.received[0]!);
    await expect(openRelaySnapshot(partial, f.key, join(f.root, "out"))).rejects.toThrow(
      /could not be decrypted|not a dohc relay snapshot/,
    );
  });

  it("signs a request with a query string like the AWS example", () => {
    // GET Bucket (List Objects) from the S3 Signature Version 4 header-auth examples.
    expect(
      signS3Request({
        method: "GET",
        path: "/",
        query: { prefix: "J", "max-keys": "2" },
        headers: {
          host: "examplebucket.s3.amazonaws.com",
          "x-amz-content-sha256":
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
          "x-amz-date": "20130524T000000Z",
        },
        region: "us-east-1",
        accessKeyId: "AKIAIOSFODNN7EXAMPLE",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      }),
    ).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7",
    );
  });
});
