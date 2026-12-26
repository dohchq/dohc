import { afterEach, describe, expect, it, vi } from "vitest";
import { FILE_PARTS_HEADER } from "@dohc/workspace-contracts/relay-values";
import { sha256Hex } from "@dohc/workspace-core/hash";
import { filesFromLog, type RelayOp } from "../../share-web/viewer/src/model";
import type { SyncRelayHandler } from "./server";
import { fenceAccount, initializeAccountDeletion } from "./storage/accountDeletion";
import type { StorageContext } from "./storage/context";
import type { OpenSyncRelayStorageOptions, SqliteDb } from "./storage/types";
import {
  appendLog,
  claimWorkspace,
  closeTestStorages,
  createShare,
  json,
  jsonBody,
  linkRequest,
  linkSecret,
  logOp,
  moment,
  putBlob,
  RELAY_EXCHANGE_KEY,
  replayNamedShare,
  SHARE_WEB_ORIGIN,
  reopenTestStorage,
  closeTestStorage,
  storagePath,
  request,
  testHandler as handler,
  testStorage,
  TEST_BROWSER_SESSION_LIMITS,
} from "./testing";

afterEach(async () => {
  vi.restoreAllMocks();
  await closeTestStorages();
});

const HOME = "home";
const OWNER = "owner";
const MiB = 1024 * 1024;
const parts = [Buffer.alloc(MiB, 1), Buffer.alloc(MiB, 2), Buffer.from("the end")];
// Just over the ordinary limit, and only three parts to upload.
const order = [...Array.from({ length: 9 }, () => parts[0]!), parts[1]!, parts[2]!];
const bytes = Buffer.concat(order);
const file = {
  sha256: sha256Hex(bytes),
  byteLength: bytes.length,
  partSha256s: order.map(sha256Hex),
};

function engine(h: SyncRelayHandler, readsParts = true, user = OWNER) {
  const call = (path: string, init: RequestInit = {}, home = HOME) => {
    const headers = new Headers(init.headers);
    if (readsParts) headers.set(FILE_PARTS_HEADER, "1");
    return h(request(user, `/sync/${home}${path}`, { ...init, headers }));
  };
  const put = (path: string, body: unknown) => call(path, { ...jsonBody(body), method: "PUT" });
  return {
    call,
    store: (input: Partial<typeof file> = {}, objectId = "video") => {
      const { sha256, ...rest } = { ...file, ...input };
      return put(`/files/${sha256}`, { ...rest, objectId, versionId: "main" });
    },
    append: (ops: unknown[], originId = "origin-a") => call("/log", jsonBody({ originId, ops })),
    have: async (sha256s: string[]) =>
      (await json(await call("/blobs/have", jsonBody({ sha256s })))).missing,
  };
}

/** The operation that names a file's content without ever holding it whole. */
function names(sha256: string, options: Record<string, unknown> = {}) {
  const op = moment("video.mov", "", { objectId: "video", originSeq: 0 });
  return {
    ...op,
    payload: {
      ...op.payload,
      payloadAfterBlobSha256: sha256,
      payloadAfterContentKind: "binary",
      ...options,
    },
  };
}

async function home(options: OpenSyncRelayStorageOptions = {}) {
  const storage = await testStorage({ largeFiles: true, ...options });
  const h = handler(storage, {
    relayExchangeKey: RELAY_EXCHANGE_KEY,
    publicEditRelease: { version: 1 },
    namedBrowserSessionLimits: TEST_BROWSER_SESSION_LIMITS,
  });
  await claimWorkspace(h, OWNER, HOME);
  return { storage, h, now: engine(h), old: engine(h, false) };
}

async function synced(options: OpenSyncRelayStorageOptions = {}) {
  const f = await home(options);
  for (const part of parts) await putBlob(f.h, OWNER, HOME, part);
  expect(await json(await f.now.store())).toEqual({ ok: true, missing: [] });
  const appended = await f.now.append([names(file.sha256)]);
  expect(appended.status, await appended.clone().text()).toBe(200);
  return f;
}

/** A version that names `content` and then a small file at one path, and its share with each access. */
async function versionWithTwoFilesAtOneName(
  h: Awaited<ReturnType<typeof home>>["h"],
  now: Awaited<ReturnType<typeof home>>["now"],
  sent: string,
  objectId: string | undefined,
  content: string,
) {
  for (const small of ["note", "cut"]) await putBlob(h, OWNER, HOME, small);
  const row = (objectId: string | undefined, blobSha256: string) => ({
    path: "docs/clip.mov",
    objectId,
    blobSha256,
    contentKind: "binary",
    updatedAtMs: 1,
    latestMomentId: `${objectId}-0`,
    metadata: {},
  });
  const first = row(objectId, content);
  const rows = [{ ...first, path: undefined }, first];
  const second = row("note", sha256Hex("note"));
  const version = { versionId: "copy", name: "Copy", kind: "named", createdAtMs: 1 };
  const begins = sent === "same" ? [[...rows, second]] : [rows, [second]];
  for (const [originSeq, forkSnapshots] of begins.entries()) {
    const op = { ...logOp("version.create", { ...version, forkSnapshots }), originSeq };
    const response = await now.append([op], "origin-b");
    expect(response.status, await response.clone().text()).toBe(200);
  }
  const shares = new Map<string, string>();
  for (const access of ["view", "edit"]) {
    const recipient = { recipientUserId: `copy-${access}`, versionId: "copy" };
    shares.set(
      access,
      await createShare(h, OWNER, HOME, { ...recipient, paths: ["docs"], access }),
    );
  }
  return (access: "view" | "edit", path: string) =>
    h(request(`copy-${access}`, `/sync/shares/${shares.get(access)}${path}`));
}

/** What `docs` holds now without its large files, as a share shows it. */
function smallFiles(storage: Awaited<ReturnType<typeof testStorage>>) {
  const { db } = storage as unknown as { db: SqliteDb };
  return db
    .prepare(`SELECT path, blob_sha256 FROM sync_relay_current_files WHERE path LIKE 'docs/%'
      AND blob_sha256 NOT IN (SELECT sha256 FROM sync_relay_file_layouts) ORDER BY path`)
    .all()
    .map((row) => [row.path, row.blob_sha256]);
}

async function refused(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(await json(response)).toMatchObject({ code });
}

