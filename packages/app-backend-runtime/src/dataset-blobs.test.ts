import { createHash } from "node:crypto";
import { readdirSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { APP_BACKEND_OPERATION_FILES } from "@dohc/security-contract/app-backend";
import {
  createDatasetBlobStore,
  moveInlineDatasetFiles,
  operationFiles,
  type StagedDatasetFiles,
} from "./dataset-blobs.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const read = async (chunks: AsyncIterable<Uint8Array>) => {
  const parts: Uint8Array[] = [];
  for await (const chunk of chunks) parts.push(chunk);
  return Buffer.concat(parts);
};
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 1, 2]);

async function store(refs = new Set<string>(), busy = { now: false }) {
  const root = await mkdtemp(join(tmpdir(), "dataset-blobs-"));
  roots.push(root);
  const blobs = createDatasetBlobStore({
    root,
    referenced: (workspaceId, sha256) => refs.has(`${workspaceId}/${sha256}`),
    workspaces: () => [...refs].map((ref) => ref.split("/")[0]!),
    busy: () => busy.now,
  });
  const path = (workspaceId: string, sha256: string) =>
    join(root, sha(workspaceId), sha256.slice(0, 2), sha256);
  const exists = (file: string) => statSync(file, { throwIfNoEntry: false }) !== undefined;
  return { root, blobs, refs, busy, path, exists };
}

it("names synced bytes by their hash under the workspace before the caller commits", async () => {
  const f = await store();
  const blob = await f.blobs.write("w", [PNG.subarray(0, 5), PNG.subarray(5)], {
    maxBytes: 64,
    contentType: "image/png",
  });
  expect(blob).toMatchObject({ sha256: sha(PNG), byteLength: PNG.byteLength });
  // The bytes are at their final name when write resolves, before any row names them.
  const file = f.path("w", blob.sha256);
  expect(f.exists(file)).toBe(true);
  if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(readdirSync(join(f.root, "tmp"))).toEqual([]);
  expect(await read(f.blobs.open("w", blob))).toEqual(PNG);
  f.refs.add(`w/${blob.sha256}`);
  blob.release();
  expect(f.exists(file)).toBe(true);
});

it("refuses mismatched content from its first 16 bytes without reading the rest", async () => {
  const f = await store();
  let pulled = 0;
  function* source() {
    for (let n = 0; n < 8; n++) {
      pulled++;
      yield Buffer.alloc(1024, 1);
    }
  }
  await expect(
    f.blobs.write("w", source(), { maxBytes: 1 << 20, contentType: "image/png" }),
  ).rejects.toThrow("File content does not match its type.");
  expect(pulled).toBe(1);
  expect(readdirSync(join(f.root, "tmp"))).toEqual([]);
});

it("refuses bytes past the limit or unlike the expected file, leaving nothing behind", async () => {
  const f = await store();
  await expect(f.blobs.write("w", [Buffer.alloc(65)], { maxBytes: 64 })).rejects.toThrow("exceeds");
  await expect(
    f.blobs.write("w", [PNG], {
      maxBytes: 64,
      expected: { sha256: sha("other"), byteLength: PNG.byteLength },
    }),
  ).rejects.toThrow("integrity");
  expect(readdirSync(join(f.root, "tmp"))).toEqual([]);
  expect(readdirSync(f.root)).toEqual(["tmp"]);
});

it("keeps bytes between write and commit, then unlinks them only when no committed row names them", async () => {
  const f = await store();
  const blob = await f.blobs.write("w", [PNG], { maxBytes: 64 });
  const file = f.path("w", blob.sha256);
  // A concurrent delete's collection runs while the upload has not committed yet.
  await f.blobs.collect("w");
  expect(f.exists(file)).toBe(true);
  // The upload's transaction failed: release unlinks bytes no row names.
  blob.release();
  expect(f.exists(file)).toBe(false);
});

it("never unlinks during a transaction, whose deletes may still roll back", async () => {
  const f = await store();
  const kept = await f.blobs.write("w", [PNG], { maxBytes: 64 });
  f.busy.now = true;
  kept.release();
  f.blobs.unlinkUnreferenced("w", [kept.sha256]);
  await f.blobs.collect("w");
  expect(f.exists(f.path("w", kept.sha256))).toBe(true);
  f.busy.now = false;
  f.blobs.unlinkUnreferenced("w", [kept.sha256]);
  expect(f.exists(f.path("w", kept.sha256))).toBe(false);
});

it("scopes bytes to their workspace: one workspace's delete leaves another's copy", async () => {
  const f = await store();
  const a = await f.blobs.write("a", [PNG], { maxBytes: 64 });
  const b = await f.blobs.write("b", [PNG], { maxBytes: 64 });
  f.refs.add(`b/${b.sha256}`);
  a.release();
  b.release();
  expect(f.exists(f.path("a", a.sha256))).toBe(false);
  expect(f.exists(f.path("b", b.sha256))).toBe(true);
  expect(() => f.blobs.open("a", a)).toThrow("unavailable");
});

