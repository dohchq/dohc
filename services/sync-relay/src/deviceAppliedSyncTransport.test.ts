import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { EngineClient, FrameDecoder } from "@dohc/workspace-engine-client/daemon";
import { parseHostEpoch } from "@dohc/live-session-contract/host-control";
import type { DeviceControlLimits } from "@dohc/live-session-contract/device-control";
import { DeviceEngineConnection } from "./deviceEngineConnection.js";
import { startExistingOwnerDeviceTransport } from "./deviceExistingOwnerTransport.js";
import { queueLiveHostRequests } from "./liveHostRequests.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const binding = {
  workspaceId: "workspace",
  mainVersionId: "main",
  objectId: "object",
  lineageClaimId: "a".repeat(64),
  currentPath: "a.md",
  selectorPaths: ["a.md"],
  restoreFenceGeneration: 1,
};
const origin = { eventCount: 0, journalCursor: 0, evidenceDigest: "b".repeat(64) };
const updateBytes = Buffer.alloc(300_000, 7);
const ack = {
  deliveryId: "delivery",
  updateDigest: createHash("sha256").update(updateBytes).digest("hex"),
  journalCursor: 30,
  acceptingHostEpoch: parseHostEpoch(1),
  localYDocSequence: 4,
  applicationReplayed: true,
};
const cut = () => ({
  binding,
  position: origin,
  observedLocalYDocHeadSequence: 7,
  hostVector: Buffer.from([0]),
  missingStateUpdate: Buffer.from([0, 0]),
});