describe("sending", () => {
  it("reports only the requested version and objects while an upload is in progress", async () => {
    const { h, now } = await home();
    await putBlob(h, OWNER, HOME, parts[0]!);
    await now.store();
    const status = async (query: string) => json(await now.call("/files?" + query));
    expect(await status("version=main&object=video")).toMatchObject({
      accepted: true,
      uploads: [{ versionId: "main", objectId: "video", storedBytes: 9 * MiB }],
      sent: [],
    });
    for (const query of ["version=draft&object=video", "version=main&object=other"])
      expect(await status(query)).toMatchObject({ uploads: [], sent: [] });
    for (const query of [
      "version=&object=video",
      "version=main&object=",
      "version=main&version=draft&object=video",
    ])
      await refused(await now.call("/files?" + query), 400, "bad_request");
  });

  it("stops reporting a previous upload when the replacement does not fit", async () => {
    const { h, now } = await home({ workspaceQuotaBytes: 4 * MiB });
    await putBlob(h, OWNER, HOME, parts[0]!);
    const reference = "F".repeat(43);
    const probe = jsonBody({
      originId: "probe",
      ops: [],
      workReferences: [
        {
          reference,
          target: { kind: "file", objectId: "video", versionId: "main" },
          createdAtMs: 1,
        },
      ],
      pendingLargeFiles: true,
    });
    expect((await now.call("/log", probe)).status).toBe(200);
    const status = async () => json(await now.call("/files?version=main&object=video"));
    const outstanding = parts.slice(1).map(sha256Hex);
    expect((await json(await now.store())).missing).toEqual(outstanding);
    expect((await now.store({}, "other")).status).toBe(200);
    expect(await status()).toMatchObject({ uploads: [{ storedBytes: 9 * MiB }] });

    const updated = [Buffer.alloc(MiB, 3), Buffer.alloc(MiB, 4), ...order];
    await refused(
      await now.store({
        sha256: sha256Hex(Buffer.concat(updated)),
        byteLength: file.byteLength + 2 * MiB,
        partSha256s: updated.map(sha256Hex),
      }),
      413,
      "quota_exceeded",
    );

    expect(await status()).toMatchObject({ pending: ["video"], uploads: [] });
    expect(await json(await now.call("/files"))).toMatchObject({
      uploads: [{ objectId: "other" }],
    });
    // Progress is gone, but the part already there can still be reused.
    expect((await json(await now.store())).missing).toEqual(outstanding);
  });

  it("asks only for the parts it lacks, then lets an operation name the file", async () => {
    const { h, now } = await home();
    await putBlob(h, OWNER, HOME, parts[0]!);
    expect((await json(await now.store())).missing).toEqual(parts.slice(1).map(sha256Hex));
    // The other computer sees it on its way until an operation names it.
    const uploads = async () => (await json(await now.call("/files"))).uploads;
    const sent = async () => (await json(await now.call("/files?object=video&object=other"))).sent;
    expect(await uploads()).toEqual([
      {
        objectId: "video",
        versionId: "main",
        sha256: file.sha256,
        byteLength: file.byteLength,
        storedBytes: 9 * MiB,
        updatedAtMs: expect.any(Number),
      },
    ]);
    await refused(await now.append([names(file.sha256)]), 422, "blob_missing");
    for (const part of parts) await putBlob(h, OWNER, HOME, part);
    expect(await now.have([file.sha256])).toEqual([file.sha256]);
    expect(await json(await now.store())).toEqual({ ok: true, missing: [] });
    expect(await now.have([file.sha256])).toEqual([]);
    expect(await uploads()).toHaveLength(1);
    expect(await sent()).toEqual([]);
    expect((await now.append([names(file.sha256)])).status).toBe(200);
    expect(await uploads()).toEqual([]);
    expect(await sent()).toEqual(["video"]);
    const tooMany = "/files?" + "object=video&".repeat(51);
    await refused(await now.call(tooMany), 400, "bad_request");
  });

  it("refuses parts that don't make the file", async () => {
    const { h, now } = await home();
    for (const part of parts) await putBlob(h, OWNER, HOME, part);
    for (const wrong of [
      { sha256: "f".repeat(64) },
      { partSha256s: file.partSha256s.slice(1) },
      { byteLength: file.byteLength - 1 },
      // A small file goes whole, so naming it never pauses an older engine.
      { byteLength: 5 },
      { byteLength: 10 * MiB, partSha256s: file.partSha256s.slice(0, 10) },
      { byteLength: 65 * MiB },
    ])
      await refused(await now.store(wrong), 400, "bad_request");
    expect(await now.have([file.sha256])).toEqual([file.sha256]);
  });

  it("refuses a file that doesn't fit before any of it is uploaded, with the limit", async () => {
    const { now } = await home({ workspaceQuotaBytes: 3 * MiB });
    const response = await now.store();
    expect(response.status).toBe(413);
    expect(await json(response)).toMatchObject({
      code: "quota_exceeded",
      limit: { scope: "workspace", unit: "bytes", limit: 3 * MiB },
    });
    expect(await json(await now.call("/files"))).toMatchObject({
      uploads: [],
      usage: { usedBytes: expect.any(Number), limitBytes: 3 * MiB },
    });
  });

  it("names the storage limit with the least room", async () => {
    const limits = { maxWorkspaces: null, maxPublications: null };
    for (const [workspaceQuotaBytes, storageQuotaBytes, limitBytes] of [
      [30 * MiB, 20 * MiB, 20 * MiB],
      [20 * MiB, 30 * MiB, 20 * MiB],
      [20 * MiB, null, 20 * MiB],
    ] as const) {
      const { h, now } = await home({
        workspaceQuotaBytes,
        accountLimits: { ...limits, storageQuotaBytes },
      });
      await putBlob(h, OWNER, HOME, parts[0]!);
      const usage = (await json(await now.call("/files"))).usage as {
        usedBytes: number;
        limitBytes: number;
      };
      expect(usage.limitBytes).toBe(limitBytes);
      expect(usage.usedBytes).toBeGreaterThanOrEqual(MiB);
      expect(usage.usedBytes).toBeLessThan(2 * MiB);
    }
  });

  it("never lets parts stand in for text, a secret, or an engine that can't read them", async () => {
    const { h, now, old } = await home();
    for (const part of parts) await putBlob(h, OWNER, HOME, part);
    await now.store();
    for (const op of [
      names(file.sha256, { payloadAfterContentKind: "text" }),
      names(file.sha256, { beforeBlobSha256: file.sha256 }),
      {
        originSeq: 0,
        opKind: "secret.file.put",
        payload: { ciphertextSha256: file.sha256 },
        recordedAtMs: 1,
      },
    ])
      await refused(await now.append([op]), 422, "blob_missing");
    await refused(await old.append([names(file.sha256)]), 422, "blob_missing");
    expect((await old.call("/log?since=0")).status).toBe(200);
  });

  it("takes a file over the ordinary limit only in parts, even with a whole copy here", async () => {
    const { storage, h, now, old } = await home();
    await putBlob(h, OWNER, HOME, bytes);
    const { db } = storage as StorageContext;
    // A damaged record of its length doesn't let it through either.
    for (const recorded of [file.byteLength, 7]) {
      db.prepare("UPDATE sync_relay_blobs SET byte_length=? WHERE sha256=?").run(
        recorded,
        file.sha256,
      );
      for (const caller of [now, old])
        await refused(await caller.append([names(file.sha256)]), 422, "blob_missing");
    }
    for (const part of parts) await putBlob(h, OWNER, HOME, part);
    expect((await json(await now.store())).missing).toEqual([]);
    await refused(await old.append([names(file.sha256)]), 422, "blob_missing");
    expect((await now.append([names(file.sha256)])).status).toBe(200);
    await refused(await old.call("/log?since=0"), 400, "api_version_too_old");
  });
});

describe("receiving", () => {
  it("serves the list of parts and each part, only to a caller that reads parts", async () => {
    const { now, old } = await synced();
    const listed = await now.call(`/blobs/${file.sha256}`);
    expect(listed.headers.get(FILE_PARTS_HEADER)).toBe("1");
    expect(await json(listed)).toEqual({
      ok: true,
      byteLength: file.byteLength,
      partSha256s: file.partSha256s,
    });
    for (const [index, part] of order.entries()) {
      const served = await now.call(`/blobs/${file.sha256}?part=${index}`);
      expect(Buffer.from(await served.arrayBuffer()).equals(part)).toBe(true);
    }
    await refused(await now.call(`/blobs/${file.sha256}?part=11`), 404, "blob_not_found");
    await refused(await now.call(`/blobs/${file.sha256}?part=-1`), 400, "bad_request");
    await refused(await old.call(`/blobs/${file.sha256}`), 404, "blob_not_found");
  });

  it("pauses only the home that names a large file for an older engine", async () => {
    const { h, now, old } = await synced();
    const tooOld = [
      () => old.call("/log?since=0"),
      () => old.call("/log?since=0&hold=0"),
      () => old.call("/log?since=1"),
      () => old.call("/log/origin-a/0"),
      () => old.append([moment("note.md", "x", { afterContent: null, originSeq: 0 })], "origin-b"),
    ];
    const rotate = (caller: typeof now) =>
      caller.call("/epoch", jsonBody({ replicationEpoch: "e2", streamIdentity: "s2" }));
    tooOld.push(() => rotate(old));
    for (const call of tooOld) await refused(await call(), 400, "api_version_too_old");
    expect((await now.call("/log?since=0")).headers.get(FILE_PARTS_HEADER)).toBe("1");
    expect((await now.call("/log/origin-a/0")).status).toBe(200);
    expect((await rotate(now)).status).toBe(200);

    await claimWorkspace(h, OWNER, "another");
    expect((await old.call("/log?since=0", {}, "another")).status).toBe(200);
  });

  it("refuses an older engine whose held read wakes on the first large file", async () => {
    const { h, now, old } = await home();
    for (const part of parts) await putBlob(h, OWNER, HOME, part);
    await now.store();
    const held = old.call("/log?since=0&hold=30000");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await now.append([names(file.sha256)])).status).toBe(200);
    await refused(await held, 400, "api_version_too_old");
  });

  it.each([true, false])(
    "adds what an earlier release's tables lack, turned on: %s",
    async (on) => {
      const { storage, now } = await synced();
      const other = names(file.sha256, {
        objectId: "other",
        path: "b.mov",
        payloadAfterPath: "b.mov",
      });
      expect((await now.append([other], "origin-b")).status).toBe(200);
      const { db } = storage as unknown as { db: SqliteDb };
      db.exec("DROP TABLE sync_relay_refused_changes");
      db.exec(`CREATE TABLE sync_relay_large_file_outdated_ops (relay_seq INTEGER PRIMARY KEY) STRICT;
        INSERT INTO sync_relay_large_file_outdated_ops SELECT MIN(relay_seq) FROM sync_relay_log`);
      db.exec("DROP TABLE sync_relay_large_file_replacements");
      db.exec("DROP TABLE sync_relay_large_file_left_out_snapshots");
      // Opening it then also reads the log for layouts.
      db.exec("DELETE FROM sync_relay_migrations WHERE migration_id LIKE 'canvas-layout-%'");
      const path = storagePath(storage);
      closeTestStorage(storage);
      const reopened = reopenTestStorage(path, { largeFiles: on });
      expect(reopened.refusedChange(1)).toBe(true);
      const again = engine(handler(reopened));
      expect((await again.append([{ ...names(file.sha256), originSeq: 1 }])).status).toBe(200);
    },
  );

  it("keeps the home's large files, and the pause, after the server turns them off", async () => {
    const { storage } = await synced();
    const path = storagePath(storage);
    closeTestStorage(storage);
    const reopened = reopenTestStorage(path, { blobGraceMs: 0 });
    const h = handler(reopened);
    const now = engine(h);
    await refused(await now.store(), 404, "not_found");
    expect(await json(await now.call("/files?version=main&object=video"))).toMatchObject({
      accepted: false,
      sent: ["video"],
    });

    const log = await now.call("/log?since=0");
    expect(log.headers.has(FILE_PARTS_HEADER)).toBe(false);
    expect((await json(log)).ops).toHaveLength(1);
    expect((await now.call("/maintenance/gc", { method: "POST" })).status).toBe(200);
    expect((await now.call(`/blobs/${file.sha256}?part=2`)).status).toBe(200);
    await refused(await engine(h, false).call("/log?since=0"), 400, "api_version_too_old");
  });
});

