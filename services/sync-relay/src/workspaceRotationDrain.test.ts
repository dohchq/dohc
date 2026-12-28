import { afterEach, describe, expect, it, vi } from "vitest";
import type { StorageContext } from "./storage/context";
import { pauseLiveRoom } from "./storage/liveRoomPauses";
import { liveEditors } from "./liveEditors";
import { createLiveTickets } from "./liveTickets";
import type { AccountFileWriteLiveHost } from "./accountFileWrites";
import type { ServiceHostRetirementPreparation } from "./storage/serviceHostEnrollment";
import {
  appendLog,
  claimWorkspace,
  closeTestStorages,
  type HandlerOverrides,
  jsonBody,
  request,
  resolveTestActor,
  testHandler,
  testStorage,
} from "./testing";

afterEach(closeTestStorages);

const EPOCH_1 = "epoch-1";
const STREAM_1 = "stream-1";
const EPOCH_2 = "epoch-2";
const STREAM_2 = "stream-2";

function makeHttpOp(originSeq: number, body: string) {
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

function makeStorageOp(body: string) {
  const { payload, ...op } = makeHttpOp(0, body);
  return { ...op, payloadJson: JSON.stringify(payload) };
}

async function setup(
  options: Pick<HandlerOverrides, "liveHost" | "liveRooms" | "liveSockets" | "resolveActor"> = {},
) {
  const storage = await testStorage();
  const handler = testHandler(storage, { nowMs: Date.now, ...options });
  const call = (userId: string, path: string, body?: unknown) =>
    handler(request(userId, path, body === undefined ? {} : jsonBody(body)));

  await claimWorkspace(handler, "owner", "ws-1");
  await appendLog(handler, "owner", "ws-1", [makeHttpOp(0, "initial")], {
    replicationEpoch: EPOCH_1,
    streamIdentity: STREAM_1,
    originId: "desktop-1",
  });

  // Seed a live-hosted enrollment row matching EPOCH_1 / STREAM_1.
  const enrollNote = () => {
    const raw = (storage as StorageContext).db;
    raw
      .prepare(
        `INSERT INTO sync_relay_service_host_enrollments (
          workspace_id, object_id, path, owner_user_id, share_id, replication_epoch, stream_identity,
          owner_stop, enabled, retired, created_at_ms, updated_at_ms, host_drained_at_ms,
          owner_demand, demand_at_ms, accounted_bytes, generation, state, reason, cause, since_ms, changed_by
        ) VALUES (?, ?, ?, 'owner', NULL, ?, ?, NULL, 1, 0, 1000, 1000, NULL, 1, 1000, 256, 1, 'live', NULL, NULL, 1000, 'person:owner')`,
      )
      .run("ws-1", "note-1", "notes/hello.md", EPOCH_1, STREAM_1);
  };

  return { storage, call, enrollNote };
}

async function setupDrain({
  stop,
  afterSocketsClosed,
  ...options
}: Pick<HandlerOverrides, "resolveActor" | "liveRooms"> & {
  stop: AccountFileWriteLiveHost["stop"];
  afterSocketsClosed?: () => void;
}) {
  const host: AccountFileWriteLiveHost = {
    stop,
    reconcile() {
      storage.releaseServiceHostEnrollment({
        workspaceId: "ws-1",
        objectId: "note-1",
        nowMs: Date.now(),
      });
    },
  };
  let releaseSocket: (() => void) | undefined;
  const { storage, call, enrollNote } = await setup({
    ...options,
    liveHost: () => host,
    liveSockets: () => ({
      stopWorkspace(workspaceId) {
        if (workspaceId !== "ws-1") return;
        releaseSocket?.();
        afterSocketsClosed?.();
      },
    }),
  });
  enrollNote();
  releaseSocket = liveEditors(storage).acquire({ workspaceId: "ws-1", objectId: "note-1" });
  return { storage, call };
}

describe("workspace identity rotation auto-drain", () => {
  it("auto-drains idle live notes (passing prepared to retirement), closes sockets, and rotates in one request", async () => {
    const preparedSeen: (ServiceHostRetirementPreparation | undefined)[] = [];
    const saveFirstCalls: string[] = [];

    const { storage, call } = await setupDrain({
      async stop(_document, fence) {
        const prepared: ServiceHostRetirementPreparation = {
          activationId: "act-1",
          lineageClaimId: "a".repeat(64),
          restoreFenceGeneration: 1,
          assertCurrent() {},
        };
        preparedSeen.push(prepared);
        return fence(prepared);
      },
      liveRooms: () => ({
        async saveFirst(note, then) {
          saveFirstCalls.push(note.objectId);
          return await then();
        },
      }),
    });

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

    const { storage, call } = await setupDrain({
      async stop(_document, fence) {
        if (publishDuringDrain) {
          publishDuringDrain = false;
          // Simulate host settling a live edit to sync_relay_log during drain.
          storage.appendLogBatch({
            workspaceId: "ws-1",
            originId: "service-host-1",
            ops: [makeStorageOp("edited-live")],
          });
        }
        return fence();
      },
      liveRooms: () => ({
        async saveFirst(_note, then) {
          return await then();
        },
      }),
    });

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

    enrollNote();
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

  it("rechecks the owner before closing sockets when only a retired note awaits release", async () => {
    const resolveActor = vi.fn(resolveTestActor);
    const stop = vi.fn();
    const { storage, call } = await setupDrain({ stop, resolveActor });
    storage.setServiceHostEnrollmentEnabled({
      workspaceId: "ws-1",
      path: "notes/hello.md",
      ownerUserId: "owner",
      enabled: false,
      retire: true,
      nowMs: Date.now(),
      guard() {},
    });
    const rotate = () =>
      call("owner", "/sync/ws-1/epoch", { replicationEpoch: EPOCH_2, streamIdentity: STREAM_2 });

    resolveActor.mockImplementationOnce(resolveTestActor).mockReturnValueOnce({
      userId: "other-user",
      workspaceId: "ws-1",
    });
    expect((await rotate()).status).toBe(404);
    expect(liveEditors(storage).liveObjects("ws-1").size).toBe(1);
    expect(storage.workspaceHasLiveNote("ws-1")).toBe(true);

    expect((await rotate()).status).toBe(200);
    expect(liveEditors(storage).liveObjects("ws-1").size).toBe(0);
    expect(storage.workspaceHasLiveNote("ws-1")).toBe(false);
    expect(stop).not.toHaveBeenCalled();
  });

  it.each(["before", "after"])(
    "refuses rotation if the session is revoked %s sockets close",
    async (when) => {
      let revoked = false;

      const { storage, call } = await setupDrain({
        async stop(_document, fence) {
          const row = await fence();
          if (when === "before") revoked = true;
          return row;
        },
        afterSocketsClosed() {
          revoked = true;
        },
        resolveActor(request, workspaceId) {
          return revoked
            ? { userId: "other-user", workspaceId }
            : resolveTestActor(request, workspaceId);
        },
      });

      const res = await call("owner", "/sync/ws-1/epoch", {
        replicationEpoch: EPOCH_2,
        streamIdentity: STREAM_2,
      });
      expect(res.status).toBe(404);
      expect(liveEditors(storage).liveObjects("ws-1").size).toBe(when === "before" ? 1 : 0);
      expect(storage.getWorkspaceIdentity("ws-1")).toEqual({
        replicationEpoch: EPOCH_1,
        streamIdentity: STREAM_1,
      });
    },
  );

  it("rejects overlapping concurrent rotations so newly settled edits cannot be hidden behind epoch_log_floor", async () => {
    const resumeReauth = Promise.withResolvers<void>();
    const reauthStarted = Promise.withResolvers<void>();
    let holdNextReauth = false;

    const { storage, call } = await setupDrain({
      async stop(_document, fence) {
        storage.appendLogBatch({
          workspaceId: "ws-1",
          originId: "service-host-1",
          ops: [makeStorageOp("settled-during-drain")],
        });
        return fence();
      },
      afterSocketsClosed() {
        holdNextReauth = true;
      },
      resolveActor(request, workspaceId) {
        const actor = resolveTestActor(request, workspaceId);
        // Delay Request A's post-drain reauthentication once, while letting Request B resolve normally.
        if (holdNextReauth && request.url.endsWith("/epoch")) {
          holdNextReauth = false;
          return (async () => {
            reauthStarted.resolve();
            await resumeReauth.promise;
            return actor;
          })();
        }
        return actor;
      },
    });

    // Start Request A: drains note-1, appends settled-during-drain, then pauses at post-drain reauth.
    const requestA = call("owner", "/sync/ws-1/epoch", {
      replicationEpoch: EPOCH_2,
      streamIdentity: STREAM_2,
    });
    await reauthStarted.promise;

    // Overlapping Request B arrives while Request A is still in flight: MUST be rejected!
    const requestB = await call("owner", "/sync/ws-1/epoch", {
      replicationEpoch: EPOCH_2,
      streamIdentity: STREAM_2,
    });
    expect(requestB.status).toBe(409);
    expect(await requestB.json()).toMatchObject({ code: "edits-pending" });

    // Release Request A: its expectedMaxRelaySeq check catches the settled edit and refuses!
    resumeReauth.resolve();
    const resA = await requestA;
    expect(resA.status).toBe(409);
    expect(await resA.json()).toMatchObject({ code: "edits-pending" });
    expect(storage.getWorkspaceIdentity("ws-1")).toEqual({
      replicationEpoch: EPOCH_1,
      streamIdentity: STREAM_1,
    });
  });

  it("fences in-flight ticket mints while a workspace drain is active", async () => {
    const { storage } = await setup();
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

  it("rejects an overlapping rotation request (/sync/ws-1/%65poch) delayed in authentication while another request drained edits", async () => {
    const authBGate = Promise.withResolvers<void>();
    const authBStarted = Promise.withResolvers<void>();
    const drainAGate = Promise.withResolvers<void>();
    const drainAStarted = Promise.withResolvers<void>();

    const { storage, call } = await setupDrain({
      async stop(_document, fence) {
        drainAStarted.resolve();
        await drainAGate.promise;
        storage.appendLogBatch({
          workspaceId: "ws-1",
          originId: "service-host-1",
          ops: [makeStorageOp("settled-during-a")],
        });
        return await fence();
      },
      resolveActor(request, workspaceId) {
        const { userId: token } = resolveTestActor(request, workspaceId);
        if (token === "owner-b") {
          return (async () => {
            authBStarted.resolve();
            await authBGate.promise;
            return { userId: "owner", workspaceId };
          })();
        }
        return { userId: token === "owner-a" ? "owner" : token, workspaceId };
      },
    });

    // Request A starts draining.
    const reqA = call("owner-a", "/sync/ws-1/epoch", {
      replicationEpoch: EPOCH_2,
      streamIdentity: STREAM_2,
    });
    await drainAStarted.promise;

    // The encoded path arrives during the drain and waits for authentication.
    const reqB = call("owner-b", "/sync/ws-1/%65poch", {
      replicationEpoch: EPOCH_2,
      streamIdentity: STREAM_2,
    });
    await authBStarted.promise;

    // Request A finishes draining (publishing settled-during-a) and returns 409 edits-pending.
    drainAGate.resolve();
    const resA = await reqA;
    expect(resA.status).toBe(409);
    expect(await resA.json()).toMatchObject({ code: "edits-pending" });

    // Now Request B completes authentication: it MUST NOT rotate past A's settled edit!
    authBGate.resolve();
    const resB = await reqB;
    expect(resB.status).toBe(409);
    expect(await resB.json()).toMatchObject({ code: "edits-pending" });
    expect(storage.getWorkspaceIdentity("ws-1")).toEqual({
      replicationEpoch: EPOCH_1,
      streamIdentity: STREAM_1,
    });
  });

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
        return revoked
          ? { userId: "other-user", workspaceId }
          : resolveTestActor(request, workspaceId);
      },
    });

    enrollNote();

    const res = await call("owner", "/sync/ws-1/epoch", {
      replicationEpoch: EPOCH_2,
      streamIdentity: STREAM_2,
    });
    expect(res.status).toBe(404);
    expect(storage.readServiceHostEnrollment("ws-1", "notes/hello.md")?.retired).toBe(false);
  });
});
