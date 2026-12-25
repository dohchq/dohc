import { createHash } from "node:crypto";
import { liveValidation } from "./liveValidation.js";
import { afterAll } from "vitest";
import { expect, it, vi } from "vitest";
import { OwnerKnownRefusals } from "@dohc/workspace-engine-client/owner-ydoc-drainer";
import { drainOwnerOutbox, type OwnerOutboxAdmission } from "./ownerOutboxDelivery.js";
import type {
  LiveUpdateHostApplicationAck,
  LiveUpdateReceipt,
} from "@dohc/live-session-contract/live-update-admission";

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

// The key native gives a divergent adoption's seed (adoption.rs).
const seedKey = (adoptionId: string, sequence: number) => (updateDigest: string) =>
  `owner-adoption:${sha(Buffer.from(JSON.stringify([adoptionId, sequence, updateDigest])))}`;

function fixture(
  maxEntriesPerDrain = 3,
  maxBytesPerDrain = 10_000,
  agentDeclaration?: object,
  firstKey?: (updateDigest: string) => string,
) {
  const base = Buffer.alloc(16_384, 17);
  const binding = {
    workspaceId: "workspace",
    mainVersionId: "main",
    objectId: "object",
    lineageClaimId: sha(base),
    currentPath: "a.md",
    selectorPaths: ["a.md"],
    restoreFenceGeneration: 1,
  };
  const update = (sequence: number) => Buffer.from([sequence]);
  const entries = [1, 3, 7].map((sequence) => ({
    sequence,
    appendKey: sequence === 1 && firstKey ? firstKey(sha(update(sequence))) : `append-${sequence}`,
    deliveryId: `delivery-${sequence}`,
    updateDigest: sha(update(sequence)),
    byteLength: update(sequence).byteLength,
    createdAtMs: sequence,
    personEdit: true,
    ...(sequence === 1 && agentDeclaration ? { agentDeclaration } : {}),
  }));
  const pendingBytes = () => entries.reduce((bytes, entry) => bytes + entry.byteLength, 0);
  const applied = vi.fn();
  const host = {
    mode: "service",
    hostId: "host",
    hostEpoch: 1,
    instanceId: "instance",
    connectionId: "connection",
  };
  const receipts: unknown[] = [];
  const state = { value: "active", retryDeliveryId: null as string | null },
    quarantine = { reason: null as string | null };
  const applyThrough = vi.fn(
    async (receipt: LiveUpdateReceipt): Promise<LiveUpdateHostApplicationAck | null> => {
      return { ...receipt, localYDocSequence: receipt.journalCursor, applicationReplayed: true };
    },
  );
  let requestId = 0;
  const cursor = (snapshot: string, part: string, sequence = 0, offset = 0) => ({
    snapshot,
    part,
    sequence,
    offset,
  });
  const methods: Record<string, string> = {
    "ydoc.ownerOutbox.acknowledge": "liveApplication.acknowledgeOwnerOutbox",
    "ydoc.ownerOutbox.readPending": "liveApplication.readOwnerOutbox",
  };
  const client = {
    sendRequest: vi.fn(
      async (request: { id: number; method: string; params: Record<string, unknown> }) => {
        const method = methods[request.method] ?? request.method;
        if (method === "liveApplication.register")
          return { id: request.id, result: { registrationId: 1 } };
        if (method === "liveApplication.ownerState")
          return {
            id: request.id,
            result: {
              adoptionId: "adoption",
              expectedLocalSequence: 7,
              throughCursor: 0,
              outboxId: "outbox",
              pendingBytes: pendingBytes(),
              outboxState: state.value,
              retryDeliveryId: state.retryDeliveryId,
            },
          };
        if (method === "liveApplication.ownerOutbox")
          return {
            id: request.id,
            result: {
              outboxId: "outbox",
              pendingBytes: pendingBytes(),
              state: state.value,
              retryDeliveryId: state.retryDeliveryId,
            },
          };
        if (method === "liveApplication.acknowledgeOwnerOutbox") {
          const receipt = (
            request.params.receipts as Array<{ deliveryId: string; updateDigest: string }>
          )[0]!;
          expect(receipt).toMatchObject({
            deliveryId: entries[0]!.deliveryId,
            updateDigest: entries[0]!.updateDigest,
          });
          // Native refuses a quarantined queue's receipt unless it is the granted head, which resumes the queue.
          if (state.value === "quarantined") {
            if (state.retryDeliveryId !== receipt.deliveryId)
              throw new Error("A quarantined owner outbox refuses acknowledgement.");
            state.value = "active";
            state.retryDeliveryId = null;
          }
          receipts.push(receipt);
          entries.shift();
          return {
            id: request.id,
            result: {
              acknowledged: 1,
              pendingBytes: pendingBytes(),
              oldestEntryAtMs: entries[0]?.createdAtMs ?? null,
            },
          };
        }
        expect(method).toBe("liveApplication.readOwnerOutbox");
        const snapshot = sha(Buffer.from(JSON.stringify(entries)));
        const requested = request.params.cursor as ReturnType<typeof cursor> | undefined;
        if (requested && requested.snapshot !== snapshot)
          return { id: request.id, result: { kind: "readChanged" } };
        const current = requested ?? cursor(snapshot, "header");
        const firstEntryCursor = entries[0]
          ? cursor(snapshot, "entryHeader", entries[0].sequence)
          : null;
        const entry = entries.find((row) => row.sequence === current.sequence);
        let bytes: Buffer, following: ReturnType<typeof cursor> | null;
        if (current.part === "header") {
          bytes = Buffer.from(
            JSON.stringify({
              outboxId: "outbox",
              binding,
              baseUpdateDigest: sha(base),
              baseByteLength: base.length,
              state: state.value,
              pendingBytes: pendingBytes(),
              pendingEntryCount: entries.length,
              nextSequence: 8,
              oldestEntryAtMs: entries[0]?.createdAtMs ?? null,
              quarantineReason: quarantine.reason,
              observedBinding: null,
              retryDeliveryId: state.retryDeliveryId,
              firstEntryCursor,
              frozenAtRefusedSeed: false,
              checkpointDigest: null,
              recoveryCheckpointDigest: null,
            }),
          );
          following = cursor(snapshot, "base");
        } else if (current.part === "base") {
          bytes = base;
          following = firstEntryCursor;
        } else if (current.part === "entryHeader") {
          bytes = Buffer.from(JSON.stringify(entry));
          following = cursor(snapshot, "update", current.sequence);
        } else {
          bytes = Buffer.from(update(current.sequence));
          const next = entries.find((row) => row.sequence > current.sequence);
          following = next ? cursor(snapshot, "entryHeader", next.sequence) : null;
        }
        const chunk = bytes.subarray(current.offset, current.offset + 1024);
        return {
          id: request.id,
          result: {
            kind: "page",
            ...current,
            totalBytes: bytes.length,
            digest: sha(bytes),
            bytesBase64: chunk.toString("base64"),
            nextCursor:
              current.offset + chunk.length < bytes.length
                ? { ...current, offset: current.offset + chunk.length }
                : following,
          },
        };
      },
    ),
  };
  const storage = {
    workspaces: { owner: () => "owner" },
    resolveCurrentLiveDocumentBinding: () => ({
      kind: "current",
      host,
      binding,
      authority: { principalKind: "owner", principalId: "owner" },
    }),
    readLiveUpdateJournalCut: () => ({
      kind: "cut",
      cut: { checkpoint: { bytes: new Uint8Array([0, 0]) }, suffix: [] },
    }),
    commitLiveUpdateJournal: vi.fn(
      (input: { metadata: { deliveryId: string; updateDigest: string } }) => {
        return {
          result: {
            kind: "accepted",
            receipt: {
              deliveryId: input.metadata.deliveryId,
              updateDigest: input.metadata.updateDigest,
              journalCursor: receipts.length + 1,
              acceptingHostEpoch: 1,
            },
          },
        };
      },
    ),
  };
  const validate = vi.fn<OwnerOutboxAdmission["validate"]>(() => ({}) as never);
  const admission: OwnerOutboxAdmission = {
    trustedAccount: (accountId) => ({ accountId, name: "Owner name" }),
    workspaceIds: new Set(["workspace"]),
    maxEntriesPerDrain,
    maxBytesPerDrain,
    refusals: new OwnerKnownRefusals(),
    validate,
  };
  return {
    entries,
    receipts,
    storage,
    state,
    quarantine,
    client,
    applyThrough,
    validate,
    applied,
    admission,
    run: (options: Partial<Parameters<typeof drainOwnerOutbox>[0]> = {}) =>
      drainOwnerOutbox({
        client: client as never,
        storage: storage as never,
        admission,
        workspace: "handle",
        host: host as never,
        registrationId: 1,
        binding,
        adoption: { adoptionId: "adoption", sequence: 7, applied },
        nextRequestId: () => ++requestId,
        deadlineMs: 30_000,
        assertCurrent() {},
        applyThrough,
        ...options,
      }),
  };
}