describe("access", () => {
  const first = sha256Hex("first");
  const last = sha256Hex("last");
  const note = sha256Hex("note");

  it("answers another account as if the home didn't exist", async () => {
    const { h } = await synced();
    const stranger = engine(h, true, "stranger");
    for (const response of [
      await stranger.call(`/blobs/${file.sha256}`),
      await stranger.call(`/blobs/${file.sha256}?part=0`),
      await stranger.call("/files"),
      await stranger.store(),
      await stranger.call("/log?since=0"),
    ])
      await refused(response, 404, "not_found");
  });

  it("keeps nothing for an account that is deleted while its file is checked", async () => {
    const { storage, h, now } = await home();
    initializeAccountDeletion(storage as StorageContext, "large-file-key");
    for (const part of parts) await putBlob(h, OWNER, HOME, part);
    const isOwnedBy = storage.workspaces.isOwnedBy.bind(storage.workspaces);
    let checks = 0;
    vi.spyOn(storage.workspaces, "isOwnedBy").mockImplementation((...input) => {
      if (++checks === 6)
        fenceAccount(storage as StorageContext, "large-file-key", OWNER, "owner@dohc.test");
      return isOwnedBy(...input);
    });
    await refused(await now.store(), 404, "not_found");
    expect(checks).toBeGreaterThanOrEqual(6);
    expect(storage.largeFiles.parts(HOME, file.sha256)).toBeNull();
  });

  it("gives someone the home is shared with neither the file nor its parts", async () => {
    const { h } = await synced();
    const shareId = await createShare(h, OWNER, HOME, {
      recipientUserId: "reader",
      paths: ["video.mov"],
    });
    for (const sha256 of [file.sha256, ...file.partSha256s])
      for (const query of ["", "?part=0"]) {
        const response = await h(
          request("reader", `/sync/shares/${shareId}/blobs/${sha256}${query}`, {
            headers: { [FILE_PARTS_HEADER]: "1" },
          }),
        );
        expect(response.status).toBe(404);
        expect(response.headers.has(FILE_PARTS_HEADER)).toBe(false);
      }
  });

  /** Two shares of `docs`, which held a small clip until the large file replaced it. */
  async function shared() {
    const f = await home();
    for (const part of parts) await putBlob(f.h, OWNER, HOME, part);
    await f.now.store({}, "clip");
    for (const text of ["first", "last", "note"]) await putBlob(f.h, OWNER, HOME, text);
    let originSeq = 0;
    const write = async (
      path: string,
      before: string | null,
      after: string,
      objectId = "clip",
      from = path,
      more: Record<string, unknown> = {},
    ) => {
      const operation = from === path ? "write" : "rename";
      const beforePath = before && from;
      const op = moment(path, "", { objectId, originSeq: originSeq++, beforePath, operation });
      const payload = {
        ...op.payload,
        payloadBeforeBlobSha256: before,
        payloadBeforeContentKind: "binary",
        payloadAfterBlobSha256: after,
        payloadAfterContentKind: "binary",
        ...(before && { beforePresent: "present", beforeObjectId: objectId, beforePath: from }),
        ...more,
      };
      const response = await f.now.append([{ ...op, payload }]);
      expect(response.status, await response.clone().text()).toBe(200);
    };
    const remove = async (
      path: string,
      before: string,
      objectId: string,
      more: Record<string, unknown> = {},
    ) => {
      const op = moment(path, "", { objectId, originSeq: originSeq++, operation: "delete" });
      const payload = {
        ...op.payload,
        payloadBeforePath: path,
        payloadBeforeBlobSha256: before,
        payloadBeforeContentKind: "binary",
        payloadAfterPath: null,
        // As the engine sends it.
        payloadAfterBlobSha256: before,
        payloadAfterContentKind: "binary",
        ...more,
      };
      const response = await f.now.append([{ ...op, payload }]);
      expect(response.status, await response.clone().text()).toBe(200);
    };
    const share = (access: string) =>
      createShare(f.h, OWNER, HOME, { recipientUserId: access, paths: ["docs"], access });
    const shares = { view: await share("view"), edit: await share("edit") };
    const log = async (reader: "view" | "edit") => {
      const response = await f.h(request(reader, `/sync/shares/${shares[reader]}/log?since=0`));
      const text = await response.text();
      expect(response.status, text).toBe(200);
      for (const sha256 of [file.sha256, ...file.partSha256s]) expect(text).not.toContain(sha256);
      const { ops } = JSON.parse(text) as { ops: Parameters<typeof replayNamedShare>[1] };
      // Each reader makes of these exactly the small files that are there now.
      const shown = [...replayNamedShare(new Map(), ops)];
      expect(shown.sort()).toEqual(smallFiles(f.storage));
      // Neither is told of a file and then refused it.
      for (const [path, sha256] of shown) {
        const blob = `/sync/shares/${shares[reader]}/blobs/${String(sha256)}`;
        expect((await f.h(request(reader, blob))).status, String(path)).toBe(200);
      }
      return ops.map(({ payload }) => [
        payload.operation,
        payload.payloadAfterPath ?? payload.payloadBeforePath,
        payload.payloadBeforeBlobSha256,
        payload.payloadAfterBlobSha256,
      ]);
    };
    /** A request through a link to one of the shares. */
    const linked = async (
      access: "view" | "edit",
      reader: SyncRelayHandler = f.h,
      shareId = shares[access],
    ) => {
      const links = `/sync/${HOME}/shares/${shareId}/links`;
      const link = await json(await f.h(request(OWNER, links, jsonBody({ access }))));
      const exchange = await json(
        await f.h(
          request(null, "/sync/link-exchange", {
            ...jsonBody({ secret: linkSecret(link.url) }),
            headers: {
              "content-type": "application/json",
              "x-dohc-relay-exchange-key": RELAY_EXCHANGE_KEY,
            },
          }),
        ),
      );
      return (path: string) =>
        reader(linkRequest(String(exchange.capabilityToken), `/sync/link${path}`));
    };
    await write("docs/clip.mov", null, first);
    return { ...f, shares, write, remove, log, linked };
  }

  it("keeps an early widget binding and its file private until a share can show it", async () => {
    const { h, now, write, shares } = await shared();
    const reference = "F".repeat(43);
    const mapping = {
      reference,
      target: { kind: "file", objectId: "new", versionId: "main" },
      createdAtMs: 1,
    };
    const probe = jsonBody({
      originId: "probe",
      ops: [],
      workReferences: [mapping],
      pendingLargeFiles: true,
    });
    const status = async () => json(await now.call("/files?version=main&object=new"));
    expect((await engine(h, true, "view").call("/log", probe)).status).toBe(404);
    expect(await status()).toMatchObject({ pending: [], sent: [] });
    expect(await json(await now.call("/log", probe))).toMatchObject({
      registeredReferences: [reference],
    });
    expect(await status()).toMatchObject({ pending: ["new"], sent: [] });
    const read = () => h(request("view", `/sync/work-references/${reference}`));
    const list = async (after?: string) => {
      const query = after ? `?after=${encodeURIComponent(after)}` : "";
      return json(await h(request("view", `/sync/shares/${shares.view}/work-references${query}`)));
    };
    expect((await read()).status).toBe(404);
    const pending = await list();
    expect(pending).toMatchObject({ references: [] });
    await write("docs/new.mov", null, file.sha256, "new");
    expect(await status()).toMatchObject({ pending: [], sent: ["new"] });
    expect((await read()).status).toBe(404);
    const large = await list(String(pending.nextAfter));
    expect(large).toMatchObject({ references: [] });
    await write("docs/new.mov", file.sha256, last, "new");
    expect(await status()).toMatchObject({ pending: [], sent: [] });
    expect((await read()).status).toBe(200);
    expect(await list(String(large.nextAfter))).toMatchObject({ references: [{ reference }] });
  });

  it("scopes delivery to the current file in the requested home and version", async () => {
    const { h, now, write, remove } = await shared();
    const clip = "docs/clip.mov";
    const query = "/files?version=main&object=clip";
    const sent = async (path = query) => (await json(await now.call(path))).sent;
    await write(clip, first, file.sha256);
    expect(await sent()).toEqual(["clip"]);
    expect(await sent("/files?version=copy&object=clip")).toEqual([]);
    for (const reader of ["view", "edit", "unrelated"])
      expect((await engine(h, true, reader).call(query)).status).toBe(404);
    await claimWorkspace(h, OWNER, "another");
    expect((await json(await now.call(query, {}, "another"))).sent).toEqual([]);
    await remove(clip, file.sha256, "clip");
    expect(await sent()).toEqual([]);
  });

  it("takes a shared file back when a large one replaces it, and serves the next small one", async () => {
    const { write, remove, log } = await shared();
    const clip = "docs/clip.mov";
    const wrote = ["write", clip, null, first];
    expect(await log("view")).toEqual([wrote]);

    await write(clip, first, file.sha256);
    const gone = ["delete", clip, null, undefined];
    // An Edit page finds the file it had by its digest.
    const taken = ["delete", clip, first, undefined];
    expect(await log("edit")).toEqual([wrote, taken]);
    expect(await log("view")).toEqual([gone]);

    // A viewer who missed the first large one still loses the outdated copy.
    await write(clip, file.sha256, file.sha256);
    expect(await log("view")).toEqual([gone, gone]);

    await write(clip, file.sha256, last);
    const next = ["write", clip, null, last];
    expect(await log("edit")).toEqual([wrote, taken, gone, next]);
    expect(await log("view")).toEqual([gone, gone, next]);

    // One that was always large is never named until it goes.
    await write("docs/film.mov", null, file.sha256, "film");
    expect(await log("edit")).toEqual([wrote, taken, gone, next]);
    await remove("docs/film.mov", file.sha256, "film");
    const removed = ["delete", "docs/film.mov", null, undefined];
    expect(await log("edit")).toEqual([wrote, taken, gone, next, removed]);
    expect(await log("view")).toEqual([gone, gone, next, removed]);
  });

  it("takes the small file back even when the large one has left the folder since", async () => {
    const { write, log } = await shared();
    const clip = "docs/clip.mov";
    await write(clip, first, file.sha256);
    await write("private/clip.mov", file.sha256, file.sha256, "clip", clip);
    const gone = ["delete", clip, null, undefined];
    // The move out takes it away once more, from anyone who missed the first.
    const all = [["write", clip, null, first], ["delete", clip, first, undefined], gone];
    expect(await log("view")).toEqual([gone, gone]);
    expect(await log("edit")).toEqual(all);

    // Moved back in, it is still too large to name.
    await write(clip, file.sha256, file.sha256, "clip", "private/clip.mov");
    expect(await log("view")).toEqual([gone, gone]);
    expect(await log("edit")).toEqual(all);
  });

  it("follows a small file that becomes large and then moves within the folder", async () => {
    const { write, log } = await shared();
    const clip = "docs/clip.mov";
    await write(clip, first, file.sha256);
    await write("docs/film.mov", file.sha256, file.sha256, "clip", clip);
    const gone = ["delete", clip, null, undefined];
    expect(await log("view")).toEqual([gone, gone]);
  });

  it("keeps a shared file when an outdated large edit loses to it", async () => {
    const { write, log } = await shared();
    const clip = "docs/clip.mov";
    await write(clip, first, last);
    // Another computer of the owner still had the first one.
    await write(clip, first, file.sha256);
    expect(await log("edit")).toEqual([
      ["write", clip, null, first],
      ["write", clip, first, last],
    ]);
    expect(await log("view")).toEqual([["write", clip, null, last]]);

    // What happens to the file later doesn't make that edit count.
    await write("docs/note.mov", last, note, "clip", clip);
    expect(await log("edit")).toEqual([
      ["write", clip, null, first],
      ["write", clip, first, last],
      ["rename", "docs/note.mov", last, note],
    ]);
  });

  it("serves no outdated small edit in place of a large file", async () => {
    const { write, remove, log } = await shared();
    const clip = "docs/clip.mov";
    await write(clip, first, file.sha256);
    // Another computer of the owner still had the first one.
    await write(clip, first, last);
    await write("docs/note.mov", first, last, "clip", clip);
    await remove(clip, first, "clip");
    // One that never had the large file adds its own there.
    await write(clip, null, last, "other");
    const wrote = ["write", clip, null, first];
    const gone = ["delete", clip, null, undefined];
    const taken = ["delete", clip, first, undefined];
    expect(await log("edit")).toEqual([wrote, taken]);
    expect(await log("view")).toEqual([gone]);

    await write(clip, file.sha256, last);
    const next = ["write", clip, null, last];
    expect(await log("edit")).toEqual([wrote, taken, next]);
    expect(await log("view")).toEqual([gone, next]);

    // Another computer still had the large one.
    await write(clip, file.sha256, note);
    await write("docs/note.mov", file.sha256, note, "clip", clip);
    expect(await log("edit")).toEqual([wrote, taken, next]);
    expect(await log("view")).toEqual([gone, next]);

    // A large one that becomes small as it moves is new where it lands.
    await write(clip, last, file.sha256);
    await write("docs/note.mov", file.sha256, first, "clip", clip);
    const moved = ["write", "docs/note.mov", null, first];
    expect(await log("edit")).toEqual([
      wrote,
      taken,
      next,
      ["delete", clip, last, undefined],
      moved,
    ]);
    expect(await log("view")).toEqual([gone, gone, moved]);
  });

  it("shows the answer to a question as a change to the file people had", async () => {
    const clip = "docs/clip.mov";
    for (const [path, chosen] of [
      [clip, note],
      ["docs/note.mov", note],
      [clip, file.sha256],
      ["docs/note.mov", file.sha256],
      ["docs/note.mov", null],
    ] as const) {
      const { write, remove, log } = await shared();
      await write(clip, first, file.sha256);
      await write(clip, file.sha256, first);
      // Two computers change that file. The second change is outdated, but the
      // answer starts from it.
      await write(clip, first, last);
      await write(path, first, chosen ?? note, "clip", clip);
      const answer = { beforeLatestMomentId: "moment-4", answersMomentId: "moment-3" };
      if (chosen) await write(path, chosen, chosen, "clip", path, answer);
      else await remove(path, note, "clip", answer);
      const isShared = chosen === note;
      expect((await log("edit")).at(-1)).toEqual([
        !isShared ? "delete" : path === clip ? "write" : "rename",
        isShared ? path : clip,
        last,
        isShared ? note : chosen ? undefined : last,
      ]);
      expect((await log("view")).at(-1)).toEqual([
        !isShared ? "delete" : path === clip ? "write" : "rename",
        isShared ? path : clip,
        null,
        isShared ? note : undefined,
      ]);
      // The next change goes on from the answer.
      if (chosen) await write(path, chosen, first);
      await log("edit");
      await closeTestStorages();
    }
  });

  it.each([
    ["docs/cut.mov", "docs/end.mov"],
    ["private/cut.mov", "docs/end.mov"],
    ["docs/cut.mov", "private/end.mov"],
    [null, "docs/end.mov"],
  ])("keeps one name for a file renamed to %s and to %s at once", async (one, two) => {
    const clip = "docs/clip.mov";
    for (const kept of ["one", "two"] as const)
      for (const startsFrom of ["one", "two"] as const) {
        if (!one && startsFrom === "one") continue;
        const { write, remove, log, linked, storage } = await shared();
        await write(clip, first, file.sha256);
        await write(clip, file.sha256, first);
        if (one) await write(one, first, last, "clip", clip);
        else await remove(clip, first, "clip");
        await write(two, first, note, "clip", clip, { beforeLatestMomentId: "moment-2" });
        await log("edit");
        await log("view");
        const [from, content] = startsFrom === "one" ? [one!, last] : [two, note];
        const answer =
          startsFrom === "one"
            ? { beforeLatestMomentId: "moment-3", answersMomentId: "moment-4" }
            : { beforeLatestMomentId: "moment-4", answersMomentId: "moment-3" };
        if (kept === "two") await write(two, content, note, "clip", from, answer);
        else if (one) await write(one, content, last, "clip", from, answer);
        else await remove(two, content, "clip", answer);
        const chosen = kept === "two" ? [two, note] : one && [one, last];
        const { db } = storage as unknown as { db: SqliteDb };
        expect(
          db
            .prepare("SELECT path, blob_sha256 FROM sync_relay_current_files")
            .all()
            .map((row) => [row.path, row.blob_sha256]),
        ).toEqual(chosen ? [chosen] : []);
        await log("edit");
        await log("view");
        // An open Edit page replays the log with its own code.
        const { ops } = await json(await (await linked("edit"))("/log?since=0&limit=100"));
        const files = filesFromLog(ops as RelayOp[]);
        expect(files.map((file) => [file.path, file.blobSha256])).toEqual(smallFiles(storage));
        await closeTestStorages();
      }
  });

  it.each([true, false])("shows no file kept only for merging (setting %s)", async (largeFiles) => {
    const { h, now } = await home({ largeFiles });
    for (const text of ["last", "note"]) await putBlob(h, OWNER, HOME, text);
    const row = (path: string, text: string) => ({
      path,
      objectId: path,
      blobSha256: sha256Hex(text),
      contentKind: "binary",
      updatedAtMs: 1,
      latestMomentId: path,
      metadata: {},
    });
    const forkSnapshots = [
      row("docs/clip.mov", "last"),
      { ...row("docs/old.mov", "note"), forkBaseOnly: true },
    ];
    const version = { versionId: "copy", name: "Copy", kind: "named", createdAtMs: 1 };
    const op = { ...logOp("version.create", { ...version, forkSnapshots }), originSeq: 0 };
    expect((await now.append([op], "origin-b")).status).toBe(200);
    for (const access of ["view", "edit"]) {
      const share = await createShare(h, OWNER, HOME, {
        recipientUserId: `copy-${access}`,
        paths: ["docs"],
        access,
        versionId: "copy",
      });
      const get = (path: string) => h(request(`copy-${access}`, `/sync/shares/${share}${path}`));
      const { ops } = (await json(await get("/log?since=0"))) as { ops: RelayOp[] };
      expect(JSON.stringify(ops)).not.toContain("old.mov");
      expect(JSON.stringify(ops)).toContain("clip.mov");
      expect((await get(`/blobs/${last}`)).status).toBe(200);
      expect((await get(`/blobs/${note}`)).status).toBe(404);
    }
  });

  // The first computer can send it only for merging, as its version has moved on.
  it.each([false, true])(
    "shows a file that a version began with once, though two computers send it (%s)",
    async (forkBaseOnly) => {
      const { h, now, storage, write } = await shared();
      await write("docs/clip.mov", first, file.sha256);
      const row = {
        path: "docs/clip.mov",
        objectId: "clip",
        blobSha256: first,
        contentKind: "binary",
        updatedAtMs: 1,
        latestMomentId: "moment-0",
        metadata: {},
      };
      const other = {
        ...row,
        path: "docs/other.mov",
        objectId: "other",
        blobSha256: note,
        latestMomentId: "other-0",
      };
      const begin = (forkSnapshots: unknown[]) => {
        const version = { versionId: "copy", name: "Copy", kind: "named", createdAtMs: 1 };
        return { ...logOp("version.create", { ...version, forkSnapshots }), originSeq: 0 };
      };
      const renamed = names(last, {
        versionId: "copy",
        objectId: "clip",
        momentId: "copy-1",
        operation: "rename",
        path: "docs/cut.mov",
        payloadBeforePath: "docs/clip.mov",
        payloadBeforeBlobSha256: first,
        payloadBeforeContentKind: "binary",
        payloadAfterPath: "docs/cut.mov",
        beforePresent: "present",
        beforeObjectId: "clip",
        beforePath: "docs/clip.mov",
        beforeLatestMomentId: "moment-0",
      });
      for (const [origin, ops] of [
        ["origin-b", [begin([{ ...row, forkBaseOnly }]), { ...renamed, originSeq: 1 }]],
        ["origin-c", [begin([row, other])]],
      ] as const) {
        const response = await now.append([...ops], origin);
        expect(response.status, await response.clone().text()).toBe(200);
      }
      const share = await createShare(h, OWNER, HOME, {
        recipientUserId: "copy-edit",
        paths: ["docs"],
        access: "edit",
        versionId: "copy",
      });
      const log = await h(request("copy-edit", `/sync/shares/${share}/log?since=0`));
      const { ops } = (await json(log)) as { ops: RelayOp[] };
      const files = ["docs/cut.mov", "docs/other.mov"];
      expect(filesFromLog(ops).map(({ path }) => path)).toEqual(files);
      const { db } = storage as unknown as { db: SqliteDb };
      expect(
        db
          .prepare(
            "SELECT path FROM sync_relay_current_files WHERE version_id='copy' ORDER BY path",
          )
          .all()
          .map((row) => row.path),
      ).toEqual(files);
    },
  );

  it.each([
    ["same", "is large", "video", file.sha256],
    ["later", "is large", "video", file.sha256],
    ["same", "is large, without its id", undefined, file.sha256],
    ["later", "is large, without its id", undefined, file.sha256],
    ["same", "was large", "video", sha256Hex("cut")],
    ["later", "was large", "video", sha256Hex("cut")],
    ["same", "was never large", "clip", sha256Hex("cut")],
    ["later", "was never large", "clip", sha256Hex("cut")],
  ])(
    "shares no second file that a version names where it has one (%s operation, the first %s)",
    async (sent, _, objectId, content) => {
      const { h, now } = await synced();
      const get = await versionWithTwoFilesAtOneName(h, now, sent, objectId, content);
      const isLarge = content === file.sha256;
      for (const access of ["view", "edit"] as const) {
        const { ops } = await json(await get(access, "/log?since=0"));
        const shown = filesFromLog(ops as RelayOp[]).map(({ blobSha256 }) => blobSha256);
        expect(shown).toEqual(isLarge ? [] : [content]);
        expect(JSON.stringify(ops)).not.toContain(note);
        // Edit includes the history, so what the version names can be read there.
        const inHistory = access === "edit" ? 200 : 404;
        expect((await get(access, `/blobs/${note}`)).status).toBe(inHistory);
        expect((await get(access, `/blobs/${content}`)).status).toBe(isLarge ? 404 : 200);
      }
    },
  );

  it("lets readers download each file that a version names again after it was written", async () => {
    const { h, now } = await synced();
    for (const small of ["note", "last"]) await putBlob(h, OWNER, HOME, small);
    const path = "docs/note.png";
    const change = names(note, { versionId: "copy", objectId: "note", momentId: "note-1" });
    const wrote = { ...change.payload, path, payloadAfterPath: path, recordedAtMs: undefined };
    const row = {
      path,
      objectId: "note",
      blobSha256: note,
      contentKind: "binary",
      updatedAtMs: 1,
      latestMomentId: "note-1",
      metadata: {},
    };
    const version = { versionId: "copy", name: "Copy", kind: "named", createdAtMs: 1 };
    const sent = [
      { ...change, payload: wrote },
      { ...logOp("version.create", { ...version, forkSnapshots: [row] }), originSeq: 1 },
    ];
    const send = async (op: unknown) => {
      const response = await now.append([op], "origin-b");
      expect(response.status, await response.clone().text()).toBe(200);
    };
    for (const op of sent) await send(op);
    const shares = new Map<string, string>();
    for (const access of ["view", "edit"]) {
      const recipient = { recipientUserId: access, versionId: "copy", paths: ["docs"], access };
      shares.set(access, await createShare(h, OWNER, HOME, recipient));
    }
    const read = async (access: "view" | "edit") => {
      const share = `/sync/shares/${shares.get(access)}`;
      const { ops } = await json(await h(request(access, `${share}/log?since=0`)));
      const wrote = (ops as { payload: { payloadAfterBlobSha256?: string } }[]).flatMap(
        ({ payload }) => payload.payloadAfterBlobSha256 ?? [],
      );
      for (const sha256 of wrote)
        expect((await h(request(access, `${share}/blobs/${sha256}`))).status).toBe(200);
      return wrote;
    };
    expect(await read("view")).toEqual([note]);
    expect(await read("edit")).toEqual([note]);
    const next = { payloadBeforePath: path, payloadBeforeBlobSha256: note, beforePath: path };
    const after = { momentId: "note-2", payloadAfterBlobSha256: last, recordedAtMs: 2 };
    await send({ ...change, originSeq: 2, payload: { ...wrote, ...next, ...after } });
    expect(await read("view")).toEqual([last]);
    // Edit shows the earlier version too.
    expect(await read("edit")).toEqual([note, last]);
  });

  it("leaves nothing out of a version in a home without large files", async () => {
    const { h, now } = await home();
    const content = sha256Hex("cut");
    const get = await versionWithTwoFilesAtOneName(h, now, "later", "clip", content);
    const { ops } = await json(await get("edit", "/log?since=0"));
    expect(JSON.stringify(ops)).toContain(note);
  });

  it("goes on sharing a version's small file after the file became large elsewhere", async () => {
    const { h, storage, write } = await shared();
    const small = first;
    const inCopy = { versionId: "copy" };
    const row = {
      path: "docs/clip.mov",
      objectId: "clip",
      blobSha256: small,
      contentKind: "binary",
      updatedAtMs: 1,
      latestMomentId: "moment-0",
      metadata: {},
    };
    // A rename to a name in use has no effect, and the version is sent after it.
    await write("docs/cut.mov", null, note, "other", undefined, inCopy);
    await write("docs/cut.mov", small, small, "clip", "docs/clip.mov", inCopy);
    const version = { versionId: "copy", name: "Copy", kind: "named", createdAtMs: 1 };
    const begin = logOp("version.create", { ...version, forkSnapshots: [row] });
    const response = await engine(h).append([{ ...begin, originSeq: 0 }], "origin-b");
    expect(response.status, await response.clone().text()).toBe(200);
    const read = async (access: "view" | "edit", share: string) => {
      const reader = `copy-${access}`;
      const log = await h(request(reader, `/sync/shares/${share}/log?since=0`));
      const blob = await h(request(reader, `/sync/shares/${share}/blobs/${small}`));
      return [JSON.stringify((await json(log)).ops).includes("docs/clip.mov"), blob.status];
    };
    const shares = await Promise.all(
      (["view", "edit"] as const).map(async (access) => {
        const recipient = { recipientUserId: `copy-${access}`, versionId: "copy" };
        const id = await createShare(h, OWNER, HOME, { ...recipient, paths: ["docs"], access });
        return [access, id] as const;
      }),
    );
    for (const share of shares) expect(await read(...share)).toEqual([true, 200]);
    await write("docs/clip.mov", small, file.sha256);
    expect(storage.largeFiles.wasLarge(HOME, "clip")).toBe(true);
    for (const share of shares) expect(await read(...share)).toEqual([true, 200]);
  });

  it("keeps the earlier content of an answer that started outside the folder", async () => {
    const { write, linked, h, shares } = await shared();
    const [clip, cut] = ["docs/clip.mov", "docs/cut.mov"];
    await write(clip, first, file.sha256);
    await write(clip, file.sha256, first);
    await write(cut, first, last, "clip", clip);
    await write("private/end.mov", first, note, "clip", clip);
    const answer = { beforeLatestMomentId: "moment-4", answersMomentId: "moment-3" };
    await write(cut, note, note, "clip", "private/end.mov", answer);
    await write(cut, note, first);
    const earlier = `/sync/shares/${shares.edit}/blobs/${note}`;
    expect((await h(request("edit", earlier))).status).toBe(200);
    const link = await linked("edit");
    expect((await link(`/blobs/${note}`)).status).toBe(200);
    expect((await link(`/blobs/${first}`)).status).toBe(200);
  });

  it("shows an answer although another file has the name it starts from", async () => {
    const { write, log } = await shared();
    const clip = "docs/clip.mov";
    await write(clip, first, last);
    await write("docs/note.mov", first, file.sha256, "clip", clip);
    await write("docs/note.mov", null, note, "other");
    const answer = { beforeLatestMomentId: "moment-2", answersMomentId: "moment-1" };
    await write(clip, file.sha256, file.sha256, "clip", "docs/note.mov", answer);
    expect((await log("edit")).at(-1)).toEqual(["delete", clip, last, undefined]);
  });

  it("has the comments of a large file where the server has the file", async () => {
    const { storage, write, remove } = await shared();
    const [clip, a, b] = ["docs/clip.mov", "docs/a.mov", "docs/b.mov"];
    const { sha256 } = file;
    const place = () => storage.objectCurrentPath(HOME, "clip");
    await write(clip, first, sha256);
    await write(a, sha256, sha256, "clip", clip);
    expect(place()).toBe(a);
    // The other computer's name for it is outdated until someone chooses it.
    await write(b, sha256, sha256, "clip", clip);
    expect(place()).toBe(a);
    const answer = { beforeLatestMomentId: "moment-3", answersMomentId: "moment-2" };
    await write(b, sha256, sha256, "clip", b, answer);
    expect(place()).toBe(b);
    await remove(clip, sha256, "clip", { beforeLatestMomentId: "moment-4" });
    expect(place()).toBeNull();
  });

  // No dohc app sends a change without its time.
  it("leaves a large file where it is when a change would move it to a name dohc doesn't keep", async () => {
    const untimed = { recordedAtMs: undefined };
    const clip = "docs/clip.mov";
    for (const moved of [{}, untimed]) {
      const large = await shared();
      await large.write(clip, first, file.sha256);
      await large.write(".env", file.sha256, file.sha256, "clip", clip, moved);
      expect(large.storage.objectCurrentPath(HOME, "clip")).toBe(clip);

      // It is small here and large in another version, and no index knows this change.
      const small = await shared();
      await small.write(clip, first, last, "clip", clip, untimed);
      await small.write(clip, null, file.sha256, "clip", clip, { versionId: "copy" });
      expect(small.storage.objectCurrentPath(HOME, "clip")).toBe(clip);
      await small.write(".env", last, last, "clip", clip, moved);
      expect(small.storage.objectCurrentPath(HOME, "clip")).toBe(clip);
    }
  });

  it("records which edits the server refused, and never one it took", async () => {
    const { storage, write, log } = await shared();
    const clip = "docs/clip.mov";
    const { db } = storage as unknown as { db: SqliteDb };
    const refused = () =>
      db
        .prepare(
          `SELECT l.origin_seq FROM sync_relay_refused_changes JOIN sync_relay_log l USING (relay_seq)`,
        )
        .all()
        .map((row) => row.origin_seq);
    await write(clip, first, last);
    await write(clip, first, note);
    expect(refused()).toEqual([2]);
    // Once large, small again, and then moved to a name dohc doesn't keep.
    await write(clip, last, file.sha256);
    await write(clip, file.sha256, first);
    await write(".env", first, first, "clip", clip);
    expect(refused()).toEqual([2, 5]);
    for (const reader of ["view", "edit"] as const) await log(reader);
  });

  it("tells a phone to list the files again when a file starts or stops being large", async () => {
    const { storage, write } = await shared();
    const clip = "docs/clip.mov";
    await write(clip, first, last);
    await write(clip, last, file.sha256);
    await write(clip, file.sha256, first);
    await write(clip, first, last);
    // Another computer renamed it. The second answer starts from content that
    // this one no longer has.
    await write("docs/cut.mov", first, last, "clip", clip);
    await write(clip, last, first, "clip", clip, {
      beforeLatestMomentId: "moment-4",
      answersMomentId: "moment-5",
    });
    await write(clip, last, last, "clip", clip, {
      beforeLatestMomentId: "moment-4",
      answersMomentId: "moment-6",
    });
    const input = { workspaceId: HOME, after: 0, through: 1_000, limit: 1_000 };
    expect(storage.accountFeedLogRows(input).map((row) => row.moment?.contentOnly)).toEqual([
      false,
      true,
      false,
      false,
      true,
      false,
      true,
      false,
    ]);
  });

  it("tells a phone that a large file is too large, not that it is missing", async () => {
    const { storage } = await synced();
    const h = handler(storage, {
      resolvePhoneCapableAccountSession: async () => ({
        userId: OWNER,
        sessionId: "phone",
        expiresAtMs: Number.MAX_SAFE_INTEGER,
        clientKind: "phone",
      }),
    });
    const open = (path: string) =>
      h(request(OWNER, `/sync/${HOME}/ops/fileBytes?path=${encodeURIComponent(path)}`));
    await refused(await open("video.mov"), 413, "payload_too_large");
    await refused(await open("other.mov"), 404, "not_found");
  });

  it("serves nobody else a large file that is also here whole", async () => {
    const { h, now, write, shares, linked } = await shared();
    const clip = "docs/clip.mov";
    await write(clip, first, file.sha256);
    const root = `/sync/shares/${shares.edit}/blobs/${file.sha256}`;
    const uploaded = await h(request("edit", root, { method: "PUT", body: bytes }));
    expect(uploaded.status, await uploaded.clone().text()).toBe(200);
    for (const reader of ["view", "edit"] as const) {
      const path = `/sync/shares/${shares[reader]}/blobs/${file.sha256}`;
      expect((await h(request(reader, path))).status).toBe(404);
    }
    const link = await linked("view");
    expect((await link(`/blobs/${file.sha256}`)).status).toBe(404);
    expect((await now.call(`/blobs/${file.sha256}`)).status).toBe(200);
  });

  /** Sends changes through the Edit share, and accepts them as the owner. */
  async function proposing() {
    const f = await shared();
    const { h, shares } = f;
    const root = `/sync/shares/${shares.edit}`;
    await h(request("edit", `${root}/blobs/${last}`, { method: "PUT", body: "last" }));
    let sent = 0;
    const propose = (op: Record<string, unknown>) => {
      const change = {
        basedOnPath: null,
        basedOnBlobSha256: null,
        operation: "write",
        afterPath: null,
        afterBlobSha256: null,
        afterContentKind: null,
        afterByteLength: null,
        recordedAtMs: 1,
        ...op,
      };
      const body = jsonBody({ submitId: `submit-${sent++}`, ops: [change] });
      return h(request("edit", `${root}/proposals`, body));
    };
    const content = { afterBlobSha256: last, afterContentKind: "binary", afterByteLength: 4 };
    const accept = async (proposal: Response) => {
      expect(proposal.status, await proposal.clone().text()).toBe(200);
      const { proposalId } = await json(proposal);
      return h(
        request(OWNER, `/sync/${HOME}/proposals/${String(proposalId)}/accept`, { method: "POST" }),
      );
    };
    return { ...f, propose, accept, content };
  }

  it("refuses a proposed change to a large file its sender can't see, or to its name", async () => {
    const { write, propose, accept, content } = await proposing();
    await write("docs/note.md", null, note, "note");
    const create = { afterPath: "docs/Clip.MOV", ...content };
    // Sent while the name was free, and accepted once a large file had it.
    const early = await propose({ ...create, afterPath: "docs/film.mov" });
    await write("docs/film.mov", null, file.sha256, "film");
    const taken = await accept(early);
    expect(taken.status).toBe(409);
    expect((await json(taken)).error).toContain("docs/film.mov is already taken");
    const inside = await propose({ ...create, afterPath: "docs/reel/film.mov/notes.md" });
    await write("docs/reel", null, file.sha256, "reel");
    expect((await accept(inside)).status).toBe(409);

    const clip = { basedOnPath: "docs/clip.mov", basedOnBlobSha256: first };
    const edit = { ...clip, afterPath: "docs/clip.mov", ...content };
    expect((await accept(await propose(edit))).status).toBe(200);
    await write("docs/clip.mov", last, file.sha256);
    for (const [op, status] of [
      [create, 409],
      [{ ...create, afterPath: "docs/Clip.mov/notes.md" }, 409],
      [{ ...create, afterPath: "docs/clip.mov.md" }, 200],
      [
        {
          basedOnPath: "docs/note.md",
          basedOnBlobSha256: note,
          afterPath: "docs/clip.mov",
          ...content,
        },
        409,
      ],
      [edit, 400],
      [{ ...clip, operation: "delete" }, 400],
      [{ ...clip, basedOnBlobSha256: file.sha256, operation: "delete" }, 400],
    ] as const) {
      const response = await propose(op);
      expect(response.status, await response.clone().text()).toBe(status);
      expect(await response.text()).not.toContain(file.sha256);
    }
  });

  it.each(["docs/clip.mov/film.mov", "docs/Clip.MOV"])(
    "refuses to accept a change to a file whose name a large one took: %s",
    async (large) => {
      const { write, remove, propose, accept, content } = await proposing();
      const clip = "docs/clip.mov";
      const edit = { basedOnPath: clip, basedOnBlobSha256: first, afterPath: clip, ...content };
      const early = await propose(edit);
      await remove(clip, first, "clip");
      await write(large, null, file.sha256, "film");
      const taken = await accept(early);
      expect(taken.status).toBe(409);
      expect((await json(taken)).error).toContain(`${clip} is already taken`);
    },
  );

  it("accepts a change to a file that became large, for the owner to resolve", async () => {
    const { write, propose, accept, content } = await proposing();
    const clip = "docs/clip.mov";
    const edit = { basedOnPath: clip, basedOnBlobSha256: first, afterPath: clip, ...content };
    const early = await propose(edit);
    await write(clip, first, file.sha256);
    expect((await accept(early)).status).toBe(200);
  });

  it("refuses a proposed file where the folder of a large one is", async () => {
    const { write, propose, content } = await proposing();
    await write("docs/reel/film.mov", null, file.sha256, "film");
    expect((await propose({ ...content, afterPath: "docs/Reel" })).status).toBe(409);
    expect((await propose({ ...content, afterPath: "docs/reel.md" })).status).toBe(200);
  });

  it("takes a change to the file it shares now, whatever an outdated edit said", async () => {
    const { write, propose, accept, content } = await proposing();
    const path = "docs/clip.mov";
    const change = (sha256: string) => ({
      basedOnPath: path,
      basedOnBlobSha256: sha256,
      afterPath: path,
      ...content,
    });
    await write(path, first, note);
    await write(path, first, file.sha256);
    expect((await propose(change(file.sha256))).status).toBe(400);
    expect((await accept(await propose(change(note)))).status).toBe(200);

    await write(path, last, file.sha256);
    await write(path, last, note);
    expect((await propose(change(note))).status).toBe(400);
  });

  function ownerBrowser(storage: Awaited<ReturnType<typeof home>>["storage"]) {
    const browser = handler(storage, {
      relayExchangeKey: RELAY_EXCHANGE_KEY,
      resolveActor: async (_incoming, workspaceId) => ({ userId: OWNER, workspaceId }),
    });
    const headers = {
      authorization: `DohcOwner ${HOME}`,
      cookie: "session=owner",
      origin: SHARE_WEB_ORIGIN,
      "x-dohc-relay-exchange-key": RELAY_EXCHANGE_KEY,
    };
    return (path: string) => browser(request(null, `/sync/link${path}`, { headers }));
  }

  it("dates a new large file for its owner alone", async () => {
    const { storage, write, linked } = await shared();
    const link = await linked("view");
    const owner = ownerBrowser(storage);
    await write("docs/new.mov", null, file.sha256, "new");
    for (const path of ["/current", "/share"]) {
      expect(await json(await link(path))).toMatchObject({ lastSettledAtMs: 1000 });
      expect(await json(await owner(path))).toMatchObject({ lastSettledAtMs: 1001 });
    }
  });

  it.each([true, false])(
    "keeps a draft link's date when a hidden copy arrives late (merge only %s)",
    async (forkBaseOnly) => {
      const { h, now, write, linked } = await shared();
      const versionId = "copy";
      await write("docs/note.md", null, note, "note", undefined, { versionId });
      const share = await createShare(h, OWNER, HOME, {
        recipientUserId: "reader",
        paths: ["docs"],
        access: "view",
        versionId,
      });
      const link = await linked("view", h, share);
      expect(await json(await link("/share"))).toMatchObject({ lastSettledAtMs: 1001 });
      const version = { versionId, name: "Copy", kind: "named", createdAtMs: 1 };
      const forkSnapshots = [
        {
          path: "docs/old.mov",
          objectId: "old",
          blobSha256: file.sha256,
          contentKind: "binary",
          updatedAtMs: 1,
          latestMomentId: "old-1",
          metadata: {},
          forkBaseOnly,
        },
      ];
      const op = {
        ...logOp("version.create", { ...version, forkSnapshots }),
        originSeq: 0,
        recordedAtMs: 1,
      };
      const response = await now.append([op], "origin-b");
      expect(response.status, await response.clone().text()).toBe(200);
      expect(await json(await link("/current"))).toMatchObject({ lastSettledAtMs: 1001 });
    },
  );

  it("counts no large file toward how many files a link lists", async () => {
    const { storage, write, linked } = await shared();
    for (let i = 0; i < 10; i++) await write(`docs/a${i}.mov`, null, file.sha256, `a${i}`);
    const link = await linked("view", handler(storage, { linkCurrentFileLimit: 1 }));
    const list = await link("/current");
    expect(list.status, await list.clone().text()).toBe(200);
    const current = await json(list);
    expect(current.files).toHaveLength(1);
    // Only the original small clip is visible. Replacing it changes the list.
    expect(current.lastSettledAtMs).toBe(1000);
    await write("docs/clip.mov", first, file.sha256);
    expect(await json(await link("/share"))).toMatchObject({ lastSettledAtMs: 1011 });
  });

  it("leaves a large file out of a shared version, and of a link's list and feed", async () => {
    const { h, now, write, ...f } = await shared();
    await write("docs/note.md", null, note, "note");
    const viaLink = await f.linked("view");
    const linked = async (path: string) => {
      const response = await viaLink(path);
      expect(response.status, await response.clone().text()).toBe(200);
      return json(response);
    };
    const listed = async () =>
      ((await linked("/current")).files as { path: string }[]).map((entry) => entry.path).sort();
    const before = await listed();
    expect(before).toHaveLength(2);
    const feed = await linked("/log?current=true&since=0&limit=500");

    await write("docs/clip.mov", first, file.sha256);
    expect(await listed()).toEqual(before.filter((path) => path.endsWith("note.md")));
    const changed = await linked(`/log?current=true&since=${String(feed.nextCursor)}&limit=500`);
    expect(changed.ops).toMatchObject([{ opKind: "file.current", payload: { file: null } }]);

    // The owner, reading their own workspace in a browser, still sees it.
    const read = ownerBrowser(f.storage);
    for (const path of ["/current", "/log?current=true&since=0&limit=500"]) {
      const own = await read(path);
      expect(own.status, await own.clone().text()).toBe(200);
      expect(await own.text()).toContain(file.sha256);
    }

    const snapshot = (path: string, blobSha256: string) => ({
      path,
      objectId: path,
      blobSha256,
      contentKind: "binary",
      updatedAtMs: 1,
      latestMomentId: path,
      metadata: {},
    });
    const forked = await now.append(
      [
        {
          ...logOp("version.create", {
            versionId: "copy",
            name: "Copy",
            kind: "named",
            createdAtMs: 1,
            forkSnapshots: [snapshot("docs/clip.mov", file.sha256), snapshot("docs/note.md", note)],
          }),
          originSeq: 0,
        },
      ],
      "origin-b",
    );
    expect(forked.status, await forked.clone().text()).toBe(200);
    const copy = await createShare(h, OWNER, HOME, {
      recipientUserId: "copy",
      paths: ["docs"],
      access: "edit",
      versionId: "copy",
    });
    const log = await json(await h(request("copy", `/sync/shares/${copy}/log?since=0`)));
    expect((log.ops as { payload: Record<string, unknown> }[])[0]!.payload.forkSnapshots).toEqual([
      expect.objectContaining({ path: "docs/note.md" }),
    ]);
  });

  it("refuses a proposed file its owner couldn't accept, with the limit and its size", async () => {
    const { h, shares } = await shared();
    const propose = async (body: Uint8Array) => {
      const sha256 = sha256Hex(body);
      const root = `/sync/shares/${shares.edit}`;
      const uploaded = await h(
        request("edit", `${root}/blobs/${sha256}`, { method: "PUT", body: Buffer.from(body) }),
      );
      expect(uploaded.status, await uploaded.clone().text()).toBe(200);
      const op = {
        basedOnPath: null,
        basedOnBlobSha256: null,
        operation: "write",
        afterPath: "docs/photo.png",
        afterBlobSha256: sha256,
        afterContentKind: "binary",
        afterByteLength: body.length,
        recordedAtMs: 1,
      };
      return h(request("edit", `${root}/proposals`, jsonBody({ submitId: sha256, ops: [op] })));
    };
    const large = await propose(bytes);
    expect(large.status).toBe(413);
    expect((await json(large)).error).toBe(
      `A file you propose can be up to 10 MiB (10485760 bytes). docs/photo.png is ${bytes.length} bytes.`,
    );
    const allowed = await propose(bytes.subarray(0, 10 * MiB));
    expect(allowed.status, await allowed.clone().text()).toBe(200);
  });
});

