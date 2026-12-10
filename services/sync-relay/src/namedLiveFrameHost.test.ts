import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import {
  EngineClient,
  FrameDecoder,
  FrameType,
  encodeFrame,
  type EngineClientConnection,
} from "@dohc/workspace-engine-client/daemon";
import type { Envelope, JsonValue } from "../../../packages/workspace-engine-client/src/protocol";
import { createLiveTickets } from "./liveTickets.js";
import { audience, binding, fixture, host, key, report, scope } from "./liveTickets.test-helper.js";
import { liveBrowserActor } from "./liveBrowserContext.js";
import {
  captureNamedLiveFrameHost,
  captureOwnerLiveFrameHost,
  createNamedFrameChanges,
} from "./namedLiveFrameHost.js";
import type { LiveUpdateJournalCut, LiveUpdateJournalCommitInput } from "./storage/types.js";

import { queueLiveHostRequests } from "./liveHostRequests.js";

import { observeRelayWrites } from "./relayWriteChanges.js";
import type { StorageContext } from "./storage/context.js";

const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
function deferred<T>() {
  let resolve!: (value: T) => void;
  return {
    promise: new Promise<T>((done) => {
      resolve = done;
    }),
    resolve: (value: T) => resolve(value),
  };
}
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
const wireLimits = {
  maxFrameBytes: 1024 * 1024,
  maxBlobChunkBytes: 65536,
  maxStringBytes: 65536,
  maxCollectionLen: 1024,
  maxBatchLen: 64,
  maxJsonDepth: 32,
};
class Peer implements EngineClientConnection {
  readonly events = new EventEmitter();
  readonly decoder = new FrameDecoder(wireLimits.maxFrameBytes);
  readonly requests: Extract<Envelope, { type: "request" }>[] = [];
  response?: (request: Extract<Envelope, { type: "request" }>) => void;
  pendingSync?: Extract<Envelope, { type: "request" }>;
  closed = false;
  write(bytes: Buffer) {
    for (const frame of this.decoder.push(bytes)) {
      if (frame.kind === "blobChunk") {
        this.events.emit("chunk", frame);
        if (frame.fin && this.pendingSync) this.response?.(this.pendingSync);
        continue;
      }
      const value = JSON.parse(frame.payload.toString()) as Envelope;
      if (value.type === "request") {
        this.requests.push(value);
        if (value.method === "liveApplication.syncOpen") this.pendingSync = value;
        else this.response?.(value);
      }
    }
    return true;
  }
  send(value: Envelope) {
    this.events.emit(
      "data",
      encodeFrame(1, 0, Buffer.from(JSON.stringify(value)), wireLimits.maxFrameBytes),
    );
  }
  blob(id: number, result: Record<string, JsonValue>, bytes = Buffer.from([0, 0])) {
    const digest = hash(bytes);
    this.send({
      type: "blobStart",
      requestId: id,
      streamId: id,
      totalBytes: bytes.length,
      sha256: digest,
    });
    this.events.emit(
      "data",
      encodeFrame(FrameType.BlobChunk, 1, { streamId: id, bytes }, wireLimits.maxBlobChunkBytes),
    );
    this.send({
      type: "response",
      id,
      result: { ...result, streamId: id, byteLength: bytes.length, digest },
    });
  }
  onData(fn: (bytes: Buffer | Uint8Array) => void) {
    this.events.on("data", fn);
  }
  offData(fn: (bytes: Buffer | Uint8Array) => void) {
    this.events.off("data", fn);
  }
  onClose(fn: () => void) {
    this.events.on("close", fn);
  }
  offClose(fn: () => void) {
    this.events.off("close", fn);
  }
  onError(fn: (error: unknown) => void) {
    this.events.on("fault", fn);
  }
  offError(fn: (error: unknown) => void) {
    this.events.off("fault", fn);
  }
  onDrain(fn: () => void) {
    this.events.on("drain", fn);
  }
  offDrain(fn: () => void) {
    this.events.off("drain", fn);
  }
  close() {
    this.closed = true;
  }
}
const position = { eventCount: 0, journalCursor: 0, evidenceDigest: "ab".repeat(32) };
const bytes = Uint8Array.of(0, 0);
const ack = {
  deliveryId: "delivery",
  updateDigest: hash(bytes),
  journalCursor: 11,
  acceptingHostEpoch: host.hostEpoch,
  localYDocSequence: 3,
  applicationReplayed: true,
};
async function setup(maxListeners = 4, reserveBytes?: (size: number) => () => void) {
  const state = await fixture();
  cleanup.push(() => state.close());
  const tickets = createLiveTickets({
    storage: state.storage,
    audience,
    key,
    hostReports: { currentBinding: async () => report },
  });
  const minted = await tickets.mint({ objectId: binding.objectId }, scope);
  const ticket = (await tickets.redeem(minted!.token, scope))!;
  const peer = new Peer();
  let client = new EngineClient(peer, {
    authToken: "test-parent-secret",
    protocolVersion: 2,
    capabilities: ["core", "blobs"],
    connectTimeoutMs: 5000,
    privateLiveApplication: { aggregateBytes: 128 * 1024 * 1024, maxUploads: 2 },
  });
  peer.send({
    type: "helloAck",
    protocolVersion: 2,
    sessionGeneration: 7,
    capabilities: ["core", "blobs"],
    limits: wireLimits,
  });
  await client.ready();
  cleanup.push(async () => {
    client.close();
  });
  const changes = createNamedFrameChanges(maxListeners),
    invalidated = new AbortController();
  client = queueLiveHostRequests(client, {
    maxPendingReads: maxListeners,
    maxPendingWrites: maxListeners,
    deadlineMs: 5000,
    maxRetainedInputBytes: 128 * 1024 * 1024,
    signal: invalidated.signal,
    retire: () => invalidated.abort(),
  });
  let requestId = 0;
  const drain = vi.fn(async () => {});
  const nativeBinding = { ...binding, selectorPaths: [binding.currentPath] };
  peer.response = (request) => {
    if (request.method === "liveApplication.syncOpen")
      peer.blob(
        request.id,
        {
          status: "sync",
          binding: nativeBinding,
          position,
          observedLocalYDocHeadSequence: 99,
          hostVectorByteLength: 1,
        },
        Buffer.from([0, 0, 0]),
      );
    else if (request.method === "liveApplication.appliedRead")
      peer.send({
        type: "response",
        id: request.id,
        result: { status: "empty", after: (request.params as { after: JsonValue }).after },
      });
    else if (request.method === "liveApplication.ack")
      peer.send({ type: "response", id: request.id, result: { status: "applied", ack } });
  };
  const validate = vi.fn(() => ({
    kind: "refused" as const,
    reason: "invalid-update" as const,
    source: "candidate" as const,
  }));
  const native = {
    client,
    workspace: "trusted-native-handle",
    registrationId: 7,
    coordinate: host,
    binding: nativeBinding,
    invalidated: invalidated.signal,
    changes,
    deadlineMs: 5000,
    nextRequestId: () => ++requestId,
    drain,
    takeAppliedAck: vi.fn((): typeof ack | undefined => undefined),
  };
  const bounds = {
    maxClientVectorBytes: 32,
    maxSyncOutputBytes: 1024,
    maxAppliedUpdateBytes: 1024,
    maxSubmissionBytes: 1024,
    maxAdmissionBytes: 4096,
  };
  const capture = captureNamedLiveFrameHost({
    ticket,
    actor: liveBrowserActor(scope),
    storage: state.storage,
    validate,
    native,
    bounds,
    reserveBytes,
    validationBudget: reserveBytes
      ? { reserve: () => () => {}, maxBytes: Number.MAX_SAFE_INTEGER, reserveBytes }
      : undefined,
  });
  cleanup.push(async () => {
    capture.close();
  });
  return { ...state, peer, client, changes, invalidated, drain, capture, validate, native, bounds };
}
it("shows each named recipient its own share's selector on one binding and one native registration", async () => {
  const f = await setup();
  const secondScope = { ...scope, shareId: "share-2", grantId: "edit-2", userId: "reader-2" };
  f.raw
    .prepare(
      "INSERT INTO sync_relay_shares (share_id,workspace_id,granter_user_id,selector_json,created_at_ms) VALUES (?,?,'owner-1',?,0)",
    )
    .run(
      secondScope.shareId,
      scope.workspaceId,
      JSON.stringify({ paths: ["docs/a.md"], versionId: null }),
    );
  f.raw
    .prepare(`INSERT INTO sync_relay_share_grants (grant_id,share_id,principal_kind,principal_user_id,principal_email,access,generation,status,created_at_ms,revoked_at_ms,parent_grant_id)
    VALUES (?,?,'user',?,NULL,'edit',4,'active',0,NULL,NULL)`)
    .run(secondScope.grantId, secondScope.shareId, secondScope.userId);
  const tickets = createLiveTickets({
    storage: f.storage,
    audience,
    key,
    hostReports: { currentBinding: async () => report },
  });
  const minted = await tickets.mint({ objectId: binding.objectId }, secondScope);
  const ticket = (await tickets.redeem(minted!.token, secondScope))!;
  expect(ticket.binding).toEqual(f.capture.ticket.binding);
  expect(ticket.binding).toEqual(binding);
  const second = captureNamedLiveFrameHost({
    ticket,
    actor: liveBrowserActor(secondScope),
    storage: f.storage,
    native: f.native,
    bounds: f.bounds,
    validate: f.validate,
  });
  cleanup.push(async () => {
    second.close();
  });
  const signal = new AbortController().signal;
  const firstSync = await f.capture.openSync(Uint8Array.of(0), signal);
  const secondSync = await second.openSync(Uint8Array.of(0), signal);
  expect(firstSync.binding.selectorPaths).toEqual(["docs"]);
  expect(secondSync.binding.selectorPaths).toEqual(["docs/a.md"]);
  expect(firstSync.missingStateUpdate).toEqual(secondSync.missingStateUpdate);
  expect(
    f.peer.requests.map((request) => (request.params as { registrationId: number }).registrationId),
  ).toEqual([7, 7]);
  firstSync.close();
  secondSync.close();
  f.capture.close();
  expect(f.peer.closed).toBe(false);
  second.assertCurrent();
});