it("proves the adoption's seed applied only from the host's verified ACK, before the queue drops it", async () => {
  const f = fixture(1, 10_000, undefined, seedKey("adoption", 7));
  f.validate.mockReturnValueOnce({
    kind: "retry",
    reason: "admission-unavailable",
    waitForCapacity: async () => {},
  });
  expect(await f.run()).toEqual({ admittedEntries: 0, hasMore: true, retryReady: true });
  f.applyThrough.mockResolvedValueOnce(null);
  expect(await f.run()).toEqual({ admittedEntries: 0, hasMore: true });
  f.applyThrough.mockImplementationOnce(
    async (receipt) =>
      ({
        ...receipt,
        localYDocSequence: 1,
        applicationReplayed: true,
        deliveryId: "other",
      }) as LiveUpdateHostApplicationAck,
  );
  await expect(f.run()).rejects.toThrow("ACK identity changed");
  expect(f.applied).not.toHaveBeenCalled();
  f.applied.mockImplementationOnce(() => expect(f.receipts).toEqual([]));
  expect(await f.run()).toEqual({ admittedEntries: 1, hasMore: true });
  expect(f.applied).toHaveBeenCalledTimes(1);
  expect(f.receipts).toMatchObject([{ deliveryId: "delivery-1" }]);
});

