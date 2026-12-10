import { beforeEach, expect, it, vi } from "vitest";
import { isDeepStrictEqual } from "node:util";
import { type EngineClient } from "@dohc/workspace-engine-client/daemon";
import { OwnerKnownRefusals } from "@dohc/workspace-engine-client/owner-ydoc-drainer";
import type {
  LiveUpdateHostApplicationAck,
  LiveUpdateReceipt,
} from "@dohc/live-session-contract/live-update-admission";
import { OwnerCommittedDelivery } from "./ownerCommittedDelivery";
import { drainOwnerOutbox, ownerOutboxHeadIsSeed } from "./ownerOutboxDelivery";

vi.mock("./ownerOutboxDelivery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ownerOutboxDelivery")>()),
  drainOwnerOutbox: vi.fn(),
  ownerOutboxHeadIsSeed: vi.fn(),
}));
beforeEach(() => {
  vi.mocked(drainOwnerOutbox).mockReset();
  vi.mocked(ownerOutboxHeadIsSeed).mockReset().mockResolvedValue(false);
});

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
const receipt = (cursor: number) =>
  ({
    deliveryId: `delivery-${cursor}`,
    updateDigest: "b".repeat(64),
    journalCursor: cursor,
    acceptingHostEpoch: 1,
  }) as LiveUpdateReceipt;
const ackFor = (value: LiveUpdateReceipt): LiveUpdateHostApplicationAck => ({
  ...value,
  localYDocSequence: value.journalCursor,
  applicationReplayed: false,
});

