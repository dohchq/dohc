import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppBackendJson } from "@dohc/security-contract/app-backend";
import type { DatasetOperation } from "@dohc/security-contract/dataset";
import {
  MAX_OFFLINE_WRITES_PER_TABLE,
  type OfflineCollectionWritesChange,
  type OfflineCollectionWritesSaved,
  type PersistedOfflineWrite,
} from "../ipc/offlineCollectionWritesContract";
import { deferred, type Deferred } from "../testing/deferred";
import { admitCollectionChanges, openCollectionChangeShell } from "./collectionChangeShells";
import type { TransactionalField } from "./transactionalCollectionModel";
import type { TransactionalInvoke } from "./TransactionalCollectionPage";
import {
  clearOfflineWriteQueues,
  handleOfflineWriteSessionChange,
  holdsTable,
  onAccountChanged,
  resetWriteQueuesForTests,
  seedOfflineWriteSessionKey,
  settleTableSaves,
  tableChangesAtRisk,
  writeQueueFor,
  type WriteQueueHost,
} from "./transactionalWriteQueue";

// The changes of a Collection on a server, from the moment they are made until the server confirms them, over
// dohc closing at any point between. `disk` is what this computer's file holds; `sent` is what left for the server.
const scope = JSON.stringify(["w", "list", "table"]);
const name: TransactionalField = {
  fieldId: "name",
  name: "Name",
  type: "text",
  required: false,
  unique: false,
};
const operations = (["read", "edit", "create", "delete"] as const).map(
  (kind): DatasetOperation => ({
    operationId: kind,
    name: kind,
    label: kind,
    kind,
    access: "owner",
    readOnly: kind === "read",
    tableId: "table",
    fieldIds: kind === "delete" ? [] : ["name"],
  }),
);
const refused = (code: string, words = code) =>
  Object.assign(new Error(words), {
    code: "operation_refused",
    refusal: { code, message: words },
  });
type Sent = { request: TransactionalInvoke; answer: Deferred<{ result: AppBackendJson }> };

/** One computer, whose file outlives the window. */
function computer() {
  const disk = new Map<string, PersistedOfflineWrite>(),
    removed = new Set<string>(),
    puts: PersistedOfflineWrite[][] = [];
  let saving: (() => Promise<unknown>) | undefined;
  let notKept: (entry: PersistedOfflineWrite) => string | undefined = () => undefined;
  return {
    disk,
    removed,
    puts,
    entries: () => [...disk.values()],
    /** What each save waits for before it reaches the file. */
    hold: (by?: () => Promise<unknown>) => (saving = by),
    refuse: (by: typeof notKept) => (notKept = by),
    async save({
      put,
      remove,
    }: OfflineCollectionWritesChange): Promise<OfflineCollectionWritesSaved> {
      for (const key of remove) removed.add(key);
      await saving?.();
      puts.push(put);
      const left: OfflineCollectionWritesSaved["notKept"] = [];
      for (const key of remove) disk.delete(key);
      for (const entry of put) {
        if (removed.has(entry.key)) continue;
        const reason =
          notKept(entry) ??
          (!disk.has(entry.key) && disk.size >= MAX_OFFLINE_WRITES_PER_TABLE ? "full" : undefined);
        if (reason) left.push({ key: entry.key, reason });
        else disk.set(entry.key, structuredClone(entry));
      }
      return {
        notKept: left,
        gone: put.map(({ key }) => key).filter((key) => removed.has(key)),
      };
    },
  };
}
type Computer = ReturnType<typeof computer>;

function windowOn(
  pc: Computer,
  overrides: Partial<WriteQueueHost> = {},
  { table = scope, read = true } = {},
) {
  const sent: Sent[] = [];
  const base = {
    workspaceId: "w",
    datasetId: "list",
    revision: 1,
    revisionSha256: "a".repeat(64),
    tableName: "People",
    fields: [name],
    operations,
    offline: false,
    onServer: true,
    allowOfflineQueue: true,
    saveChanges: (change: OfflineCollectionWritesChange) => pc.save(change),
    checkChanges: vi.fn(async () => ({
      serverOnline: true,
      otherEpoch: [] as string[],
      gone: [] as string[],
    })),
    invoke: vi.fn((request: TransactionalInvoke) => {
      const answer: Sent["answer"] = deferred();
      sent.push({ request, answer });
      return answer.promise;
    }),
    onError: vi.fn(),
    onSettled: vi.fn(),
    confirmed: vi.fn(),
    dropped: vi.fn(() => false),
    unconfirmed: vi.fn(),
    read: vi.fn(),
    describe: vi.fn(),
  } satisfies WriteQueueHost;
  const given = { ...base, ...overrides } as typeof base;
  const queue = writeQueueFor(table),
    page = queue.page();
  page.sync(given);
  const close = page.open();
  if (read) queue.hydrateOfflineWrites(pc.entries());
  return { ...given, queue, page, sent, close };
}
const openWindow = () => {
  openCollectionChangeShell("w", { onError: vi.fn(), onSettled: vi.fn(), onNotice: vi.fn() });
  admitCollectionChanges("w");
};
/** dohc ends here, with whatever the file holds, and starts again. Main forgets what was removed. */
const kill = (pc: Computer) => {
  pc.removed.clear();
  resetWriteQueuesForTests();
  openWindow();
};
const edit = (value: string, record = 1, version = 1) => ({
  kind: "edit" as const,
  record: { id: record, version, values: {} },
  operationId: "edit",
  values: { name: { value, under: name } },
  label: "Saved the edit",
});
const create = (value: string) => ({
  kind: "create" as const,
  record: null,
  operationId: "create",
  values: { name: { value, under: name } },
  label: "Created a record",
});
const valuesOf = (entry: { values: Readonly<Record<string, { value: AppBackendJson }>> }) =>
  entry.values.name?.value;
const seen = (queue: ReturnType<typeof writeQueueFor>) =>
  queue.attention().map((item) => {
    if (item.kind === "unconfirmed" || item.kind === "waiting")
      return [item.kind, valuesOf(item.write)];
    if (item.kind === "record") return ["record", valuesOf(item), item.uncertain === true];
    return item.kind === "held" ? ["held", item.value, item.uncertain === true] : [item.kind];
  });
/** The request key of a window's first change. */
const keyOf = (opened: { sent: Sent[] }) => opened.sent[0]!.request.idempotencyKey;
const canNotKeep = (onError: { mock: { calls: unknown[][] } }) =>
  onError.mock.calls.filter(([words]) => String(words).includes("can't keep"));
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

beforeEach(openWindow);
afterEach(() => {
  vi.useRealTimers();
  resetWriteQueuesForTests();
});