it.each([{ agentId: "trip-agent", onBehalfOf: null, depth: 0 }])(
  "uses authenticated account names and refuses another account's metadata (%j)",
  async (declared) => {
    const f = fixture(1, 10_000, declared);
    f.admission.trustedAccount = vi.fn(async (accountId) => ({ accountId, name: "Owner name" }));
    await f.run();
    expect(f.admission.trustedAccount).toHaveBeenCalledWith("owner");
    expect(f.storage.commitLiveUpdateJournal.mock.calls[0]![0]).toMatchObject({
      trustedAccount: { accountId: "owner", name: "Owner name" },
      metadata: {
        authorContext: {
          kind: "account",
          accountId: "owner",
          ...(declared ? { agent: { agentId: "trip-agent", depth: 0 } } : {}),
        },
      },
    });
    const changed = fixture(1, 10_000, declared);
    changed.admission.trustedAccount = () => ({ accountId: "another", name: "Another" });
    await expect(changed.run()).rejects.toThrow("Owner account changed.");
    expect(changed.storage.commitLiveUpdateJournal).not.toHaveBeenCalled();
  },
);

it.each(["capacity-refused"])(
  "quarantines a terminal %s without acknowledging or retrying it",
  async (reason) => {
    const f = fixture(3),
      other = fixture(3);
    // An out-of-memory check answers capacity-refused, and commit refuses the entry the same way.
    if (reason === "capacity-refused")
      f.validate.mockReturnValue({ kind: "refused", reason, source: "final" });
    // Storage maps a final schema refusal to invalid-update.
    if (reason === "invalid-update")
      f.validate.mockReturnValue({ kind: "refused", reason: "invalid-schema", source: "final" });
    f.storage.commitLiveUpdateJournal.mockReturnValue({
      result: { kind: "refused", reason },
    } as never);
    const original = f.client.sendRequest.getMockImplementation()!;
    f.client.sendRequest.mockImplementation(async (request) => {
      if (request.method === "liveApplication.quarantineOwnerOutbox") {
        expect(request.params).toEqual({
          registrationId: 1,
          reason,
          deliveryId: "delivery-1",
          refusalKey: expect.any(String),
        });
        f.state.value = "quarantined";
        f.state.retryDeliveryId = null;
        return { id: request.id, result: { state: "quarantined" } } as never;
      }
      return original(request);
    });
    // A pass visits the stuck document, then another of the owner's documents.
    expect(await f.run()).toEqual({ admittedEntries: 0, hasMore: false });
    expect(await other.run()).toEqual({ admittedEntries: 3, hasMore: false });
    // The refused head's suffix depends on it, so it waits too.
    expect(
      f.storage.commitLiveUpdateJournal.mock.calls.map(([input]) => input.metadata.deliveryId),
    ).toEqual(["delivery-1"]);
    expect(f.entries.map((entry) => entry.deliveryId)).toEqual([
      "delivery-1",
      "delivery-3",
      "delivery-7",
    ]);
    expect(f.applyThrough).not.toHaveBeenCalled();
    expect(f.state.value).toBe("quarantined");
    expect(f.receipts).toEqual([]);
    expect(f.validate).toHaveBeenCalledTimes(1);
    f.storage.commitLiveUpdateJournal.mockClear();
    f.validate.mockClear();
    expect(await f.run()).toEqual({ admittedEntries: 0, hasMore: false });
    expect(await f.run()).toEqual({ admittedEntries: 0, hasMore: false });
    expect(f.validate).not.toHaveBeenCalled();
    expect(f.storage.commitLiveUpdateJournal).not.toHaveBeenCalled();
    expect(
      f.client.sendRequest.mock.calls.filter(
        ([request]) => request.method === "liveApplication.quarantineOwnerOutbox",
      ),
    ).toHaveLength(1);
    expect(f.entries).toHaveLength(3);
  },
);