function fixture({ prefix = 0, owners = 1, maxEvents = 10, suffix = 0, adoptionCursor = 0 } = {}) {
  let terminal: LiveUpdateReceipt | null = adoptionCursor ? receipt(adoptionCursor) : null,
    requestId = 0,
    current = true;
  let nativeTerminal = terminal;
  const journal = Array.from({ length: prefix }, (_, index) => receipt(index + 1));
  const ownerEntries = Array.from({ length: owners }, (_, index) => receipt(prefix + index + 1));
  const retained = [...ownerEntries],
    outboxAcks: LiveUpdateReceipt[] = [];
  const durable = new Map<string, LiveUpdateHostApplicationAck>();
  const assertCurrent = () => {
    if (!current) throw new Error("Owner standing changed.");
  };
  const capture = () => ({ binding, assertCurrent, high: journal.at(-1)?.journalCursor ?? 0 });
  const store = {
    existingOwnerDelivery: vi.fn(capture),
    openOwnerDelivery: vi.fn(capture),
    // The tip sequence moves with delivery; the adoption's own sequence never does.
    ownerDeliveryProgress: vi.fn(() => ({
      terminal,
      sequence: terminal?.journalCursor ?? 0,
      adoptionId: "adoption",
      adoptionSequence: 7,
      adoptionTerminal: adoptionCursor ? receipt(adoptionCursor) : null,
    })),
    nextOwnerApplication: vi.fn((value: ReturnType<typeof capture>) => {
      const next = journal.find(
        (row) =>
          row.journalCursor > (terminal?.journalCursor ?? 0) && row.journalCursor <= value.high,
      );
      return next ? { metadata: { accepted: { receipt: next } } } : undefined;
    }),
    acknowledgeOwnerDeliveryApplication: vi.fn(
      (value: ReturnType<typeof capture>, ack: LiveUpdateHostApplicationAck) => {
        const next = store.nextOwnerApplication(value)!;
        expect(ack).toMatchObject(next.metadata.accepted.receipt);
        terminal = next.metadata.accepted.receipt;
      },
    ),
    hasPendingActivationSeed: vi.fn((_value: ReturnType<typeof capture>) => false),
  };
  const storage = {
    createLiveCommittedDeliveryStore: () => store,
    workspaces: { owner: () => "owner" },
  };
  const persist = (value: LiveUpdateReceipt) => {
    if (value.journalCursor > (nativeTerminal?.journalCursor ?? 0)) nativeTerminal = value;
    const ack = ackFor(value);
    durable.set(value.deliveryId, ack);
    return ack;
  };
  const client = {
    sendRequest: vi.fn<EngineClient["sendRequest"]>(async (input) => {
      expect(input.method).toBe("liveApplication.register");
      return { id: input.id, result: { registrationId: 1 } };
    }),
    sendLiveApplication: vi.fn<EngineClient["sendLiveApplication"]>(async (input, event) => ({
      id: input.id,
      result: { status: "applied", ack: { ...persist(event.metadata.accepted.receipt) } },
    })),
    readLiveApplicationAck: vi.fn<EngineClient["readLiveApplicationAck"]>(
      async (_input, identity) => {
        const ack = durable.get(identity.deliveryId);
        return ack ? { ...ack, applicationReplayed: true } : null;
      },
    ),
  };
  // The first retained entry stands for the adoption's seed: the pass reports
  // it applied once the host's ACK for it checks, or when nothing is queued.
  vi.mocked(drainOwnerOutbox).mockImplementation(async (options) => {
    let admittedEntries = 0;
    if (!retained.length) options.adoption.applied();
    for (const entry of [...retained]) {
      if (!journal.some((row) => row.deliveryId === entry.deliveryId)) journal.push(entry);
      const ack = await options.applyThrough(entry);
      if (!ack) return { admittedEntries, hasMore: true };
      expect(ack).toMatchObject(entry);
      expect(durable.get(entry.deliveryId)).toMatchObject(entry);
      options.adoption.applied();
      retained.shift();
      outboxAcks.push(entry);
      admittedEntries++;
    }
    for (let index = 0; index < suffix; index++) {
      const entry = receipt(prefix + owners + index + 1);
      if (!journal.some((row) => row.deliveryId === entry.deliveryId)) journal.push(entry);
    }
    return { admittedEntries, hasMore: false };
  });
  const reconnect = () =>
    new OwnerCommittedDelivery(storage as never, {} as never, {
      client: client as unknown as EngineClient,
      workspace: "handle",
      deadlineMs: 1_000,
      nextRequestId: () => ++requestId,
      host: {
        mode: "device",
        hostId: "host",
        hostEpoch: 1,
        instanceId: "instance",
        connectionId: "connection",
      } as never,
      bounds: { maxBytes: 10_000, maxEvents },
      ownerAdmission: {
        trustedAccount: (accountId: string) => ({ accountId, name: "Owner name" }),
        workspaceIds: new Set([document.workspaceId]),
        maxEntriesPerDrain: 10,
        maxBytesPerDrain: 10_000,
        refusals: new OwnerKnownRefusals(),
        validate: () => ({}) as never,
      },
    });
  return {
    consumer: reconnect(),
    reconnect,
    client,
    store,
    storage,
    journal,
    retained,
    outboxAcks,
    ownerEntries,
    persist,
    nativeTerminal: () => nativeTerminal,
    invalidate: () => {
      current = false;
    },
  };
}

it("holds the local owner entry until native application completes", async () => {
  const f = fixture();
  let markEntered!: () => void, release!: () => void;
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.client.sendLiveApplication.mockImplementationOnce(async (input, event) => {
    markEntered();
    await held;
    return {
      id: input.id,
      result: { status: "applied", ack: { ...f.persist(event.metadata.accepted.receipt) } },
    };
  });
  const running = f.consumer.drain(document);
  await entered;
  expect(f.outboxAcks).toEqual([]);
  expect(f.retained).toEqual(f.ownerEntries);
  release();
  expect(await running).toMatchObject({ kind: "done" });
  expect(f.outboxAcks).toEqual(f.ownerEntries);
  expect(drainOwnerOutbox).toHaveBeenCalledTimes(1);
});

const declaration = { agentId: "trip-agent-hosted", onBehalfOf: null, depth: 0 };

