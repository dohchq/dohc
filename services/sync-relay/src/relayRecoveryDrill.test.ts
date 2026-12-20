import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import {
  checkLab,
  confirmedPoint,
  mount,
  probeIsolatedWriter,
  readResults,
  recordResults,
  waitForPartition,
} from "./testing/replicaDrill";
import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { resolveAppDatasetCapability } from "@dohc/security-contract/dataset-authorization";
import {
  cleanupLiveDeliveryFixtures,
  registered,
  hash,
} from "../../../packages/ydoc-projection/src/liveCommittedDeliveryTestSupport";
import {
  appBuild,
  id,
  limits,
  operationSource,
  owner,
  pushFile,
  revision,
  schemaSql,
} from "./datasetTestFixture";
import { openRelayDeployment } from "./relayDeployment";
import { hashLinkBearer } from "./linkSecurity";
import { relayDatasetBlobDirectory } from "./relaySnapshot";
import type { SyncRelayStorage } from "./storage";
import type { StorageContext } from "./storage/context";
import {
  LINK_KEY,
  RELAY_EXCHANGE_KEY,
  appendLog,
  chatChannelCreate,
  chatMessageAppend,
  chatThreadCreate,
  jsonBody,
  logOp,
  moment,
  putBlob,
  request,
  resolveTestAccountSession,
  testHandler,
} from "./testing";

afterEach(cleanupLiveDeliveryFixtures);

const scope = { workspaceId: "w", datasetId: id(1) };
const version = { ...scope, revision: 1, revisionSha256: revision.revisionSha256 };
const visitor = {
  kind: "link",
  capabilityHash: "form-session",
  profileTokenHash: "visitor",
} as const;
const receipt = Buffer.from("%PDF-1.7 fictional receipt\n%%EOF");

function link(storage: SyncRelayStorage, shareId: string, grantId: string) {
  const secret = randomBytes(32).toString("base64url");
  expect(
    storage.createFileLinkShare({
      share: {
        workspaceId: "w",
        shareId,
        granterUserId: "owner",
        selectorJson: JSON.stringify({ paths: ["app"], versionId: null }),
        createdAtMs: 1,
      },
      grant: {
        grantId,
        shareId,
        principalKind: "link",
        principalUserId: null,
        principalEmail: null,
        access: "view",
        generation: 1,
        status: "active",
        createdAtMs: 1,
        revokedAtMs: null,
        parentGrantId: null,
      },
      credential: {
        grantId,
        credentialId: grantId,
        secretHash: hashLinkBearer(secret, LINK_KEY),
        secretSealed: null,
        generation: 1,
        mintedAtMs: 1,
        retiredAtMs: null,
      },
      guard: storage.captureStanding(),
    }),
  ).toBe(true);
  return secret;
}

function datasets(storage: SyncRelayStorage, path: string) {
  return storage.createDatasetHost({
    directory: join(dirname(path), "dataset-workers"),
    blobDirectory: relayDatasetBlobDirectory(path),
    limits,
    publicEditRelease: undefined,
    startupExclusive: true,
    nowMs: () => 2000,
    onShutdownError(error) {
      throw error;
    },
  });
}

function routes(storage: SyncRelayStorage, datasetHost: Awaited<ReturnType<typeof datasets>>) {
  return testHandler(storage, {
    appPublicationLimits: limits,
    relayExchangeKey: RELAY_EXCHANGE_KEY,
    datasetHost,
    resolveAccountSession: resolveTestAccountSession,
  });
}

async function access(h: ReturnType<typeof routes>, secret: string, status: number) {
  const exchange = await h(
    request(null, "/sync/link-exchange", {
      ...jsonBody({ secret }),
      headers: {
        "content-type": "application/json",
        "x-dohc-relay-exchange-key": RELAY_EXCHANGE_KEY,
      },
    }),
  );
  expect(exchange.status, await exchange.clone().text()).toBe(status);
  const named = await h(request("reader", "/sync/shares/share"));
  expect(named.status, await named.clone().text()).toBe(status);
}

