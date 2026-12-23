import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StorageContext } from "./storage/context";
import {
  claimWorkspace,
  closeTestStorages,
  fileWalks,
  inspect,
  jsonBody,
  request,
  storagePath,
  testHandler,
  testStorage,
} from "./testing";

afterEach(closeTestStorages);

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const FIRST = "# Late\n\nTyped before.\n";
const SECOND = "# Late\n\nTyped before.\n\nTyped after.\n";
const OBJECT = `ydoc-recovery-object-${"a".repeat(64)}`;
const RECOVERED = "Late (recovered).md";
const NUMBERED = "Late (recovered 2).md";
const OCCUPANT = "# Someone else's note\n";

type Moment = {
  momentId: string;
  path: string;
  text: string;
  before?: string;
  delete?: boolean;
  rename?: boolean;
  objectId?: string;
  beforePath?: string;
};

function op(originSeq: number, moment: Moment) {
  const before = moment.before;
  return {
    originSeq,
    opKind: "moment.append",
    recordedAtMs: 10 + originSeq,
    payload: {
      momentId: moment.momentId,
      versionId: "main",
      objectId: moment.objectId ?? OBJECT,
      objectCreatedAtMs: 10,
      path: moment.path,
      recordedAtMs: 10 + originSeq,
      operation: moment.delete ? "delete" : moment.rename ? "rename" : "write",
      payloadBeforeBlobSha256: before === undefined ? null : sha256(before),
      payloadBeforePath: before === undefined ? null : (moment.beforePath ?? RECOVERED),
      payloadAfterBlobSha256: moment.delete ? null : sha256(moment.text),
      payloadAfterPath: moment.delete ? null : moment.path,
      payloadBeforeContentKind: before === undefined ? null : "text",
      payloadBeforeByteLength: before === undefined ? null : Buffer.byteLength(before),
      payloadAfterContentKind: moment.delete ? null : "text",
      payloadAfterByteLength: moment.delete ? null : Buffer.byteLength(moment.text),
      metadata: {
        origin: "sync",
        summary: "Recovered from Late.md after this file was created on two machines.",
        correlationId: `ydoc-inactive-recovery:${"b".repeat(64)}`,
      },
      authors: null,
      beforePresent: before === undefined ? "null" : "present",
      beforeBlobSha256: before === undefined ? null : sha256(before),
    },
  };
}

const creation: Moment = {
  momentId: `ydoc-recovery-moment-${"a".repeat(64)}`,
  path: RECOVERED,
  text: FIRST,
};
const continuation: Moment = {
  momentId: `ydoc-inactive-recovery-${"c".repeat(64)}`,
  path: RECOVERED,
  text: SECOND,
  before: FIRST,
};

async function relay() {
  const storage = await testStorage(),
    handler = testHandler(storage);
  await claimWorkspace(handler, "owner", "workspace");
  for (const text of [FIRST, SECOND, OCCUPANT]) {
    storage.putBlob({
      workspaceId: "workspace",
      sha256: sha256(text),
      content: Buffer.from(text),
      createdAtMs: 1,
    });
  }
  const push = async (originId: string, ops: ReturnType<typeof op>[]) => {
    const response = await handler(
      request("owner", "/sync/workspace/log", jsonBody({ originId, ops })),
    );
    expect(response.status, await response.clone().text()).toBe(200);
    return (await response.json()) as Record<string, unknown>;
  };
  const projected = () =>
    inspect(storagePath(storage), (db) => ({
      paths: db
        .prepare(
          "SELECT path FROM sync_relay_object_paths WHERE workspace_id='workspace' AND object_id=?",
        )
        .all(OBJECT),
      moments: db
        .prepare(
          "SELECT m.moment_id FROM sync_relay_object_moments m WHERE m.workspace_id='workspace' AND m.object_id=? ORDER BY m.relay_seq",
        )
        .all(OBJECT),
      files: db
        .prepare(
          "SELECT path,blob_sha256 FROM sync_relay_current_files WHERE workspace_id='workspace' ORDER BY path",
        )
        .all(),
      origins: db
        .prepare(
          "SELECT origin_id FROM sync_relay_log WHERE workspace_id='workspace' ORDER BY relay_seq",
        )
        .all(),
    }));
  return { push, projected, storage };
}