// The host refuses the chosen application calls as settlement-required, and
// every event declares an agent so a retry can be compared whole.
function settlementRequired(
  f: ReturnType<typeof fixture>,
  refusals: (call: number) => boolean,
  { materialized = true, failure }: { materialized?: boolean; failure?: Error } = {},
) {
  const settled: (LiveUpdateReceipt | null)[] = [];
  const next = f.store.nextOwnerApplication.getMockImplementation()!;
  f.store.nextOwnerApplication.mockImplementation((value) => {
    const event = next(value);
    if (!event) return undefined;
    const accepted = { ...event.metadata.accepted };
    return {
      metadata: {
        accepted,
        authorSnapshot: [{ kind: "agent", agentId: declaration.agentId, depth: declaration.depth }],
      },
    };
  });
  f.client.sendRequest.mockImplementation(async (input) => {
    if (input.method === "liveApplication.register")
      return { id: input.id, result: { registrationId: 1 } };
    expect(input.method).toBe("liveApplication.settle");
    const terminal = (input.params as { terminalReceipt: LiveUpdateReceipt | null })
      .terminalReceipt;
    settled.push(terminal);
    if (failure) throw failure;
    if (!isDeepStrictEqual(terminal, f.nativeTerminal()))
      throw new Error("settlement terminal is not current");
    const previous = f.store.ownerDeliveryProgress().adoptionTerminal?.journalCursor ?? 0;
    const empty = (terminal?.journalCursor ?? 0) === previous;
    return {
      id: input.id,
      result: {
        status: "settled",
        settlement: {
          settlementId: empty ? null : `settlement-${settled.length}`,
          previousCursor: previous,
          terminalCursor: terminal?.journalCursor ?? 0,
          applicationCount: empty ? 0 : 1,
          localYDocSequence: 1,
          momentId: "moment-1",
          markdownDigest: "c".repeat(64),
          materialized,
          collectionReconcileRequired: false,
        },
      },
    };
  });
  const apply = f.client.sendLiveApplication.getMockImplementation()!;
  let calls = 0;
  f.client.sendLiveApplication.mockImplementation(async (input, event) =>
    refusals(++calls)
      ? { id: input.id, result: { status: "pending", reason: "settlement-required" } }
      : apply(input, event),
  );
  return settled;
}
const offered = (f: ReturnType<typeof fixture>) =>
  f.client.sendLiveApplication.mock.calls.map(([, event]) => event);
const declared = (cursor: number) => ({
  metadata: {
    accepted: { receipt: receipt(cursor) },
    authorSnapshot: [{ kind: "agent", agentId: declaration.agentId, depth: declaration.depth }],
  },
});

it.each([
  { source: "owner outbox", prefix: 7, owners: 1 },
  { source: "collaborator", prefix: 8, owners: 0 },
])(
  "resumes a handover after losing the $source application reply and recovery ACK",
  async ({ prefix, owners }) => {
    const f = fixture({ prefix, owners, adoptionCursor: 7 }),
      settled = settlementRequired(f, () => false);
    let recoveryLost = false;
    f.client.sendLiveApplication.mockImplementationOnce(async (_input, event) => {
      f.persist(event.metadata.accepted.receipt);
      recoveryLost = true;
      throw new Error("application response lost");
    });
    const readAck = f.client.readLiveApplicationAck.getMockImplementation()!;
    f.client.readLiveApplicationAck.mockImplementation(async (input, identity, signal) => {
      if (recoveryLost) {
        recoveryLost = false;
        throw new Error("recovery ACK unavailable");
      }
      return readAck(input, identity, signal);
    });
    await expect(f.consumer.drain(document)).rejects.toThrow("application response lost");
    expect(settled).toEqual([receipt(7)]);
    expect(f.nativeTerminal()).toEqual(receipt(8));
    expect(f.store.ownerDeliveryProgress().terminal).toEqual(receipt(7));
    expect(f.outboxAcks).toEqual([]);

    // The relay reconnects or restarts with no cached handover settlement.
    const resumed = f.reconnect();
    expect(resumed.adoptionSeedApplied(document)).toBe(false);
    expect(await resumed.drain(document)).toMatchObject({
      kind: "done",
      terminalReceipt: receipt(8),
    });
    expect(f.store.ownerDeliveryProgress().terminal).toEqual(receipt(8));
    expect(drainOwnerOutbox).toHaveBeenCalledTimes(2);
    expect(resumed.adoptionSeedApplied(document)).toBe(true);
    expect(f.outboxAcks).toEqual(f.ownerEntries);
    expect(f.client.sendLiveApplication).toHaveBeenCalledTimes(1);
    expect(settled).toEqual([receipt(7)]);
    expect(await resumed.settle(document)).toMatchObject({ terminalCursor: 8 });
    expect(settled).toEqual([receipt(7), receipt(8)]);
  },
);

