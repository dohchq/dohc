import { expect, it, vi } from "vitest";
import { EngineRequestError, type EngineClient } from "@dohc/workspace-engine-client/daemon";
import type {
  LiveUpdateHostApplicationAck,
  LiveUpdateReceipt,
} from "@dohc/live-session-contract/live-update-admission";
import { parseHostEpoch } from "@dohc/live-session-contract/host-control";
import { LiveCommittedDelivery } from "./liveCommittedDelivery";

const document = {
  workspaceId: "workspace",
  mainVersionId: "main",
  objectId: "object",
  lineageClaimId: "a".repeat(64),
};
const binding = {
  ...document,
  currentPath: "a.md",
  selectorPaths: ["a.md"],
  restoreFenceGeneration: 1,
};
const declaration = { agentId: "trip-agent-hosted", onBehalfOf: null, depth: 0 };
const receipt = (cursor: number) =>
  ({
    deliveryId: `delivery-${cursor}`,
    updateDigest: "b".repeat(64),
    journalCursor: cursor,
    acceptingHostEpoch: 1,
  }) as LiveUpdateReceipt;
const declared = (cursor: number) => ({
  metadata: {
    accepted: { receipt: receipt(cursor), binding },
    authorSnapshot: [{ kind: "agent", agentId: declaration.agentId, depth: declaration.depth }],
  },
});

function fixture(
  events: number,
  refusals: (call: number) => boolean,
  {
    materialized = true,
    failure,
    nativeHeadSequence = 1,
  }: { materialized?: boolean; failure?: Error; nativeHeadSequence?: number } = {},
) {
  let applied: LiveUpdateReceipt | null = null,
    requestId = 0,
    calls = 0;
  const store = {
    open: vi.fn(() => ({ baseline: { binding } })),
    openSettlement: vi.fn(() => ({})),
    settlement: vi.fn(() => ({ binding, terminalReceipt: applied })),
    close: vi.fn(),
    next: vi.fn(() => {
      const cursor = (applied?.journalCursor ?? 0) + 1;
      return cursor > events
        ? { kind: "done", terminalReceipt: applied }
        : { kind: "next", admitted: declared(cursor), predecessor: applied };
    }),
    acknowledge: vi.fn(
      (
        _drain: unknown,
        predecessor: LiveUpdateReceipt | null,
        ack: LiveUpdateHostApplicationAck,
      ) => {
        expect(predecessor).toEqual(applied);
        applied = receipt(ack.journalCursor);
      },
    ),
  };
  const settled: (LiveUpdateReceipt | null)[] = [];
  const client = {
    sendRequest: vi.fn<EngineClient["sendRequest"]>(async (input) => {
      if (input.method === "liveApplication.register")
        return { id: input.id, result: { registrationId: 7 } };
      expect(input.method).toBe("liveApplication.settle");
      const params = input.params as {
        registrationId: number;
        terminalReceipt: LiveUpdateReceipt | null;
      };
      expect(params.registrationId).toBe(7);
      settled.push(params.terminalReceipt);
      if (failure) throw failure;
      return {
        id: input.id,
        result: {
          status: "settled",
          settlement: {
            settlementId: `settlement-${settled.length}`,
            previousCursor: 0,
            terminalCursor: params.terminalReceipt?.journalCursor ?? 0,
            applicationCount: params.terminalReceipt ? 1 : 0,
            localYDocSequence: nativeHeadSequence,
            momentId: "moment-1",
            markdownDigest: "c".repeat(64),
            materialized,
            collectionReconcileRequired: false,
          },
        },
      };
    }),
    sendLiveApplication: vi.fn<EngineClient["sendLiveApplication"]>(async (input, event) =>
      refusals(++calls)
        ? { id: input.id, result: { status: "pending", reason: "settlement-required" } }
        : {
            id: input.id,
            result: {
              status: "applied",
              ack: {
                ...event.metadata.accepted.receipt,
                localYDocSequence: calls,
                applicationReplayed: false,
              },
            },
          },
    ),
  };
  const consumer = new LiveCommittedDelivery(
    { createLiveCommittedDeliveryStore: () => store } as never,
    {} as never,
    {
      client: client as unknown as EngineClient,
      workspace: "handle",
      deadlineMs: 1_000,
      nextRequestId: () => ++requestId,
      host: {
        mode: "device",
        hostId: "host",
        hostEpoch: parseHostEpoch(1),
        instanceId: "instance",
        connectionId: "connection",
      },
    },
  );
  const offered = () => client.sendLiveApplication.mock.calls.map(([, event]) => event);
  return {
    consumer,
    client,
    store,
    settled,
    offered,
    acceptThrough: (cursor: number) => {
      events = cursor;
    },
  };
}