it("cleans only the workspace it names, so another's first upload committing meanwhile keeps its bytes", async () => {
  const f = await store();
  const other = await f.blobs.write("other", [PNG], { maxBytes: 64 });
  const cleaning = f.blobs.collect("w");
  f.refs.add(`other/${other.sha256}`);
  other.release();
  await cleaning;
  expect(f.exists(f.path("other", other.sha256))).toBe(true);
});

it("sweeps crash residue at startup: temp parts and bytes no row names", async () => {
  const f = await store();
  const kept = await f.blobs.write("w", [PNG], { maxBytes: 64 });
  f.refs.add(`w/${kept.sha256}`);
  kept.release();
  // A crash after rename and before commit, and one mid-write.
  const orphan = await f.blobs.write("w", [Buffer.from("orphan")], { maxBytes: 64 });
  const gone = await f.blobs.write("gone", [Buffer.from("gone")], { maxBytes: 64 });
  writeFileSync(join(f.root, "tmp", "crashed.part"), "partial");
  const restarted = createDatasetBlobStore({
    root: f.root,
    referenced: (workspaceId, sha256) => f.refs.has(`${workspaceId}/${sha256}`),
    workspaces: () => ["w"],
    busy: () => false,
  });
  await restarted.sweep();
  expect(f.exists(f.path("w", kept.sha256))).toBe(true);
  expect(f.exists(f.path("w", orphan.sha256))).toBe(false);
  expect(f.exists(f.path("gone", gone.sha256))).toBe(false);
  expect(f.exists(join(f.root, "tmp"))).toBe(false);
});

it("streams bytes in 1 MiB chunks and refuses changed bytes", async () => {
  const f = await store();
  const big = Buffer.alloc(3 * 1024 * 1024 + 5, 7);
  const blob = await f.blobs.write("w", [big], { maxBytes: big.byteLength });
  const chunks: number[] = [];
  for await (const chunk of f.blobs.open("w", blob)) chunks.push(chunk.byteLength);
  expect(Math.max(...chunks)).toBeLessThanOrEqual(1024 * 1024);
  expect(chunks.reduce((a, b) => a + b)).toBe(big.byteLength);
  writeFileSync(f.path("w", blob.sha256), Buffer.alloc(big.byteLength, 8));
  await expect(async () => {
    for await (const _ of f.blobs.open("w", blob));
  }).rejects.toThrow("integrity");
});

const metadata = (bytes: Buffer) =>
  JSON.stringify({ sha256: sha(bytes), byteLength: bytes.length });

async function inlineStore() {
  const f = await store();
  const path = join(f.root, "files.sqlite");
  const db = new DatabaseSync(path);
  db.exec(
    "PRAGMA journal_mode=WAL; CREATE TABLE files(workspace_id TEXT NOT NULL,metadata TEXT NOT NULL,content BLOB NOT NULL) STRICT",
  );
  db.prepare("INSERT INTO files VALUES(?,?,?)").run("w", metadata(PNG), PNG);
  f.refs.add(`w/${sha(PNG)}`);
  const transaction = (work: () => void) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      work();
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
  const contents = () =>
    db
      .prepare("SELECT content FROM files ORDER BY rowid")
      .all()
      .map(({ content }) => Buffer.from(content as Uint8Array));
  const move = () => moveInlineDatasetFiles(db, "files", f.blobs, transaction);
  return { ...f, db, databasePath: path, transaction, contents, move };
}

it.each(["outside insert", "outside replacement", "own replacement", "own DDL", "rollback"])(
  "keeps inline files on %s during conversion, then retries once the store is quiet",
  async (change) => {
    const f = await inlineStore();
    const { db, blobs } = f;
    const other = new DatabaseSync(f.databasePath);
    const next = Buffer.from("another receipt");
    f.refs.add(`w/${sha(next)}`);
    try {
      const copying = f.move();
      // The first row was read, but its asynchronous file write has not finished.
      expect(db.isTransaction).toBe(false);
      let kept = [PNG];
      if (change === "outside insert") {
        other.prepare("INSERT INTO files VALUES(?,?,?)").run("w", metadata(next), next);
        kept = [PNG, next];
      } else if (change === "own DDL") db.exec("CREATE INDEX by_workspace ON files(workspace_id)");
      else if (change === "rollback") db.exec("BEGIN; DELETE FROM files; ROLLBACK");
      else {
        const writer = change === "own replacement" ? db : other;
        writer
          .prepare("UPDATE files SET metadata=?, content=? WHERE rowid=1")
          .run(metadata(next), next);
        kept = [next];
      }
      await expect(copying).rejects.toThrow("changed while moving files");
      expect(db.isTransaction).toBe(false);
      expect(f.contents()).toEqual(kept);
      await f.move();
      await f.move();
      expect(
        db
          .prepare("PRAGMA table_info(files)")
          .all()
          .map((column) => column.name),
      ).toEqual(["workspace_id", "metadata"]);
      for (const bytes of kept)
        expect(
          await read(blobs.open("w", { sha256: sha(bytes), byteLength: bytes.length })),
        ).toEqual(bytes);
    } finally {
      other.close();
      db.close();
    }
  },
);