it.each(["account"] as const)(
  "refuses an %s recording context that names a personal agent before journal admission",
  async (kind) => {
    const f = await setup(),
      capture = ownerCapture(f),
      commit = journal(f);
    const update = (agentId: string) => {
      const agent = { agentId, agentName: "Helper", depth: 0 };
      return {
        deliveryId: ack.deliveryId,
        updateDigest: hash(bytes),
        updateBytes: bytes,
        authorContext: { kind, accountId: "owner-1", agent },
      };
    };
    expect(
      await capture.submit(update(`p-${"a".repeat(26)}`), new AbortController().signal),
    ).toEqual({ result: "refused", reason: "provenance-refused" });
    expect(commit).not.toHaveBeenCalled();
    expect(await capture.submit(update("helper"), new AbortController().signal)).toEqual({
      result: "success",
      ack,
    });
  },
);

function journal(f: Awaited<ReturnType<typeof setup>>) {
  const document = {
    workspaceId: binding.workspaceId,
    mainVersionId: binding.mainVersionId,
    objectId: binding.objectId,
    lineageClaimId: binding.lineageClaimId,
  };
  const cut: LiveUpdateJournalCut = {
    document,
    currentPath: binding.currentPath,
    restoreFenceGeneration: binding.restoreFenceGeneration,
    authorityHistory: [],
    baseline: {
      sequence: 1,
      digest: binding.lineageClaimId,
      bytes,
      ranges: [],
      projectedDigest: "b".repeat(64),
      projectedLength: 1,
      registeredAtMs: 1,
      replacesLineageClaimId: null,
    },
    checkpoint: {
      cursor: null,
      digest: binding.lineageClaimId,
      bytes,
      metadata: null,
      updateBytes: null,
    },
    suffix: [],
    highWater: null,
    suffixCount: 0,
    suffixBytes: 0,
  };
  vi.spyOn(f.storage, "readLiveUpdateJournalCut").mockReturnValue({ kind: "cut", cut });
  return vi
    .spyOn(f.storage, "commitLiveUpdateJournal")
    .mockImplementation((input: LiveUpdateJournalCommitInput) => {
      const receipt = {
        deliveryId: input.metadata.deliveryId,
        updateDigest: input.metadata.updateDigest,
        journalCursor: 11,
        acceptingHostEpoch: host.hostEpoch,
      };
      return {
        result: { kind: "accepted", receipt, replayed: false },
        admitted: {
          updateBytes: input.updateBytes,
          metadata: {
            accepted: {
              binding,
              receipt,
              authority: input.expectedAuthority,
              receivedAtMs: input.receivedAtMs,
            },
            firstSeen: [],
          },
        },
      };
    });
}