it("propagates a failed settlement and keeps the owner entry", async () => {
  const failure = new Error("settle failed");
  const f = fixture({ prefix: 1 }),
    settled = settlementRequired(f, (call) => call === 2, { failure });
  await expect(f.consumer.drain(document)).rejects.toBe(failure);
  expect(settled).toEqual([receipt(1)]);
  expect(offered(f)).toEqual([declared(1), declared(2)]);
  expect(f.outboxAcks).toEqual([]);
  expect(f.retained).toEqual(f.ownerEntries);
});

it("retains a failed native application and retries its original receipt", async () => {
  const f = fixture();
  f.client.sendLiveApplication.mockRejectedValueOnce(new Error("native unavailable"));
  await expect(f.consumer.drain(document)).rejects.toThrow("native unavailable");
  expect(f.outboxAcks).toEqual([]);
  expect(await f.consumer.drain(document)).toMatchObject({ kind: "done" });
  expect(
    f.client.sendLiveApplication.mock.calls.map(([, event]) => event.metadata.accepted.receipt),
  ).toEqual([f.ownerEntries[0], f.ownerEntries[0]]);
});

it("recovers a lost application response from matching durable native evidence", async () => {
  const f = fixture();
  f.client.sendLiveApplication.mockImplementationOnce(async (_input, event) => {
    f.persist(event.metadata.accepted.receipt);
    throw new Error("response lost");
  });
  expect(await f.consumer.drain(document)).toMatchObject({ kind: "done" });
  expect(f.client.sendLiveApplication).toHaveBeenCalledTimes(1);
  expect(f.store.acknowledgeOwnerDeliveryApplication).toHaveBeenCalledTimes(1);
  expect(f.outboxAcks).toEqual(f.ownerEntries);
});

it("does not recover or acknowledge after owner standing changes during application", async () => {
  const f = fixture();
  f.client.sendLiveApplication.mockImplementationOnce(async (_input, event) => {
    f.persist(event.metadata.accepted.receipt);
    f.invalidate();
    throw new Error("response lost");
  });
  await expect(f.consumer.drain(document)).rejects.toThrow("Owner standing changed");
  expect(f.client.readLiveApplicationAck).not.toHaveBeenCalled();
  expect(f.outboxAcks).toEqual([]);
});

it("applies a seed whose acknowledgement reply was lost on the next pass, from its journal row", async () => {
  const f = fixture(),
    seed = f.ownerEntries[0]!;
  vi.mocked(drainOwnerOutbox)
    .mockImplementationOnce(async () => {
      f.journal.push(seed);
      throw new Error("Acknowledgement reply lost.");
    })
    .mockImplementationOnce(async () => ({ admittedEntries: 0, hasMore: false }));
  await expect(f.consumer.drain(document)).rejects.toThrow("Acknowledgement reply lost.");
  expect(f.client.sendLiveApplication).not.toHaveBeenCalled();
  // The queue is empty now, which proves nothing; the pass still applies the journal.
  expect(await f.consumer.drain(document)).toMatchObject({ kind: "done", terminalReceipt: seed });
  expect(
    f.client.sendLiveApplication.mock.calls.map(([, event]) => event.metadata.accepted.receipt),
  ).toEqual([seed]);
});