it("settles through the last applied change once, then offers the identical declared change again", async () => {
  const f = fixture(2, (call) => call === 2);
  expect(await f.consumer.drain(document)).toEqual({ kind: "done", terminalReceipt: receipt(2) });
  expect(f.settled).toEqual([receipt(1)]);
  expect(f.offered()).toEqual([declared(1), declared(2), declared(2)]);
  expect(f.store.close).toHaveBeenCalledTimes(1);
});

it("fails a pass whose host still requires settlement after settling everything it applied", async () => {
  const f = fixture(2, (call) => call >= 2);
  await expect(f.consumer.drain(document)).rejects.toThrow(
    "The host still requires settlement after settling everything it applied.",
  );
  expect(f.settled).toEqual([receipt(1)]);
  expect(f.offered()).toEqual([declared(1), declared(2), declared(2)]);
  expect(f.store.close).toHaveBeenCalledTimes(1);
});

it("propagates a failed settlement", async () => {
  const failure = new Error("settle failed");
  const f = fixture(2, (call) => call === 2, { failure });
  await expect(f.consumer.drain(document)).rejects.toBe(failure);
  expect(f.offered()).toEqual([declared(1), declared(2)]);
  expect(f.store.close).toHaveBeenCalledTimes(1);
});

it("keeps the accepted prefix when author-capacity settlement holds the file save", async () => {
  const failure = new EngineRequestError(1, {
    code: "CONFLICT",
    message: "markdown-write-held",
    retry: "no",
  });
  const f = fixture(2, (call) => call === 2, { failure });
  expect(await f.consumer.drain(document)).toEqual({
    kind: "pending",
    reason: "markdown-write-held",
  });
  expect(f.store.acknowledge).toHaveBeenCalledTimes(1);
  expect(f.offered()).toEqual([declared(1), declared(2)]);
  expect(f.settled).toEqual([receipt(1)]);
  expect(f.store.close).toHaveBeenCalledTimes(1);
});

it("resumes a held settlement without another delivery or registration", async () => {
  const f = fixture(2, () => false);
  await f.consumer.drain(document);
  f.client.sendRequest.mockRejectedValueOnce(
    new EngineRequestError(20, { code: "CONFLICT", message: "markdown-write-held", retry: "no" }),
  );
  expect(await f.consumer.settle(document)).toEqual({
    kind: "pending",
    reason: "markdown-write-held",
  });
  const accepted = f.offered();
  expect(await f.consumer.settle(document)).toMatchObject({
    previousCursor: 0,
    terminalCursor: 2,
    materialized: true,
  });
  expect(f.offered()).toEqual(accepted);
  expect(f.store.acknowledge.mock.calls.map(([, , ack]) => ack.journalCursor)).toEqual([1, 2]);
  expect(
    f.client.sendRequest.mock.calls.filter(
      ([request]) => request.method === "liveApplication.register",
    ),
  ).toHaveLength(1);
});

it("refuses a stale covering receipt rather than completing a newer accepted terminal", async () => {
  const f = fixture(3, () => false);
  await f.consumer.drain(document);
  f.client.sendRequest.mockResolvedValueOnce({
    id: 20,
    result: {
      status: "settled",
      settlement: {
        settlementId: "stale",
        previousCursor: 0,
        terminalCursor: 2,
        applicationCount: 2,
        localYDocSequence: 2,
        momentId: "old-moment",
        markdownDigest: "c".repeat(64),
        materialized: true,
        collectionReconcileRequired: false,
      },
    },
  });
  await expect(f.consumer.settle(document)).rejects.toThrow("Native settlement coverage mismatch.");
  expect(f.store.acknowledge).toHaveBeenCalledTimes(3);
  expect(f.offered()).toEqual([declared(1), declared(2), declared(3)]);
  expect(await f.consumer.settle(document)).toMatchObject({ terminalCursor: 3 });
});