function ownerCapture(
  f: Awaited<ReturnType<typeof setup>>,
  authenticatedUserId = "owner-1",
  personOnly = false,
) {
  const capture = captureOwnerLiveFrameHost({
    authenticatedUserId,
    personOnly,
    storage: f.storage,
    native: f.native,
    bounds: f.bounds,
    validate: f.validate,
  });
  cleanup.push(async () => {
    capture.close();
  });
  return capture;
}

it("opens the owner on the same native feed without a recipient ticket or grant", async () => {
  const f = await setup();
  f.raw.prepare("DELETE FROM sync_relay_share_grants").run();
  f.raw.prepare("DELETE FROM sync_relay_live_session_tickets").run();
  const capture = ownerCapture(f);
  expect(capture.hostEpoch).toBe(host.hostEpoch);
  expect(capture).not.toHaveProperty("ticket");
  const sync = await capture.openSync(Uint8Array.of(0), new AbortController().signal);
  expect(sync.binding).toEqual({ ...binding, selectorPaths: [binding.currentPath] });
  expect([...sync.missingStateUpdate]).toEqual([0, 0]);
  expect(
    f.raw.prepare("SELECT count(*) AS count FROM sync_relay_live_session_tickets").get(),
  ).toEqual({ count: 0 });
  sync.close();
  capture.close();
  expect(f.peer.closed).toBe(false);
});