async function fixture({
  sync = true,
  adopted = true,
  aggregateBytes = 200_000_000,
  maxUploads = 2,
  queued = false,
} = {}) {
  const lifetime = new AbortController();
  const replies: { type: string; result?: { status?: string } }[] = [],
    replyDecoder = new FrameDecoder(1_048_576);
  let transport!: ReturnType<typeof startExistingOwnerDeviceTransport>,
    connection: DeviceEngineConnection | undefined,
    peer: EngineClient | undefined;
  const started = deferred<void>();
  const events: Array<{ name: string; payload: unknown; seq: number }> = [];
  let outputGate: ReturnType<typeof deferred<void>> | undefined,
    outputEntered: ReturnType<typeof deferred<void>> | undefined;
  const limits = { maxPayloadBytes: 4096, maxPendingBytes: 2_000_000 } as DeviceControlLimits;
  const start = {
    type: "liveHost.start" as const,
    version: 1 as const,
    relayNamespace: "namespace",
    authToken: "A".repeat(43),
    host: {
      hostId: "host",
      hostEpoch: parseHostEpoch(1),
      instanceId: "instance",
      connectionId: "connection",
    },
    receive: limits,
  };
  const device = {
    readyState: 1,
    bufferedAmount: 0,
    send(bytes: Buffer, options: { binary: boolean }, done: () => void) {
      setImmediate(async () => {
        if (options.binary && outputGate) {
          outputEntered!.resolve();
          await outputGate.promise;
        }
        if (options.binary) {
          for (const frame of replyDecoder.push(bytes))
            if (frame.kind !== "blobChunk") replies.push(JSON.parse(frame.payload.toString()));
          connection!.receive(bytes);
        } else {
          const value = JSON.parse(bytes.toString());
          if (value.type === "liveHost.transport") {
            connection = new DeviceEngineConnection(
              relay,
              limits,
              value.receive,
              2_000_000,
              () => undefined,
            );
            peer = new EngineClient(connection, {
              authToken: start.authToken,
              protocolVersion: 2,
              capabilities: ["blobs"],
              maxFrameBytes: 1_048_576,
              privateLiveApplication: { aggregateBytes: 200_000_000, maxUploads: 2 },
            });
            if (queued)
              peer = queueLiveHostRequests(peer, {
                maxPendingReads: 8,
                maxPendingWrites: 8,
                deadlineMs: 30_000,
                maxRetainedInputBytes: 200_000_000,
                signal: lifetime.signal,
                retire: () => lifetime.abort(),
              });
            peer.onEvent((event) => {
              if (
                event.name === "liveApplication.ownerOutboxChanged" ||
                event.name === "liveApplication.settlementWanted"
              )
                events.push(event);
            });
            started.resolve();
          } else connection!.credit(value.receivedBytes);
        }
        done();
      });
    },
  } as unknown as WebSocket;
  const relay = {
    readyState: 1,
    bufferedAmount: 0,
    send(bytes: Buffer, options: { binary: boolean }, done: () => void) {
      queueMicrotask(() => {
        if (options.binary) transport.receive(bytes);
        else transport.credit(JSON.parse(bytes.toString()).receivedBytes);
        done();
      });
    },
  } as unknown as WebSocket;
  const listeners = new Set<() => void>(),
    settlementListeners = new Set<() => void>(),
    disposed = vi.fn();
  const owner = {
    nativeSessionId: "session",
    assertCurrent: vi.fn(),
    prepareHandoff: vi.fn(async () => undefined),
    onSettlementWanted: (handler: () => void) => {
      settlementListeners.add(handler);
      return () => settlementListeners.delete(handler);
    },
    onDurableLocalChange: vi.fn((handler: () => void) => {
      listeners.add(handler);
      return () => {
        disposed();
        listeners.delete(handler);
      };
    }),
    finishHandoff: vi.fn(async () => undefined),
    remoteApplied: vi.fn(async () => undefined),
  };
  const singleton = {
    ready: vi.fn(async () => undefined),
    close: vi.fn(),
    sendRequest: vi.fn(
      async (request: { method: string }): Promise<{ result: Record<string, unknown> }> => ({
        result:
          request.method === "liveApplication.register"
            ? { registrationId: 9 }
            : request.method === "liveApplication.ownerState"
              ? {
                  adoptionId: "adoption",
                  expectedLocalSequence: 0,
                  throughCursor: 0,
                  outboxId: null,
                  pendingBytes: 0,
                  outboxState: null,
                  retryDeliveryId: null,
                }
              : { provisioned: true },
      }),
    ),
    openLiveAppliedSync: vi.fn<EngineClient["openLiveAppliedSync"]>(async () => cut()),
    readNextLiveApplied: vi.fn<EngineClient["readNextLiveApplied"]>(async () => ({
      position: { eventCount: 1, journalCursor: 30, evidenceDigest: "c".repeat(64) },
      ack,
      updateBytes,
    })),
    readLiveApplicationAck: vi.fn<EngineClient["readLiveApplicationAck"]>(async () => ack),
    forwardLiveOwnerAdoption: vi.fn(async () => ({
      result: {
        status: "adopted",
        adoption: {
          adoptionId: "adoption",
          localYDocSequence: 0,
          terminalCursor: 0,
          adoptionReplayed: false,
        },
      },
    })),
  };
  transport = startExistingOwnerDeviceTransport({
    config: {
      client: singleton as unknown as EngineClient,
      workspaces: [{ workspaceId: "workspace", workspaceHandle: "handle" }],
      ownerFor: async () => owner,
      maxQueuedBytes: 2_000_000,
      maxFrameBytes: 1_048_576,
      maxUploads,
      maxRegistrations: 1,
      aggregateBytes,
      maxAdoptionBytes: 1_000_000,
      maxAdoptionEvents: 10,
      requestDeadlineMs: 30_000,
      ...(sync ? { sync: { maxClientVectorBytes: 1024, maxOutputBytes: 1_000_000 } } : {}),
    },
    start,
    ws: device,
    limits,
    stop: () => connection?.close(),
  });
  await started.promise;
  await peer!.ready();
  await peer!.sendRequest({
    id: 1,
    method: "liveApplication.register",
    workspace: "handle",
    params: { binding, ...(adopted ? { resumeAdoptionId: "adoption" } : {}) },
  });
  let id = 1;
  return {
    peer: peer!,
    singleton,
    owner,
    disposed,
    events,
    replies,
    change: () => {
      for (const listener of listeners) listener();
    },
    settlementWanted: () => {
      for (const listener of settlementListeners) listener();
    },
    holdOutput() {
      const gate = deferred<void>();
      outputGate = gate;
      outputEntered = deferred<void>();
      return {
        entered: outputEntered.promise,
        release() {
          outputGate = undefined;
          gate.resolve();
        },
      };
    },
    next: () => ({ id: ++id, workspace: "handle", registrationId: 9, deadlineMs: 30_000 }),
    async close() {
      lifetime.abort();
      await transport.close();
      peer!.close();
    },
  };
}

