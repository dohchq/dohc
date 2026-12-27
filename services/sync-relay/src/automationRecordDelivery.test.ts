import { afterEach, expect, it, vi } from "vitest";
import type { AutomationDeclaration } from "@dohc/live-session-contract/live-authorship";
import { OwnerYDocOutbox } from "@dohc/workspace-engine-client";
import type { EngineClient } from "@dohc/workspace-engine-client/daemon";
import { parseHostEpoch } from "@dohc/live-session-contract/host-control";
import type { LiveObjectBinding } from "@dohc/live-session-contract/live-object-binding";
import { automationRecordDelivery } from "./automationRecordDelivery";
import type { NamedFrameHostSession } from "./namedLiveFrameSession";

afterEach(() => vi.restoreAllMocks());
const binding: LiveObjectBinding = {
  workspaceId: "workspace",
  mainVersionId: "main",
  objectId: "record",
  lineageClaimId: "a".repeat(64),
  currentPath: "Tasks/one.md",
  selectorPaths: ["Tasks"],
  restoreFenceGeneration: 0,
};

function fixture(automationDeclaration?: AutomationDeclaration) {
  let refused = false;
  const entry = {
    sequence: 1,
    appendKey: "key-0",
    deliveryId: "delivery-0",
    updateDigest: "b".repeat(64),
    update: Uint8Array.of(1, 0),
    byteLength: 2,
    createdAtMs: 1,
    ...(automationDeclaration ? { automationDeclaration } : {}),
  };
  const client = {
    sendRequest: vi.fn(async () => ({ id: 1, result: { claim: null } })),
    ownerYDocPrepareEnrollment: async () => ({ status: "observed", draft: { outboxId: "outbox" } }),
    ownerYDocReadState: async () => ({
      revision: 1,
      acceptedCursor: 0,
      nativeHeadSequence: 0,
      stateVector: Uint8Array.of(0),
    }),
    ownerYDocRefuseEntry: vi.fn(async () => {
      refused = true;
    }),
  };
  vi.spyOn(OwnerYDocOutbox.prototype, "readHead").mockImplementation(async () => ({
    outboxId: "outbox",
    binding,
    baseUpdateDigest: binding.lineageClaimId,
    baseUpdate: Uint8Array.of(0, 0),
    state: "active",
    pendingBytes: refused ? 0 : entry.byteLength,
    oldestEntryAtMs: 1,
    quarantineReason: null,
    observedBinding: null,
    retryDeliveryId: null,
    entry: refused ? null : entry,
  }));
  const acknowledge = vi
    .spyOn(OwnerYDocOutbox.prototype, "acknowledge")
    .mockRejectedValue(new Error("Unexpected acknowledgement"));
  const quarantine = vi.spyOn(OwnerYDocOutbox.prototype, "quarantine").mockResolvedValue();
  const sync = {
    binding,
    hostVector: Uint8Array.of(0),
    missingStateUpdate: Uint8Array.of(0, 0),
    appliedThroughJournalCursor: 0,
    close: vi.fn(),
    nextApplied: vi.fn(),
  };
  const host: NamedFrameHostSession = {
    hostEpoch: parseHostEpoch(1),
    invalidated: new AbortController().signal,
    assertCurrent: vi.fn(),
    openSync: vi.fn(async () => sync),
    close: vi.fn(),
    submit: vi.fn(),
  };
  const delivery = automationRecordDelivery({
    replica: {
      client: client as unknown as EngineClient,
      workspace: "handle",
      workspaceId: binding.workspaceId,
      nextRequestId: () => 1,
    },
    namespace: "relay",
    ownerUserId: "owner",
    capture: async () => host,
  });
  return { client, host, acknowledge, quarantine, delivery };
}

it("terminally refuses a press whose authority ended, without quarantining other presses", async () => {
  const f = fixture();
  vi.mocked(f.host.submit).mockResolvedValue({ result: "refused", reason: "authority-refused" });
  await f.delivery.drain(binding, new AbortController().signal);
  expect(f.host.submit).toHaveBeenCalledTimes(1);
  expect(f.client.ownerYDocRefuseEntry).toHaveBeenCalledWith(
    expect.anything(),
    {
      outboxId: "outbox",
      deliveryId: "delivery-0",
      updateDigest: "b".repeat(64),
      reason: "authority-refused",
    },
    expect.anything(),
  );
  expect(f.quarantine).not.toHaveBeenCalled();
  expect(f.acknowledge).not.toHaveBeenCalled();
});

it("retires an unbound recipient chain instead of submitting it with owner authority", async () => {
  const declaration: AutomationDeclaration = {
    automationId: "collection:Tasks#chained",
    attribution: {
      actorKind: "automation",
      onBehalfOf: "reader",
      depth: 2,
      run: { claimId: "chained", automationName: "Chain" },
    },
  };
  const f = fixture(declaration);
  await f.delivery.drain(binding, new AbortController().signal);
  expect(f.host.submit).not.toHaveBeenCalled();
  expect(f.client.ownerYDocRefuseEntry).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ reason: "authority-refused" }),
    expect.anything(),
  );
});