it("quarantines an entry whose agent declaration names a personal agent without admitting it", async () => {
  const f = fixture(3, 10_000, { agentId: `p-${"a".repeat(26)}`, onBehalfOf: null, depth: 0 });
  const original = f.client.sendRequest.getMockImplementation()!;
  f.client.sendRequest.mockImplementation(async (request) => {
    if (request.method === "liveApplication.quarantineOwnerOutbox") {
      expect(request.params).toEqual({
        registrationId: 1,
        reason: "provenance-refused",
        deliveryId: "delivery-1",
        refusalKey: expect.any(String),
      });
      f.state.value = "quarantined";
      f.state.retryDeliveryId = null;
      return { id: request.id, result: { state: "quarantined" } } as never;
    }
    return original(request);
  });
  expect(await f.run()).toEqual({ admittedEntries: 0, hasMore: false });
  expect(f.validate).not.toHaveBeenCalled();
  expect(f.storage.commitLiveUpdateJournal).not.toHaveBeenCalled();
  expect(f.state.value).toBe("quarantined");
  expect(f.receipts).toEqual([]);
});

// The native outbox's refusal record: another refusal uses up the owner's Try again. Writing a
// refusal again, or one that is no longer its head's own attempt, changes nothing. A fault fails
// the write, or commits it and loses the response.
function quarantinedBy(f: ReturnType<typeof fixture>, faults: Array<"failed" | "lost"> = []) {
  const reasons: string[] = [],
    original = f.client.sendRequest.getMockImplementation()!;
  let recorded: unknown;
  f.client.sendRequest.mockImplementation(async (request) => {
    if (request.method !== "liveApplication.quarantineOwnerOutbox") return original(request);
    const fault = faults.shift(),
      { reason, deliveryId, refusalKey } = request.params;
    if (fault === "failed") throw new Error("Engine unavailable.");
    if (
      refusalKey !== recorded &&
      f.entries[0]?.deliveryId === deliveryId &&
      (f.state.value !== "quarantined" || f.state.retryDeliveryId === deliveryId)
    ) {
      reasons.push(reason as string);
      recorded = refusalKey;
      f.state.value = "quarantined";
      f.state.retryDeliveryId = null;
      f.quarantine.reason = reason as string;
    }
    if (fault === "lost") throw new Error("Engine response lost.");
    return { id: request.id, result: { quarantined: true } } as never;
  });
  return reasons;
}
const refuseOnce = (f: ReturnType<typeof fixture>) => {
  f.validate.mockReturnValueOnce({ kind: "refused", reason: "invalid-schema", source: "final" });
  f.storage.commitLiveUpdateJournal.mockReturnValueOnce({
    result: { kind: "refused", reason: "invalid-update" },
  } as never);
};