it.each(["unreferenced", "corrupt", "conflicting hash", "commit refused"])(
  "keeps the inline source when conversion is unsafe (%s)",
  async (problem) => {
    const f = await inlineStore();
    const { db, blobs, transaction } = f;
    try {
      if (problem === "unreferenced") f.refs.clear();
      if (problem === "corrupt") {
        const file = await blobs.write("w", [PNG], { maxBytes: PNG.length });
        file.release();
        writeFileSync(f.path("w", file.sha256), Buffer.alloc(PNG.length));
      }
      if (problem === "conflicting hash") {
        // The first row keeps the file alive even though the collector and JSON.parse disagree on the second.
        const conflicting = `{"sha256":"${sha("wrong")}",${metadata(PNG).slice(1)}`;
        db.prepare("INSERT INTO files VALUES(?,?,?)").run("w", conflicting, PNG);
      }
      const commit = (work: () => void) =>
        transaction(() => {
          work();
          if (problem === "commit refused") throw new Error("Lost ownership");
        });
      await expect(moveInlineDatasetFiles(db, "files", blobs, commit)).rejects.toThrow();
      expect(db.isTransaction).toBe(false);
      expect(f.contents()).toEqual(problem === "conflicting hash" ? [PNG, PNG] : [PNG]);
    } finally {
      db.close();
    }
  },
);

function attachable(
  rows: Record<string, { own: boolean; attached?: number; expiresAtMs: number }>,
) {
  const attached: Array<[string, number]> = [];
  const files: Pick<StagedDatasetFiles, "get" | "attach"> = {
    get(fileId) {
      const row = rows[fileId];
      return (
        row && {
          file: {
            fileId,
            name: `${fileId}.png`,
            contentType: "image/png",
            byteLength: 1,
            sha256: sha(fileId),
          },
          own: row.own,
          attached: row.attached !== undefined,
          expiresAtMs: row.expiresAtMs,
        }
      );
    },
    attach(fileId, revision, now) {
      const row = rows[fileId];
      if (!row || (row.attached === undefined && row.expiresAtMs <= now)) return false;
      row.attached ??= revision;
      attached.push([fileId, revision]);
      return true;
    },
  };
  return { files, attached };
}
const app = { caller: { kind: "owner", userId: "o" }, appId: "app" } as const;
const owner = { caller: { kind: "owner", userId: "o" } } as const;
const refuse = (reason: string, message: string) => Object.assign(new Error(message), { reason });
const id = (name: string) => name.padEnd(16, "x");

it("offers a write only the files its caller may attach, wherever the input names them", () => {
  const rows = {
    [id("mine")]: { own: true, expiresAtMs: 2000 },
    [id("theirs")]: { own: false, expiresAtMs: 2000 },
    [id("old")]: { own: true, expiresAtMs: 500 },
    [id("kept")]: { own: false, attached: 3, expiresAtMs: 500 },
  };
  const input = {
    a: id("mine"),
    list: [id("theirs"), { deep: id("old") }],
    b: id("kept"),
    c: "short",
  };
  const names = (authority: typeof app | typeof owner) =>
    operationFiles(attachable(rows).files, authority, input, () => 1000, refuse).files.map(
      (file) => file.fileId,
    );
  expect(names(app)).toEqual([id("mine")]);
  expect(names(owner)).toEqual([id("mine"), id("theirs"), id("kept")]);
});

it("refuses a write that names more files than one action attaches", () => {
  const rows = Object.fromEntries(
    Array.from({ length: APP_BACKEND_OPERATION_FILES + 1 }, (_, n) => [
      id(`f${n}`),
      { own: true, expiresAtMs: 2000 },
    ]),
  );
  expect(() =>
    operationFiles(attachable(rows).files, app, Object.keys(rows), () => 1000, refuse),
  ).toThrow(
    expect.objectContaining({
      reason: "tooMany",
      message: `An action can attach at most ${APP_BACKEND_OPERATION_FILES} files.`,
    }),
  );
});

it("attaches at commit only captured files that are still the caller's and not expired", () => {
  const rows: Record<string, { own: boolean; attached?: number; expiresAtMs: number }> = {
    [id("a")]: { own: true, expiresAtMs: 2000 },
    [id("b")]: { own: true, expiresAtMs: 2000 },
    [id("c")]: { own: true, expiresAtMs: 2000 },
    [id("later")]: { own: true, expiresAtMs: 2000 },
  };
  const { files, attached } = attachable(rows);
  let now = 1000;
  const write = operationFiles(files, app, [id("a"), id("b"), id("c")], () => now, refuse);
  const reason = (ids: string[]) => {
    try {
      write.attach(7, ids);
    } catch (error) {
      return (error as { reason?: string }).reason;
    }
  };
  expect(reason([id("later")])).toBe("unavailable");
  delete rows[id("b")];
  expect(reason([id("b")])).toBe("unavailable");
  now = 2500;
  expect(reason([id("c")])).toBe("expired");
  rows[id("a")]!.attached = 4;
  expect(reason([id("a")])).toBeUndefined();
  expect(attached).toEqual([[id("a"), 7]]);
  expect(rows[id("a")]!.attached).toBe(4);
});
