import { afterEach, expect, it, vi } from "vitest";
import type { AutomationClaimSummary } from "@dohc/workspace-engine-client";
import type { AutomationDeclaration } from "@dohc/live-session-contract/live-authorship";
import { OwnerYDocOutbox } from "@dohc/workspace-engine-client";
import type { EngineClient } from "@dohc/workspace-engine-client/daemon";
import { parseHostEpoch } from "@dohc/live-session-contract/host-control";
import type { LiveObjectBinding } from "@dohc/live-session-contract/live-object-binding";
import { automationRecordDelivery } from "./automationRecordDelivery";
import type { NamedFrameHostSession, NamedFrameSubmissionResult } from "./namedLiveFrameSession";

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

function fixture(
  count = 1,
  automationDeclaration?: AutomationDeclaration,
  claim?: AutomationClaimSummary,
) {
  let head = 0,
    cursor = 0;
  const entries = Array.from({ length: count }, (_, index) => ({
    sequence: index + 1,
    appendKey: `key-${index}`,
    deliveryId: `delivery-${index}`,
    updateDigest: "b".repeat(64),
    update: Uint8Array.of(1, index),
    byteLength: 2,
    createdAtMs: 1,
    ...(automationDeclaration ? { automationDeclaration } : {}),
  }));
  const descriptor = {
    binding,
    relayDatabaseNamespace: "relay",
    revision: 1,
    acceptedCursor: 0,
    nativeHeadSequence: 0,
    nativeUnsettled: false,
    outboxId: "outbox",
    pendingBytes: count * 2,
    state: "active",
  };
  const client = {
    sendRequest: vi.fn(async () => ({ id: 1, result: { claim: claim ?? null } })),
    ownerYDocPrepareEnrollment: vi.fn(async () => ({ status: "observed", draft: descriptor })),
    ownerYDocListDrafts: vi.fn(async () => ({ drafts: [], next: null })),
    ownerYDocReadState: vi.fn(async () => ({
      revision: cursor + 1,
      acceptedCursor: cursor,
      nativeHeadSequence: cursor,
      stateVector: Uint8Array.of(0),
    })),
    ownerYDocApplyInitialSync: vi.fn(),
    ownerYDocEnroll: vi.fn(),
    ownerYDocApplyAcceptedFrame: vi.fn(async (_request, input: { journalCursor: number }) => {
      cursor = input.journalCursor;
      return { revision: cursor + 1, acceptedCursor: cursor, nativeHeadSequence: cursor };
    }),
    ownerYDocIsReceiptApplied: vi.fn(async () => true),
    ownerYDocRefuseEntry: vi.fn(async () => {
      head++;
    }),
  };
  vi.spyOn(OwnerYDocOutbox.prototype, "readHead").mockImplementation(async () => ({
    outboxId: "outbox",
    binding,
    baseUpdateDigest: binding.lineageClaimId,
    baseUpdate: Uint8Array.of(0, 0),
    state: "active",
    pendingBytes: (count - head) * 2,
    oldestEntryAtMs: 1,
    quarantineReason: null,
    observedBinding: null,
    retryDeliveryId: null,
    entry: entries[head] ?? null,
  }));
  const acknowledge = vi
    .spyOn(OwnerYDocOutbox.prototype, "acknowledge")
    .mockImplementation(async () => {
      head++;
      return {
        acknowledged: 1,
        pendingBytes: (count - head) * 2,
        oldestEntryAtMs: head === count ? null : 1,
      };
    });
  const quarantine = vi.spyOn(OwnerYDocOutbox.prototype, "quarantine").mockResolvedValue();
  const sync = {
    binding,
    hostVector: Uint8Array.of(0),
    missingStateUpdate: Uint8Array.of(0, 0),
    appliedThroughJournalCursor: 0,
    close: vi.fn(),
    nextApplied: vi.fn(async () => ({
      value: { journalCursor: cursor + 1, updateBytes: Uint8Array.of(1, 1) },
      release: vi.fn(),
    })),
  };
  const host: NamedFrameHostSession = {
    hostEpoch: parseHostEpoch(1),
    invalidated: new AbortController().signal,
    assertCurrent: vi.fn(),
    openSync: vi.fn(async () => sync),
    close: vi.fn(),
    submit: vi.fn(async (input): Promise<NamedFrameSubmissionResult> => ({
      result: "success",
      ack: {
        ...input,
        journalCursor: cursor + 1,
        acceptingHostEpoch: parseHostEpoch(1),
        localYDocSequence: cursor + 1,
        applicationReplayed: false,
      },
    })),
  };
  const capture = vi.fn(async () => host);
  let recordChain: Promise<unknown> = Promise.resolve();
  const replica = {
    client: client as unknown as EngineClient,
    workspace: "handle",
    workspaceId: binding.workspaceId,
    nextRequestId: () => 1,
    ownerUserId: "owner",
    signal: new AbortController().signal,
    withRecordWork<T>(work: () => Promise<T>): Promise<T> {
      const run = recordChain.then(work);
      recordChain = run.catch(() => undefined);
      return run;
    },
  };
  const delivery = automationRecordDelivery({
    replica,
    namespace: "relay",
    ownerUserId: "owner",
    capture,
  });
  return { replica, client, capture, host, sync, acknowledge, quarantine, delivery };
}