// The relay's records of server-held refusals, one per queue of each store. Recording the same refusal again changes nothing.
type Store = { replicationEpoch: string; streamIdentity: string };
type KeptRow = {
  identity: Store;
  outboxId: string;
  reason: string;
  headDeliveryId: string;
  refusalKey: string;
};
const store = { replicationEpoch: "epoch", streamIdentity: "stream" };
// The key of a queue's row in the store of `identity`.
const at = (outboxId: string, identity: Store = store) =>
  JSON.stringify([identity.replicationEpoch, identity.streamIdentity, outboxId]);
function keptOnServer(
  f: ReturnType<typeof fixture>,
  rows = new Map<string, KeptRow>(),
  identity: Store = store,
) {
  Object.assign(f.admission, { keptOnServer: identity });
  Object.assign(f.storage, {
    recordServiceKeptEdits: vi.fn((input: KeptRow) => {
      const key = at(input.outboxId, input.identity);
      if (rows.get(key)?.refusalKey !== input.refusalKey) rows.set(key, input);
    }),
    readServiceKeptEdits: (queue: { identity: Store; outboxId: string }) =>
      rows.get(at(queue.outboxId, queue.identity)) ?? null,
    forgetServiceKeptEdits: vi.fn((queue: { identity: Store; outboxId: string }) => {
      rows.delete(at(queue.outboxId, queue.identity));
    }),
  });
  return rows;
}

// Proves: a server-held quarantine always has a record its owner can find. The
// record is written before the engine's quarantine, so a reply lost between
// them, a cancellation or a crash leaves it; a record lost anyway is rebuilt
// from the engine's queue on the next pass. A record whose quarantine never
// reached the engine goes once the queue delivers.
it("leaves no server-held quarantine without its record, whatever is lost between them", async () => {
  const f = fixture(3),
    rows = keptOnServer(f);
  quarantinedBy(f, ["lost"]);
  refuseOnce(f);
  await expect(f.run()).rejects.toThrow("Engine response lost.");
  expect(f.state.value).toBe("quarantined");
  expect(rows.get(at("outbox"))).toMatchObject({
    reason: "invalid-update",
    headDeliveryId: "delivery-1",
  });
  // The relay restarts having lost the record and every refusal it received.
  rows.clear();
  Object.assign(f.admission, { refusals: new OwnerKnownRefusals() });
  expect(await f.run()).toEqual({ admittedEntries: 0, hasMore: false });
  expect(rows.get(at("outbox"))).toMatchObject({
    reason: "invalid-update",
    headDeliveryId: "delivery-1",
  });
  const rebuilt = rows.get(at("outbox"))!.refusalKey;
  expect(await f.run()).toEqual({ admittedEntries: 0, hasMore: false });
  expect(rows.get(at("outbox"))!.refusalKey).toBe(rebuilt);
  expect(f.validate).toHaveBeenCalledTimes(1);
  expect(f.receipts).toEqual([]);

  const healed = fixture(3),
    kept = keptOnServer(healed);
  quarantinedBy(healed, ["failed"]);
  refuseOnce(healed);
  await expect(healed.run()).rejects.toThrow("Engine unavailable.");
  expect(healed.state.value).toBe("active");
  expect(kept.size).toBe(1);
  // After a restart a later validator accepts the head, so the queue delivers and its record goes.
  Object.assign(healed.admission, { refusals: new OwnerKnownRefusals() });
  expect(await healed.run()).toEqual({ admittedEntries: 3, hasMore: false });
  expect(kept.size).toBe(0);
});

afterAll(async () => {
  await liveValidation.close();
});