it("forwards atomic sync, chunked applied bytes, empty reads and durable ACKs through the existing owner", async () => {
  const f = await fixture();
  try {
    expect(
      await f.peer.openLiveAppliedSync(f.next(), Buffer.from([0]), {
        maxInputBytes: 1024,
        maxOutputBytes: 1_000_000,
      }),
    ).toEqual(cut());
    expect(f.singleton.openLiveAppliedSync.mock.calls[0]![0]).toMatchObject({
      workspace: "handle",
      registrationId: 9,
    });
    const update = await f.peer.readNextLiveApplied(f.next(), origin, 1_000_000);
    expect(update).toEqual({
      position: { eventCount: 1, journalCursor: 30, evidenceDigest: "c".repeat(64) },
      ack,
      updateBytes,
    });
    f.singleton.readNextLiveApplied.mockResolvedValueOnce(null);
    expect(await f.peer.readNextLiveApplied(f.next(), update!.position, 1_000_000)).toBeNull();
    expect(await f.peer.readLiveApplicationAck(f.next(), ack)).toEqual(ack);
    f.singleton.readLiveApplicationAck.mockResolvedValueOnce(null);
    expect(await f.peer.readLiveApplicationAck(f.next(), ack)).toBeNull();
    expect(f.owner.remoteApplied).not.toHaveBeenCalled();
    expect(f.singleton.close).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it("sends only registration metadata for durable owner changes and removes its subscription on close", async () => {
  const f = await fixture();
  await expect.poll(() => f.events.length).toBe(1);
  expect(f.events[0]).toMatchObject({
    name: "liveApplication.ownerOutboxChanged",
    seq: 1,
    payload: { registrationId: 9, binding },
  });
  expect(Object.keys(f.events[0]!.payload as object).sort()).toEqual(["binding", "registrationId"]);
  f.change();
  await expect.poll(() => f.events.length).toBe(2);
  expect(f.events[1]!.seq).toBe(2);
  await f.close();
  await f.close();
  f.change();
  expect(f.disposed).toHaveBeenCalledTimes(1);
  expect(f.events).toHaveLength(2);
});

it("does not expose a sync cut or ACK before owner adoption", async () => {
  const f = await fixture({ adopted: false });
  try {
    await expect(
      f.peer.openLiveAppliedSync(f.next(), Buffer.from([0]), {
        maxInputBytes: 1024,
        maxOutputBytes: 1_000_000,
      }),
    ).rejects.toThrow();
    await expect(f.peer.readLiveApplicationAck(f.next(), ack)).rejects.toThrow();
    expect(f.singleton.openLiveAppliedSync).not.toHaveBeenCalled();
    expect(f.singleton.readLiveApplicationAck).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it("cancels one native read and releases bridge capacity without closing the shared daemon", async () => {
  const f = await fixture(),
    entered = deferred<AbortSignal>();
  try {
    f.singleton.readNextLiveApplied.mockImplementationOnce(
      async (_request, _after, _maximum, signal) => {
        entered.resolve(signal!);
        return new Promise((_, reject) =>
          signal!.addEventListener("abort", () => reject(signal!.reason), { once: true }),
        );
      },
    );
    const cancel = new AbortController();
    const pending = f.peer.readNextLiveApplied(f.next(), origin, 1_000_000, cancel.signal);
    const failed = expect(pending).rejects.toThrow();
    const nativeSignal = await entered.promise;
    // A subsequent reply proves the read request has left the sender's drain queue.
    await f.peer.sendRequest({ id: f.next().id, method: "liveApplication.hosts", params: {} });
    cancel.abort(new Error("reader closed"));
    await failed;
    await expect.poll(() => nativeSignal.aborted).toBe(true);
    expect(await f.peer.readLiveApplicationAck(f.next(), ack)).toEqual(ack);
    expect(f.singleton.close).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});
