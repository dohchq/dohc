import { afterEach, describe, expect, it } from "vitest";
import { FILE_PARTS_HEADER } from "@dohc/workspace-contracts/relay-values";
import { sha256Hex } from "@dohc/workspace-core/hash";
import type { SyncRelayHandler } from "./server";
import type { OpenSyncRelayStorageOptions } from "./storage/types";
import {
  appendLog,
  claimWorkspace,
  closeTestStorages,
  createShare,
  json,
  jsonBody,
  moment,
  putBlob,
  reopenTestStorage,
  closeTestStorage,
  storagePath,
  request,
  testHandler as handler,
  testStorage,
} from "./testing";

afterEach(closeTestStorages);

const HOME = "home";
const OWNER = "owner";
const MiB = 1024 * 1024;
const parts = [Buffer.alloc(MiB, 1), Buffer.alloc(MiB, 2), Buffer.from("the end")];
const bytes = Buffer.concat(parts);
const file = {
  sha256: sha256Hex(bytes),
  byteLength: bytes.length,
  partSha256s: parts.map(sha256Hex),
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
  const h = handler(storage);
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

async function refused(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(await json(response)).toMatchObject({ code });
}

describe("sending", () => {
  it("asks only for the parts it lacks, then lets an operation name the file", async () => {
    const { h, now } = await home();
    await putBlob(h, OWNER, HOME, parts[0]!);
    expect((await json(await now.store())).missing).toEqual(file.partSha256s.slice(1));
    // The other computer sees it on its way until an operation names it.
    const uploads = async () => (await json(await now.call("/files"))).uploads;
    expect(await uploads()).toEqual([
      {
        objectId: "video",
        versionId: "main",
        sha256: file.sha256,
        byteLength: file.byteLength,
        storedBytes: MiB,
        updatedAtMs: expect.any(Number),
      },
    ]);
    await refused(await now.append([names(file.sha256)]), 422, "blob_missing");
    for (const part of parts) await putBlob(h, OWNER, HOME, part);
    expect(await now.have([file.sha256])).toEqual([file.sha256]);
    expect(await json(await now.store())).toEqual({ ok: true, missing: [] });
    expect(await now.have([file.sha256])).toEqual([]);
    expect(await uploads()).toHaveLength(1);
    expect((await now.append([names(file.sha256)])).status).toBe(200);
    expect(await uploads()).toEqual([]);
  });

  it("refuses parts that don't make the file", async () => {
    const { h, now } = await home();
    for (const part of parts) await putBlob(h, OWNER, HOME, part);
    for (const wrong of [
      { sha256: "f".repeat(64) },
      { partSha256s: file.partSha256s.slice(1) },
      { byteLength: 5 },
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
    expect((await json(await now.call("/files"))).uploads).toEqual([]);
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
    for (const [index, part] of parts.entries()) {
      const served = await now.call(`/blobs/${file.sha256}?part=${index}`);
      expect(Buffer.from(await served.arrayBuffer()).equals(part)).toBe(true);
    }
    await refused(await now.call(`/blobs/${file.sha256}?part=3`), 404, "blob_not_found");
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
    for (const call of tooOld) await refused(await call(), 400, "api_version_too_old");
    expect((await now.call("/log?since=0")).headers.get(FILE_PARTS_HEADER)).toBe("1");
    expect((await now.call("/log/origin-a/0")).status).toBe(200);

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

  it("keeps the home's large files, and the pause, after the server turns them off", async () => {
    const { storage } = await synced();
    const path = storagePath(storage);
    closeTestStorage(storage);
    const reopened = reopenTestStorage(path, { blobGraceMs: 0 });
    const h = handler(reopened);
    const now = engine(h);
    await refused(await now.store(), 404, "not_found");
    const log = await now.call("/log?since=0");
    expect(log.headers.has(FILE_PARTS_HEADER)).toBe(false);
    expect((await json(log)).ops).toHaveLength(1);
    expect((await now.call("/maintenance/gc", { method: "POST" })).status).toBe(200);
    expect((await now.call(`/blobs/${file.sha256}?part=2`)).status).toBe(200);
    await refused(await engine(h, false).call("/log?since=0"), 400, "api_version_too_old");
  });
});

describe("access", () => {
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
});

it("changes nothing on a server that never turned large files on", async () => {
  const { h, now, old } = await home({ largeFiles: false });
  await refused(await now.store(), 404, "not_found");
  expect((await json(await now.call("/files"))).uploads).toEqual([]);
  const sha = await putBlob(h, OWNER, HOME, "small");
  expect(await (await now.call(`/blobs/${sha}`)).text()).toBe("small");
  await appendLog(h, OWNER, HOME, [moment("small.md", "small", { originSeq: 0 })]);
  for (const reader of [now, old]) {
    const log = await reader.call("/log?since=0");
    expect(log.status).toBe(200);
    expect(log.headers.has(FILE_PARTS_HEADER)).toBe(false);
  }
});