it("names the first content it can't take, in the order the operations do", async () => {
  const { h, now } = await home();
  const whole = await putBlob(h, OWNER, HOME, bytes);
  const missing = "a".repeat(64);
  for (const order of [
    [missing, whole],
    [whole, missing],
  ] as const) {
    const ops = order.map((sha256, originSeq) => ({ ...names(sha256), originSeq }));
    expect(await (await now.append(ops)).text()).toContain(order[0]);
  }
});

it("changes nothing on a server that never turned large files on", async () => {
  const { h, now, old } = await home({ largeFiles: false });
  await refused(await now.store(), 404, "not_found");
  for (const [path, method] of [
    ["/files", "GET"],
    ["/files", "POST"],
    [`/files/${file.sha256}`, "DELETE"],
  ] as const)
    await refused(await now.call(path, { method }), 404, "not_found");
  const missing = ["a", "b"].map((digit) => digit.repeat(64));
  const [text, binary] = missing.map((sha256, originSeq) => ({
    ...names(sha256, { payloadAfterContentKind: originSeq ? "binary" : "text" }),
    originSeq,
  }));
  // The answer names the first one, in the order the operations do.
  expect(await (await old.append([text, binary])).text()).toContain(missing[0]);
  const sha = await putBlob(h, OWNER, HOME, "small");
  expect(await (await now.call(`/blobs/${sha}`)).text()).toBe("small");
  await appendLog(h, OWNER, HOME, [moment("small.md", "small", { originSeq: 0 })]);
  for (const reader of [now, old]) {
    const log = await reader.call("/log?since=0");
    expect(log.status).toBe(200);
    expect(log.headers.has(FILE_PARTS_HEADER)).toBe(false);
  }
});