it("captures once and installs each accepted frame before acknowledging a multi-field queue", async () => {
  const f = fixture(2);
  await f.delivery.drain(binding, new AbortController().signal);
  expect(f.capture).toHaveBeenCalledTimes(1);
  expect(f.host.openSync).toHaveBeenCalledTimes(1);
  expect(f.client.ownerYDocApplyInitialSync).not.toHaveBeenCalled();
  expect(f.client.ownerYDocApplyAcceptedFrame).toHaveBeenCalledTimes(2);
  expect(f.acknowledge).toHaveBeenCalledTimes(2);
  expect(f.client.ownerYDocIsReceiptApplied.mock.invocationCallOrder[0]).toBeLessThan(
    f.acknowledge.mock.invocationCallOrder[0]!,
  );
  expect(f.host.close).toHaveBeenCalledTimes(1);
  expect(f.sync.close).toHaveBeenCalledTimes(1);
});

it.each(["authority-refused", "invalid-update", "capacity-refused"] as const)(
  "terminally refuses %s without quarantining other presses",
  async (reason) => {
    const f = fixture();
    vi.mocked(f.host.submit).mockResolvedValue({ result: "refused", reason });
    await f.delivery.drain(binding, new AbortController().signal);
    expect(f.client.ownerYDocRefuseEntry).toHaveBeenCalledWith(
      expect.anything(),
      {
        outboxId: "outbox",
        deliveryId: "delivery-0",
        updateDigest: "b".repeat(64),
        reason:
          reason === "capacity-refused"
            ? "This update exceeds the shared file's limits. Reduce the change, then try again."
            : reason,
      },
      expect.anything(),
    );
    expect(f.quarantine).not.toHaveBeenCalled();
    expect(f.acknowledge).not.toHaveBeenCalled();
  },
);

it("retires a recipient chain whose authority changed on a later run even once its presser resolves", async () => {
  const declaration: AutomationDeclaration = {
    automationId: "collection:Tasks#chained",
    attribution: {
      actorKind: "automation",
      onBehalfOf: "reader",
      depth: 2,
      run: { claimId: "chained", automationName: "Chain" },
    },
  };
  const f = fixture(1, declaration);
  f.client.ownerYDocRefuseEntry
    .mockRejectedValueOnce(new Error("engine unavailable"))
    .mockRejectedValueOnce(new Error("engine unavailable"));
  await expect(f.delivery.drain(binding, new AbortController().signal)).rejects.toThrow(
    "engine unavailable",
  );
  await expect(f.delivery.drain(binding, new AbortController().signal)).rejects.toThrow(
    "engine unavailable",
  );
  const claim: AutomationClaimSummary = {
    claimId: "chained",
    automationId: declaration.automationId,
    trigger: { historyId: 1 },
    recordId: "record",
    collectionPath: "Tasks",
    depth: 2,
    state: "done",
    attempts: 1,
    run: 1,
    createdAtMs: 1,
    updatedAtMs: 1,
    change: {
      kind: "message",
      actorKind: "automation",
      onBehalfOf: "reader",
      authorOriginId: null,
      sharedAuthor: { kind: "named", userId: "reader", grantId: "original", grantGeneration: 4 },
      liveCursor: null,
    },
  };
  f.client.sendRequest.mockResolvedValue({ id: 1, result: { claim } });
  await f.delivery.drain(binding, new AbortController().signal);
  expect(f.host.submit).not.toHaveBeenCalled();
  expect(f.client.ownerYDocRefuseEntry).toHaveBeenCalledTimes(3);
  expect(f.client.ownerYDocRefuseEntry).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({ deliveryId: "delivery-0", reason: "authority-refused" }),
    expect.anything(),
  );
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
  const f = fixture(1, declaration);
  await f.delivery.drain(binding, new AbortController().signal);
  expect(f.host.submit).not.toHaveBeenCalled();
  expect(f.client.ownerYDocRefuseEntry).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ reason: "authority-refused" }),
    expect.anything(),
  );
});