async function canvas(h: ReturnType<typeof routes>) {
  const folder = "canvas-11111111-2222-4333-8444-555555555555";
  const post = async (path: string, body: Record<string, unknown>) => {
    const response = await h(request("owner", path, jsonBody(body)));
    expect(response.status, await response.clone().text()).toBe(200);
    return response.json();
  };
  const channel = chatChannelCreate("room", { folderPath: folder });
  await appendLog(h, "owner", "w", [logOp(channel.opKind, channel.payload)]);
  const { shareId, grantId } = await post("/sync/w/canvas-shares", {
    canvasFolder: folder,
    channelWireId: "room",
    recipientEmail: "ben@dohc.test",
    subjectName: "Fair",
    access: "edit",
    lists: [],
  });
  const reference = "A".repeat(43);
  const path = `/sync/shares/${shareId}/apps/${reference}`;
  const source = "app/index.ts";
  await putBlob(h, "owner", "w", "source");
  const write = (originSeq: number) => moment(source, "source", { objectId: "lib", originSeq });
  const change = (op: ReturnType<typeof moment>) =>
    appendLog(h, "owner", "w", [op], { originId: "lib" });
  await change(write(0));
  await post("/sync/w/log", {
    originId: "lib",
    ops: [],
    workReferences: [
      { reference, target: { kind: "app", versionId: "main", objectId: "lib" }, createdAtMs: 1 },
    ],
  });
  const { candidate, bytes } = appBuild();
  const bundle = await putBlob(h, "owner", "w", bytes);
  await post("/sync/w/app-publications", {
    audience: "canvas",
    reference,
    shareId,
    grantId,
    expectedGrantGeneration: 1,
    expectedCurrentPublicationId: null,
    candidate,
  });
  const first = await openCanvas(h, path);
  expect((await launchCanvas(h, path, bundle, first)).status).toBe(200);
  return {
    async replace() {
      await change(
        moment(source, "", {
          objectId: "lib",
          originSeq: 1,
          operation: "delete",
          beforePath: source,
          beforeContent: "source",
          afterPath: null,
          afterContent: null,
        }),
      );
      expect((await h(request("ben", path))).status).toBe(404);
      await change(write(2));
    },
    observation: { path, bundle, first },
  };
}

type Handler = ReturnType<typeof routes>;
async function openCanvas(h: Handler, path: string) {
  const response = await h(request("ben", path));
  expect(response.status).toBe(200);
  return (await response.json()).accessRevision as string;
}
function launchCanvas(h: Handler, path: string, bundle: string, revision: string) {
  return h(
    request("ben", `${path}/blobs/${bundle}?authorityRevision=1`, {
      headers: { "x-dohc-canvas-revision": String(revision) },
    }),
  );
}
async function checkCanvas(
  h: Handler,
  { path, bundle, first }: Awaited<ReturnType<typeof canvas>>["observation"],
) {
  expect((await launchCanvas(h, path, bundle, first)).status).toBe(404);
  const current = await launchCanvas(h, path, bundle, await openCanvas(h, path));
  expect(current.status).toBe(200);
  expect(Buffer.from(await current.arrayBuffer())).toEqual(appBuild().bytes);
}

// No dev, external or operator account database. Only this container can see its Postgres.
async function accounts(name: string) {
  const docker = (args: string[], input?: string) =>
    execFileSync("docker", args, {
      input,
      encoding: "utf8",
      windowsHide: true,
      timeout: 30000,
    }).trim();
  docker([
    "run",
    "--detach",
    "--rm",
    "--pull=never",
    "--network",
    "none",
    "--name",
    name,
    "--tmpfs",
    "/var/lib/postgresql/data",
    "-e",
    "POSTGRES_HOST_AUTH_METHOD=trust",
    "postgres:17-alpine",
  ]);
  const sql = (query: string) =>
    docker(["exec", "-i", name, "psql", "-qAt", "-U", "postgres", "-v", "ON_ERROR_STOP=1"], query);
  try {
    await vi.waitFor(
      () =>
        expect(
          spawnSync("docker", ["exec", name, "pg_isready", "-h", "127.0.0.1", "-U", "postgres"], {
            timeout: 5000,
            windowsHide: true,
          }).status,
        ).toBe(0),
      { timeout: 30000, interval: 250 },
    );
    const migrations = fileURLToPath(
      new URL("../../../packages/workspace-postgres/src/db/migrations/", import.meta.url),
    );
    sql(
      "SET client_min_messages=warning;\n" +
        readdirSync(migrations)
          .filter((n) => n.endsWith(".sql"))
          .sort()
          .map((n) => readFileSync(join(migrations, n), "utf8"))
          .join("\n"),
    );
    sql(`INSERT INTO "user" (id,name,email,"emailVerified") VALUES ('owner','Ana','ana@dohc.test',true),('reader','Reader','reader@dohc.test',true),('ben','Ben','ben@dohc.test',true);
    INSERT INTO "session" (id,"userId",token,"expiresAt","updatedAt","clientKind") VALUES ('old','reader','fixture',now()+interval '1 day',now(),'browser');`);
    return sql;
  } catch (error) {
    docker(["rm", "--force", name]);
    throw error;
  }
}

