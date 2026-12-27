import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { EngineClient } from "@dohc/workspace-engine-client/daemon";
import { parseHostEpoch } from "@dohc/live-session-contract/host-control";
import { deviceOwnerTransport } from "./testing/deviceOwnerTransport";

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
  const { peer, close } = await deviceOwnerTransport({
    client: singleton as unknown as EngineClient,
    workspaces: [{ workspaceId: "workspace", workspaceHandle: "handle" }],
    ownerFor: async () => owner,
    sync: { maxClientVectorBytes: 1024, maxOutputBytes: 1_000_000 },
  });
  await peer.ready();
  await peer.sendRequest({
    id: 1,
    method: "liveApplication.register",
    workspace: "handle",
    params: { binding },
  });
  let id = 1;
  return {
    peer,
    singleton,
    next: () => ({ id: ++id, workspace: "handle", registrationId: 9, deadlineMs: 30_000 }),
    close,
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
