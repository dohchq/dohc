import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSyncRelayHandler } from "./server";
import type { StorageContext } from "./storage/context";
import { pauseLiveRoom } from "./storage/liveRoomPauses";
import { liveEditors } from "./liveEditors";
import { createLiveTickets } from "./liveTickets";
import type { AccountFileWriteLiveHost } from "./accountFileWrites";
import { discoverServiceHostDocuments } from "./serviceHostEnrollmentRoutes";
import {
  LiveHostingRefusal,
  type ServiceHostRetirementPreparation,
} from "./storage/serviceHostEnrollment";
import { closeTestStorages, testStorage } from "./testing";

afterEach(closeTestStorages);

const EPOCH_1 = "epoch-1";
const STREAM_1 = "stream-1";
const EPOCH_2 = "epoch-2";
const STREAM_2 = "stream-2";
const EPOCH_3 = "epoch-3";
const STREAM_3 = "stream-3";

function makeHttpOp(originSeq: number, body = "hello") {
  return {
    originSeq,
    opKind: "opaque.test",
    payload: {
      objectId: "note-1",
      path: "notes/hello.md",
      body,
      seq: originSeq,
    },
    recordedAtMs: 1000 + originSeq,
  };
}

function makeStorageOp(originSeq: number, body = "hello") {
  const payload = JSON.stringify({
    objectId: "note-1",
    path: "notes/hello.md",
    body,
    seq: originSeq,
  });
  return {
    originSeq,
    opKind: "opaque.test",
    payloadJson: payload,
    payloadSha256: createHash("sha256").update(payload).digest("hex"),
    recordedAtMs: 1000 + originSeq,
  };
}

