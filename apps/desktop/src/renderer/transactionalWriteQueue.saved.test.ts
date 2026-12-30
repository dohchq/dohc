import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PersistedOfflineWriteSchema } from "../ipc/offlineCollectionWritesContract";
import { deferred, type Deferred } from "../testing/deferred";
import {
  canNotKeep,
  computer,
  create,
  edit,
  keyOf,
  kill,
  name,
  openWindow,
  operations,
  refused,
  seen,
  tick,
  valuesOf,
  windowOn,
  type Computer,
  type Sent,
  turnedAway,
} from "../testing/listWindow";
import { makerOf } from "./canvas/ownWrites";
import type { SeenWidget } from "./canvas/seen";
import {
  holdsTable,
  resetWriteQueuesForTests,
  settleTableSaves,
  tableChangesAtRisk,
  tableDelivery,
  type WriteQueueHost,
} from "./transactionalWriteQueue";

// The changes of a Collection on a server, from the moment they are made until the server confirms them, over
// dohc closing at any point between. `disk` is what this computer's file holds; `sent` is what left for the server.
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

  it("goes out as its own widget's, and one from before a restart as no widget's", async () => {
    const pc = computer(),
      [one, other] = [{}, {}] as SeenWidget[];
    const { queue, page, sent, close } = windowOn(pc, { widget: one! } as Partial<WriteQueueHost>);
    queue.enqueue(create("Lisbon"), page);
    const newer = windowOn(pc, { widget: other! } as Partial<WriteQueueHost>);
    close();
    await vi.waitFor(() => expect(newer.sent.length + sent.length).toBe(1));
    const [{ request, answer }] = [...sent, ...newer.sent] as [Sent];
    expect(makerOf(request, other!)).toBe(one);
    answer.reject(new TypeError("fetch failed"));
    await vi.waitFor(() => expect(seen(queue)).toEqual([["unconfirmed", "Lisbon"]]));
    kill(pc);
    const again = windowOn(pc, { widget: other! } as Partial<WriteQueueHost>);
    const [item] = again.queue.attention();
    if (item?.kind === "unconfirmed") again.queue.retry(item.write.id);
    await vi.waitFor(() => expect(again.sent).toHaveLength(1));
    expect(makerOf(again.sent[0]!.request, other!)).toBeNull();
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

describe("Undo in the saved queue", () => {
  const rules = {
    operations: operations.map((op) =>
      op.kind === "edit" ? { ...op, reversible: true as const } : op,
    ),
  };
  const reversal = (undoOf: string = crypto.randomUUID()) => ({
    ...edit("Alice", 1, 2),
    label: "Reversed the last edit",
    undo: true as const,
    undoOf,
    undoRevisionSha256: "a".repeat(64),
  });

  it("keeps the original edit through offline requeue, reconnect and an exact Try again", async () => {
    const pc = computer(),
      first = windowOn(pc, rules);
    first.queue.enqueue(edit("Alicia"));
    await vi.waitFor(() => expect(first.sent).toHaveLength(1));
    first.sent[0]!.answer.resolve({
      result: { id: 1, version: 2, priorValues: { name: "Alice" } },
    });
    await vi.waitFor(() => expect(pc.disk.size).toBe(0));
    const undoOf = keyOf(first);
    first.queue.enqueue(reversal(undoOf));
    await vi.waitFor(() => expect(first.sent).toHaveLength(2));
    const { answer, request } = first.sent[1]!;
    answer.reject(turnedAway("offline"));
    await vi.waitFor(() => {
      expect(pc.disk.size).toBe(1);
      expect(pc.entries()[0]!.sentRequest).toBeUndefined();
    });
    const queued = pc.entries()[0]!;
    kill(pc);
    const online = windowOn(pc, rules);
    await vi.waitFor(() => expect(online.sent).toHaveLength(1));
    expect(online.sent[0]!.request).toEqual(request);
    const sent = pc.entries()[0]!;
    kill(pc);
    const again = windowOn(pc, rules);
    expect(again.sent).toHaveLength(0);
    const [item] = again.queue.attention();
    expect(item?.kind).toBe("unconfirmed");
    if (item?.kind === "unconfirmed") again.queue.retry(item.write.id);
    await vi.waitFor(() => expect(again.sent).toHaveLength(1));
    expect(again.sent[0]!.request).toEqual(request);
    expect(request.idempotencyKey).not.toBe(undoOf);
    const binding = {
      undo: true,
      undoOf,
      undoRevisionSha256: first.revisionSha256,
      baseVersion: 2,
    };
    expect(queued).toMatchObject(binding);
    expect(queued.uncertain).toBeUndefined();
    expect(sent).toMatchObject({ ...binding, uncertain: true, sentRequest: request });
    expect(request).toMatchObject({ undoOf, revisionSha256: first.revisionSha256 });
    // A disconnected retry says nothing about the earlier attempt.
    again.sent[0]!.answer.reject(turnedAway("offline"));
    await vi.waitFor(() => expect(again.queue.attention()[0]?.kind).toBe("unconfirmed"));
    expect(again.onError.mock.lastCall?.[0]).toMatch(/could not confirm Undo/);
    if (item?.kind === "unconfirmed") again.queue.retry(item.write.id);
    await vi.waitFor(() => expect(again.sent).toHaveLength(2));
    expect(again.sent[1]!.request).toEqual(request);
    // A relay that cannot handle Undo cannot tell us whether the earlier request committed.
    again.sent[1]!.answer.reject(refused("undo_unsupported"));
    await vi.waitFor(() => expect(again.queue.attention()[0]?.kind).toBe("unconfirmed"));
    expect(again.onError.mock.lastCall?.[0]).toMatch(/could not confirm Undo/);
    expect(pc.entries()[0]?.sentRequest).toEqual(request);
    if (item?.kind === "unconfirmed") again.queue.retry(item.write.id);
    await vi.waitFor(() => expect(again.sent).toHaveLength(3));
    expect(again.sent[2]!.request).toEqual(request);
    again.sent[2]!.answer.reject(refused("stale_record"));
    await vi.waitFor(() => expect(pc.disk.size).toBe(0));
    expect(again.queue.attention()).toEqual([]);
    expect(again.read).toHaveBeenCalled();
    expect(again.onError).toHaveBeenCalledWith(
      expect.stringMatching(/undo/i),
      expect.any(Error),
      null,
    );
  });

  it.each([true, false])(
    "retires a legacy Undo beside an ordinary edit (sent %s)",
    async (sent) => {
      const pc = computer(),
        key = crypto.randomUUID(),
        ordinary = crypto.randomUUID();
      const entry = {
        key,
        order: 1,
        kind: "edit",
        operationId: "edit",
        undo: true,
        record: { id: 1, key: "1" },
        baseVersion: 2,
        values: edit("Alice").values,
        label: "Reversed the last edit",
      };
      pc.disk.set(
        key,
        PersistedOfflineWriteSchema.parse({
          ...entry,
          ...(sent && {
            sent: 2,
            uncertain: true,
            sentRequest: {
              workspaceId: "w",
              datasetId: "list",
              revision: 1,
              revisionSha256: "a".repeat(64),
              operationId: "edit",
              idempotencyKey: key,
              input: { id: 1, expectedVersion: 2, values: { name: "Alice" } },
            },
          }),
        }),
      );
      pc.disk.set(
        ordinary,
        PersistedOfflineWriteSchema.parse({
          ...entry,
          key: ordinary,
          order: 2,
          undo: false,
          record: { id: 2, key: "2" },
          values: edit("Bea").values,
          label: "Saved the edit",
        }),
      );
      const again = windowOn(pc, rules);
      for (const item of again.queue.attention())
        if (item.kind === "unconfirmed") again.queue.retry(item.write.id);
      await vi.waitFor(() => expect(again.sent).toHaveLength(1));
      expect(keyOf(again)).toBe(ordinary);
      expect(again.sent[0]!.request).not.toHaveProperty("undoOf");
      again.sent[0]!.answer.resolve({ result: { id: 2, version: 3 } });
      await vi.waitFor(() => expect(pc.disk.size).toBe(0));
      expect(again.sent).toHaveLength(1);
      expect(again.queue.attention()).toEqual([]);
      expect(again.onError).toHaveBeenCalledWith(
        expect.stringMatching(sent ? /may have|could not confirm/i : /undo/i),
        expect.any(Error),
        null,
      );
    },
  );

  it.each([
    { code: "stale_record", words: "Changed.", reported: /could not undo the edit/ },
    {
      code: "undo_unsupported",
      words: "Update the server to use Undo.",
      reported: /Update the server/,
    },
  ])("pins the version and leaves a separate draft alone after $code", async (refusal) => {
    const pc = computer(),
      opened = windowOn(pc, rules);
    opened.queue.enqueue(edit("Alma", 1, 2));
    opened.queue.hold({ id: 1 }, name, "Ada", "Enter a longer name.");
    opened.queue.enqueue(reversal());
    await vi.waitFor(() => expect(opened.sent).toHaveLength(1));
    opened.sent[0]!.answer.resolve({ result: { id: 1, version: 3 } });
    await vi.waitFor(() => expect(opened.sent).toHaveLength(2));
    expect(opened.sent[1]!.request.input).toMatchObject({ expectedVersion: 2 });
    expect(pc.entries().find((entry) => entry.undo)?.baseVersion).toBe(2);
    opened.sent[1]!.answer.reject(refused(refusal.code, refusal.words));
    await vi.waitFor(() => expect(opened.queue.size).toBe(0));
    expect(opened.onError).toHaveBeenCalledWith(
      expect.stringMatching(refusal.reported),
      expect.any(Error),
      null,
    );
    expect(seen(opened.queue)).toEqual([["held", "Ada", false]]);
  });

  it.each(["saving", "offline", "restart", "lost reply"])(
    "never rebinds Undo when rules change during %s",
    async (where) => {
      const pc = computer(),
        gate = deferred<void>();
      if (where === "saving") pc.hold(() => gate.promise);
      const opened = windowOn(pc, {
        ...rules,
        offline: where === "offline" || where === "restart",
      });
      opened.queue.enqueue(reversal());
      if (where === "lost reply") await vi.waitFor(() => expect(opened.sent).toHaveLength(1));
      opened.queue.enqueue(edit("Bea", 2));
      if (where !== "saving") await vi.waitFor(() => expect(pc.disk.size).toBe(2));
      const next = { ...rules, revision: 2, revisionSha256: "b".repeat(64), offline: false };
      const restart = where === "restart" || where === "lost reply";
      if (restart) kill(pc);
      else {
        opened.page.sync({ ...opened, ...next });
        opened.queue.rulesChanged();
      }
      const after = restart ? windowOn(pc, next) : opened;
      if (where === "lost reply") {
        const [item] = after.queue.attention();
        // An online neighbor with no answer of its own also waits for the person.
        if (item?.kind === "unconfirmed") after.queue.retry(item.write.id);
      }
      gate.resolve();
      await vi.waitFor(() => expect(after.sent).toHaveLength(1));
      expect(after.sent[0]!.request.input).toMatchObject({ id: 2 });
      after.sent[0]!.answer.resolve({ result: { id: 2, version: 2 } });
      await vi.waitFor(() => expect(pc.disk.size).toBe(0));
      expect(after.sent).toHaveLength(1);
      expect(after.queue.attention()).toEqual([]);
      expect(after.onError).toHaveBeenCalledWith(
        expect.stringMatching(
          where === "lost reply" ? /could not confirm Undo/ : /Undo did not run/,
        ),
        expect.any(Error),
        null,
      );
    },
  );
});

describe("restarting after an offline create lost its reply on reconnect", () => {
  async function restart() {
    const pc = computer();
    const first = windowOn(pc, { offline: true });
    first.queue.enqueue(create("Ada"));
    await vi.waitFor(() => expect(pc.disk.size).toBe(1));
    expect(first.sent).toHaveLength(0);

    first.page.sync({ ...first, offline: false });
    await vi.waitFor(() => expect(first.sent).toHaveLength(1));
    const { request, answer } = first.sent[0]!;
    answer.reject(new Error("Connection reset"));
    await vi.waitFor(() => expect(seen(first.queue)).toEqual([["unconfirmed", "Ada"]]));
    await vi.waitFor(() => expect(first.queue.atRisk()).toEqual([]));
    const saved = pc.entries();
    expect(saved).toHaveLength(1);
    expect(saved[0]!.uncertain).toBe(true);
    expect(saved[0]!.sentRequest).toEqual(request);
    first.close();
    kill(pc);
    return { pc, request };
  }

  it("shows the uncertain record without rebuilding the request under new rules", async () => {
    const { pc } = await restart();
    const { queue, sent } = windowOn(pc, { revision: 2, revisionSha256: "b".repeat(64) });
    await tick();
    expect(sent).toHaveLength(0);
    expect(queue.size).toBe(0);
    expect(seen(queue)).toEqual([["record", "Ada", true]]);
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

  it("waits two seconds for a disk that hangs, then sends, and a later change waits for its own save", async () => {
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
    await vi.advanceTimersByTimeAsync(1_900);
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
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

const persist = () => tableChangesAtRisk().filter(({ key }) => key.includes(":persist"));

// Each save waits for its own gate.
const gated = (pc: Computer) => {
  const gates: Array<Deferred<void>> = [];
  pc.hold(() => {
    const gate = deferred<void>();
    gates.push(gate);
    return gate.promise;
  });
  return gates;
};

describe("a save that fails or hangs", () => {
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
    expect(persist()).toHaveLength(1);
    // Still hanging: it says so again.
    (canNotKeep(onError)[0]![2] as () => void)();
    await vi.advanceTimersByTimeAsync(2_100);
    expect(canNotKeep(onError)).toHaveLength(2);
    pc.hold();
    (canNotKeep(onError)[1]![2] as () => void)();
    await vi.advanceTimersByTimeAsync(10);
    expect(pc.disk.size).toBe(1);
    expect(persist()).toEqual([]);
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
    expect(tableDelivery("w")).toBe("waiting");
  });
});

describe("a save that hangs or loses its turn", () => {
  it("is made again when it failed for a change main had already let go of", async () => {
    const pc = computer();
    const { queue } = windowOn(pc, { offline: true });
    const id = queue.enqueue(create("Lisbon"));
    await vi.waitFor(() => expect(pc.disk.size).toBe(1));
    const gates = gated(pc);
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
    expect(tableDelivery("w")).toBe("waiting");
  });

  it("never counts an older save over a newer one that had no room", async () => {
    const pc = computer();
    const gates = gated(pc);
    pc.refuse((entry) => (valuesOf(entry) === "long" ? "This change is too long." : undefined));
    const { queue } = windowOn(pc, { offline: true });
    const id = queue.enqueue(create("short"));
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    Object.assign(queue.find(id)!, { values: { name: { value: "long", under: name } } });
    queue.dismissRecord(-1);
    await vi.waitFor(() => expect(gates).toHaveLength(2));
    gates[1]!.resolve();
    await vi.waitFor(() => expect(tableDelivery("w")).toBe("attention"));
    gates[0]!.resolve();
    await tick();
    expect(tableDelivery("w")).toBe("attention");
  });
});

describe("a change goes at most once", () => {
  async function lostRow(overrides: Partial<WriteQueueHost> = {}) {
    const pc = computer();
    const opened = windowOn(pc, overrides);
    const id = opened.queue.enqueue(create("Lisbon"));
    await vi.waitFor(() => expect(opened.sent).toHaveLength(1));
    opened.sent[0]!.answer.reject(new Error("lost"));
    await vi.waitFor(() => expect(seen(opened.queue)).toEqual([["unconfirmed", "Lisbon"]]));
    return { pc, opened, id };
  }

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
    await pc.letGoOfListChanges({ keys: [opened.sent[1]!.request.idempotencyKey] });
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
    const { pc, opened, id } = await lostRow();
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
    const { pc, opened, id } = await lostRow();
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
      const { opened, id } = await lostRow();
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
      else opened.sent[1]!.answer.reject(turnedAway("offline"));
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
      const { pc, opened, id } = await lostRow({ allowOfflineQueue });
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
    const { opened, id } = await lostRow();
    opened.queue.enqueue(create("Porto"));
    await vi.waitFor(() => expect(opened.sent).toHaveLength(2));
    opened.sent[1]!.answer.reject(turnedAway("offline"));
    await vi.waitFor(() => expect(seen(opened.queue)).toContainEqual(["waiting", "Porto"]));
    opened.queue.retry(id);
    await vi.waitFor(() => expect(opened.sent).toHaveLength(3));
    expect(opened.sent[2]!.request.idempotencyKey).toBe(keyOf(opened));
  });

  it("leaves a change that may have run to the person when nothing can ask the server, and sends new ones", async () => {
    const { opened, id } = await lostRow({
      allowOfflineQueue: false,
      checkChanges: vi.fn(async () => ({ serverOnline: false, otherEpoch: [], gone: [] })),
    });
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
    opened.sent[0]!.answer.reject(turnedAway("moved", "This Collection is on relay.test now."));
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
  const pc = computer();
  const gates = gated(pc);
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

it("keeps a value beside someone else's for the person, and not in this computer's file", async () => {
  const pc = computer(),
    { queue, sent, page } = windowOn(pc);
  queue.enqueue({ ...edit("mine"), seen: { name: "first" } }, page);
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  expect(pc.disk.size).toBe(1);
  sent[0]!.answer.reject(refused("stale_record"));
  await vi.waitFor(() => expect(pc.disk.size).toBe(0));
  expect(page.statuses.get("1", "name")).toMatchObject({
    state: "refused",
    value: "mine",
    conflict: true,
    stored: true,
  });
  // Only this window has it, so quitting says so.
  expect(tableChangesAtRisk().filter(({ safe }) => !safe)).toHaveLength(1);
});

it("shows a value kept on a cell over an older change read from the file after it", async () => {
  const pc = computer();
  windowOn(pc, { offline: true }).queue.enqueue(edit("older"));
  await vi.waitFor(() => expect(pc.disk.size).toBe(1));
  kill(pc);
  const { queue, page } = windowOn(pc, { offline: true }, { read: false });
  queue.hold({ id: 1 }, name, "typed since", "Not saved");
  queue.hydrateOfflineWrites(pc.entries());
  expect(page.statuses.get("1", "name")).toMatchObject({ state: "refused", value: "typed since" });
  expect(page.cell({ id: 1, version: 1, values: { name: "stored" } }, "name")).toMatchObject({
    version: 1,
  });
});