it("refuses a recipient account on the owner path", async () => {
  const f = await setup();
  expect(() => ownerCapture(f, scope.userId)).toThrow("Owner live authority is unavailable");
  expect(f.peer.requests).toEqual([]);
});

it("gives a room the access each connection's edits come in under, only while it is current", async () => {
  const f = await setup();
  const { generation } = f.raw
    .prepare("SELECT generation FROM sync_relay_share_grants WHERE grant_id=?")
    .get(scope.grantId) as { generation: number };
  expect(f.capture.room.authority()).toEqual({
    principalKind: "named",
    principalId: scope.userId,
    grantId: scope.grantId,
    grantGeneration: generation,
  });
  expect(ownerCapture(f).room.authority()).toEqual({
    principalKind: "owner",
    principalId: "owner-1",
    grantId: null,
    grantGeneration: null,
  });
  f.raw
    .prepare("UPDATE sync_relay_share_grants SET generation=generation+1 WHERE grant_id=?")
    .run(scope.grantId);
  expect(() => f.capture.room.authority()).toThrow();
});

it("saves a room's edits on the owner's capture, stored under the sender's access", async () => {
  const f = await setup(),
    capture = ownerCapture(f),
    commit = journal(f);
  const sender = {
    principalKind: "named",
    principalId: scope.userId,
    grantId: scope.grantId,
    grantGeneration: 1,
  } as const;
  const room = {
    authors: [{ kind: "human", humanId: scope.userId, humanName: "Reader" }],
    authority: sender,
    committed: () => () => {},
  } as const;
  expect(
    await capture.submit(
      { deliveryId: ack.deliveryId, updateDigest: hash(bytes), updateBytes: bytes, room },
      new AbortController().signal,
    ),
  ).toEqual({ result: "success", ack });
  expect(commit).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ actor: { kind: "owner", userId: "owner-1" }, room }),
  );
  // An editor's own capture never saves for a room.
  expect(
    await f.capture.submit(
      { deliveryId: "editor", updateDigest: hash(bytes), updateBytes: bytes, room },
      new AbortController().signal,
    ),
  ).toEqual({ result: "refused", reason: "authority-refused" });
  expect(commit).toHaveBeenCalledOnce();
});

it("rechecks revocation after asynchronous validation and never commits its stale result", async () => {
  const f = await setup(),
    commit = journal(f),
    waiting = deferred<void>(),
    entered = deferred<void>();
  const capture = captureNamedLiveFrameHost({
    ticket: f.capture.ticket,
    actor: liveBrowserActor(scope),
    storage: f.storage,
    native: f.native,
    bounds: f.bounds,
    validate: async () => {
      entered.resolve();
      await waiting.promise;
      return { kind: "refused", reason: "invalid-update", source: "candidate" };
    },
  });
  cleanup.push(async () => capture.close());
  const submitting = capture.submit(
    { deliveryId: "delivery", updateDigest: hash(bytes), updateBytes: bytes },
    new AbortController().signal,
  );
  await entered.promise;
  f.raw
    .prepare("UPDATE sync_relay_share_grants SET generation=generation+1 WHERE grant_id=?")
    .run(scope.grantId);
  waiting.resolve();
  await expect(submitting).rejects.toThrow("standing changed");
  expect(commit).not.toHaveBeenCalled();
});