async function setup(options?: {
  liveHost?: () => AccountFileWriteLiveHost | undefined;
  liveRooms?: () => {
    saveFirst: <T>(
      note: { workspaceId: string; objectId: string },
      then: () => T | Promise<T>,
      signal: AbortSignal,
    ) => Promise<T>;
  };
  liveSockets?: () => { stopWorkspace(workspaceId: string): void };
  resolveActor?: (
    request: Request,
    workspaceId?: string,
  ) => { userId: string; workspaceId: string };
}) {
  const storage = await testStorage();
  const resolveActor =
    options?.resolveActor ??
    ((request: Request, workspaceId?: string) => {
      const userId = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "owner";
      return { userId, workspaceId: workspaceId ?? "" };
    });
  const handler = createSyncRelayHandler({
    storage,
    resolveActor,
    ...(options?.liveHost ? { liveHost: options.liveHost } : {}),
    ...(options?.liveRooms ? { liveRooms: options.liveRooms as never } : {}),
    ...(options?.liveSockets ? { liveSockets: options.liveSockets } : {}),
  });
  const call = (userId: string, path: string, body?: unknown, method = "POST") =>
    handler(
      new Request(`https://relay.test${path}`, {
        method,
        headers: {
          authorization: `Bearer ${userId}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );

  // Register workspace and adopt EPOCH_1 / STREAM_1 with one initial log op.
  expect((await call("owner", "/sync/workspaces", { workspaceId: "ws-1" })).status).toBe(200);
  expect(
    (
      await call("owner", "/sync/ws-1/log", {
        replicationEpoch: EPOCH_1,
        streamIdentity: STREAM_1,
        originId: "desktop-1",
        ops: [makeHttpOp(0, "initial")],
      })
    ).status,
  ).toBe(200);

  // Seed a live-hosted enrollment row matching EPOCH_1 / STREAM_1.
  const enrollNote = (objectId = "note-1", path = "notes/hello.md") => {
    const raw = (storage as StorageContext).db;
    raw
      .prepare(
        `INSERT INTO sync_relay_service_host_enrollments (
          workspace_id, object_id, path, owner_user_id, share_id, replication_epoch, stream_identity,
          owner_stop, enabled, retired, created_at_ms, updated_at_ms, host_drained_at_ms,
          owner_demand, demand_at_ms, accounted_bytes, generation, state, reason, cause, since_ms, changed_by
        ) VALUES (?, ?, ?, 'owner', NULL, ?, ?, NULL, 1, 0, 1000, 1000, NULL, 1, 1000, 256, 1, 'live', NULL, NULL, 1000, 'person:owner')`,
      )
      .run("ws-1", objectId, path, EPOCH_1, STREAM_1);
  };

  return { storage, call, enrollNote };
}

describe("workspace identity rotation auto-drain", () => {
  it("auto-drains idle live notes (passing prepared to retirement), closes sockets, and rotates in one request", async () => {
    let releaseSocket: (() => void) | undefined;
    const preparedSeen: (ServiceHostRetirementPreparation | undefined)[] = [];
    const saveFirstCalls: string[] = [];

    const host: AccountFileWriteLiveHost = {
      async stop(document, fence) {
        const prepared: ServiceHostRetirementPreparation = {
          activationId: "act-1",
          lineageClaimId: "a".repeat(64),
          restoreFenceGeneration: 1,
          assertCurrent() {},
        };
        preparedSeen.push(prepared);
        return fence(prepared);
      },
      reconcile() {
        storage.releaseServiceHostEnrollment({
          workspaceId: "ws-1",
          objectId: "note-1",
          nowMs: Date.now(),
        });
      },
    };

    const { storage, call, enrollNote } = await setup({
      liveHost: () => host,
      liveRooms: () => ({
        async saveFirst(note, then) {
          saveFirstCalls.push(note.objectId);
          return await then();
        },
      }),
      liveSockets: () => ({
        stopWorkspace(workspaceId) {
          if (workspaceId === "ws-1") releaseSocket?.();
        },
      }),
    });

    enrollNote("note-1", "notes/hello.md");
    releaseSocket = liveEditors(storage).acquire({ workspaceId: "ws-1", objectId: "note-1" });

    const res = await call("owner", "/sync/ws-1/epoch", {
      replicationEpoch: EPOCH_2,
      streamIdentity: STREAM_2,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      rotated: true,
      replicationEpoch: EPOCH_2,
      streamIdentity: STREAM_2,
    });
    expect(saveFirstCalls).toEqual(["note-1"]);
    expect(preparedSeen).toHaveLength(1);
    expect(liveEditors(storage).liveObjects("ws-1").size).toBe(0);
    expect(storage.getWorkspaceIdentity("ws-1")).toEqual({
      replicationEpoch: EPOCH_2,
      streamIdentity: STREAM_2,
    });
  });

  it("refuses rotation with edits-pending if draining publishes new edits, so the owner pulls them before rotating", async () => {
    let publishDuringDrain = true;
    let releaseSocket: (() => void) | undefined;

    const host: AccountFileWriteLiveHost = {
      async stop(_document, fence) {
        if (publishDuringDrain) {
          publishDuringDrain = false;
          // Simulate host settling a live edit to sync_relay_log during drain.
          storage.appendLogBatch({
            workspaceId: "ws-1",
            originId: "service-host-1",
            ops: [makeStorageOp(0, "edited-live")],
          });
        }
        return fence();
      },
      reconcile() {
        storage.releaseServiceHostEnrollment({
          workspaceId: "ws-1",
          objectId: "note-1",
          nowMs: Date.now(),
        });
      },
    };

    const { storage, call, enrollNote } = await setup({
      liveHost: () => host,
      liveRooms: () => ({
        async saveFirst(_note, then) {
          return await then();
        },
      }),
      liveSockets: () => ({
        stopWorkspace(workspaceId) {
          if (workspaceId === "ws-1") releaseSocket?.();
        },
      }),
    });

    enrollNote("note-1", "notes/hello.md");
    releaseSocket = liveEditors(storage).acquire({ workspaceId: "ws-1", objectId: "note-1" });

    // First rotation attempt drains the live note, sees floor increased, and refuses with edits-pending
    // so the newly published edit is NEVER hidden below epoch_log_floor.
    const first = await call("owner", "/sync/ws-1/epoch", {
      replicationEpoch: EPOCH_2,
      streamIdentity: STREAM_2,
    });
    expect(first.status).toBe(409);
    expect(await first.json()).toMatchObject({ code: "edits-pending" });
    expect(storage.getWorkspaceIdentity("ws-1")).toEqual({
      replicationEpoch: EPOCH_1,
      streamIdentity: STREAM_1,
    });

    // Owner pulls the log and receives the edit saved during drain!
    const pulled = await call(
      "owner",
      `/sync/ws-1/log?since=0&replicationEpoch=${EPOCH_1}&streamIdentity=${STREAM_1}`,
      undefined,
      "GET",
    );
    expect(pulled.status).toBe(200);
    const pulledBody = (await pulled.json()) as { ops: { payload: unknown }[] };
    expect(pulledBody.ops.some((row) => JSON.stringify(row.payload).includes("edited-live"))).toBe(
      true,
    );

    // Retry rotation now succeeds cleanly, and a fresh device pulling the new epoch gets the edited note.
    const second = await call("owner", "/sync/ws-1/epoch", {
      replicationEpoch: EPOCH_2,
      streamIdentity: STREAM_2,
    });
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ ok: true, rotated: true });

    // Owner pushes new epoch snapshot carrying the pulled live edit.
    expect(
      (
        await call("owner", "/sync/ws-1/log", {
          replicationEpoch: EPOCH_2,
          streamIdentity: STREAM_2,
          originId: "desktop-1",
          ops: [makeHttpOp(1, "edited-live")],
        })
      ).status,
    ).toBe(200);

    // Fresh device pulls from the new epoch and sees the edited note.
    const freshPull = await call(
      "owner",
      `/sync/ws-1/log?since=0&replicationEpoch=${EPOCH_2}&streamIdentity=${STREAM_2}`,
      undefined,
      "GET",
    );
    expect(freshPull.status).toBe(200);
    const freshBody = (await freshPull.json()) as { ops: { payload: unknown }[] };
    expect(freshBody.ops).toHaveLength(1);
    expect(JSON.stringify(freshBody.ops[0]!.payload)).toContain("edited-live");
  });

  it("refuses before stopping any live note when an unwritten pause copy exists or target epoch is superseded", async () => {
    const stopSpy = vi.fn();
    const socketStopSpy = vi.fn();
    const host: AccountFileWriteLiveHost = {
      stop: stopSpy,
      reconcile: vi.fn(),
    };

    const { storage, call, enrollNote } = await setup({
      liveHost: () => host,
      liveSockets: () => ({ stopWorkspace: socketStopSpy }),
    });

    enrollNote("note-1", "notes/hello.md");
    const release = liveEditors(storage).acquire({ workspaceId: "ws-1", objectId: "note-1" });
    try {
      // Case 1: unwritten recovery copy in sync_relay_live_room_pauses.
      pauseLiveRoom(storage as StorageContext, {
        document: {
          workspaceId: "ws-1",
          mainVersionId: "main",
          objectId: "note-1",
          lineageClaimId: "b".repeat(64),
        },
        cause: "refused",
        refusal: "invalid-update",
        named: [],
        copy: new Uint8Array([1, 2, 3]),
        pausedAtMs: 1000,
      });

      const pausedRefusal = await call("owner", "/sync/ws-1/epoch", {
        replicationEpoch: EPOCH_2,
        streamIdentity: STREAM_2,
      });
      expect(pausedRefusal.status).toBe(409);
      expect(await pausedRefusal.json()).toMatchObject({ code: "edits-pending" });
      expect(stopSpy).not.toHaveBeenCalled();
      expect(socketStopSpy).not.toHaveBeenCalled();
      expect(liveEditors(storage).liveObjects("ws-1").size).toBe(1);

      // Case 2: target epoch already superseded.
      (storage as StorageContext).db
        .prepare("DELETE FROM sync_relay_live_room_pauses WHERE workspace_id='ws-1'")
        .run();
      (storage as StorageContext).db
        .prepare(
          "INSERT INTO sync_relay_epoch_supersessions (workspace_id, replication_epoch, stream_identity, superseded_at_ms) VALUES ('ws-1', ?, ?, 500)",
        )
        .run(EPOCH_2, STREAM_2);

      const superseded = await call("owner", "/sync/ws-1/epoch", {
        replicationEpoch: EPOCH_2,
        streamIdentity: STREAM_2,
      });
      expect(superseded.status).toBe(409);
      expect(await superseded.json()).toMatchObject({ code: "epoch_superseded" });
      expect(stopSpy).not.toHaveBeenCalled();
      expect(socketStopSpy).not.toHaveBeenCalled();
    } finally {
      release();
    }
  });

  it("rechecks authorization after waiting on drain and refuses if the session was revoked", async () => {
    let revoked = false;
    let releaseSocket: (() => void) | undefined;

    const host: AccountFileWriteLiveHost = {
      async stop(_document, fence) {
        const row = await fence();
        revoked = true;
        return row;
      },
      reconcile() {
        storage.releaseServiceHostEnrollment({
          workspaceId: "ws-1",
          objectId: "note-1",
          nowMs: Date.now(),
        });
      },
    };

    const { storage, call, enrollNote } = await setup({
      liveHost: () => host,
      liveSockets: () => ({
        stopWorkspace(workspaceId) {
          if (workspaceId === "ws-1") releaseSocket?.();
        },
      }),
      resolveActor(request, workspaceId) {
        const userId = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "owner";
        if (revoked) return { userId: "other-user", workspaceId: workspaceId ?? "" };
        return { userId, workspaceId: workspaceId ?? "" };
      },
    });

    enrollNote("note-1", "notes/hello.md");
    releaseSocket = liveEditors(storage).acquire({ workspaceId: "ws-1", objectId: "note-1" });

    const res = await call("owner", "/sync/ws-1/epoch", {
      replicationEpoch: EPOCH_2,
      streamIdentity: STREAM_2,
    });
    expect(res.status).toBe(404);
    expect(storage.getWorkspaceIdentity("ws-1")).toEqual({
      replicationEpoch: EPOCH_1,
      streamIdentity: STREAM_1,
    });
  });

  it("refuses with epoch_superseded if another request rotated the workspace identity while draining", async () => {
    let releaseSocket: (() => void) | undefined;

    const host: AccountFileWriteLiveHost = {
      async stop(_document, fence) {
        const row = await fence();
        storage.releaseServiceHostEnrollment({
          workspaceId: "ws-1",
          objectId: "note-1",
          nowMs: Date.now(),
        });
        releaseSocket?.();
        // Concurrent rotation lands while this request is draining.
        expect(
          storage.rotateWorkspaceIdentity({
            workspaceId: "ws-1",
            ownerUserId: "owner",
            replicationEpoch: EPOCH_3,
            streamIdentity: STREAM_3,
            rotatedAtMs: Date.now(),
          }),
        ).toBe("rotated");
        return row;
      },
      reconcile() {},
    };

    const { storage, call, enrollNote } = await setup({
      liveHost: () => host,
      liveSockets: () => ({
        stopWorkspace(workspaceId) {
          if (workspaceId === "ws-1") releaseSocket?.();
        },
      }),
    });

    enrollNote("note-1", "notes/hello.md");
    releaseSocket = liveEditors(storage).acquire({ workspaceId: "ws-1", objectId: "note-1" });

    const res = await call("owner", "/sync/ws-1/epoch", {
      replicationEpoch: EPOCH_2,
      streamIdentity: STREAM_2,
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "epoch_superseded" });
    expect(storage.getWorkspaceIdentity("ws-1")).toEqual({
      replicationEpoch: EPOCH_3,
      streamIdentity: STREAM_3,
    });
  });

  it("rejects overlapping concurrent rotations so newly settled edits cannot be hidden behind epoch_log_floor", async () => {
    let releaseReauth!: () => void;
    const waitingForReauth = new Promise<void>((resolve) => {
      releaseReauth = resolve;
    });
    let reauthStarted!: () => void;
    const atReauth = new Promise<void>((resolve) => {
      reauthStarted = resolve;
    });
    let holdNextReauth = false;
    let releaseSocket: (() => void) | undefined;

    const host: AccountFileWriteLiveHost = {
      async stop(_document, fence) {
        storage.appendLogBatch({
          workspaceId: "ws-1",
          originId: "service-host-1",
          ops: [makeStorageOp(0, "settled-during-drain")],
        });
        return fence();
      },
      reconcile() {
        storage.releaseServiceHostEnrollment({
          workspaceId: "ws-1",
          objectId: "note-1",
          nowMs: Date.now(),
        });
        holdNextReauth = true;
      },
    };

    const { storage, call, enrollNote } = await setup({
      liveHost: () => host,
      liveSockets: () => ({
        stopWorkspace(workspaceId) {
          if (workspaceId === "ws-1") releaseSocket?.();
        },
      }),
      resolveActor(request, workspaceId) {
        const userId = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "owner";
        // Delay Request A's post-drain reauthentication once, while letting Request B resolve normally.
        if (holdNextReauth && request.url.endsWith("/epoch")) {
          holdNextReauth = false;
          return (async () => {
            reauthStarted();
            await waitingForReauth;
            return { userId, workspaceId: workspaceId ?? "" };
          })() as unknown as { userId: string; workspaceId: string };
        }
        return { userId, workspaceId: workspaceId ?? "" };
      },
    });

    enrollNote("note-1", "notes/hello.md");
    releaseSocket = liveEditors(storage).acquire({ workspaceId: "ws-1", objectId: "note-1" });

    // Start Request A: drains note-1, appends settled-during-drain, then pauses at post-drain reauth.
    const requestA = call("owner", "/sync/ws-1/epoch", {
      replicationEpoch: EPOCH_2,
      streamIdentity: STREAM_2,
    });
    await atReauth;

    // Overlapping Request B arrives while Request A is still in flight: MUST be rejected!
    const requestB = await call("owner", "/sync/ws-1/epoch", {
      replicationEpoch: EPOCH_2,
      streamIdentity: STREAM_2,
    });
    expect(requestB.status).toBe(409);
    expect(await requestB.json()).toMatchObject({ code: "edits-pending" });

    // Release Request A: its expectedMaxRelaySeq check catches the settled edit and refuses!
    releaseReauth();
    const resA = await requestA;
    expect(resA.status).toBe(409);
    expect(await resA.json()).toMatchObject({ code: "edits-pending" });
    expect(storage.getWorkspaceIdentity("ws-1")).toEqual({
      replicationEpoch: EPOCH_1,
      streamIdentity: STREAM_1,
    });
  });

  it("stops retiring further notes immediately when the session is revoked mid-drain", async () => {
    let revoked = false;
    const stoppedNotes: string[] = [];

    const host: AccountFileWriteLiveHost = {
      async stop(document, fence) {
        stoppedNotes.push(document.objectId);
        const row = await fence();
        if (document.objectId === "note-1") revoked = true;
        return row;
      },
      reconcile() {},
    };

    const { storage, call, enrollNote } = await setup({
      liveHost: () => host,
      resolveActor(request, workspaceId) {
        const userId = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "owner";
        if (revoked) return { userId: "other-user", workspaceId: workspaceId ?? "" };
        return { userId, workspaceId: workspaceId ?? "" };
      },
    });

    enrollNote("note-1", "notes/a.md");
    enrollNote("note-2", "notes/b.md");

    const res = await call("owner", "/sync/ws-1/epoch", {
      replicationEpoch: EPOCH_2,
      streamIdentity: STREAM_2,
    });
    expect(res.status).toBe(404);
    expect(stoppedNotes).toEqual(["note-1"]);
    expect(storage.readServiceHostEnrollment("ws-1", "notes/b.md")?.retired).toBe(false);
  });

  it("fences ensureOwnedLiveDocument, discovery, and in-flight ticket mints while a workspace drain is active", async () => {
    const { storage } = await setup();
    const releaseDrain = liveEditors(storage).beginWorkspaceDrain("ws-1");
    try {
      // Direct enrollment (e.g. phone/desktop/personal open) is refused inside storage transaction.
      expect(() =>
        storage.ensureOwnedLiveDocument({
          intent: "owner-open",
          workspaceId: "ws-1",
          path: "notes/hello.md",
          ownerUserId: "owner",
          nowMs: Date.now(),
          guard: () => {},
        }),
      ).toThrow(LiveHostingRefusal);

      // Background share discovery skips draining workspaces without error.
      const onRefused = vi.fn();
      discoverServiceHostDocuments(storage, onRefused);
      expect(onRefused).not.toHaveBeenCalled();
    } finally {
      releaseDrain();
    }

    // Ticket minting that starts before drain begins rechecks draining after async currentBinding.
    let startDrainDuringCapture!: () => void;
    const mintStorage = Object.assign(Object.create(storage), {
      resolveLiveObjectHostBinding: () => ({ kind: "refused", reason: "host-unavailable" }),
      mintLiveTicket: vi.fn(),
    });
    const tickets = createLiveTickets({
      storage: mintStorage,
      audience: "https://share.test",
      key: "a".repeat(32),
      hostReports: {
        async currentBinding() {
          startDrainDuringCapture();
          return {
            binding: {
              workspaceId: "ws-1",
              mainVersionId: "main",
              objectId: "note-1",
              lineageClaimId: "a".repeat(64),
              currentPath: "notes/hello.md",
              selectorPaths: ["notes/hello.md"],
              restoreFenceGeneration: 1,
            },
            connection: {
              mode: "service",
              hostId: "host-1",
              instanceId: "inst-1",
              connectionId: "conn-1",
              hostEpoch: 1,
            },
          } as never;
        },
      },
    });
    let releaseTicketDrain: (() => void) | undefined;
    startDrainDuringCapture = () => {
      releaseTicketDrain = liveEditors(mintStorage).beginWorkspaceDrain("ws-1");
    };
    try {
      const minted = await tickets.mint(
        { objectId: "note-1" },
        {
          kind: "owner",
          workspaceId: "ws-1",
          userId: "owner",
          sessionId: "sess-1",
          sessionExpiresAtMs: Date.now() + 60_000,
        },
      );
      expect(minted).toBeNull();
      expect(mintStorage.mintLiveTicket).not.toHaveBeenCalled();
    } finally {
      releaseTicketDrain?.();
    }
  });

  it.each(["/sync/ws-1/epoch", "/sync/ws-1/epoch/", "/sync/ws-1/%65poch"])(
    "rejects an overlapping rotation request (%s) delayed in authentication while another request drained edits",
    async (epochPathB) => {
      let releaseAuthB!: () => void;
      const authBGate = new Promise<void>((resolve) => {
        releaseAuthB = resolve;
      });
      let authBStarted!: () => void;
      const authBReached = new Promise<void>((resolve) => {
        authBStarted = resolve;
      });
      let releaseDrainA!: () => void;
      const drainAGate = new Promise<void>((resolve) => {
        releaseDrainA = resolve;
      });
      let drainAStarted!: () => void;
      const drainAReached = new Promise<void>((resolve) => {
        drainAStarted = resolve;
      });
      let releaseSocket: (() => void) | undefined;

      const host: AccountFileWriteLiveHost = {
        async stop(_document, fence) {
          drainAStarted();
          await drainAGate;
          storage.appendLogBatch({
            workspaceId: "ws-1",
            originId: "service-host-1",
            ops: [makeStorageOp(0, "settled-during-a")],
          });
          return await fence();
        },
        reconcile() {
          storage.releaseServiceHostEnrollment({
            workspaceId: "ws-1",
            objectId: "note-1",
            nowMs: Date.now(),
          });
        },
      };

      const { storage, call, enrollNote } = await setup({
        liveHost: () => host,
        liveSockets: () => ({
          stopWorkspace(workspaceId) {
            if (workspaceId === "ws-1") releaseSocket?.();
          },
        }),
        resolveActor(request, workspaceId) {
          const token = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "owner";
          if (token === "owner-b") {
            return (async () => {
              authBStarted();
              await authBGate;
              return { userId: "owner", workspaceId: workspaceId ?? "" };
            })() as unknown as { userId: string; workspaceId: string };
          }
          return { userId: token === "owner-a" ? "owner" : token, workspaceId: workspaceId ?? "" };
        },
      });

      enrollNote("note-1", "notes/hello.md");
      releaseSocket = liveEditors(storage).acquire({ workspaceId: "ws-1", objectId: "note-1" });

      // Request A starts draining.
      const reqA = call("owner-a", "/sync/ws-1/epoch", {
        replicationEpoch: EPOCH_2,
        streamIdentity: STREAM_2,
      });
      await drainAReached;

      // Request B arrives during A's drain (including trailing-slash and percent-encoded variants)
      // and is held inside async authentication.
      const reqB = call("owner-b", epochPathB, {
        replicationEpoch: EPOCH_2,
        streamIdentity: STREAM_2,
      });
      await authBReached;

      // Request A finishes draining (publishing settled-during-a) and returns 409 edits-pending.
      releaseDrainA();
      const resA = await reqA;
      expect(resA.status).toBe(409);
      expect(await resA.json()).toMatchObject({ code: "edits-pending" });

      // Now Request B completes authentication: it MUST NOT rotate past A's settled edit!
      releaseAuthB();
      const resB = await reqB;
      expect(resB.status).toBe(409);
      expect(await resB.json()).toMatchObject({ code: "edits-pending" });
      expect(storage.getWorkspaceIdentity("ws-1")).toEqual({
        replicationEpoch: EPOCH_1,
        streamIdentity: STREAM_1,
      });
    },
  );

  it("reauthenticates after async host stop preparation so a session revoked mid-prepare does not retire the note", async () => {
    let revoked = false;
    const host: AccountFileWriteLiveHost = {
      async stop(_document, fence) {
        // Simulate async preparation during which the caller's session is revoked.
        await Promise.resolve();
        revoked = true;
        return await fence();
      },
      reconcile() {},
    };

    const { storage, call, enrollNote } = await setup({
      liveHost: () => host,
      resolveActor(request, workspaceId) {
        const userId = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "owner";
        if (revoked) return { userId: "other-user", workspaceId: workspaceId ?? "" };
        return { userId, workspaceId: workspaceId ?? "" };
      },
    });

    enrollNote("note-1", "notes/hello.md");

    const res = await call("owner", "/sync/ws-1/epoch", {
      replicationEpoch: EPOCH_2,
      streamIdentity: STREAM_2,
    });
    expect(res.status).toBe(404);
    expect(storage.readServiceHostEnrollment("ws-1", "notes/hello.md")?.retired).toBe(false);
  });
});
