import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { EngineClient } from "@dohc/workspace-engine-client/daemon";
import { parseHostEpoch } from "@dohc/live-session-contract/host-control";
import type { DeviceControlLimits } from "@dohc/live-session-contract/device-control";
import { DeviceEngineConnection } from "./deviceEngineConnection.js";
import { startExistingOwnerDeviceTransport } from "./deviceExistingOwnerTransport.js";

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
const ack = {
  deliveryId: "delivery",
  updateDigest: createHash("sha256").update("update").digest("hex"),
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

async function fixture() {
  let transport!: ReturnType<typeof startExistingOwnerDeviceTransport>,
    connection: DeviceEngineConnection | undefined,
    peer: EngineClient | undefined;
  const started = deferred<void>();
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
      setImmediate(() => {
        if (options.binary) connection!.receive(bytes);
        else {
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
  const owner = {
    nativeSessionId: "session",
    assertCurrent: vi.fn(),
    prepareHandoff: vi.fn(async () => undefined),
    onSettlementWanted: () => () => undefined,
    onDurableLocalChange: () => () => undefined,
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
      maxUploads: 2,
      maxRegistrations: 1,
      aggregateBytes: 200_000_000,
      maxAdoptionBytes: 1_000_000,
      maxAdoptionEvents: 10,
      requestDeadlineMs: 30_000,
      sync: { maxClientVectorBytes: 1024, maxOutputBytes: 1_000_000 },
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
    params: { binding },
  });
  let id = 1;
  return {
    peer: peer!,
    singleton,
    next: () => ({ id: ++id, workspace: "handle", registrationId: 9, deadlineMs: 30_000 }),
    async close() {
      await transport.close();
      peer!.close();
    },
  };
}

it("does not expose a sync cut or ACK before owner adoption", async () => {
  const f = await fixture();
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