describe("a change is on this computer before it leaves", () => {
  it("sends nothing until the file holds the change with its request", async () => {
    const pc = computer(),
      gate = deferred<void>();
    pc.hold(() => gate.promise);
    const { queue, sent } = windowOn(pc);
    queue.enqueue(create("Lisbon"));
    await tick();
    expect(sent).toHaveLength(0);
    expect(tableChangesAtRisk().some((risk) => !risk.safe)).toBe(true);
    gate.resolve();
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(pc.entries()).toMatchObject([
      { kind: "create", uncertain: true, sentRequest: sent[0]!.request },
    ]);
    sent[0]!.answer.resolve({ result: { id: 9 } });
    await vi.waitFor(() => expect(pc.disk.size).toBe(0));
    expect(queue.size).toBe(0);
    expect(tableChangesAtRisk()).toEqual([]);
  });

  it.each([
    ["the account's storage is full", () => Object.assign(new Error("full"), { status: 413 })],
    ["the server fails", () => Object.assign(new Error("500"), { status: 500 })],
    ["the answer is lost", () => new TypeError("fetch failed")],
    ["no answer ever comes", () => null],
  ])("shows a new row and an edit again after dohc dies when %s", async (_, failure) => {
    const pc = computer(),
      first = windowOn(pc);
    first.queue.enqueue(create("Lisbon"));
    first.queue.enqueue(edit("Porto"));
    await vi.waitFor(() => expect(first.sent).toHaveLength(1));
    const cause = failure();
    if (cause) {
      first.sent[0]!.answer.reject(cause);
      await vi.waitFor(() => expect(first.sent).toHaveLength(2));
      first.sent[1]!.answer.reject(cause);
      await vi.waitFor(() => expect(first.queue.attention()).toHaveLength(2));
    } else await vi.waitFor(() => expect(pc.disk.size).toBe(2));
    const keys = pc.entries().map((entry) => entry.key);
    kill(pc);
    const next = windowOn(pc);
    await tick();
    expect(next.sent).toHaveLength(0);
    expect(seen(next.queue)).toEqual([
      ["unconfirmed", "Lisbon"],
      ["unconfirmed", "Porto"],
    ]);
    // Nothing is lost by closing again.
    expect(tableChangesAtRisk()).toEqual([]);
    // Try again repeats the request that may have run, so the server answers it from its receipt.
    for (const item of next.queue.attention())
      if (item.kind === "unconfirmed") next.queue.retry(item.write.id);
    await vi.waitFor(() => expect(next.sent).toHaveLength(1));
    expect(next.sent[0]!.request).toEqual(first.sent[0]!.request);
    next.sent[0]!.answer.resolve({ result: { id: 9 } });
    await vi.waitFor(() => expect(next.sent).toHaveLength(2));
    expect(next.sent.map(({ request }) => request.idempotencyKey)).toEqual(keys);
    next.sent[1]!.answer.resolve({ result: { id: 1, version: 2 } });
    await vi.waitFor(() => expect(pc.disk.size).toBe(0));
  });

  it("never brings back a change the server confirmed, though its removal never reached the file", async () => {
    const pc = computer(),
      first = windowOn(pc);
    first.queue.enqueue(create("Lisbon"));
    await vi.waitFor(() => expect(first.sent).toHaveLength(1));
    pc.hold(() => new Promise(() => undefined));
    first.sent[0]!.answer.resolve({ result: { id: 9 } });
    await vi.waitFor(() => expect(first.queue.size).toBe(0));
    // The page reads the file again before it is written.
    first.queue.hydrateOfflineWrites(pc.entries());
    expect(first.queue.size).toBe(0);
    kill(pc);
    pc.hold();
    // After a kill it shows as not confirmed, and Try again carries the same key, so nothing is added twice.
    const next = windowOn(pc);
    expect(seen(next.queue)).toEqual([["unconfirmed", "Lisbon"]]);
    expect(next.sent).toHaveLength(0);
  });
});