it("keeps a member's live reads after an Edit drop, refuses submissions, and closes after reach loss", async () => {
  const f = await setup();
  f.capture.close();
  f.raw
    .prepare("UPDATE sync_relay_shares SET selector_json=? WHERE share_id=?")
    .run(JSON.stringify({ kind: "workspace" }), scope.shareId);
  f.raw
    .prepare(
      "INSERT INTO sync_relay_workspace_memberships (workspace_id,share_id,member_level,workspace_name,created_at_ms) VALUES (?,?,'edit','Workspace',0)",
    )
    .run(scope.workspaceId, scope.shareId);
  f.raw
    .prepare(`INSERT INTO sync_relay_workspace_members (member_id,workspace_id,grant_id,user_id,email,role,state,invited_at_ms,joined_at_ms)
    VALUES ('member',?,?,?,NULL,'member','active',0,0)`)
    .run(scope.workspaceId, scope.grantId, scope.userId);
  const tickets = createLiveTickets({
    storage: f.storage,
    audience,
    key,
    hostReports: { currentBinding: async () => report },
  });
  const minted = await tickets.mint({ objectId: binding.objectId }, scope);
  const ticket = await tickets.redeem(minted!.token, scope);
  const capture = captureNamedLiveFrameHost({
    ticket: ticket!,
    actor: liveBrowserActor(scope),
    storage: f.storage,
    validate: f.validate,
    native: f.native,
    bounds: f.bounds,
  });
  cleanup.push(async () => capture.close());
  const stop = observeRelayWrites(f.storage, (documents) => f.changes.notifyWrite(documents));
  cleanup.push(async () => stop());
  const context = f.storage as StorageContext;
  context.tx(() =>
    context.db
      .prepare(
        `INSERT INTO sync_relay_access_rules (workspace_id,folder,rule_text,from_seq,to_seq) VALUES (?,'docs','members: view',100,NULL)`,
      )
      .run(scope.workspaceId),
  );
  expect(() => capture.assertCurrent()).not.toThrow();
  expect(
    f.storage.resolveCurrentLiveDocumentBinding({
      document: {
        workspaceId: binding.workspaceId,
        mainVersionId: binding.mainVersionId,
        objectId: binding.objectId,
        lineageClaimId: binding.lineageClaimId,
      },
      actor: liveBrowserActor(scope),
    }).kind,
  ).toBe("refused");
  expect(capture.invalidated.aborted).toBe(false);
  const sync = await capture.openSync(Uint8Array.of(0), new AbortController().signal);
  expect([...sync.missingStateUpdate]).toEqual([0, 0]);
  expect(
    await capture.submit(
      { deliveryId: "after-drop", updateDigest: hash(bytes), updateBytes: bytes },
      new AbortController().signal,
    ),
  ).toEqual({ result: "refused", reason: "authority-refused" });
  expect(f.validate).not.toHaveBeenCalled();
  // The shared live room writes through its sender, not `submit`.
  expect(capture.room.sender(undefined)).toBeNull();
  expect(capture.invalidated.aborted).toBe(false);
  context.tx(() =>
    context.db
      .prepare("UPDATE sync_relay_access_rules SET rule_text='' WHERE workspace_id=?")
      .run(scope.workspaceId),
  );
  await vi.waitFor(() => expect(capture.invalidated.aborted).toBe(true));
  sync.close();
});

it("refuses an owner's browser edit that names any agent, and takes the owner's own", async () => {
  const f = await setup(),
    capture = ownerCapture(f, "owner-1", true),
    commit = journal(f);
  const update = (agent?: { agentId: string; agentName: string; depth: number }) => ({
    deliveryId: ack.deliveryId,
    updateDigest: hash(bytes),
    updateBytes: bytes,
    authorContext: { kind: "account" as const, accountId: "owner-1", ...(agent ? { agent } : {}) },
  });
  expect(
    await capture.submit(
      update({ agentId: "helper", agentName: "Helper", depth: 0 }),
      new AbortController().signal,
    ),
  ).toEqual({ result: "refused", reason: "provenance-refused" });
  expect(commit).not.toHaveBeenCalled();
  expect(await capture.submit(update(), new AbortController().signal)).toEqual({
    result: "success",
    ack,
  });
});