describe("a recovery that a second replica publishes late", () => {
  it("keeps the renamed path and logs the duplicate's coordinate", async () => {
    const f = await relay();
    await f.push("owner-device", [
      op(0, creation),
      op(1, continuation),
      op(2, { momentId: "rename", path: "Renamed.md", text: SECOND, before: SECOND, rename: true }),
    ]);

    const late = await f.push("server-copy", [op(0, creation), op(1, continuation)]);
    expect(late).toMatchObject({ inserted: 2 });
    expect(late).not.toHaveProperty("refusals");

    const projected = f.projected();
    expect(projected.paths).toEqual([{ path: "Renamed.md" }]);
    expect(projected.files).toEqual([{ path: "Renamed.md", blob_sha256: sha256(SECOND) }]);
    expect(projected.moments).toEqual([
      { moment_id: creation.momentId },
      { moment_id: continuation.momentId },
      { moment_id: "rename" },
    ]);
    expect(projected.origins).toEqual([
      { origin_id: "owner-device" },
      { origin_id: "owner-device" },
      { origin_id: "owner-device" },
      { origin_id: "server-copy" },
      { origin_id: "server-copy" },
    ]);
  });

  it("never brings back a file the person deleted", async () => {
    const f = await relay();
    await f.push("owner-device", [
      op(0, creation),
      op(1, { momentId: "delete", path: RECOVERED, text: FIRST, before: FIRST, delete: true }),
    ]);
    await f.push("server-copy", [op(0, creation)]);
    expect(f.projected().paths).toEqual([{ path: null }]);
  });

  it("places the numbered copy and its continuation when the first copy's continuation found the path taken too", async () => {
    const f = await relay();
    await f.push("owner-device", [
      op(0, { momentId: "occupant", objectId: "occupant", path: RECOVERED, text: OCCUPANT }),
    ]);
    await f.push("server-copy", [op(0, creation), op(1, continuation)]);
    await f.push("owner-device", [op(1, { ...creation, path: NUMBERED })]);
    expect(f.projected().files).toEqual([
      { path: NUMBERED, blob_sha256: sha256(FIRST) },
      { path: RECOVERED, blob_sha256: sha256(OCCUPANT) },
    ]);
    await f.push("owner-device", [
      op(2, { ...continuation, path: NUMBERED, beforePath: NUMBERED }),
    ]);

    const projected = f.projected();
    expect(projected.paths).toEqual([{ path: NUMBERED }]);
    expect(projected.files).toEqual([
      { path: NUMBERED, blob_sha256: sha256(SECOND) },
      { path: RECOVERED, blob_sha256: sha256(OCCUPANT) },
    ]);
  });

  it("looks up files by path instead of reading every file in the workspace", async () => {
    const f = await relay();
    const prepared = vi.spyOn((f.storage as StorageContext).db, "prepare");
    let statements: string[];
    try {
      await f.push("owner-device", [op(0, creation)]);
      await f.push("server-copy", [op(0, creation)]);
      // Saved from content the relay doesn't hold, as after another computer's save.
      await f.push("owner-device", [op(1, { ...continuation, before: OCCUPANT })]);
      statements = prepared.mock.calls.map(([sql]) => sql);
    } finally {
      prepared.mockRestore();
    }

    expect(statements).toContainEqual(
      expect.stringMatching(/l\.recorded_at_ms[^]*sync_relay_current_files/u),
    );
    expect(statements).toContainEqual(
      expect.stringMatching(/sync_relay_object_moments m[^]*sync_relay_current_files/u),
    );
    expect(inspect(storagePath(f.storage), (db) => fileWalks(db, statements))).toEqual([]);
  });
});