describe("a change this computer can't keep still goes out", () => {
  it("sends after a failed save, says so once, and saves again on Try again", async () => {
    const pc = computer();
    let broken = true;
    pc.hold(async () => {
      if (broken) throw new Error("EACCES");
    });
    const { queue, sent, onError } = windowOn(pc);
    queue.enqueue(edit("a"));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    queue.enqueue(edit("b", 2));
    await tick();
    const said = onError.mock.calls.filter(([words]) => String(words).includes("can't keep"));
    expect(said).toHaveLength(1);
    expect(tableChangesAtRisk().filter((risk) => !risk.safe)).not.toEqual([]);
    broken = false;
    (said[0]![2] as () => void)();
    await vi.waitFor(() => expect(pc.disk.size).toBe(2));
  });

  it("waits two seconds for a disk that hangs, then sends, and later changes don't wait", async () => {
    vi.useFakeTimers();
    const pc = computer();
    pc.hold(() => new Promise(() => undefined));
    const { queue, sent, onError } = windowOn(pc);
    queue.enqueue(edit("a"));
    await vi.advanceTimersByTimeAsync(1_900);
    expect(sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(200);
    expect(sent).toHaveLength(1);
    expect(onError.mock.calls.some(([words]) => String(words).includes("can't keep"))).toBe(true);
    queue.enqueue(edit("b", 2));
    sent[0]!.answer.resolve({ result: { id: 1, version: 2 } });
    await vi.advanceTimersByTimeAsync(10);
    expect(sent).toHaveLength(2);
  });

  it("sends a change that doesn't fit, and keeps the ones that do", async () => {
    const pc = computer();
    pc.refuse((entry) => (valuesOf(entry) === "long" ? "This change is too long." : undefined));
    const { queue, sent, onError } = windowOn(pc);
    queue.enqueue(edit("long"));
    queue.enqueue(edit("short", 2));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(pc.entries().map(valuesOf)).toEqual(["short"]);
    expect(onError.mock.calls.some(([words]) => String(words).includes("can't keep"))).toBe(true);
    const unsafe = tableChangesAtRisk().filter((risk) => !risk.safe);
    expect(unsafe).toHaveLength(1);
    sent[0]!.answer.resolve({ result: { id: 1, version: 2 } });
    await vi.waitFor(() => expect(sent).toHaveLength(2));
  });

  it("saves many changes at once in calls main takes", async () => {
    const pc = computer(),
      { queue, sent, onError } = windowOn(pc);
    for (let at = 0; at < 201; at++) queue.enqueue(create(`Row ${at}`));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(pc.disk.size).toBe(200);
    expect(Math.max(...pc.puts.map((put) => put.length))).toBeLessThanOrEqual(200);
    expect(canNotKeep(onError)).toHaveLength(1);
    // The one there was no room for is kept as soon as another goes.
    sent[0]!.answer.resolve({ result: { id: 9 } });
    await vi.waitFor(() => expect(pc.entries().map(valuesOf)).toContain("Row 200"));
    kill(pc);
    const next = windowOn(pc);
    // Every row is back, in the order the person made them.
    expect(seen(next.queue).map(([, value]) => value)).toEqual(
      Array.from({ length: 200 }, (_, at) => `Row ${at + 1}`),
    );
  });
});

describe("a save that fails or hangs", () => {
  /** Each save waits until the test lets it through or fails it. */
  const gated = (pc: Computer) => {
    const gates: Array<Deferred<void>> = [];
    pc.hold(() => {
      const gate = deferred<void>();
      gates.push(gate);
      return gate.promise;
    });
    return gates;
  };

  it("is made again when a later one works, and the notice stays until the file holds it", async () => {
    const pc = computer(),
      gates = gated(pc),
      { queue, onError, onSettled } = windowOn(pc, { offline: true });
    queue.enqueue(create("Lisbon"));
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    queue.enqueue(create("Porto"));
    await vi.waitFor(() => expect(gates).toHaveLength(2));
    gates[0]!.reject(new Error("EPERM"));
    await vi.waitFor(() => expect(canNotKeep(onError)).toHaveLength(1));
    const identity = canNotKeep(onError)[0]![3];
    gates[1]!.resolve();
    await vi.waitFor(() => expect(gates).toHaveLength(3));
    expect(pc.entries().map(valuesOf)).toEqual(["Porto"]);
    expect(onSettled).not.toHaveBeenCalledWith(identity);
    gates[2]!.resolve();
    await vi.waitFor(() => expect(onSettled).toHaveBeenCalledWith(identity));
    expect(pc.disk.size).toBe(2);
  });

  it("never leaves a discarded change to go by itself after a restart", async () => {
    const pc = computer(),
      first = windowOn(pc, { offline: true });
    const id = first.queue.enqueue(create("Lisbon"));
    await vi.waitFor(() => expect(pc.disk.size).toBe(1));
    const gates = gated(pc);
    first.queue.discardQueued(id);
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    first.queue.enqueue(create("Porto"));
    await vi.waitFor(() => expect(gates).toHaveLength(2));
    pc.hold();
    gates[0]!.reject(new Error("EPERM"));
    await tick();
    gates[1]!.resolve();
    await vi.waitFor(() => expect(pc.entries().map(valuesOf)).toEqual(["Porto"]));
    kill(pc);
    const next = windowOn(pc);
    await vi.waitFor(() => expect(next.sent).toHaveLength(1));
    expect(next.sent[0]!.request.input).toEqual({ values: { name: "Porto" } });
  });

  it("is said of a change that waits offline too, and Try again saves it", async () => {
    vi.useFakeTimers();
    const pc = computer();
    pc.hold(() => new Promise(() => undefined));
    const { queue, onError } = windowOn(pc, { offline: true });
    queue.enqueue(create("Lisbon"));
    await vi.advanceTimersByTimeAsync(2_100);
    expect(canNotKeep(onError)).toHaveLength(1);
    // Still hanging: it says so again.
    (canNotKeep(onError)[0]![2] as () => void)();
    await vi.advanceTimersByTimeAsync(2_100);
    expect(canNotKeep(onError)).toHaveLength(2);
    pc.hold();
    (canNotKeep(onError)[1]![2] as () => void)();
    await vi.advanceTimersByTimeAsync(10);
    expect(pc.disk.size).toBe(1);
  });

  it("says nothing more when an older one fails or has no room after a newer one worked", async () => {
    const pc = computer(),
      gates = gated(pc),
      { queue } = windowOn(pc, { offline: true });
    pc.refuse((entry) => (valuesOf(entry) === "long" ? "This change is too long." : undefined));
    const id = queue.enqueue(edit("long"));
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    // The same change, shorter now: main answers for the newer save first.
    Object.assign(queue.find(id)!, { values: { name: { value: "short", under: name } } });
    queue.dismissRecord(-1);
    await vi.waitFor(() => expect(gates).toHaveLength(2));
    gates[1]!.resolve();
    await vi.waitFor(() => expect(pc.entries().map(valuesOf)).toEqual(["short"]));
    gates[0]!.resolve();
    await tick();
    expect(queue.delivery("w")).toBe("waiting");
  });
});

describe("a save that hangs or loses its turn", () => {
  const persist = () => tableChangesAtRisk().filter(({ key }) => key.includes(":persist"));

  it("no longer holds quitting once Try again saved the change", async () => {
    vi.useFakeTimers();
    const pc = computer();
    pc.hold(() => new Promise(() => undefined));
    const { queue, onError } = windowOn(pc, { offline: true });
    queue.enqueue(create("Lisbon"));
    await vi.advanceTimersByTimeAsync(2_100);
    expect(persist()).toHaveLength(1);
    pc.hold();
    (canNotKeep(onError)[0]![2] as () => void)();
    await vi.advanceTimersByTimeAsync(10);
    expect(pc.disk.size).toBe(1);
    expect(persist()).toEqual([]);
  });

  it("is made again for a discarded change when a later save works", async () => {
    vi.useFakeTimers();
    const pc = computer(),
      { queue } = windowOn(pc, { offline: true });
    const id = queue.enqueue(create("Lisbon"));
    await vi.advanceTimersByTimeAsync(10);
    pc.hold(() => new Promise(() => undefined));
    queue.discardQueued(id);
    await vi.advanceTimersByTimeAsync(2_100);
    pc.hold();
    queue.enqueue(create("Porto"));
    await vi.advanceTimersByTimeAsync(10);
    expect(pc.entries().map(valuesOf)).toEqual(["Porto"]);
    expect(persist()).toEqual([]);
  });

  it("is made again when it failed for a change main had already let go of", async () => {
    const pc = computer(),
      gates: Array<Deferred<void>> = [];
    const { queue } = windowOn(pc, { offline: true });
    const id = queue.enqueue(create("Lisbon"));
    await vi.waitFor(() => expect(pc.disk.size).toBe(1));
    pc.hold(() => {
      const gate = deferred<void>();
      gates.push(gate);
      return gate.promise;
    });
    // A longer save is out as the person discards the change.
    Object.assign(queue.find(id)!, { values: { name: { value: "Lisbon 2", under: name } } });
    queue.dismissRecord(-1);
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    queue.discardQueued(id);
    await vi.waitFor(() => expect(gates).toHaveLength(2));
    // Main answers the first as gone, then can't write the removal.
    gates[0]!.resolve();
    await tick();
    gates[1]!.reject(new Error("EPERM"));
    await tick();
    expect(persist()).toHaveLength(1);
    pc.hold();
    queue.enqueue(create("Porto"));
    await vi.waitFor(() => expect(pc.entries().map(valuesOf)).toEqual(["Porto"]));
  });

  /** Each save waits for its own gate. */
  const gated = (pc: Computer) => {
    const gates: Array<Deferred<void>> = [];
    pc.hold(() => {
      const gate = deferred<void>();
      gates.push(gate);
      return gate.promise;
    });
    return gates;
  };

  it("asks again to forget a discarded change when the removal fails before an older save is answered", async () => {
    const pc = computer();
    // It is in the file from before.
    const { queue } = windowOn(pc, { offline: true });
    const id = queue.enqueue(create("Lisbon"));
    await vi.waitFor(() => expect(pc.disk.size).toBe(1));
    const gates = gated(pc);
    Object.assign(queue.find(id)!, { values: { name: { value: "Lisbon 2", under: name } } });
    queue.dismissRecord(-1);
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    queue.discardQueued(id);
    await vi.waitFor(() => expect(gates).toHaveLength(2));
    gates[1]!.reject(new Error("EPERM"));
    await tick();
    pc.hold();
    // Main answers the older one last: it wrote nothing, as the change is gone.
    gates[0]!.resolve();
    await vi.waitFor(() => expect(pc.disk.size).toBe(0));
    expect(persist()).toEqual([]);
  });

  it("keeps saying a discarded change may come back while its removal hangs, though an older save worked", async () => {
    vi.useFakeTimers();
    const pc = computer();
    const { queue, onError, onSettled } = windowOn(pc, { offline: true });
    const id = queue.enqueue(create("Lisbon"));
    await vi.advanceTimersByTimeAsync(10);
    const gates = gated(pc);
    queue.enqueue(create("Porto"));
    await vi.advanceTimersByTimeAsync(10);
    queue.discardQueued(id);
    await vi.advanceTimersByTimeAsync(2_100);
    expect(onError).toHaveBeenCalledTimes(1);
    gates[0]!.resolve();
    await vi.advanceTimersByTimeAsync(10);
    expect(onSettled).not.toHaveBeenCalledWith(onError.mock.calls[0]![3]);
    expect(persist()).toHaveLength(1);
    // The next save that works takes the removal with it.
    pc.hold();
    queue.enqueue(create("Faro"));
    await vi.advanceTimersByTimeAsync(10);
    expect(pc.entries().map(valuesOf)).toEqual(["Porto", "Faro"]);
    expect(onSettled).toHaveBeenCalledWith(onError.mock.calls[0]![3]);
    expect(persist()).toEqual([]);
  });

  it("says nothing of a save that hangs once a newer one kept the change", async () => {
    vi.useFakeTimers();
    const pc = computer(),
      gates = gated(pc);
    const { queue, onError } = windowOn(pc, { offline: true });
    const id = queue.enqueue(create("Lisbon"));
    await vi.advanceTimersByTimeAsync(10);
    Object.assign(queue.find(id)!, { values: { name: { value: "Porto", under: name } } });
    queue.dismissRecord(-1);
    await vi.advanceTimersByTimeAsync(10);
    gates[1]!.resolve();
    await vi.advanceTimersByTimeAsync(2_100);
    expect(pc.entries().map(valuesOf)).toEqual(["Porto"]);
    expect(onError).not.toHaveBeenCalled();
    gates[0]!.reject(new Error("EPERM"));
    await vi.advanceTimersByTimeAsync(10);
    expect(onError).not.toHaveBeenCalled();
    expect(queue.delivery("w")).toBe("waiting");
  });

  it("never counts an older save over a newer one that had no room", async () => {
    const pc = computer(),
      gates: Array<Deferred<void>> = [];
    pc.hold(() => {
      const gate = deferred<void>();
      gates.push(gate);
      return gate.promise;
    });
    pc.refuse((entry) => (valuesOf(entry) === "long" ? "This change is too long." : undefined));
    const { queue } = windowOn(pc, { offline: true });
    const id = queue.enqueue(create("short"));
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    Object.assign(queue.find(id)!, { values: { name: { value: "long", under: name } } });
    queue.dismissRecord(-1);
    await vi.waitFor(() => expect(gates).toHaveLength(2));
    gates[1]!.resolve();
    await vi.waitFor(() => expect(queue.delivery("w")).toBe("attention"));
    gates[0]!.resolve();
    await tick();
    expect(queue.delivery("w")).toBe("attention");
  });
});

describe("a change goes at most once", () => {
  it("asks the server again when the connection dropped while it was asking", async () => {
    const pc = computer(),
      asked: Array<Deferred<{ serverOnline: boolean; otherEpoch: string[]; gone: string[] }>> = [],
      checkChanges = vi.fn(() => {
        const answer: (typeof asked)[number] = deferred();
        asked.push(answer);
        return answer.promise;
      });
    const opened = windowOn(pc, { offline: true, checkChanges });
    opened.queue.enqueue(create("Lisbon"));
    await vi.waitFor(() => expect(pc.disk.size).toBe(1));
    opened.page.sync({ ...opened, offline: false });
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    opened.page.sync({ ...opened, offline: true });
    asked[0]!.resolve({ serverOnline: true, otherEpoch: [], gone: [] });
    await tick();
    // The server was restored from a backup meanwhile.
    opened.page.sync({ ...opened, offline: false });
    await vi.waitFor(() => expect(asked).toHaveLength(2));
    asked[1]!.resolve({ serverOnline: true, otherEpoch: [...pc.disk.keys()], gone: [] });
    await vi.waitFor(() => expect(seen(opened.queue)).toEqual([["record", "Lisbon", false]]));
    expect(opened.sent).toHaveLength(0);
  });

  it("asks the server again when the connection dropped while the change was being saved", async () => {
    const pc = computer(),
      opened = windowOn(pc, { offline: true });
    opened.queue.enqueue(create("Lisbon"));
    await vi.waitFor(() => expect(pc.disk.size).toBe(1));
    const gate = deferred<void>();
    pc.hold(() => gate.promise);
    opened.page.sync({ ...opened, offline: false });
    await vi.waitFor(() => expect(opened.checkChanges).toHaveBeenCalledTimes(1));
    await tick();
    opened.page.sync({ ...opened, offline: true });
    opened.checkChanges.mockResolvedValue({
      serverOnline: true,
      otherEpoch: [...pc.disk.keys()],
      gone: [],
    });
    opened.page.sync({ ...opened, offline: false });
    gate.resolve();
    await vi.waitFor(() => expect(seen(opened.queue)).toEqual([["record", "Lisbon", false]]));
    expect(opened.sent).toHaveLength(0);
  });

  it("asks again about every change once a check found the server out of reach", async () => {
    const pc = computer(),
      before = windowOn(pc, { offline: true });
    before.queue.enqueue(create("Lisbon"));
    before.queue.enqueue(create("Porto"));
    await vi.waitFor(() => expect(pc.disk.size).toBe(2));
    const [lisbon, porto] = pc.entries();
    pc.disk.delete(porto!.key);
    kill(pc);
    const now = windowOn(pc, {}, { read: false });
    now.queue.enqueue(edit("Faro"));
    await vi.waitFor(() => expect(now.sent).toHaveLength(1));
    now.queue.hydrateOfflineWrites([lisbon!]);
    await vi.waitFor(() => expect(now.checkChanges).toHaveBeenCalledTimes(1));
    await tick();
    // The server goes away as the second one asks, and comes back from a backup.
    now.checkChanges.mockResolvedValueOnce({ serverOnline: false, otherEpoch: [], gone: [] });
    now.queue.hydrateOfflineWrites([lisbon!, porto!]);
    await vi.waitFor(() => expect(now.checkChanges).toHaveBeenCalledTimes(2));
    await tick();
    now.checkChanges.mockResolvedValue({
      serverOnline: true,
      otherEpoch: [lisbon!.key, porto!.key],
      gone: [],
    });
    now.sent[0]!.answer.resolve({ result: { id: 1, version: 2 } });
    await tick();
    now.page.readShown(now.page.readStarted(), []);
    await vi.waitFor(() =>
      expect(seen(now.queue).filter(([kind]) => kind === "record")).toHaveLength(2),
    );
    expect(now.sent).toHaveLength(1);
  });

  it.each([
    ["discarded", true],
    ["discarded, with no version in the newest receipt", false],
  ])(
    "never saves an older edit over a newer one when the change before it is %s",
    async (_, versioned) => {
      const pc = computer(),
        before = windowOn(pc);
      before.queue.enqueue(edit("oldest", 1, 2));
      await vi.waitFor(() => expect(before.sent).toHaveLength(1));
      before.sent[0]!.answer.reject(new Error("lost"));
      await vi.waitFor(() => expect(before.queue.attention()).toHaveLength(1));
      before.page.sync({ ...before, offline: true });
      before.queue.enqueue(edit("middle", 1, 2));
      await vi.waitFor(() => expect(pc.disk.size).toBe(2));
      const kept = pc.entries();
      kill(pc);
      const now = windowOn(pc, {}, { read: false });
      now.queue.enqueue(edit("newest", 1, 2));
      await vi.waitFor(() => expect(now.sent).toHaveLength(1));
      now.sent[0]!.answer.resolve({ result: versioned ? { id: 1, version: 3 } : { id: 1 } });
      await tick();
      now.queue.hydrateOfflineWrites(kept);
      const oldest = now.queue.attention().find((item) => item.kind === "unconfirmed");
      if (oldest?.kind !== "unconfirmed") throw new Error("the oldest change is not here");
      now.queue.discard(oldest.write.id);
      now.page.readShown(now.page.readStarted(), [
        { id: 1, version: 3, values: { name: "newest" } },
      ]);
      await vi.waitFor(() => expect(now.sent).toHaveLength(2));
      expect(now.sent[1]!.request.input).toMatchObject({
        values: { name: "middle" },
        expectedVersion: 2,
      });
    },
  );

  it("never sends a change another window discarded while an earlier one was out", async () => {
    const pc = computer(),
      opened = windowOn(pc);
    for (const value of ["Lisbon", "Porto"]) opened.queue.enqueue(create(value));
    for (const at of [0, 1]) {
      await vi.waitFor(() => expect(opened.sent).toHaveLength(at + 1));
      opened.sent[at]!.answer.reject(new Error("lost"));
    }
    await vi.waitFor(() => expect(opened.queue.attention()).toHaveLength(2));
    for (const item of opened.queue.attention())
      if (item.kind === "unconfirmed") opened.queue.retry(item.write.id);
    await vi.waitFor(() => expect(opened.sent).toHaveLength(3));
    await pc.save({ put: [], remove: [opened.sent[1]!.request.idempotencyKey] });
    opened.sent[2]!.answer.resolve({ result: { id: 9 } });
    await vi.waitFor(() => expect(opened.queue.size).toBe(0));
    expect(opened.sent).toHaveLength(3);
  });

  it.each([
    ["with", { id: 1, version: 3 }],
    ["without", { id: 1 }],
  ])(
    "an edit from before the restart never overwrites a newer one, whose answer came %s a version",
    async (_, result) => {
      const pc = computer(),
        first = windowOn(pc, { offline: true });
      first.queue.enqueue(edit("older", 1, 2));
      await vi.waitFor(() => expect(pc.disk.size).toBe(1));
      const kept = pc.entries();
      kill(pc);
      // The file is read late, after the person has typed over the record.
      const next = windowOn(pc, {}, { read: false });
      next.queue.enqueue(edit("newer", 1, 2));
      await vi.waitFor(() => expect(next.sent).toHaveLength(1));
      next.queue.hydrateOfflineWrites(kept);
      next.sent[0]!.answer.resolve({ result });
      await tick();
      next.page.readShown(next.page.readStarted(), [{ id: 1, version: 3, values: {} }]);
      await vi.waitFor(() => expect(next.sent).toHaveLength(2));
      // The version it was made on, so the server refuses it.
      expect(next.sent[1]!.request.input).toMatchObject({ expectedVersion: 2 });
    },
  );

  it("takes back a request whose rules changed while it was being saved, and builds it again", async () => {
    const pc = computer(),
      gate = deferred<void>();
    pc.hold(() => gate.promise);
    const opened = windowOn(pc);
    opened.queue.enqueue(edit("a"));
    await tick();
    opened.page.sync({ ...opened, revision: 2, revisionSha256: "b".repeat(64) });
    opened.queue.rulesChanged();
    gate.resolve();
    await vi.waitFor(() => expect(opened.sent).toHaveLength(1));
    expect(opened.sent[0]!.request).toMatchObject({ revision: 2 });
    await vi.waitFor(() =>
      expect(pc.entries()).toMatchObject([{ sentRequest: { revision: 2 }, uncertain: true }]),
    );
    expect(opened.queue.attention()).toEqual([]);
  });

  it("never builds a request again that may have run, when the rules change during its Try again", async () => {
    const pc = computer(),
      opened = windowOn(pc);
    const id = opened.queue.enqueue(create("Lisbon"));
    await vi.waitFor(() => expect(opened.sent).toHaveLength(1));
    opened.sent[0]!.answer.reject(new Error("lost"));
    await vi.waitFor(() => expect(seen(opened.queue)).toEqual([["unconfirmed", "Lisbon"]]));
    opened.queue.retry(id);
    opened.page.sync({ ...opened, revision: 2, revisionSha256: "b".repeat(64) });
    opened.queue.rulesChanged();
    await tick();
    expect(opened.sent).toHaveLength(1);
    expect(seen(opened.queue)).toEqual([["record", "Lisbon", true]]);
    // It stays on this computer until the person lets go of it, and never goes by itself.
    kill(pc);
    const next = windowOn(pc);
    await tick();
    expect(next.sent).toHaveLength(0);
    expect(seen(next.queue)).toEqual([["unconfirmed", "Lisbon"]]);
  });

  it("never builds a request again that may have run, when the rules change while its Try again is saved", async () => {
    const pc = computer(),
      opened = windowOn(pc);
    const id = opened.queue.enqueue(create("Lisbon"));
    await vi.waitFor(() => expect(opened.sent).toHaveLength(1));
    opened.sent[0]!.answer.reject(new Error("lost"));
    await vi.waitFor(() => expect(seen(opened.queue)).toEqual([["unconfirmed", "Lisbon"]]));
    const gate = deferred<void>();
    pc.hold(() => gate.promise);
    opened.queue.retry(id);
    await vi.waitFor(() => expect(opened.checkChanges).toHaveBeenCalledOnce());
    await tick();
    opened.page.sync({ ...opened, revision: 2, revisionSha256: "b".repeat(64) });
    opened.queue.rulesChanged();
    gate.resolve();
    await tick();
    expect(opened.sent).toHaveLength(1);
    expect(seen(opened.queue)).toEqual([["record", "Lisbon", true]]);
  });

  it.each([
    ["the page finds out", true],
    ["its own answer says so", false],
  ])(
    "stays with the person when the connection drops during its Try again, as %s",
    async (_, told) => {
      const pc = computer(),
        opened = windowOn(pc);
      const id = opened.queue.enqueue(create("Lisbon"));
      await vi.waitFor(() => expect(opened.sent).toHaveLength(1));
      opened.sent[0]!.answer.reject(new Error("lost"));
      await vi.waitFor(() => expect(seen(opened.queue)).toEqual([["unconfirmed", "Lisbon"]]));
      const check = deferred<{ serverOnline: boolean; otherEpoch: string[]; gone: string[] }>();
      if (told) opened.checkChanges.mockReturnValueOnce(check.promise);
      else {
        // An earlier change is out, and meets the drop first.
        opened.queue.enqueue(create("Porto"));
        await vi.waitFor(() => expect(opened.sent).toHaveLength(2));
      }
      opened.queue.retry(id);
      await tick();
      if (told) opened.page.sync({ ...opened, offline: true });
      else opened.sent[1]!.answer.reject(refused("offline"));
      await vi.waitFor(() =>
        expect(seen(opened.queue).filter(([, value]) => value === "Lisbon")).toEqual([
          ["unconfirmed", "Lisbon"],
        ]),
      );
      expect(opened.queue.needPersonCount()).toBe(1);
      // It goes only when the person says so.
      const before = opened.sent.length;
      opened.page.sync({ ...opened, offline: true });
      opened.page.sync({ ...opened, offline: false });
      await tick();
      expect(
        opened.sent.slice(before).filter(({ request }) => request.idempotencyKey === keyOf(opened)),
      ).toEqual([]);
      expect(seen(opened.queue)).toContainEqual(["unconfirmed", "Lisbon"]);
    },
  );

  it.each([
    ["keeps changes offline", true],
    ["keeps none offline", false],
  ])(
    "stays with the person when the connection drops while its Try again is still being saved, in a list that %s",
    async (_, allowOfflineQueue) => {
      const pc = computer(),
        opened = windowOn(pc, { allowOfflineQueue });
      const id = opened.queue.enqueue(create("Lisbon"));
      await vi.waitFor(() => expect(opened.sent).toHaveLength(1));
      opened.sent[0]!.answer.reject(new Error("lost"));
      await vi.waitFor(() => expect(seen(opened.queue)).toEqual([["unconfirmed", "Lisbon"]]));
      await tick();
      const disk = deferred<void>(),
        saves = vi.fn(() => disk.promise);
      pc.hold(saves);
      opened.queue.retry(id);
      // The check let it go, and its save has not ended.
      await vi.waitFor(() => expect(saves).toHaveBeenCalled());
      expect(seen(opened.queue)).toEqual([]);
      opened.page.sync({ ...opened, offline: true });
      expect(seen(opened.queue)).toEqual([["unconfirmed", "Lisbon"]]);
      expect(opened.queue.needPersonCount()).toBe(1);
      opened.page.sync({ ...opened, offline: false });
      disk.resolve();
      await tick();
      expect(opened.sent).toHaveLength(1);
      expect(seen(opened.queue)).toEqual([["unconfirmed", "Lisbon"]]);
      // It goes under its own key once the person says so again.
      opened.queue.retry(id);
      await vi.waitFor(() => expect(opened.sent).toHaveLength(2));
      expect(opened.sent[1]!.request.idempotencyKey).toBe(keyOf(opened));
    },
  );

  it.each([true, false])(
    "stays with the person when it may have run before a restart, its request was never kept, and the connection drops (keeps offline: %s)",
    async (allowOfflineQueue) => {
      const pc = computer(),
        first = windowOn(pc);
      first.queue.enqueue(create("Lisbon"));
      await vi.waitFor(() => expect(first.sent).toHaveLength(1));
      const [entry] = pc.entries();
      const { sentRequest: _request, ...unsent } = entry!;
      pc.disk.set(entry!.key, unsent);
      kill(pc);
      const next = windowOn(pc, { allowOfflineQueue });
      expect(seen(next.queue)).toEqual([["unconfirmed", "Lisbon"]]);
      // Its check is out when the connection drops.
      next.checkChanges.mockReturnValueOnce(new Promise(() => undefined));
      next.queue.retry(
        next.queue.attention().flatMap((item) => ("write" in item ? [item.write.id] : []))[0]!,
      );
      next.page.sync({ ...next, offline: true });
      expect(seen(next.queue)).toEqual([["unconfirmed", "Lisbon"]]);
      expect(next.dropped).not.toHaveBeenCalled();
      next.page.sync({ ...next, offline: false });
      await tick();
      expect(next.sent).toHaveLength(0);
    },
  );

  it("goes on Try again though an earlier answer said the server was out of reach", async () => {
    const pc = computer(),
      opened = windowOn(pc);
    const id = opened.queue.enqueue(create("Lisbon"));
    await vi.waitFor(() => expect(opened.sent).toHaveLength(1));
    opened.sent[0]!.answer.reject(new Error("lost"));
    await vi.waitFor(() => expect(seen(opened.queue)).toEqual([["unconfirmed", "Lisbon"]]));
    opened.queue.enqueue(create("Porto"));
    await vi.waitFor(() => expect(opened.sent).toHaveLength(2));
    opened.sent[1]!.answer.reject(refused("offline"));
    await vi.waitFor(() => expect(seen(opened.queue)).toContainEqual(["waiting", "Porto"]));
    opened.queue.retry(id);
    await vi.waitFor(() => expect(opened.sent).toHaveLength(3));
    expect(opened.sent[2]!.request.idempotencyKey).toBe(keyOf(opened));
  });

  it("leaves a change that may have run to the person when nothing can ask the server, and sends new ones", async () => {
    const pc = computer(),
      opened = windowOn(pc, {
        allowOfflineQueue: false,
        checkChanges: vi.fn(async () => ({ serverOnline: false, otherEpoch: [], gone: [] })),
      });
    const id = opened.queue.enqueue(create("Lisbon"));
    await vi.waitFor(() => expect(opened.sent).toHaveLength(1));
    opened.sent[0]!.answer.reject(new Error("lost"));
    await vi.waitFor(() => expect(seen(opened.queue)).toEqual([["unconfirmed", "Lisbon"]]));
    opened.queue.retry(id);
    await tick();
    expect(seen(opened.queue)).toEqual([["unconfirmed", "Lisbon"]]);
    opened.queue.enqueue(create("Porto"));
    await vi.waitFor(() => expect(opened.sent).toHaveLength(2));
    expect(opened.sent[1]!.request.input).toEqual({ values: { name: "Porto" } });
  });

  it("asks the person when the server was restored from a backup", async () => {
    const pc = computer(),
      first = windowOn(pc, { offline: true });
    first.queue.enqueue(create("Lisbon"));
    first.queue.enqueue(edit("Porto"));
    await vi.waitFor(() => expect(pc.disk.size).toBe(2));
    kill(pc);
    const keys = [...pc.disk.keys()];
    const next = windowOn(pc, {
      checkChanges: vi.fn(async () => ({ serverOnline: true, otherEpoch: keys, gone: [] })),
    });
    await vi.waitFor(() =>
      expect(seen(next.queue)).toEqual([
        ["held", "Porto", false],
        ["record", "Lisbon", false],
      ]),
    );
    expect(next.sent).toHaveLength(0);
    expect(pc.disk.size).toBe(2);
    for (const item of next.queue.attention())
      if (item.kind === "record") next.queue.dismissRecord(item.id);
      else if (item.kind === "held") next.queue.dismiss(item.recordKey, item.fieldId);
    await vi.waitFor(() => expect(pc.disk.size).toBe(0));
  });

  it("keeps offline changes waiting, and sends nothing, when the check gets no answer", async () => {
    const pc = computer(),
      first = windowOn(pc, { offline: true });
    first.queue.enqueue(create("Lisbon"));
    await vi.waitFor(() => expect(pc.disk.size).toBe(1));
    expect(pc.entries()[0]!.uncertain).toBeUndefined();
    kill(pc);
    const next = windowOn(pc, { checkChanges: vi.fn(async () => Promise.reject(Error("closed"))) });
    await tick();
    expect(next.sent).toHaveLength(0);
    expect(seen(next.queue)).toEqual([["waiting", "Lisbon"]]);
    expect(next.queue.needPersonCount()).toBe(0);
  });

  it("lets go of a change another window discarded, and doesn't save or send it again", async () => {
    const pc = computer(),
      first = windowOn(pc);
    const id = first.queue.enqueue(create("Lisbon"));
    await vi.waitFor(() => expect(first.sent).toHaveLength(1));
    const [key] = [...pc.disk.keys()];
    first.sent[0]!.answer.reject(new Error("lost"));
    await vi.waitFor(() => expect(first.queue.attention()).toHaveLength(1));
    await pc.save({ put: [], remove: [key!] });
    first.checkChanges.mockResolvedValueOnce({ serverOnline: true, otherEpoch: [], gone: [key!] });
    first.queue.retry(id);
    await vi.waitFor(() => expect(first.queue.size).toBe(0));
    expect(first.sent).toHaveLength(1);
    expect(first.queue.attention()).toEqual([]);
    expect(pc.disk.size).toBe(0);
  });
});

describe("a Collection that moves to a server while its page is open", () => {
  it("waits for the page to read it there, then sends under the same key with its save", async () => {
    const pc = computer(),
      opened = windowOn(pc, {
        onServer: false,
        allowOfflineQueue: false,
        saveChanges: undefined,
        checkChanges: undefined,
      } as Partial<WriteQueueHost>);
    opened.queue.enqueue(create("Lisbon"));
    expect(opened.sent).toHaveLength(1);
    const key = opened.sent[0]!.request.idempotencyKey;
    opened.sent[0]!.answer.reject(refused("moved", "This Collection is on relay.test now."));
    await vi.waitFor(() => expect(opened.describe).toHaveBeenCalled());
    expect(opened.sent).toHaveLength(1);
    expect(opened.queue.attention()).toHaveLength(1);
    const { save } = pc;
    opened.page.sync({ ...opened, onServer: true, allowOfflineQueue: true, saveChanges: save });
    await vi.waitFor(() => expect(opened.sent).toHaveLength(2));
    expect(opened.sent[1]!.request.idempotencyKey).toBe(key);
    expect(pc.entries()).toMatchObject([{ key, uncertain: true }]);
  });
});

describe("one account's changes", () => {
  const local = {
    onServer: false,
    allowOfflineQueue: false,
    saveChanges: undefined,
    checkChanges: undefined,
  } as Partial<WriteQueueHost>;

  it("go with it when their Collection was found to have moved, and the page has not read it there", async () => {
    seedOfflineWriteSessionKey("one");
    const opened = windowOn(computer(), local);
    opened.queue.enqueue(create("Lisbon"));
    opened.sent[0]!.answer.reject(refused("moved"));
    await vi.waitFor(() => expect(opened.describe).toHaveBeenCalled());
    handleOfflineWriteSessionChange("two");
    expect(opened.queue.size).toBe(0);
    expect(opened.queue.attention()).toEqual([]);
    opened.page.sync({ ...opened, onServer: true });
    await tick();
    expect(opened.sent).toHaveLength(1);
  });

  it("stay when someone signs in to reach a Collection that moved while nobody was signed in", async () => {
    const opened = windowOn(computer(), local);
    opened.queue.enqueue(create("Lisbon"));
    opened.sent[0]!.answer.reject(refused("moved"));
    await vi.waitFor(() => expect(opened.describe).toHaveBeenCalled());
    handleOfflineWriteSessionChange("one");
    expect(seen(opened.queue)).toEqual([["waiting", "Lisbon"]]);
    opened.page.sync({ ...opened, onServer: true });
    await vi.waitFor(() => expect(opened.sent).toHaveLength(2));
  });

  it("go when the answer that their Collection moved comes after the next account signed in", async () => {
    seedOfflineWriteSessionKey("one");
    const opened = windowOn(computer(), local),
      ended: string[] = [],
      stop = onAccountChanged((scopes) => ended.push(...scopes));
    opened.queue.enqueue(create("Lisbon"));
    handleOfflineWriteSessionChange("two");
    // A Collection on this computer belongs to no account.
    expect(opened.queue.size).toBe(1);
    expect(ended).toEqual([]);
    opened.sent[0]!.answer.reject(refused("moved"));
    await vi.waitFor(() => expect(ended).toEqual([scope]));
    stop();
    expect(opened.queue.size).toBe(0);
    expect(opened.queue.attention()).toEqual([]);
  });

  it("go when the page that read their Collection on its server closed, and another still shows it here", async () => {
    seedOfflineWriteSessionKey("one");
    const pc = computer(),
      stale = windowOn(pc, local, { read: false }),
      fresh = windowOn(pc);
    fresh.queue.enqueue(create("Lisbon"));
    await vi.waitFor(() => expect(fresh.sent).toHaveLength(1));
    fresh.sent[0]!.answer.reject(new Error("lost"));
    await vi.waitFor(() => expect(fresh.queue.attention()).toHaveLength(1));
    fresh.close();
    stale.page.sync({ ...stale });
    expect(pc.disk.size).toBe(1);
    handleOfflineWriteSessionChange("two");
    expect(stale.queue.attention()).toEqual([]);
    expect(stale.queue.size).toBe(0);
    expect(pc.disk.size).toBe(1);
  });

  it("never reach the next account's file when the page reads their Collection on its server first", async () => {
    seedOfflineWriteSessionKey("one");
    const opened = windowOn(computer(), local),
      next = computer();
    opened.queue.enqueue(create("Lisbon"));
    handleOfflineWriteSessionChange("two");
    opened.page.sync({
      ...opened,
      onServer: true,
      allowOfflineQueue: true,
      saveChanges: next.save,
    });
    await tick();
    opened.sent[0]!.answer.reject(refused("moved"));
    await tick();
    expect(next.puts).toEqual([]);
    expect(opened.queue.attention()).toEqual([]);
    expect(opened.sent).toHaveLength(1);
  });

  it("leave the next account's own change alone when its Collection moves", async () => {
    seedOfflineWriteSessionKey("one");
    const opened = windowOn(computer(), local);
    handleOfflineWriteSessionChange("two");
    const again = writeQueueFor(scope).page();
    again.sync({ ...opened });
    again.open();
    opened.queue.enqueue(create("Lisbon"), again);
    opened.sent[0]!.answer.reject(refused("moved"));
    await vi.waitFor(() => expect(opened.describe).toHaveBeenCalled());
    again.sync({ ...opened, onServer: true });
    await vi.waitFor(() => expect(opened.sent).toHaveLength(2));
    // The page the account before opened is over, and what it still held goes nowhere.
    expect(opened.page.ended()).toBe(true);
    expect(again.ended()).toBe(false);
    opened.queue.enqueue(create("Faro"), opened.page);
    expect(opened.queue.size).toBe(1);
  });

  it("never go as the next account's when a page it opened hands one over late", async () => {
    seedOfflineWriteSessionKey("one");
    const opened = windowOn(computer(), local);
    handleOfflineWriteSessionChange("two");
    // Typed before the switch, and submitted after it.
    opened.queue.enqueue(create("Lisbon"), opened.page);
    expect(opened.sent).toHaveLength(1);
    opened.sent[0]!.answer.reject(refused("moved"));
    await tick();
    opened.page.sync({ ...opened, onServer: true });
    await tick();
    expect(opened.sent).toHaveLength(1);
    expect(opened.queue.attention()).toEqual([]);
    expect(opened.page.ended()).toBe(true);
  });

  it("are not taken from a page the account before opened once the Collection is known to have moved", async () => {
    seedOfflineWriteSessionKey("one");
    const opened = windowOn(computer(), local);
    handleOfflineWriteSessionChange("two");
    const again = writeQueueFor(scope).page();
    again.sync({ ...opened });
    again.open();
    opened.queue.enqueue(create("Porto"), again);
    opened.sent[0]!.answer.reject(refused("moved"));
    await vi.waitFor(() => expect(opened.describe).toHaveBeenCalled());
    opened.queue.enqueue(create("Lisbon"), opened.page);
    again.sync({ ...opened, onServer: true });
    await vi.waitFor(() => expect(opened.sent).toHaveLength(2));
    opened.sent[1]!.answer.resolve({ result: { id: 9 } });
    await vi.waitFor(() => expect(opened.queue.size).toBe(0));
    expect(opened.sent.map(({ request }) => request.input)).not.toContainEqual({
      values: { name: "Lisbon" },
    });
  });

  it("go to nobody when two accounts' changes were waiting together, whichever is signed in", async () => {
    seedOfflineWriteSessionKey("one");
    const opened = windowOn(computer(), local);
    opened.queue.enqueue(create("Lisbon"), opened.page);
    handleOfflineWriteSessionChange("two");
    const again = writeQueueFor(scope).page();
    again.sync({ ...opened });
    again.open();
    opened.queue.enqueue(create("Porto"), again);
    handleOfflineWriteSessionChange("one");
    opened.sent[0]!.answer.reject(refused("moved"));
    await tick();
    opened.page.sync({ ...opened, onServer: true });
    await tick();
    expect(opened.sent).toHaveLength(1);
    expect(opened.queue.attention()).toEqual([]);
  });

  it("are the next account's when it types in a page that held nothing as it signed in", async () => {
    seedOfflineWriteSessionKey("one");
    const opened = windowOn(computer(), local);
    handleOfflineWriteSessionChange("two");
    opened.page.adopt();
    opened.queue.enqueue(create("Porto"), opened.page);
    opened.sent[0]!.answer.reject(refused("moved"));
    await vi.waitFor(() => expect(opened.describe).toHaveBeenCalled());
    opened.page.sync({ ...opened, onServer: true });
    await vi.waitFor(() => expect(opened.sent).toHaveLength(2));
    expect(opened.page.ended()).toBe(false);
  });

  it("come back when the same account signs in after dohc started signed out", async () => {
    const pc = computer(),
      before = windowOn(pc);
    before.queue.enqueue(create("Lisbon"));
    await vi.waitFor(() => expect(before.sent).toHaveLength(1));
    before.sent[0]!.answer.reject(new Error("lost"));
    await vi.waitFor(() => expect(before.queue.attention()).toHaveLength(1));
    kill(pc);
    // Signed out, under rules that replaced the ones it was sent under.
    const signedOut = windowOn(pc, {
      offline: true,
      signedOut: true,
      revision: 2,
      revisionSha256: "b".repeat(64),
    });
    expect(seen(signedOut.queue)).toEqual([["record", "Lisbon", true]]);
    handleOfflineWriteSessionChange("one");
    const again = windowOn(pc);
    expect(seen(again.queue)).toEqual([["unconfirmed", "Lisbon"]]);
  });

  it("are gone from the window when another account signs in, and a late answer changes nothing", async () => {
    seedOfflineWriteSessionKey("one");
    const pc = computer(),
      first = windowOn(pc);
    first.queue.enqueue(create("Lisbon"));
    first.queue.enqueue(edit("Porto"));
    await vi.waitFor(() => expect(first.sent).toHaveLength(1));
    const calls = pc.puts.length;
    handleOfflineWriteSessionChange("two");
    expect(first.queue.size).toBe(0);
    expect(first.queue.attention()).toEqual([]);
    expect(first.page.statuses.get("1", "name")).toBeUndefined();
    first.sent[0]!.answer.reject(new Error("lost"));
    await tick();
    expect(first.sent).toHaveLength(1);
    expect(first.queue.attention()).toEqual([]);
    expect(pc.puts).toHaveLength(calls);
    // Its own file still has them, for when it signs in again.
    expect(pc.disk.size).toBe(2);
    expect(writeQueueFor(scope)).not.toBe(first.queue);
  });

  it("don't leave when the account changes while they are being saved", async () => {
    const pc = computer(),
      gate = deferred<void>();
    pc.hold(() => gate.promise);
    const first = windowOn(pc);
    first.queue.enqueue(create("Lisbon"));
    await tick();
    clearOfflineWriteQueues();
    gate.resolve();
    await tick();
    expect(first.sent).toHaveLength(0);
    // What the ended page still types goes nowhere.
    first.queue.enqueue(create("Faro"));
    await tick();
    expect(first.queue.size).toBe(0);
    expect(first.sent).toHaveLength(0);
  });

  it("stay through signing out, when only forgetting reaches the file", async () => {
    const pc = computer(),
      first = windowOn(pc, { offline: true });
    const id = first.queue.enqueue(create("Lisbon"));
    await vi.waitFor(() => expect(pc.disk.size).toBe(1));
    handleOfflineWriteSessionChange(null);
    first.page.sync({ ...first, offline: true, signedOut: true });
    first.queue.enqueue(create("Faro"));
    await tick();
    expect(pc.entries().map(valuesOf)).toEqual(["Lisbon"]);
    first.queue.discardQueued(id);
    await vi.waitFor(() => expect(pc.disk.size).toBe(0));
  });
});

it("opening another home waits for the saves of this one, but not for a disk that hangs", async () => {
  const pc = computer(),
    gate = deferred<void>();
  pc.hold(() => gate.promise);
  const { queue } = windowOn(pc);
  queue.enqueue(create("Lisbon"));
  let settled = false;
  const waiting = settleTableSaves("other", 5_000).then(() => (settled = true));
  await tick();
  expect(settled).toBe(false);
  gate.resolve();
  await waiting;
  expect(pc.disk.size).toBe(1);
  pc.hold(() => new Promise(() => undefined));
  queue.enqueue(create("Faro"));
  await settleTableSaves("other", 20);
});

it("opening another home waits for a change's removal from the file too", async () => {
  const pc = computer(),
    { queue } = windowOn(pc, { offline: true });
  const id = queue.enqueue(create("Lisbon"));
  await vi.waitFor(() => expect(pc.disk.size).toBe(1));
  const gate = deferred<void>();
  pc.hold(() => gate.promise);
  queue.discardQueued(id);
  let settled = false;
  const waiting = settleTableSaves("other", 5_000).then(() => (settled = true));
  await tick();
  expect(settled).toBe(false);
  gate.resolve();
  await waiting;
  expect(pc.disk.size).toBe(0);
});

it("counts a change behind an unconfirmed one once", async () => {
  const pc = computer(),
    { queue, page, sent, ...host } = windowOn(pc);
  queue.enqueue(edit("Lisbon"));
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  sent[0]!.answer.reject(new Error("lost"));
  await vi.waitFor(() => expect(queue.attention()).toHaveLength(1));
  page.sync({ ...host, offline: true });
  queue.enqueue(edit("Porto"));
  expect([queue.offlineQueuedCount(), queue.needPersonCount()]).toEqual([0, 2]);
});

it("says a window holds a table only for its own list, and once it read the file", () => {
  const pc = computer(),
    opened = windowOn(pc, {}, { read: false });
  expect(holdsTable("w", "list", "table")).toBe(false);
  opened.queue.hydrateOfflineWrites([]);
  expect(holdsTable("w", "list", "table")).toBe(true);
  expect(holdsTable("other", "list", "table")).toBe(false);
  expect(holdsTable("w", "other", "table")).toBe(false);
});

it("a long value, then a short one, leaves the short one on this computer", async () => {
  const pc = computer(),
    gates: Array<Deferred<void>> = [];
  pc.hold(() => {
    const gate = deferred<void>();
    gates.push(gate);
    return gate.promise;
  });
  const { queue } = windowOn(pc, { offline: true });
  queue.enqueue(edit("long ".repeat(1_000)));
  await vi.waitFor(() => expect(gates).toHaveLength(1));
  queue.enqueue(edit("short"));
  await vi.waitFor(() => expect(gates).toHaveLength(2));
  // The later save reaches the file first.
  gates[1]!.resolve();
  await tick();
  gates[0]!.resolve();
  await vi.waitFor(() => expect(tableChangesAtRisk()).toEqual([]));
  kill(pc);
  pc.hold();
  const next = windowOn(pc, { offline: true });
  expect(next.page.statuses.get("1", "name")).toMatchObject({ value: "short" });
});