function commands(root: string) {
  const key = randomBytes(32).toString("base64url");
  function run(tool: string, args: string[], refused?: RegExp) {
    const file = fileURLToPath(new URL(`../dist/relay-${tool}.js`, import.meta.url));
    const result = spawnSync(process.execPath, [file, ...args], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 30000,
      env: { SYSTEMROOT: process.env.SYSTEMROOT, DOHC_SNAPSHOT_KEY: key },
    });
    expect(result.status, result.error?.message ?? result.stderr).toBe(refused ? 1 : 0);
    if (refused) expect(result.stderr).toMatch(refused);
  }
  return {
    snapshot(db: string, label: string) {
      const dir = join(root, label),
        sealed = dir + "-sealed";
      run("snapshot", [
        "snapshot",
        "--database",
        db,
        "--state-directory",
        join(root, "staging"),
        "--directory",
        sealed,
      ]);
      run("snapshot", ["verify", "--file", join(sealed, readdirSync(sealed)[0]!), "--output", dir]);
      const { stamp, createdAt } = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
      console.log(label, { stamp, createdAt });
      return { dir, stamp };
    },
    restore(config: string, dir: string, refused?: RegExp) {
      run("deployment", ["check-backup", "--config", config, "--directory", dir], refused);
      run("deployment", ["restore", "--config", config, "--directory", dir], refused);
    },
    salvage(dir: string) {
      const output = join(root, "salvage");
      run("deployment", ["salvage", "--directory", dir, "--output", output]);
      const files = readFileSync(join(output, "files.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((s) => JSON.parse(s));
      const note = files.find((f) => f.path === "packing.md");
      expect(readFileSync(join(output, note.exportedPath), "utf8")).toBe("Before");
      expect(files.map((f) => f.path).sort()).toEqual(["app/index.ts", "packing.md"]);
      expect(existsSync(join(output, "evidence", "dataset-blobs"))).toBe(false);
    },
  };
}

type DatasetHost = Awaited<ReturnType<typeof datasets>>;
function submit(db: DatasetHost, publicationId: string, name: string) {
  return db.invoke(visitor, {
    ...version,
    operationId: id(5),
    input: { name },
    access: { kind: "app", appId: publicationId },
    idempotencyKey: name,
  });
}

async function exercise(f: ReturnType<typeof registered>, host: DatasetHost, before: () => void) {
  const storage = f.storage as StorageContext;
  const h = routes(storage, host);
  const packing = { path: "packing.md", text: "Before" };

  storage.workspaces.claim({ workspaceId: "w", ownerUserId: "owner", createdAtMs: 1 });
  pushFile(storage, "packing", null, packing);
  link(storage, "s", "g");
  const ending = link(storage, "ending", "ended");
  const { candidate, bytes } = appBuild();
  candidate.capabilities = [
    resolveAppDatasetCapability(
      {
        kind: "dataset",
        datasetId: id(1),
        revision: 1,
        revisionSha256: revision.revisionSha256,
        operationIds: [id(5)],
      },
      revision,
    ),
  ];
  const { publicationId } = storage.publishAppPublication({
    workspaceId: "w",
    ownerUserId: "owner",
    shareId: "s",
    grantId: "g",
    generation: 1,
    candidate,
    limits,
    nowMs: 5,
    blobs: [{ sha256: hash(bytes), bytes }],
  });
  await host.activate(owner, {
    ...scope,
    revision,
    schemaSql,
    operationSource,
    capacityBytes: 1024 * 1024,
  });
  host.bindPublication(owner, { ...scope, publicationId });
  storage.mintLinkSession({
    session: {
      grantId: "g",
      generation: 1,
      capabilityHash: visitor.capabilityHash,
      sessionId: "session",
      mintedAtMs: 2,
      expiresAtMs: 10000,
    },
  });

  const app = await canvas(h);
  const { file } = await host
    .ownerUpload(owner, {
      ...version,
      idempotencyKey: "upload",
      name: "receipt.pdf",
      contentType: "application/pdf",
      byteLength: receipt.length,
    })
    .write([receipt]);
  await host.invoke(owner, {
    ...version,
    operationId: id(5),
    input: { name: "Attached", fileId: file.fileId },
    idempotencyKey: "attach",
  });
  const chat = async (...ops: ReturnType<typeof chatThreadCreate>[]) =>
    appendLog(
      h,
      "owner",
      "w",
      ops.map((o) => logOp(o.opKind, o.payload)),
    );
  await chat(
    chatThreadCreate("orders", "room"),
    chatMessageAppend("first", "orders", "First", { authorUserId: "owner" }),
  );
  const first = await submit(host, publicationId, "First");
  expect(first).toMatchObject({ result: { accepted: true }, replayed: false });
  await access(h, ending, 200);

  before();
  const second = await submit(host, publicationId, "Second");
  expect(second).toMatchObject({ result: { accepted: true }, replayed: false });
  await app.replace();
  await checkCanvas(h, app.observation);
  pushFile(storage, "packing", packing, { ...packing, text: "After" });
  await chat(chatMessageAppend("second", "orders", "Second", { authorUserId: "owner" }));
  const live = storage.commitLiveUpdateJournal(f.capture(f.update("title", "Still live")));
  expect(live.result).toMatchObject({ kind: "accepted", replayed: false });
  for (const [shareId, grantId] of [
    ["ending", "ended"],
    ["share", "grant"],
  ] as const)
    expect(storage.revokeShareGrant({ shareId, grantId, revokedAtMs: 3000 }).ok).toBe(true);
  const lastConfirmation = new Date().toISOString();
  const history = host.history(owner, scope).entries;
  expect(history).toHaveLength(3);

  return {
    lastConfirmation,
    app: app.observation,
    publicationId,
    first,
    second,
    history,
    fileId: file.fileId,
    ending,
    document: f.input.evidence.document,
  };
}

async function verify(
  configPath: string,
  path: string,
  seeded: Awaited<ReturnType<typeof exercise>>,
  ownerId: string,
) {
  const { app, publicationId, first, second, history, fileId, document } = seeded;
  const replacement = openRelayDeployment(configPath).storage;
  try {
    const db = await datasets(replacement, path);
    try {
      expect(ownerId).toBe("owner");
      expect(replacement.workspaces.isOwnedBy("w", ownerId)).toBe(true);
      expect(replacement.workspaces.isOwnedBy("w", "reader")).toBe(false);
      const reopened = routes(replacement, db);
      await access(reopened, seeded.ending, 404);
      await checkCanvas(reopened, app);
      for (const [name, result] of [
        ["First", first],
        ["Second", second],
      ] as const)
        expect(await submit(db, publicationId, name)).toEqual({ ...result, replayed: true });
      const { result } = await db.invoke(owner, {
        ...version,
        operationId: id(6),
        input: {},
        idempotencyKey: "read",
      });
      expect(result).toHaveLength(3);
      expect(result).toEqual(
        expect.arrayContaining(
          ["First", "Second", "Attached"].map((name) => expect.objectContaining({ name })),
        ),
      );
      expect(result).toContainEqual(expect.objectContaining({ name: "Attached", receipt: fileId }));
      expect(db.history(owner, scope).entries).toEqual(history);
      const parts: Uint8Array[] = [];
      for await (const part of db.ownerReadFile(owner, { ...version, fileId: fileId }).bytes)
        parts.push(part);
      expect(Buffer.concat(parts)).toEqual(receipt);
      const log = replacement.fetchLogPage({
        workspaceId: "w",
        sinceRelaySeq: 0,
        limit: 100,
      }).rows;
      const payloads = (kind: string) =>
        log.filter((row) => row.opKind === kind).map((row) => JSON.parse(row.payloadJson));
      expect(payloads("chat.message.append").map((m) => m.body)).toEqual(["First", "Second"]);
      const moments = payloads("moment.append").filter((m) => m.objectId === "packing");
      expect(
        moments.map((m) =>
          Buffer.from(replacement.getBlob("w", m.payloadAfterBlobSha256)!).toString(),
        ),
      ).toEqual(["Before", "After"]);
      const journal = replacement.readLiveUpdateJournalCut({
        document,
      });
      if (journal.kind !== "cut") throw Error(journal.kind);
      const doc = new Y.Doc();
      try {
        Y.applyUpdate(doc, journal.cut.checkpoint.bytes);
        for (const row of journal.cut.suffix) Y.applyUpdate(doc, row.bytes);
        expect(doc.getMap("frontmatter").get("title")).toBe("Still live");
      } finally {
        doc.destroy();
      }
    } finally {
      await db.close();
    }
  } finally {
    replacement.close();
  }
}

it.runIf(process.env.DOHC_RECOVERY_DRILL === "1")(
  "repairs a lost relay volume only at the current point, with current accounts and original continuity",
  async ({ onTestFinished }) => {
    const container = "dohc-recovery-" + randomUUID();
    const sql = await accounts(container);
    onTestFinished(() => {
      execFileSync("docker", ["rm", "--force", container], { windowsHide: true, timeout: 30000 });
    });
    const root = mkdtempSync(join(tmpdir(), "recovery-drill-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
    const cli = commands(root);
    const f = registered({ deployment: true });
    const { path, configPath } = f;
    const storage = f.storage as StorageContext;
    const data = dirname(path),
      continuity = join(dirname(configPath), "continuity");
    const host = await datasets(storage, path);

    const seed = async () => {
      let old!: ReturnType<typeof cli.snapshot>;
      const observed = await exercise(f, host, () => {
        old = cli.snapshot(path, "before");
        expect(existsSync(join(old.dir, "dataset-blobs"))).toBe(true);
        expect(sql(`SELECT "userId" FROM "session" WHERE id='old'`)).toBe("reader");
        sql(`UPDATE "user" SET email='new@dohc.test' WHERE id='owner'`);
      });
      const latest = cli.snapshot(path, "after");
      expect(latest.stamp).toBeGreaterThan(old.stamp);
      // Account commits can advance independently after the last relay snapshot.
      sql(`DELETE FROM "session" WHERE id='old'`);

      return { old, latest, observed, point: confirmedPoint(dirname(configPath)) };
    };
    const seeded = await seed().finally(async () => {
      try {
        await host.close();
      } finally {
        f.close();
      }
    });

    const { old, latest, observed, point } = seeded;
    // All handles are closed. Withhold the entire relay directory, including files and worker caches.
    renameSync(data, data + "-withheld");
    mkdirSync(data);
    cli.restore(configPath, old.dir, /does not match current deployment continuity/);
    expect(readdirSync(data)).toEqual([]);
    renameSync(continuity, continuity + "-withheld");
    cli.restore(configPath, latest.dir, /ENOENT.*continuity/);
    expect(readdirSync(data)).toEqual([]);
    cli.salvage(old.dir);
    // A separate failure case. The original independent continuity survived, at its latest stamp.
    renameSync(continuity + "-withheld", continuity);
    cli.restore(configPath, latest.dir);

    const ownerId = sql(`SELECT id FROM "user" WHERE email='new@dohc.test'`);
    expect(sql(`SELECT count(*) FROM "session" WHERE id='old'`)).toBe("0");
    expect(confirmedPoint(dirname(configPath))).toEqual(point);
    await verify(configPath, path, JSON.parse(JSON.stringify(observed)), ownerId);
  },
  180000,
);

const mode = process.env.DOHC_REPLICA_DRILL;
it.runIf(mode !== undefined)(
  "check the observed work on a different disposable storage node",
  async () => {
    if (mode === "verify") {
      const { root, results } = readResults();
      await verify(
        join(root, "deployment.json"),
        join(root, "volume", "relay.sqlite"),
        results,
        "owner",
      );
      checkLab(1);
      return;
    }
    expect(["seed", "repeat-order", "new-order", "repeat-edit"]).toContain(mode);
    if (mode !== "seed") expect(["orderly", "abrupt"]).toContain(process.env.DOHC_LAB_FAULT);
    checkLab(0);
    const f = registered({ deployment: true, temporaryDirectory: mount });
    const host = await datasets(f.storage, f.path);
    try {
      const observed = await exercise(f, host, () => {});
      if (mode === "repeat-edit") {
        const event = f.capture(f.update("title", "Second edit"), "retry-edit");
        const edit = () => {
          const result = f.storage.commitLiveUpdateJournal(event).result;
          if (result.kind !== "accepted") return result.kind;
          return result.replayed ? ("replayed" as const) : ("accepted" as const);
        };
        expect(edit()).toBe("accepted");
        expect(edit()).toBe("replayed");
        await waitForPartition();
        await probeIsolatedWriter(mode, edit);
        return;
      }
      if (mode === "repeat-order" || mode === "new-order") {
        const order = async (name: string) => {
          const result = await submit(host, observed.publicationId, name);
          expect(result.result).toMatchObject({ accepted: true });
          return result.replayed ? ("replayed" as const) : ("accepted" as const);
        };
        const warmedAt = performance.now();
        expect(await order("Second")).toBe("replayed");
        await waitForPartition(warmedAt);
        await probeIsolatedWriter(
          mode,
          () => order(mode === "repeat-order" ? "Second" : "Third"),
          warmedAt,
        );
        return;
      }
      console.log("Final acknowledgement (UTC)", observed.lastConfirmation);
      const observation = recordResults(dirname(f.configPath), observed);
      console.log(
        "Last confirmation recorded. Save this digest outside the lab before cutting the disposable primary.",
        observation,
      );
      // Never checkpoint or signal a passing test on the machine that must be lost.
      await delay(300000);
      throw Error("The primary was not cut during the drill.");
    } finally {
      await host.close();
      f.close();
    }
  },
  600000,
);
