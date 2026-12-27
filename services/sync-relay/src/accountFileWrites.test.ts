import { seedCurrentFiles } from "./testing/seedCurrentFiles";
import { afterEach, describe, expect, it } from "vitest";
import {
  UnauthorizedError,
  type AccountSession,
  type ResolveAccountSession,
} from "@dohc/workspace-auth/session";
import { VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { VersionedLoopbackEngine } from "@dohc/workspace-engine-client/testing";
import {
  MAX_UPLOAD_FILE_BYTES,
  openLivePage,
  parseAccountFileWrite,
  validateAllowedFileWritePath,
} from "./accountFileWrites";
import { liveEditors } from "./liveEditors";
import { REFUSED_CHANGE_INSERT_SQL } from "./storage/currentFiles";
import { LIVE_ROOM_EDITS } from "./storage/liveRoomEdits";
import { LIVE_ROOM_PAUSES } from "./storage/liveRoomPauses";
import {
  isObjectMutationFenced,
  LiveHostingRefusal,
  SERVICE_HOST_ENROLLMENTS,
  serviceHostDocumentEnabled,
} from "./storage/serviceHostEnrollment";
import type { StorageContext } from "./storage/context";
import {
  claimWorkspace,
  closeTestStorages,
  sha256 as digest,
  storagePath,
  testHandler,
  testStorage,
} from "./testing";

afterEach(closeTestStorages);

const resolveAccountSession: ResolveAccountSession = async (req) => {
  const match = /^Bearer session:([\w-]+):([\w-]+)$/u.exec(req.headers.get("authorization") ?? "");
  if (!match) throw new UnauthorizedError();
  return {
    userId: match[1]!,
    sessionId: match[2]!,
    expiresAtMs: Number.MAX_SAFE_INTEGER,
    clientKind: "phone",
  } satisfies AccountSession;
};

const postOp = (
  workspaceId: string,
  operation: string,
  userId: string,
  body: Record<string, unknown>,
) =>
  new Request(`http://relay.test/sync/${encodeURIComponent(workspaceId)}/ops/${operation}`, {
    method: "POST",
    headers: {
      authorization: `Bearer session:${userId}:phone`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });

describe("owner file write path allowlist & argument validation", () => {
  it("validates a new canvas and reserves the layout against uploads", () => {
    const requestId = "0715ae67-adaa-4454-bcbf-a1e7112d65b2";
    const args = { title: "  Plan  ", requestId };
    expect(parseAccountFileWrite("createCanvas", args)).toMatchObject({ title: "Plan", requestId });
    const title = "a".repeat(62) + "🎨";
    expect(parseAccountFileWrite("createCanvas", { requestId, title })).toMatchObject({ title });
    for (const extra of [
      { title: ("a".repeat(63) + "🎨").slice(0, 64) },
      { title: "\udc00" },
      { title: "" },
      { title: "x".repeat(65) },
      { title: "trip\nnotes" },
      { requestId: "../trip" },
      { roomId: "known" },
      { path: "trip" },
      { cards: [] },
    ]) {
      expect(() => parseAccountFileWrite("createCanvas", { ...args, ...extra })).toThrow();
    }
    expect(() =>
      parseAccountFileWrite("uploadFile", {
        path: `canvas-${requestId}/CANVAS.dohc.json`,
        requestId,
        bytesBase64: "e30=",
      }),
    ).toThrow();
  });

  it("refuses system, collection, hidden, traversal, marker, non-page/sketch, cross-kind, and cross-folder paths", () => {
    const blocked = [
      "canvas-13b5da90-b682-45d0-853c-90c7eba02b2c/Drawing-13b5da90-b682-45d0-853c-90c7eba02b2c.excalidraw",
      "canvas-13b5da90-b682-45d0-853c-90c7eba02b2c/DRAWING-13b5da90-b682-45d0-853c-90c7eba02b2c.excalidraw",
      "collection.yaml",
      "tasks/collection.yaml",
      "dataset.json",
      "tasks/dataset.json",
      "schema.sql",
      "operations.js",
      "automations.yaml",
      ".dohc/note.md",
      ".env",
      ".hidden.md",
      "notes/.secret.md",
      ".dohc-folder",
      "notes/.dohc-access",
      "readme.txt",
      "Guide.markdown",
      "../escape.md",
      "/leading.md",
      "CON.md",
      ".md",
      ".excalidraw",
    ];
    for (const path of blocked) {
      expect(
        () => validateAllowedFileWritePath(path, { allowSketch: true, checkDestination: true }),
        path,
      ).toThrow();
    }
    expect(() =>
      parseAccountFileWrite("renameFile", {
        fromPath: "note.md",
        toPath: "note.excalidraw",
        expectedObjectId: "obj-1",
        requestId: "req-1",
      }),
    ).toThrow();
    expect(() =>
      parseAccountFileWrite("renameFile", {
        fromPath: "note.md",
        toPath: "note.md",
        expectedObjectId: "obj-1",
        requestId: "req-1",
      }),
    ).toThrow();
    for (const [fromPath, toPath] of [
      ["Notes/One.md", "Archive/One.md"],
      ["Notes/One.md", "One.md"],
      ["One.md", "Notes/One.md"],
      ["Notes/One.md", "notes/One.md"],
    ]) {
      expect(
        () =>
          parseAccountFileWrite("renameFile", {
            fromPath,
            toPath,
            expectedObjectId: "obj-1",
            requestId: "req-1",
          }),
        `${fromPath} -> ${toPath}`,
      ).toThrow();
    }
    expect(() =>
      parseAccountFileWrite("createPage", { path: "a.md", requestId: "bad:undo:id" }),
    ).toThrow();
  });
});

describe("idle service-host enrollment retirement, rebind, and delete cleanup", () => {
  async function enrolledStorage() {
    const storage = (await testStorage()) as StorageContext;
    const h = testHandler(storage);
    await claimWorkspace(h, "ana", "trip");
    storage.claimWorkspaceIdentity({
      workspaceId: "trip",
      replicationEpoch: "epoch",
      streamIdentity: "stream",
    });
    storage.db
      .prepare(
        `INSERT INTO sync_relay_object_moments(workspace_id,object_id,relay_seq,moment_id,version_id,path,blob_sha256,content_kind,byte_length,recorded_at_ms)
         VALUES ('trip','obj-1',1,'m-1','main','notes/old.md',?,'text',5,1)`,
      )
      .run("a".repeat(64));
    storage.db
      .prepare(
        `INSERT INTO ${SERVICE_HOST_ENROLLMENTS}(workspace_id,object_id,path,owner_user_id,share_id,replication_epoch,stream_identity,enabled,
          created_at_ms,updated_at_ms,demand_at_ms,owner_demand,accounted_bytes,generation,state,since_ms,changed_by)
         VALUES ('trip','obj-1','notes/old.md','ana',NULL,'epoch','stream',1,1,1,1,1,64,1,'live',1,'server')`,
      )
      .run();
    seedCurrentFiles(storagePath(storage));
    return storage;
  }

  it("refuses retirement when an editor is connected or room edits/pauses exist", async () => {
    const storage = await enrolledStorage();
    const release = liveEditors(storage).acquire({ workspaceId: "trip", objectId: "obj-1" });
    expect(
      storage.retireIdleServiceHostEnrollment({
        workspaceId: "trip",
        objectId: "obj-1",
        ownerUserId: "ana",
        drainNow: true,
        nowMs: 10,
        guard() {},
      }),
    ).toEqual({ status: "active" });
    release();

    storage.db
      .prepare(
        `INSERT INTO ${LIVE_ROOM_EDITS}(workspace_id,main_version_id,object_id,lineage_claim_id,sender_snapshot_json,update_bytes,received_at_ms,storage_bytes)
         VALUES ('trip','main','obj-1','claim-1','[]',X'00',10,16)`,
      )
      .run();
    expect(
      storage.retireIdleServiceHostEnrollment({
        workspaceId: "trip",
        objectId: "obj-1",
        ownerUserId: "ana",
        drainNow: true,
        nowMs: 11,
        guard() {},
      }),
    ).toEqual({ status: "unsettled" });

    storage.db.prepare(`DELETE FROM ${LIVE_ROOM_EDITS}`).run();
    const claim = "c".repeat(64);
    storage.db
      .prepare(
        `INSERT INTO sync_relay_live_documents(workspace_id,main_version_id,object_id,lineage_claim_id,current_path,baseline_moment_relay_seq,baseline_projected_sha256,baseline_projected_byte_length,baseline_digest,baseline_bytes,lineage_state,admission_state,restore_fence_generation,registered_at_ms)
         VALUES ('trip','main','obj-1',?,'notes/old.md',1,?,5,?,X'00','current','open',0,1)`,
      )
      .run(claim, "a".repeat(64), claim);
    storage.db
      .prepare(
        `INSERT INTO ${LIVE_ROOM_PAUSES}(pause_id,workspace_id,main_version_id,object_id,lineage_claim_id,paused_at_ms,saved_cursor,cause,refusal,named_json,copy_bytes,copy_sha256,storage_bytes)
         VALUES ('pause-1','trip','main','obj-1',?,12,0,'failing',NULL,'[]',NULL,?,16)`,
      )
      .run(claim, "b".repeat(64));
    expect(
      storage.retireIdleServiceHostEnrollment({
        workspaceId: "trip",
        objectId: "obj-1",
        ownerUserId: "ana",
        drainNow: true,
        nowMs: 13,
        guard() {},
      }),
    ).toEqual({ status: "unsettled" });
  });

  it("leaves a document alone while someone it is shared with can edit it, when asked to", async () => {
    const storage = await enrolledStorage();
    const retire = () =>
      storage.retireIdleServiceHostEnrollment({
        workspaceId: "trip",
        objectId: "obj-1",
        ownerUserId: "ana",
        drainNow: true,
        unlessShared: true,
        nowMs: 10,
        guard: () => undefined,
      });
    storage.createShare({
      share: {
        shareId: "share-1",
        workspaceId: "trip",
        granterUserId: "ana",
        selectorJson: JSON.stringify({ paths: ["notes/old.md"], versionId: null }),
        createdAtMs: 1,
      },
      grant: {
        grantId: "grant-1",
        shareId: "share-1",
        principalKind: "user",
        principalUserId: "ben",
        principalEmail: null,
        access: "edit",
        generation: 1,
        status: "active",
        createdAtMs: 1,
        revokedAtMs: null,
        parentGrantId: null,
      },
    });
    expect(storage.isLiveForSharing("trip", "obj-1")).toBe(true);
    expect(retire()).toEqual({ status: "shared" });
    expect(storage.readServiceHostEnrollmentByObjectId("trip", "obj-1")).toMatchObject({
      enabled: true,
      retired: false,
    });
    expect(isObjectMutationFenced(storage, "trip", "obj-1")).toBe(false);

    storage.db.prepare("UPDATE sync_relay_share_grants SET access='view'").run();
    const retired = retire();
    expect(retired.status).toBe("retired");
    if (retired.status === "retired") retired.release();
  });

  it("retires an idle enrollment, rebinds it after rename, and clears it after delete", async () => {
    const storage = await enrolledStorage();
    const retired = storage.retireIdleServiceHostEnrollment({
      workspaceId: "trip",
      objectId: "obj-1",
      ownerUserId: "ana",
      drainNow: true,
      nowMs: 10,
      guard() {},
    });
    expect(retired).toMatchObject({
      status: "retired",
      enrollment: { retired: true, enabled: false, ownerStop: null, hostDrainedAtMs: 10 },
    });
    if (retired.status !== "retired") throw new Error("expected retired");

    // While fenced, a concurrent owner-open cannot restart the retired enrollment.
    let fencedRefusal: unknown;
    try {
      storage.ensureOwnedLiveDocument({
        intent: "owner-open",
        workspaceId: "trip",
        path: "notes/old.md",
        ownerUserId: "ana",
        nowMs: 12,
        guard() {},
      });
    } catch (error) {
      fencedRefusal = error;
    }
    expect(fencedRefusal).toBeInstanceOf(LiveHostingRefusal);
    expect((fencedRefusal as LiveHostingRefusal).reason).toBe("document-unavailable");
    expect(storage.readServiceHostEnrollmentByObjectId("trip", "obj-1")).toMatchObject({
      retired: true,
      enabled: false,
    });

    storage.db
      .prepare(
        `UPDATE sync_relay_object_moments SET path='notes/new.md' WHERE workspace_id='trip' AND object_id='obj-1'`,
      )
      .run();
    seedCurrentFiles(storagePath(storage));
    const rebound = storage.rebindRetiredServiceHostEnrollment({
      workspaceId: "trip",
      objectId: "obj-1",
      toPath: "notes/new.md",
      ownerUserId: "ana",
      guard() {},
    });
    expect(rebound).toMatchObject({
      status: "rebound",
      enrollment: { path: "notes/new.md", retired: true },
    });
    retired.release();

    // Once released, opening at the new path succeeds cleanly.
    expect(
      storage.ensureOwnedLiveDocument({
        intent: "owner-open",
        workspaceId: "trip",
        path: "notes/new.md",
        ownerUserId: "ana",
        nowMs: 15,
        guard() {},
      }),
    ).toMatchObject({ path: "notes/new.md", enabled: true, retired: false });

    const retiredForDelete = storage.retireIdleServiceHostEnrollment({
      workspaceId: "trip",
      objectId: "obj-1",
      ownerUserId: "ana",
      drainNow: true,
      nowMs: 16,
      guard() {},
    });
    expect(retiredForDelete.status).toBe("retired");
    if (retiredForDelete.status === "retired") retiredForDelete.release();

    storage.db
      .prepare(
        `UPDATE sync_relay_object_moments SET path=NULL WHERE workspace_id='trip' AND object_id='obj-1'`,
      )
      .run();
    seedCurrentFiles(storagePath(storage));
    expect(
      storage.clearDrainedDeletedServiceHostEnrollment({
        workspaceId: "trip",
        objectId: "obj-1",
        ownerUserId: "ana",
        guard() {},
      }),
    ).toBe(true);
    expect(storage.readServiceHostEnrollmentByObjectId("trip", "obj-1")).toBeNull();
  });

  describe("a page whose name a deleted page's live editing still holds", () => {
    /** `stored` is the change the stored file came from. */
    async function remade(stored = 3) {
      const storage = await enrolledStorage();
      storage.db
        .prepare(
          `INSERT INTO sync_relay_object_moments(workspace_id,object_id,relay_seq,moment_id,version_id,path,blob_sha256,content_kind,byte_length,recorded_at_ms)
           VALUES ('trip','obj-1',2,'m-2','main',NULL,NULL,NULL,NULL,2),('trip','obj-2',3,'m-3','main','notes/old.md',?,'text',5,3)`,
        )
        .run("b".repeat(64));
      const log = storage.db.prepare(
        `INSERT INTO sync_relay_log(relay_seq,workspace_id,origin_id,origin_seq,op_kind,payload_json,recorded_at_ms)
         VALUES (?,'trip','computer',?,'moment.append','{}',1)`,
      );
      for (const seq of [1, 2, 3]) log.run(seq, seq);
      storage.db
        .prepare(
          `INSERT OR REPLACE INTO sync_relay_current_files(workspace_id,version_id,path,blob_sha256,content_kind,state_relay_seq)
           VALUES ('trip','main','notes/old.md',?,'text',?)`,
        )
        .run("b".repeat(64), stored);
      const open = (diverged = false) =>
        openLivePage(storage as unknown as Parameters<typeof openLivePage>[0], {
          intent: "owner-open",
          workspaceId: "trip",
          path: "notes/old.md",
          ownerUserId: "ana",
          nowMs: 20,
          guard() {},
          diverged: () => diverged,
        });
      return { storage, open };
    }

    it("opens once the host has let the deleted page go", async () => {
      const { storage, open } = await remade();
      expect(open()).toBeNull();
      expect(open()).toBeNull();
      expect(storage.readServiceHostEnrollmentByObjectId("trip", "obj-1")).toMatchObject({
        retired: true,
        hostDrainedAtMs: null,
      });
      storage.releaseServiceHostEnrollment({ workspaceId: "trip", objectId: "obj-1", nowMs: 21 });
      expect(open()).toMatchObject({ objectId: "obj-2", enabled: true, retired: false });
      expect(storage.readServiceHostEnrollmentByObjectId("trip", "obj-1")).toBeNull();
    });

    it("keeps the deleted page's edits that aren't saved yet, and its open editor", async () => {
      const { storage, open } = await remade();
      const held = storage.readServiceHostEnrollmentByObjectId("trip", "obj-1");
      const leave = liveEditors(storage).acquire({ workspaceId: "trip", objectId: "obj-1" });
      expect(open).toThrow(expect.objectContaining({ code: "conflict" }));
      expect(storage.readServiceHostEnrollmentByObjectId("trip", "obj-1")).toEqual(held);
      leave();
      storage.db
        .prepare(
          `INSERT INTO ${LIVE_ROOM_EDITS}(workspace_id,main_version_id,object_id,lineage_claim_id,sender_snapshot_json,update_bytes,received_at_ms,storage_bytes)
           VALUES ('trip','main','obj-1','claim-1','[]',X'00',10,16)`,
        )
        .run();
      expect(open).toThrow(expect.objectContaining({ code: "conflict" }));
      expect(storage.readServiceHostEnrollmentByObjectId("trip", "obj-1")).toEqual(held);
      expect(storage.db.prepare(`SELECT count(*) AS n FROM ${LIVE_ROOM_EDITS}`).get()).toEqual({
        n: 1,
      });
    });

    it("refuses at once when the host detached its copy, and keeps the deleted page there", async () => {
      const { storage, open } = await remade();
      const held = storage.readServiceHostEnrollmentByObjectId("trip", "obj-1");
      const diverged = expect.objectContaining({ reason: "session-host-diverged" });
      expect(() => open(true)).toThrow(diverged);
      expect(storage.readServiceHostEnrollmentByObjectId("trip", "obj-1")).toEqual(held);
      expect(open()).toBeNull();
      expect(() => open(true)).toThrow(diverged);
    });

    it("answers instead of waiting when the host has nothing left to drain", async () => {
      const { storage, open } = await remade();
      storage.db.prepare(`UPDATE ${SERVICE_HOST_ENROLLMENTS} SET host_drained_at_ms=5`).run();
      expect(open()).toMatchObject({ objectId: "obj-2" });

      const hosted = await remade();
      hosted.storage.db
        .prepare(
          `UPDATE ${SERVICE_HOST_ENROLLMENTS} SET retired=1,enabled=0,state='off',reason='access-ended',host_drained_at_ms=5`,
        )
        .run();
      const claim = "c".repeat(64);
      hosted.storage.db
        .prepare(
          `INSERT INTO sync_relay_live_documents(workspace_id,main_version_id,object_id,lineage_claim_id,current_path,baseline_moment_relay_seq,baseline_projected_sha256,baseline_projected_byte_length,baseline_digest,baseline_bytes,lineage_state,admission_state,restore_fence_generation,registered_at_ms)
           VALUES ('trip','main','obj-1',?,'notes/old.md',1,?,5,?,X'00','current','open',0,1)`,
        )
        .run(claim, "a".repeat(64), claim);
      hosted.storage.db
        .prepare(
          `INSERT INTO sync_relay_service_activations(relay_database_namespace,activation_id,workspace_id,main_version_id,object_id,lineage_claim_id,source_json,binding_json,state_digest,state_bytes,owner_user_id,completion_json,accounted_bytes)
           VALUES ('history','activation','trip','main','obj-1',?,?,'{}',?,X'0000','ana','{}',1)`,
        )
        .run(claim, JSON.stringify({ replicationEpoch: "epoch", streamIdentity: "stream" }), claim);
      expect(hosted.open).toThrow(expect.objectContaining({ code: "conflict" }));
      expect(hosted.storage.readServiceHostEnrollmentByObjectId("trip", "obj-1")).not.toBeNull();
    });

    it("keeps the page when its delete was refused", async () => {
      const { storage, open } = await remade(1);
      const held = storage.readServiceHostEnrollmentByObjectId("trip", "obj-1");
      // An older server logged a refused delete without saying so.
      expect(open).toThrow(expect.objectContaining({ reason: "document-unavailable" }));
      expect(storage.readServiceHostEnrollmentByObjectId("trip", "obj-1")).toEqual(held);
      for (const seq of [2, 3]) storage.db.prepare(REFUSED_CHANGE_INSERT_SQL).run(seq);
      expect(open()).toMatchObject({ objectId: "obj-1", enabled: true, retired: false });
    });
  });

  it("preserves owner Pause across retirement and rebind so opening still refuses as paused", async () => {
    const storage = await enrolledStorage();
    expect(
      storage.setServiceHostEnrollmentEnabled({
        workspaceId: "trip",
        path: "notes/old.md",
        ownerUserId: "ana",
        enabled: false,
        nowMs: 5,
        guard() {},
      }),
    ).toMatchObject({ ownerStop: "pause", note: { state: "off", reason: "paused" } });

    const retired = storage.retireIdleServiceHostEnrollment({
      workspaceId: "trip",
      objectId: "obj-1",
      toPath: "notes/new.md",
      ownerUserId: "ana",
      drainNow: true,
      nowMs: 10,
      guard() {},
    });
    expect(retired).toMatchObject({
      status: "retired",
      enrollment: {
        retired: true,
        enabled: false,
        ownerStop: "pause",
        hostDrainedAtMs: 10,
        note: { state: "off", reason: "paused", changedBy: "person:ana" },
      },
    });
    if (retired.status === "retired") retired.release();

    storage.db
      .prepare(
        `UPDATE sync_relay_object_moments SET path='notes/new.md' WHERE workspace_id='trip' AND object_id='obj-1'`,
      )
      .run();
    seedCurrentFiles(storagePath(storage));
    const rebound = storage.rebindRetiredServiceHostEnrollment({
      workspaceId: "trip",
      objectId: "obj-1",
      toPath: "notes/new.md",
      ownerUserId: "ana",
      guard() {},
    });
    expect(rebound).toMatchObject({
      status: "rebound",
      enrollment: {
        path: "notes/new.md",
        ownerStop: "pause",
        note: { state: "off", reason: "paused", changedBy: "person:ana" },
      },
    });

    let refusal: unknown;
    try {
      storage.ensureOwnedLiveDocument({
        intent: "owner-open",
        workspaceId: "trip",
        path: "notes/new.md",
        ownerUserId: "ana",
        nowMs: 15,
        guard() {},
      });
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(LiveHostingRefusal);
    expect((refusal as LiveHostingRefusal).reason).toBe("paused");
  });

  it("fences live admission for unenrolled objects while a file mutation is in progress", async () => {
    const storage = await enrolledStorage();
    const doc = { workspaceId: "trip", objectId: "obj-unenrolled" };
    expect(serviceHostDocumentEnabled(storage, doc)).toBe(true);
    expect(isObjectMutationFenced(storage, doc.workspaceId, doc.objectId)).toBe(false);

    const fenced = storage.retireIdleServiceHostEnrollment({
      workspaceId: doc.workspaceId,
      objectId: doc.objectId,
      ownerUserId: "ana",
      drainNow: true,
      nowMs: 10,
      guard() {},
    });
    expect(fenced.status).toBe("none");
    if (fenced.status !== "none") throw new Error("expected none");
    expect(isObjectMutationFenced(storage, doc.workspaceId, doc.objectId)).toBe(true);
    expect(serviceHostDocumentEnabled(storage, doc)).toBe(false);

    fenced.release();
    expect(isObjectMutationFenced(storage, doc.workspaceId, doc.objectId)).toBe(false);
    expect(serviceHostDocumentEnabled(storage, doc)).toBe(true);
  });
});

describe("binary file upload (uploadFile) and download (fileBytes)", () => {
  const getBytes = (workspaceId: string, path: string, userId: string, sessionId = "phone") =>
    new Request(
      `http://relay.test/sync/${encodeURIComponent(workspaceId)}/ops/fileBytes?path=${encodeURIComponent(path)}`,
      {
        method: "GET",
        headers: { authorization: `Bearer session:${userId}:${sessionId}` },
      },
    );

  function seedSyncedFile(
    storage: StorageContext,
    workspaceId: string,
    seq: number,
    input: { path: string; objectId: string; bytes: Uint8Array; contentKind?: "binary" | "text" },
  ) {
    const sha256 = digest(input.bytes);
    storage.putBlob({ workspaceId, sha256, content: input.bytes, createdAtMs: 10 + seq });
    storage.appendLogBatch({
      workspaceId,
      originId: "origin-owner",
      ops: [
        {
          originSeq: seq,
          opKind: "moment.append",
          recordedAtMs: 10 + seq,
          payloadJson: JSON.stringify({
            momentId: `mom-${seq}`,
            versionId: "main",
            objectId: input.objectId,
            operation: "write",
            path: input.path,
            payloadAfterPath: input.path,
            payloadAfterBlobSha256: sha256,
            payloadAfterContentKind: input.contentKind ?? "binary",
            payloadAfterByteLength: input.bytes.byteLength,
            recordedAtMs: 10 + seq,
          }),
        },
      ],
    });
  }

  it("uploads PNG/PDF via uploadFile with idempotency, rejects >10 MiB, and downloads byte-for-byte with strict non-executing headers", async () => {
    const storage = (await testStorage()) as StorageContext;
    const engine = new VersionedLoopbackEngine();
    const client = {
      close() {},
      onEvent: () => () => undefined,
      sendRequest: (req: Parameters<VersionedLoopbackEngine["sendRequest"]>[0]) =>
        engine.sendRequest(req),
    };
    const adapter = new VersionedLiveAdapter(client, "trip", { workspaceId: "trip" });
    await adapter.ensureMainVersion({ workspaceId: "trip" });
    let seq = 0;
    const copies = {
      hold() {},
      endHold() {},
      async withServerCopy<T>(
        _owner: string,
        _workspaceId: string,
        _visitor: unknown,
        work: (replica: unknown) => Promise<T>,
      ): Promise<T> {
        const replica = {
          client,
          workspace: "trip",
          async withRecordWork<R>(fn: () => Promise<R>): Promise<R> {
            return await fn();
          },
          async sync() {
            const listed = await adapter.listTextFileMetadata({
              workspaceId: "trip",
              versionId: "main",
            });
            for (const entry of listed) {
              if (
                storage.objectIdAtPathInVersion({
                  workspaceId: "trip",
                  versionId: "main",
                  path: entry.path,
                }) === entry.objectId
              )
                continue;
              const bytes = await adapter.readBinaryFile({
                workspaceId: "trip",
                versionId: "main",
                path: entry.path,
              });
              if (!bytes) continue;
              seedSyncedFile(storage, "trip", seq++, {
                path: entry.path,
                objectId: entry.objectId,
                bytes,
              });
            }
          },
        };
        return await work(replica);
      },
    };
    const h = testHandler(storage, {
      resolvePhoneCapableAccountSession: resolveAccountSession,
      serverCopies: () => copies as never,
    });
    await claimWorkspace(h, "ana", "trip");
    storage.claimWorkspaceIdentity({
      workspaceId: "trip",
      replicationEpoch: "epoch",
      streamIdentity: "stream",
    });

    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2, 3, 255]);
    const pdfBytes = new TextEncoder().encode("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n");

    const upPng = await h(
      postOp("trip", "uploadFile", "ana", {
        path: "photos/receipt.png",
        requestId: "req-png-1",
        bytesBase64: Buffer.from(pngBytes).toString("base64"),
      }),
    );
    expect(upPng.status).toBe(200);
    const pngResult = (await upPng.json()) as {
      ok: true;
      result: { ok: true; path: string; objectId: string };
    };
    expect(pngResult.result).toMatchObject({ ok: true, path: "photos/receipt.png" });

    const replayPng = await h(
      postOp("trip", "uploadFile", "ana", {
        path: "photos/receipt.png",
        requestId: "req-png-1",
        bytesBase64: Buffer.from(pngBytes).toString("base64"),
      }),
    );
    expect(replayPng.status).toBe(200);
    expect((await replayPng.json()) as { result: { objectId: string } }).toMatchObject({
      result: { ok: true, path: "photos/receipt.png", objectId: pngResult.result.objectId },
    });

    const collision = await h(
      postOp("trip", "uploadFile", "ana", {
        path: "photos/receipt.png",
        requestId: "req-png-2",
        bytesBase64: Buffer.from(pngBytes).toString("base64"),
      }),
    );
    expect(collision.status).toBe(200);
    expect(await collision.json()).toMatchObject({
      ok: true,
      result: { ok: false, refusal: "path-exists" },
    });

    const upPdf = await h(
      postOp("trip", "uploadFile", "ana", {
        path: "docs/invoice.pdf",
        requestId: "req-pdf-1",
        bytesBase64: Buffer.from(pdfBytes).toString("base64"),
      }),
    );
    expect(upPdf.status).toBe(200);

    const overResp = await h(
      postOp("trip", "uploadFile", "ana", {
        path: "big.bin",
        requestId: "req-big",
        bytesBase64: Buffer.alloc(MAX_UPLOAD_FILE_BYTES + 1, 1).toString("base64"),
      }),
    );
    expect(overResp.status).toBe(413);
    expect(await overResp.json()).toMatchObject({ ok: false, code: "payload_too_large" });

    const svgBytes = new TextEncoder().encode(
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>',
    );
    const htmlBytes = new TextEncoder().encode("<!doctype html><script>alert(1)</script>");
    seedSyncedFile(storage, "trip", seq++, {
      path: "docs/icon.svg",
      objectId: "obj-svg",
      bytes: svgBytes,
    });
    seedSyncedFile(storage, "trip", seq++, {
      path: "docs/page.html",
      objectId: "obj-html",
      bytes: htmlBytes,
    });
    seedSyncedFile(storage, "trip", seq++, {
      path: ".env",
      objectId: "obj-env",
      bytes: new TextEncoder().encode("SECRET=1"),
    });

    const hNoCopies = testHandler(storage, {
      resolvePhoneCapableAccountSession: resolveAccountSession,
      serverCopies: () => undefined,
    });
    const pdfEtag = `"${digest(pdfBytes)}"`;
    for (const [path, expected] of [
      ["photos/receipt.png", pngBytes],
      ["docs/invoice.pdf", pdfBytes],
      ["docs/icon.svg", svgBytes],
      ["docs/page.html", htmlBytes],
    ] as const) {
      const resp = await hNoCopies(getBytes("trip", path, "ana"));
      expect(resp.status, path).toBe(200);
      expect(resp.headers.get("content-type"), path).toBe("application/octet-stream");
      expect(resp.headers.get("x-content-type-options"), path).toBe("nosniff");
      expect(resp.headers.get("cache-control"), path).toBe("private, no-cache");
      expect(resp.headers.get("etag"), path).toMatch(/^"[0-9a-f]{64}"$/);
      if (path === "docs/invoice.pdf") expect(resp.headers.get("etag")).toBe(pdfEtag);
      expect(new Uint8Array(await resp.arrayBuffer())).toEqual(expected);
    }

    expect((await hNoCopies(getBytes("trip", ".env", "ana"))).status).toBe(404);

    // Strong and weak If-None-Match return 304 post-auth with zero body bytes.
    for (const header of [pdfEtag, `W/${pdfEtag}`]) {
      const warm = await hNoCopies(
        new Request(
          `http://relay.test/sync/trip/ops/fileBytes?path=${encodeURIComponent("docs/invoice.pdf")}`,
          {
            method: "GET",
            headers: { authorization: "Bearer session:ana:phone", "if-none-match": header },
          },
        ),
      );
      expect(warm.status, header).toBe(304);
      expect(warm.headers.get("etag")).toBe(pdfEtag);
      expect(warm.headers.get("cache-control")).toBe("private, no-cache");
      expect(await warm.text()).toBe("");
    }

    // Invalid bearer fails 401 even with matching If-None-Match.
    expect(
      (
        await hNoCopies(
          new Request(
            `http://relay.test/sync/trip/ops/fileBytes?path=${encodeURIComponent("docs/invoice.pdf")}`,
            {
              method: "GET",
              headers: { authorization: "Bearer bad", "if-none-match": pdfEtag },
            },
          ),
        )
      ).status,
    ).toBe(401);

    // Updating the file changes blobSha256 / ETag and returns 200 with new bytes.
    const updatedPdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x32, 0x2e, 0x30]);
    const pdfObjectId = storage.objectIdAtPathInVersion({
      workspaceId: "trip",
      versionId: "main",
      path: "docs/invoice.pdf",
    });
    expect(pdfObjectId).toBeTruthy();
    const prevPdfSha = digest(pdfBytes);
    const nextPdfSha = digest(updatedPdf);
    storage.putBlob({
      workspaceId: "trip",
      sha256: nextPdfSha,
      content: updatedPdf,
      createdAtMs: 10 + seq,
    });
    storage.appendLogBatch({
      workspaceId: "trip",
      originId: "origin-owner",
      ops: [
        {
          originSeq: seq++,
          opKind: "moment.append",
          recordedAtMs: 10 + seq,
          payloadJson: JSON.stringify({
            momentId: `mom-${seq}`,
            versionId: "main",
            objectId: pdfObjectId!,
            operation: "write",
            path: "docs/invoice.pdf",
            payloadBeforePath: "docs/invoice.pdf",
            payloadBeforeBlobSha256: prevPdfSha,
            payloadAfterPath: "docs/invoice.pdf",
            payloadAfterBlobSha256: nextPdfSha,
            payloadAfterContentKind: "binary",
            payloadAfterByteLength: updatedPdf.byteLength,
            recordedAtMs: 10 + seq,
          }),
        },
      ],
    });
    const refreshed = await hNoCopies(
      new Request(
        `http://relay.test/sync/trip/ops/fileBytes?path=${encodeURIComponent("docs/invoice.pdf")}`,
        {
          method: "GET",
          headers: { authorization: "Bearer session:ana:phone", "if-none-match": pdfEtag },
        },
      ),
    );
    expect(refreshed.status).toBe(200);
    const updatedEtag = refreshed.headers.get("etag");
    expect(updatedEtag).toBe(`"${digest(updatedPdf)}"`);
    expect(updatedEtag).not.toBe(pdfEtag);
    expect(new Uint8Array(await refreshed.arrayBuffer())).toEqual(updatedPdf);
  });
});
