import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  OfflineCollectionWritesChange,
  OfflineCollectionWritesSaved,
} from "../ipc/offlineCollectionWritesContract";
import { deferred } from "../testing/deferred";
import {
  become,
  computer,
  create,
  edit,
  kill,
  name,
  openWindow,
  operations,
  refused,
  scope,
  seen,
  signingIn,
  stay,
  valuesOf,
  windowOn,
  type Computer,
  turnedAway,
} from "../testing/listWindow";
import { accountReports, resetAccountNoticesForTests, type ListReports } from "./accountNotices";
import {
  admitCollectionChanges,
  closeCollectionChangeShellsForTests,
  collectionChangeShell,
  openCollectionChangeShell,
} from "./collectionChangeShells";
import { listAccount, parkedWork, resetListAccountForTests } from "./listAccount";
import { letGoElsewhere, SAVE_WAIT_MS, tableFiles } from "./tableFile";
import {
  hasWriteQueueForTests,
  resetWriteQueuesForTests,
  settleTableSaves,
  subscribeToTableChanges,
  tableChangesAtRisk,
  tableDelivery,
  WriteQueue,
  type WriteQueueHost,
} from "./transactionalWriteQueue";

// One file keeps a list's changes for one account. Its own pages and a signed-out copy share what is known of it,
// and nothing about one change is ever taken for another's.
beforeEach(async () => {
  resetListAccountForTests();
  openWindow();
  await become("A");
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  resetWriteQueuesForTests();
  resetAccountNoticesForTests();
  resetListAccountForTests();
});

const pass = (ms = 20) => vi.advanceTimersByTimeAsync(ms);
/** What main hears with timers under the test's control. */
const turn = async (said: Promise<void>) => {
  await pass();
  await said;
};
const notRemoved = expect.stringContaining("could not remove settled changes"),
  notKept = expect.stringContaining("can't keep changes");
const notRemovedYet = (failed: boolean) =>
  expect.stringContaining(failed ? "could not remove these" : "has not removed these");
const newRules = { revision: 2, revisionSha256: "b".repeat(64) };
const settledRow = expect.objectContaining({ label: "Settled changes in People" });

/** The workspace's shell, with what its Notices say of this computer's file. */
const notices = () => {
  const rows = new Map<string, { words: string; retry: (() => void) | null }>();
  openCollectionChangeShell("w", {
    onError: (words, _, retry, identity = words) => void rows.set(identity, { words, retry }),
    onSettled: (identity) => void rows.delete(identity),
    onNotice: vi.fn(),
  });
  admitCollectionChanges("w");
  const ofFile = () => [...rows].filter(([, { words }]) => words.includes("this computer"));
  return {
    words: () => ofFile().map(([, { words }]) => words),
    /** Every row, whatever it is about. */
    all: () => [...rows.values()].map(({ words }) => words),
    tryAgain() {
      const [identity, { retry }] = ofFile().at(-1)!;
      rows.delete(identity);
      retry!();
    },
    /** The person takes the row away. */
    dismiss: () => void rows.delete(ofFile().at(-1)![0]),
  };
};
const pageReports = () =>
  accountReports(
    { account: listAccount().account },
    () => collectionChangeShell("w") as ListReports,
  );

/** A disk where each save waits until the test says how it ends. */
const disk = (pc: Computer) => {
  type Call = {
    change: OfflineCollectionWritesChange;
    ended: boolean;
    works(): Promise<void>;
    fails(): Promise<void>;
    answers(saved: OfflineCollectionWritesSaved): Promise<void>;
  };
  const calls: Call[] = [];
  const saveChanges = (change: OfflineCollectionWritesChange) => {
    const answer = deferred<OfflineCollectionWritesSaved>();
    const end = async (how: () => unknown) => {
      call.ended = true;
      await how();
      await pass();
    };
    const call: Call = {
      change,
      ended: false,
      works: () => end(async () => answer.resolve(await pc.save(change))),
      fails: () => end(() => answer.reject(new Error("EIO"))),
      answers: (saved) => end(() => answer.resolve(saved)),
    };
    calls.push(call);
    return answer.promise;
  };
  const open = () => calls.filter(({ ended }) => !ended);
  return {
    saveChanges,
    calls,
    puts: (value: string) =>
      open().filter(({ change }) => change.put.map(valuesOf).includes(value)),
    removals: (key: string) => open().filter(({ change }) => change.remove.includes(key)),
    /** The disk is well again: every save ends, and those that follow from it. */
    async recovers() {
      for (let at = 0; at < 50 && open().length > 0; at++) await open()[0]!.works();
      expect(open()).toEqual([]);
    },
  };
};
type Disk = ReturnType<typeof disk>;

/** A's window on a list, with `rows` sent and not confirmed, each one kept in the file. */
const opened = async (rows: string[] = [], rules: Partial<WriteQueueHost> = {}) => {
  const told = notices(),
    pc = computer();
  let slow: Disk | null = null;
  const save = (change: OfflineCollectionWritesChange) => (slow?.saveChanges ?? pc.save)(change);
  const saveChanges = vi.fn(save),
    a = { ...windowOn(pc, { ...rules, ...pageReports(), saveChanges }), saveChanges };
  for (const row of rows) {
    a.queue.enqueue(create(row));
    await pass();
    a.sent.at(-1)?.answer.reject(new Error("lost"));
    await pass();
  }
  expect(pc.entries().map(valuesOf)).toEqual(rows);
  const key = (row: string) => pc.entries().find((entry) => valuesOf(entry) === row)!.key;
  const keys = Object.fromEntries(rows.map((row) => [row, key(row)]));
  /** The list as anyone sees it while A is signed out or A's session is out. */
  const copy = (rules: Partial<WriteQueueHost> = {}) => {
    const queue = new WriteQueue(scope, null, true),
      page = queue.page();
    page.sync({ ...a, ...pageReports(), offline: true, signedOut: true, copyOf: "A", ...rules });
    const close = page.open();
    queue.hydrateOfflineWrites(pc.entries());
    return { queue, close, discard: (row: string) => discard(queue, row) };
  };
  return { ...told, pc, a, keys, copy, slowly: () => (slow = disk(pc)) };
};
const discard = (queue: WriteQueue, row: string) => {
  for (const item of queue.attention())
    if ("write" in item && valuesOf(item.write) === row) {
      queue.discard(item.write.id);
      queue.discardQueued(item.write.id);
    }
  // What was given stays for the person until they let go of that too.
  for (const item of queue.attention())
    if (item.kind === "record" && valuesOf(item) === row) queue.dismissRecord(item.id);
};
const sentRows = (a: { sent: { request: { input: unknown } }[] }) =>
  a.sent.map(({ request }) => (request.input as { values: { name: string } }).values.name);

describe("a second request to remove one change", () => {
  it.each([0, 2100])(
    "fails %i ms after the first worked, and a new edit is neither warned about nor sent early",
    async (later) => {
      const { a, keys, copy, slowly, words } = await opened(["Lisbon"]);
      await turn(stay("A", { expired: true }));
      const file = slowly();
      const { discard, close } = copy();
      discard("Lisbon");
      await pass();
      close();
      await turn(stay("A"));
      await file.removals(keys.Lisbon!)[0]!.works();
      await pass(later);
      a.queue.enqueue(create("Porto"));
      await pass();
      for (const again of file.removals(keys.Lisbon!)) await again.fails();
      expect(words()).toEqual([]);
      expect(tableDelivery("w")).toBe("pending");
      expect(sentRows(a)).toEqual(["Lisbon"]);
      await file.recovers();
      expect(sentRows(a)).toEqual(["Lisbon", "Porto"]);
    },
  );

  it.each([0, 2100])(
    "from another copy fails %i ms after the first worked, and says nothing of what is let go of next",
    async (later) => {
      const { pc, keys, copy, slowly, words } = await opened(["Lisbon", "Porto"]);
      await turn(stay("A", { expired: true }));
      const file = slowly(),
        [one, two] = [copy(), copy()];
      one.discard("Lisbon");
      await pass();
      two.discard("Lisbon");
      await pass();
      await file.removals(keys.Lisbon!)[0]!.works();
      await pass(later);
      two.discard("Porto");
      await pass();
      for (const again of file.removals(keys.Lisbon!)) await again.fails();
      expect(words()).toEqual([]);
      await file.recovers();
      expect([pc.disk.size, words(), tableChangesAtRisk()]).toEqual([0, [], []]);
    },
  );

  it("by Try again worked, and the one that hung fails: a new edit is neither warned about nor sent early", async () => {
    const { a, keys, slowly, words, tryAgain } = await opened(["Lisbon"]);
    const file = slowly();
    discard(a.queue, "Lisbon");
    await pass(2100);
    expect(words()).toEqual([notRemoved]);
    tryAgain();
    await pass();
    const [hung, again] = file.removals(keys.Lisbon!);
    await again!.works();
    a.queue.enqueue(create("Porto"));
    await pass();
    await hung!.fails();
    expect(words()).toEqual([]);
    expect(sentRows(a)).toEqual(["Lisbon"]);
    await file.recovers();
    expect(sentRows(a)).toEqual(["Lisbon", "Porto"]);
  });

  it("is never asked for while the first is out, whoever lets go of the change", async () => {
    const { a, pc, keys, copy, slowly } = await opened(["Lisbon"]);
    await turn(stay("A", { expired: true }));
    const file = slowly(),
      [one, two] = [copy(), copy()];
    one.discard("Lisbon");
    await pass();
    // It leaves every list of the file at once.
    expect([seen(two.queue), seen(a.queue)]).toEqual([[], []]);
    one.close();
    two.close();
    await turn(stay("A"));
    expect(file.removals(keys.Lisbon!)).toHaveLength(1);
    await file.recovers();
    expect([pc.disk.size, tableChangesAtRisk()]).toEqual([0, []]);
  });
});

describe("the warning about this computer's file", () => {
  it("changes its words, then goes, once the last change it can't keep is discarded", async () => {
    const { a, slowly, words } = await opened([], { offline: true });
    const file = slowly();
    a.queue.enqueue(create("Lisbon"));
    await pass();
    const { key } = file.calls[0]!.change.put[0]!;
    await file.puts("Lisbon")[0]!.fails();
    expect(words()).toEqual([notKept]);
    expect(tableDelivery("w")).toBe("attention");
    discard(a.queue, "Lisbon");
    await pass();
    expect(words()).toEqual([]);
    expect(tableChangesAtRisk()).toEqual([
      expect.objectContaining({ reason: notRemovedYet(false), settling: true }),
    ]);
    await file.removals(key)[0]!.fails();
    expect(words()).toEqual([notRemoved]);
    expect(tableDelivery("w")).toBe("attention");
    expect(tableChangesAtRisk()).toEqual([
      expect.objectContaining({ reason: notRemovedYet(true), settling: false }),
    ]);
    a.queue.enqueue(create("Porto"));
    await pass();
    await file.recovers();
    expect([words(), tableDelivery("w"), tableChangesAtRisk()]).toEqual([[], "waiting", []]);
  });

  it("goes with that change while the session is out too, when nothing can be saved", async () => {
    const { a, slowly, words, tryAgain } = await opened([], { offline: true });
    const file = slowly();
    a.queue.enqueue(create("Lisbon"));
    await pass();
    await file.puts("Lisbon")[0]!.fails();
    await turn(stay("A", { expired: true }));
    expect(words()).toEqual([notKept]);
    tryAgain();
    await pass();
    expect([words(), file.calls.length]).toEqual([[notKept], 1]);
    discard(a.queue, "Lisbon");
    await pass();
    // Main was asked to keep it, so it is asked to let go of it, and until it has, quitting still says so.
    expect([words(), tableDelivery("w")]).toEqual([[], "pending"]);
    expect(tableChangesAtRisk()).toEqual([settledRow]);
    await file.recovers();
    expect([words(), tableDelivery("w"), tableChangesAtRisk()]).toEqual([[], null, []]);
  });

  it("goes though another change still waits to be asked about", async () => {
    const { a, slowly, words, pc } = await opened([], {
      checkChanges: () => new Promise(() => {}),
    });
    a.queue.enqueue(create("Lisbon"));
    await pass();
    // The session runs out before this one is saved, so main is asked about it first, and doesn't answer.
    a.queue.enqueue(create("Braga"));
    await turn(stay("A", { expired: true }));
    await turn(stay("A"));
    const file = slowly();
    a.queue.enqueue(create("Porto"));
    await pass();
    await file.puts("Porto")[0]!.fails();
    expect(words()).toEqual([notKept]);
    a.queue.enqueue(create("Faro"));
    await pass();
    await file.recovers();
    expect(pc.entries().map(valuesOf)).toEqual(["Lisbon", "Porto", "Faro"]);
    expect(words()).toEqual([]);
  });

  it.each(["after", "before"] as const)(
    "shows though an older save of a change works %s its newer one fails",
    async (when) => {
      const { a, slowly, words } = await opened([], { offline: true });
      const file = slowly(),
        id = a.queue.enqueue(create("short"));
      await pass();
      Object.assign(a.queue.find(id)!, { values: { name: { value: "newer", under: name } } });
      a.queue.dismissRecord(-1);
      await pass();
      const [older, newer] = [file.puts("short")[0]!, file.puts("newer")[0]!];
      if (when === "after") await newer.fails();
      await turn(stay("A", { expired: true }));
      await older.works();
      if (when === "before") await newer.fails();
      expect(words()).toEqual([notKept]);
      expect(tableDelivery("w")).toBe("attention");
    },
  );

  it("says a change could not be removed when that is all that failed, though others are kept", async () => {
    const { a, slowly, words, keys } = await opened(["Lisbon", "Porto"]);
    const file = slowly();
    await turn(stay("A", { expired: true }));
    await turn(stay("A"));
    discard(a.queue, "Lisbon");
    await pass();
    for (const call of file.removals(keys.Lisbon!)) await call.fails();
    expect(words()).toEqual([notRemoved]);
  });

  it("is one: what it can't keep first, then what it could not remove", async () => {
    const { a, pc, slowly, words, keys } = await opened(["Lisbon"], {});
    a.page.sync({ ...a, offline: true });
    const file = slowly();
    discard(a.queue, "Lisbon");
    await pass();
    await file.removals(keys.Lisbon!)[0]!.fails();
    expect(words()).toEqual([notRemoved]);
    a.queue.enqueue(create("Porto"));
    await pass();
    // The removal goes again next to the new save. Quitting says that it failed, whatever else is listed.
    expect(tableChangesAtRisk()).toContainEqual(settledRow);
    for (const call of file.calls.filter(({ ended }) => !ended)) await call.fails();
    expect(words()).toEqual([notKept]);
    expect(tableChangesAtRisk()).toContainEqual(settledRow);
    expect(tableChangesAtRisk().length).toBeGreaterThan(1);
    discard(a.queue, "Porto");
    await pass();
    expect(words()).toEqual([notRemoved]);
    expect(tableChangesAtRisk()).toContainEqual(settledRow);
    await file.recovers();
    a.queue.enqueue(create("Faro"));
    await pass();
    await file.recovers();
    expect(pc.entries().map(valuesOf)).toEqual(["Faro"]);
    expect([words(), tableChangesAtRisk()]).toEqual([[], []]);
  });
});

describe("a change waits for its own save, and for nothing else", () => {
  it("at most 2 seconds each on a disk that hangs", async () => {
    const { a, slowly, pc } = await opened();
    const file = slowly();
    a.queue.enqueue(create("Lisbon"));
    a.queue.enqueue(create("Porto"));
    await pass(1900);
    expect(sentRows(a)).toEqual([]);
    await pass(200);
    expect(sentRows(a)).toEqual(["Lisbon"]);
    a.queue.enqueue(create("Faro"));
    a.sent[0]!.answer.resolve({ result: { id: 9 } });
    // It is saved once more with its request before it goes.
    await pass(1900);
    expect(sentRows(a)).toEqual(["Lisbon"]);
    await pass(200);
    expect(sentRows(a)).toEqual(["Lisbon", "Porto"]);
    a.sent[1]!.answer.resolve({ result: { id: 10 } });
    await pass(1900);
    expect(sentRows(a)).toEqual(["Lisbon", "Porto"]);
    await pass(200);
    expect(sentRows(a)).toEqual(["Lisbon", "Porto", "Faro"]);
    await file.recovers();
    expect(pc.entries().map(valuesOf)).toEqual(["Faro"]);
  });

  it.each(["fails", "hangs", "has no room"] as const)(
    "though the save of an earlier one %s",
    async (how) => {
      const { a, slowly, pc } = await opened();
      const file = slowly();
      pc.refuse((entry) => (valuesOf(entry) === "Lisbon" ? "This change is too long." : undefined));
      a.queue.enqueue(create("Lisbon"));
      await pass();
      const first = file.puts("Lisbon")[0]!;
      if (how === "fails") await first.fails();
      else if (how === "has no room") await first.works();
      else await pass(2100);
      expect(sentRows(a)).toEqual(["Lisbon"]);
      a.queue.enqueue(create("Porto"));
      a.sent[0]!.answer.reject(new Error("lost"));
      await pass(500);
      expect(sentRows(a)).toEqual(["Lisbon"]);
      const own = file.puts("Porto").at(-1)!;
      await own.works();
      expect(pc.entries().map(valuesOf)).toContain("Porto");
      expect(sentRows(a)).toEqual(["Lisbon", "Porto"]);
    },
  );

  it("though a removal fails", async () => {
    const { a, slowly, pc } = await opened();
    a.queue.enqueue(create("Lisbon"));
    await pass();
    const [key] = pc.disk.keys(),
      file = slowly();
    a.sent[0]!.answer.resolve({ result: { id: 9 } });
    await pass();
    await file.removals(key!)[0]!.fails();
    a.queue.enqueue(create("Porto"));
    await pass(500);
    expect(sentRows(a)).toEqual(["Lisbon"]);
    await file.recovers();
    expect(sentRows(a)).toEqual(["Lisbon", "Porto"]);
  });
});

describe("a file whose account or address changes while a save is out", () => {
  it.each([
    ["works", "fails"],
    ["fails", "works"],
  ] as const)(
    "joins what nobody typed with A's own: A's save %s and nobody's %s",
    async (own, nobodys) => {
      const { a, pc, slowly } = await opened();
      const file = slowly();
      a.queue.enqueue(create("Lisbon"));
      await pass();
      const first = file.puts("Lisbon")[0]!;
      await turn(become(null));
      const nobody = windowOn(pc, { saveChanges: file.saveChanges });
      nobody.queue.enqueue(create("Porto"));
      await pass();
      const second = file.puts("Porto")[0]!;
      await turn(become("A"));
      const again = windowOn(pc, { saveChanges: file.saveChanges });
      await first[own]();
      await second[nobodys]();
      await file.recovers();
      const everything = () => [...a.sent, ...nobody.sent, ...again.sent];
      for (let at = 0; at < 2; at++) {
        await pass(100);
        everything()[at]!.answer.resolve({ result: { id: 9 + at } });
        await pass();
        await file.recovers();
      }
      const keys = everything().map(({ request }) => request.idempotencyKey);
      expect(new Set(keys).size).toBe(2);
      expect(keys).toHaveLength(2);
      expect([pc.disk.size, again.queue.size, tableChangesAtRisk()]).toEqual([0, 0, []]);
    },
  );

  it.each(["works", "fails", "gone"] as const)(
    "hears nothing of the first address's late answer after going there and back: %s",
    async (how) => {
      const { a, slowly, words } = await opened([], { offline: true });
      const file = slowly();
      a.queue.enqueue(create("Lisbon"));
      await pass();
      const [first] = file.puts("Lisbon");
      const { key } = first!.change.put[0]!;
      await turn(stay("A", { relay: "new.test" }));
      await turn(stay("A"));
      expect(file.puts("Lisbon")).toHaveLength(3);
      if (how === "gone") {
        // Another window let go of it, whichever file that was in.
        await first!.answers({ notKept: [], gone: [key] });
        expect(a.queue.size).toBe(0);
        expect(file.removals(key)).toHaveLength(1);
        return;
      }
      await first![how]();
      expect(words()).toEqual([]);
      // Only what this address's file holds makes it safe to quit.
      expect(tableChangesAtRisk().filter(({ safe }) => !safe)).not.toEqual([]);
      await file.puts("Lisbon").at(-1)!.works();
      expect(tableChangesAtRisk().filter(({ key }) => !key.includes(":persist"))).toEqual([]);
    },
  );

  // Main asks about every change of A's as someone else signs in, a save still out too, and then deletes A's files.
  it.each([
    ["while B is signed in", () => become("B")],
    ["while B is signed in at another address", () => become("B", { relay: "new.test" })],
    ["once B signed out again", () => become("B").then(() => become(null))],
  ])("never sends a change again whose save ends %s", async (_, leave) => {
    const { a, pc, slowly } = await opened([], { offline: true });
    const file = slowly();
    a.queue.enqueue(create("Lisbon"));
    await pass();
    await turn(leave());
    expect(parkedWork()).toHaveLength(1);
    await file.puts("Lisbon")[0]!.works();
    expect(parkedWork()).toEqual([]);
    pc.disk.clear();
    await turn(become("A"));
    const again = windowOn(pc);
    await pass(SAVE_WAIT_MS);
    expect([again.queue.size, a.sent, again.sent, pc.entries()]).toEqual([0, [], [], []]);
  });

  it.each([
    ["A is back", () => become("B").then(() => become("A"))],
    [
      "A was back and left again",
      () =>
        become("B")
          .then(() => become("A"))
          .then(() => become(null)),
    ],
    ["the address changed", () => stay("A", { relay: "new.test" })],
    [
      "the address changed and A left",
      () => stay("A", { relay: "new.test" }).then(() => become(null)),
    ],
  ])("keeps a change whose first save ends after %s, and sends it once", async (_, go) => {
    const { a, pc, slowly } = await opened([], { offline: true });
    const file = slowly();
    a.queue.enqueue(create("Lisbon"));
    await pass();
    await turn(go());
    const [first, ...later] = file.puts("Lisbon");
    await first!.answers({ notKept: [], gone: [] });
    for (const save of later) await save.fails();
    expect([...tableChangesAtRisk(), ...parkedWork()]).not.toEqual([]);
    a.close();
    await turn(become("A"));
    const again = windowOn(pc);
    await pass(SAVE_WAIT_MS);
    expect([...a.sent, ...again.sent].map(({ request }) => request.input)).toEqual([
      { values: { name: "Lisbon" } },
    ]);
  });

  it("asks for a removal owed at one address once that address is back, and not at another", async () => {
    const { a, pc, slowly, words, keys } = await opened(["Lisbon"]);
    const file = slowly();
    discard(a.queue, "Lisbon");
    await pass();
    const [first] = file.removals(keys.Lisbon!);
    await turn(stay("A", { relay: "new.test" }));
    await first!.fails();
    expect([words(), file.removals(keys.Lisbon!)]).toEqual([[], []]);
    // The first address's file still holds it.
    expect(tableChangesAtRisk()).toEqual([settledRow]);
    a.close();
    await pass();
    await turn(stay("A"));
    expect(file.removals(keys.Lisbon!)).toHaveLength(1);
    await file.recovers();
    expect([pc.disk.size, tableChangesAtRisk()]).toEqual([0, []]);
  });

  it("keeps a change whose save fails while A is away, and says nothing of it in the signed-out copy", async () => {
    const { a, pc, slowly, words, copy } = await opened([], { offline: true });
    const file = slowly();
    a.queue.enqueue(create("Lisbon"));
    await pass();
    await turn(become(null));
    const { queue, close } = copy();
    await pass();
    expect(tableChangesAtRisk()).toEqual([]);
    await file.puts("Lisbon")[0]!.fails();
    expect([seen(queue), words()]).toEqual([[], []]);
    expect(parkedWork()).toHaveLength(1);
    close();
    await turn(become("A"));
    await file.recovers();
    expect(pc.entries().map(valuesOf)).toEqual(["Lisbon"]);
    expect(seen(windowOn(pc, { offline: true }).queue)).toEqual([["waiting", "Lisbon"]]);
  });

  it.each(["before", "after"] as const)(
    "counts a removal that failed %s A left, without what it was",
    async (when) => {
      const { a, slowly, keys, words } = await opened(["Lisbon"]);
      const file = slowly();
      discard(a.queue, "Lisbon");
      await pass();
      if (when === "before") await file.removals(keys.Lisbon!)[0]!.fails();
      await turn(become(null));
      if (when === "after") {
        expect(parkedWork()).toEqual([expect.objectContaining({ settling: true })]);
        expect(tableDelivery("w")).toBe(null);
        await file.removals(keys.Lisbon!)[0]!.fails();
      }
      expect([words(), tableDelivery("w"), tableChangesAtRisk()]).toEqual([[], null, []]);
      expect(parkedWork()).toHaveLength(1);
      expect(JSON.stringify(parkedWork())).not.toContain("Lisbon");
      expect(parkedWork()[0]!.settling).toBe(false);
      // Main deletes A's file as B signs in.
      await turn(become("B"));
      expect([words(), parkedWork(), tableChangesAtRisk()]).toEqual([[], [], []]);
      await turn(become("A"));
      await file.recovers();
      expect([parkedWork(), tableChangesAtRisk()]).toEqual([[], []]);
    },
  );
});

describe("the file is read", () => {
  it.each(["before", "after"] as const)(
    "while a save is out, with what it held %s it",
    async (when) => {
      const { a, pc, slowly } = await opened([], { offline: true });
      const file = slowly();
      a.queue.enqueue(create("Lisbon"));
      await pass();
      const [out] = file.puts("Lisbon"),
        there = when === "after" ? out!.change.put : [];
      a.queue.hydrateOfflineWrites(there);
      await pass();
      expect(seen(a.queue)).toEqual([["waiting", "Lisbon"]]);
      await out!.works();
      // An older read, shown late.
      a.queue.hydrateOfflineWrites(there);
      await pass();
      await file.recovers();
      expect(seen(a.queue)).toEqual([["waiting", "Lisbon"]]);
      expect([pc.disk.size, tableChangesAtRisk()]).toEqual([1, []]);
    },
  );

  it.each(["before", "after"] as const)(
    "while a removal is out, with what it held %s it",
    async (when) => {
      const { a, pc, slowly } = await opened(["Lisbon"], { offline: true });
      const file = slowly(),
        there = pc.entries();
      discard(a.queue, "Lisbon");
      await pass();
      const [out] = file.calls;
      a.queue.hydrateOfflineWrites(when === "before" ? there : []);
      await pass();
      expect(seen(a.queue)).toEqual([]);
      expect(file.calls).toHaveLength(1);
      await out!.works();
      a.queue.hydrateOfflineWrites(there);
      await pass();
      expect(file.calls).toHaveLength(1);
      expect(seen(a.queue)).toEqual([]);
      expect([pc.disk.size, tableChangesAtRisk()]).toEqual([0, []]);
    },
  );
});

it("doesn't wait at quitting for a removal that failed, though another is out", async () => {
  const { a, slowly, keys } = await opened(["Lisbon", "Porto"]);
  const file = slowly();
  discard(a.queue, "Lisbon");
  await pass();
  expect(tableChangesAtRisk()).toEqual([expect.objectContaining({ settling: true })]);
  await turn(stay("A", { expired: true }));
  discard(a.queue, "Porto");
  await pass();
  await file.removals(keys.Porto!)[0]!.fails();
  expect(tableChangesAtRisk()).toEqual([expect.objectContaining({ settling: false })]);
});

it("asks as A for a removal nobody's list still had to make when A signs in", async () => {
  await turn(become(null));
  const pc = computer(),
    file = disk(pc),
    nobody = windowOn(pc, { offline: true });
  nobody.queue.enqueue(create("Lisbon"));
  await pass();
  const [key] = pc.disk.keys();
  nobody.page.sync({ ...nobody, saveChanges: file.saveChanges });
  discard(nobody.queue, "Lisbon");
  await pass();
  await file.removals(key!)[0]!.fails();
  await turn(become("A"));
  expect(file.removals(key!)).toHaveLength(1);
  await file.recovers();
  expect([pc.disk.size, tableChangesAtRisk()]).toEqual([0, []]);
});

it.each(["lost", "let go of in another window"] as const)(
  "asks again to keep a change that is not in the file when it is read: %s",
  async (how) => {
    const { a, pc, keys } = await opened(["Lisbon"]);
    pc.disk.clear();
    if (how !== "lost") pc.removed.add(keys.Lisbon!);
    a.queue.hydrateOfflineWrites([]);
    await pass();
    expect([pc.disk.size, a.queue.size]).toEqual(how === "lost" ? [1, 1] : [0, 0]);
  },
);

describe("a removal nobody's list is open for", () => {
  it.each(["well", "still failing"] as const)(
    "is asked for when A signs in after a restart, the disk %s",
    async (disk) => {
      const first = await opened(["Lisbon"]);
      await turn(become(null));
      kill(first.pc);
      const { words, tryAgain } = notices(),
        { pc, keys, copy } = first,
        file = first.slowly(),
        { discard, close } = copy();
      discard("Lisbon");
      await pass();
      close();
      await file.removals(keys.Lisbon!)[0]!.fails();
      expect(words()).toEqual([notRemoved]);
      expect([tableChangesAtRisk(), parkedWork()]).toEqual([[settledRow], []]);
      await turn(become("A"));
      const [again] = file.removals(keys.Lisbon!);
      if (disk === "still failing") {
        await again!.fails();
        expect(words()).toEqual([notRemoved]);
        expect(tableChangesAtRisk()).toEqual([settledRow]);
        tryAgain();
        await pass();
      }
      let heard: unknown;
      const stop = subscribeToTableChanges(() => (heard = tableDelivery("w")));
      await file.recovers();
      stop();
      expect([pc.disk.size, words(), tableChangesAtRisk()]).toEqual([0, [], []]);
      expect([heard, tableFiles()]).toEqual([null, []]);
    },
  );

  it.each([
    ["is asked for again while a sign-in is under way", () => signingIn(), 1],
    ["is asked for again while the session is out", () => stay("A", { expired: true }), 1],
    ["waits while the server has another address", () => stay("A", { relay: "new.test" }), 0],
  ])("%s", async (_, meanwhile, again) => {
    const { a, pc, slowly, keys } = await opened(["Lisbon"]);
    const file = slowly();
    discard(a.queue, "Lisbon");
    a.close();
    await pass();
    await file.removals(keys.Lisbon!)[0]!.fails();
    for (const call of file.removals(keys.Lisbon!)) await call.fails();
    await turn(meanwhile());
    expect(file.removals(keys.Lisbon!)).toHaveLength(again);
    await turn(stay("A"));
    await file.recovers();
    expect([pc.disk.size, tableChangesAtRisk()]).toEqual([0, []]);
  });
});

it("asks for a removal, and no save, while main says the open list has no session", async () => {
  const { a, pc, slowly, keys } = await opened(["Lisbon"]);
  a.queue.enqueue(create("Porto"));
  await pass();
  a.sent.at(-1)!.answer.reject(turnedAway("other_account"));
  await pass();
  const file = slowly();
  discard(a.queue, "Lisbon");
  await pass();
  expect(file.calls.map(({ change }) => change)).toEqual([{ put: [], remove: [keys.Lisbon] }]);
  await turn(stay("A", { expired: true }));
  await turn(stay("A"));
  expect(file.removals(keys.Lisbon!)).toHaveLength(1);
  await file.recovers();
  expect(pc.entries().map(valuesOf)).toEqual(["Porto"]);
});

it("asks through the signed-out copy while the session is out, though A's own page opens after it", async () => {
  const { pc, copy, keys } = await opened(["Lisbon"]);
  await turn(stay("A", { expired: true }));
  kill(pc);
  const own = disk(pc),
    copys = disk(pc),
    { discard } = copy({ saveChanges: copys.saveChanges });
  windowOn(pc, { offline: true, saveChanges: own.saveChanges });
  await pass();
  discard("Lisbon");
  await pass();
  expect([own.calls.length, copys.removals(keys.Lisbon!).length]).toEqual([0, 1]);
});

it("asks through A's own open list while the session is out, before another window can send it", async () => {
  const { a, pc, slowly, keys } = await opened(["Lisbon", "Porto"]);
  await turn(stay("A", { expired: true }));
  const file = slowly();
  discard(a.queue, "Lisbon");
  await pass();
  expect(file.calls.map(({ change }) => change)).toEqual([{ put: [], remove: [keys.Lisbon] }]);
  await file.recovers();
  expect(pc.entries().map(valuesOf)).toEqual(["Porto"]);
});

describe("a discard reaches main and the file whatever else is refused with it", () => {
  /** Main refuses a whole request when anything in it is wrong, before it takes anything from it. */
  const strictly =
    (pc: Computer, wrong: (change: OfflineCollectionWritesChange) => boolean) =>
    async (change: OfflineCollectionWritesChange) => {
      if (wrong(change)) throw new Error("refused");
      return pc.save(change);
    };
  it("next to a value that no request may carry", async () => {
    const { a, pc, keys } = await opened(["Lisbon"]);
    const big = "x".repeat(100);
    a.saveChanges.mockImplementation(
      strictly(pc, ({ put }) => put.some((entry) => valuesOf(entry) === big)),
    );
    a.queue.enqueue(create(big));
    discard(a.queue, "Lisbon");
    await pass();
    expect(pc.removed.has(keys.Lisbon!)).toBe(true);
    expect(pc.entries().map(valuesOf)).not.toContain("Lisbon");
  });

  it("next to a save that failed, once the session is out", async () => {
    const { a, pc, keys, slowly } = await opened(["Lisbon"]);
    const file = slowly();
    a.queue.enqueue(create("Porto"));
    await pass();
    a.saveChanges.mockImplementation(strictly(pc, ({ put }) => put.length > 0));
    await file.puts("Porto")[0]!.fails();
    await turn(stay("A", { expired: true }));
    discard(a.queue, "Lisbon");
    await pass();
    expect(pc.removed.has(keys.Lisbon!)).toBe(true);
    expect(pc.entries().map(valuesOf)).not.toContain("Lisbon");
  });

  it("with a disk that never answers, or nobody signed in", async () => {
    const { a, pc, keys, slowly, copy } = await opened(["Lisbon", "Porto"]);
    slowly();
    discard(a.queue, "Lisbon");
    expect(pc.removed.has(keys.Lisbon!)).toBe(true);
    await turn(become(null));
    copy().discard("Porto");
    expect(pc.removed.has(keys.Porto!)).toBe(true);
  });

  it("while main takes no request for its workspace", async () => {
    const pc = computer(),
      { queue, sent } = windowOn(pc);
    queue.enqueue(create("Lisbon"));
    await pass();
    sent[0]!.answer.reject(new Error("lost"));
    await pass();
    closeCollectionChangeShellsForTests();
    discard(queue, "Lisbon");
    expect([...pc.removed]).toEqual([sent[0]!.request.idempotencyKey]);
  });

  it("and one that is confirmed, or handed back and then cleared or shown by its page", async () => {
    const { a, pc } = await opened(),
      told = () => pc.removed.has(a.sent.at(-1)!.request.idempotencyKey);
    a.queue.enqueue(create("Lisbon"));
    await pass();
    a.sent.at(-1)!.answer.resolve({ result: { id: 9 } });
    await pass();
    expect(told()).toBe(true);
    const handBack = async (row: string, revision: number) => {
      a.queue.enqueue(create(row));
      await pass();
      a.sent.at(-1)!.answer.reject(new Error("lost"));
      await pass();
      a.page.sync({ ...a, revision, revisionSha256: `${revision}`.repeat(64) });
      a.queue.rulesChanged();
      await pass();
    };
    await handBack("Porto", 2);
    expect(told()).toBe(false);
    discard(a.queue, "Porto");
    expect(told()).toBe(true);
    a.dropped.mockReturnValue(true);
    await handBack("Faro", 3);
    expect(told()).toBe(true);
  });

  it("again with the next one when main did not take it", async () => {
    const { a, pc, keys } = await opened(["Lisbon", "Porto"]);
    pc.letGoOfListChanges.mockRejectedValueOnce(new Error("full"));
    discard(a.queue, "Lisbon");
    await pass();
    expect(pc.removed.has(keys.Lisbon!)).toBe(false);
    discard(a.queue, "Porto");
    await pass();
    expect([...pc.removed].sort()).toEqual([keys.Lisbon!, keys.Porto!].sort());
    expect(pc.letGoOfListChanges).toHaveBeenCalledTimes(2);
  });

  it("without asking main again for what another window let go of", async () => {
    const { a, pc, keys } = await opened(["Lisbon"]);
    pc.removed.add(keys.Lisbon!);
    a.queue.enqueue(create("Porto"));
    letGoElsewhere([keys.Lisbon!]);
    await pass();
    expect(pc.letGoOfListChanges).not.toHaveBeenCalled();
  });
});

describe("once main remembers as many settled changes as it can", () => {
  const full = () => turnedAway("let_go_full", "Close dohc and open it again to go on.");
  /** What dohc says of a change that is still to be confirmed, and never that the Collection refused it. */
  const held = (a: { queue: WriteQueue; dropped: { mock: { calls: unknown[][] } } }) => [
    a.queue.attention().map(({ kind }) => kind),
    a.dropped.mock.calls,
    tableChangesAtRisk().map(({ label }) => label),
  ];
  it("a change it turns away stays, in the file and for the person", async () => {
    const { a, pc } = await opened([], { offline: true });
    a.queue.enqueue(create("Lisbon"));
    a.queue.enqueue({ ...edit("Porto", 2), kind: "delete", operationId: "delete", values: {} });
    await pass();
    const keys = [...pc.disk.keys()];
    expect(keys).toHaveLength(2);
    pc.fill();
    a.page.sync({ ...a, offline: false });
    await pass();
    a.sent[0]!.answer.reject(full());
    await pass();
    a.sent[1]?.answer.reject(full());
    await pass();
    expect([...pc.disk.keys()]).toEqual(keys);
    expect(held(a)).toEqual([
      ["unconfirmed", "unconfirmed"],
      [],
      ["New record in People", expect.stringContaining("Deletion of")],
    ]);
  });

  it("a change it never kept is warned about when quitting", async () => {
    const { a, pc } = await opened();
    pc.fill();
    a.queue.enqueue(create("Lisbon"));
    await pass();
    a.sent[0]!.answer.reject(full());
    await pass();
    expect(pc.disk.size).toBe(0);
    expect(held(a)).toEqual([["unconfirmed"], [], ["New record in People"]]);
  });

  it("a change that may have run keeps its request, for a try after a restart", async () => {
    const { a, pc, keys } = await opened(["Lisbon"]);
    pc.fill();
    a.queue.retry(
      a.queue.attention().flatMap((item) => ("write" in item ? [item.write.id] : []))[0]!,
    );
    await pass();
    a.sent[1]!.answer.reject(full());
    await pass();
    // Before a try dohc asks main again whether the file has it, and main can't say now, so quitting warns.
    expect(held(a)).toEqual([["unconfirmed"], [], ["New record in People"]]);
    expect(pc.entries()).toEqual([
      expect.objectContaining({ key: keys.Lisbon, sentRequest: expect.anything() }),
    ]);
  });
});

it.each(["let_go", "let_go_full", "moved", "other_account", "offline"])(
  "hands a change back when the rules of its Collection refuse it with %s, as with any code",
  async (code) => {
    const { a, all } = await opened();
    a.queue.enqueue(create("Lisbon"));
    await pass();
    a.sent[0]!.answer.reject(refused(code, "Not today."));
    await pass();
    expect(seen(a.queue)).toEqual([["record", "Lisbon", false]]);
    expect(all()).toEqual([expect.stringContaining("refused")]);
  },
);

it("offers no Discard when quitting for a change that goes again after its answer was lost", async () => {
  const { a, pc } = await opened([], { offline: true });
  pc.refuse(() => "full");
  a.queue.enqueue(create("Lisbon"));
  await pass();
  a.page.sync({ ...a, offline: false });
  await pass();
  a.sent[0]!.answer.reject(new Error("lost"));
  await pass();
  await turn(stay("A", { expired: true }));
  a.queue.retry(
    a.queue.attention().flatMap((item) => ("write" in item ? [item.write.id] : []))[0]!,
  );
  await pass();
  const row = tableChangesAtRisk().find(({ label }) => label === "New record in People")!;
  row.discard?.();
  // Discard is for a change that then never goes.
  await turn(stay("A"));
  await pass();
  expect([row.discard === undefined, a.sent.length]).toEqual([true, 2]);
});

it("says nothing of A's once signed out again, though a copy was open before A came back", async () => {
  const { a, slowly, copy, keys } = await opened(["Lisbon"]);
  await turn(stay("A", { expired: true }));
  const { close } = copy();
  await pass();
  await turn(stay("A"));
  close();
  const file = slowly();
  discard(a.queue, "Lisbon");
  await pass();
  await file.removals(keys.Lisbon!)[0]!.fails();
  await turn(become(null));
  expect([tableChangesAtRisk(), parkedWork().length]).toEqual([[], 1]);
});

it("saves a change once when its list closes and opens again in one turn", async () => {
  const { a, pc, slowly } = await opened([], { offline: true });
  const file = slowly();
  a.queue.dismissRecord(-1);
  a.close();
  windowOn(pc, { offline: true, saveChanges: file.saveChanges }).queue.enqueue(create("Lisbon"));
  await pass();
  expect(file.puts("Lisbon")).toHaveLength(1);
});

it("counts nothing of an earlier address's file for a change confirmed since", async () => {
  const { a } = await opened([], { offline: true });
  a.queue.enqueue(create("Lisbon"));
  await pass();
  await turn(stay("A", { relay: "new.test" }));
  a.page.sync({ ...a, offline: false });
  await pass();
  a.sent[0]!.answer.resolve({ result: { id: 9 } });
  await pass();
  expect([a.queue.size, tableChangesAtRisk()]).toEqual([0, []]);
});

it("asks for more than one request may carry in parts, and for each removal once", async () => {
  const { a, pc, slowly, keys } = await opened(["Lisbon"]);
  const file = slowly();
  for (let at = 0; at < 401; at++) a.queue.enqueue(create(`row ${at}`));
  discard(a.queue, "Lisbon");
  await pass();
  expect(file.calls.map(({ change }) => change.put.length)).toEqual([1, 0, 200, 200]);
  expect(file.removals(keys.Lisbon!)).toHaveLength(1);
  await file.recovers();
  expect(pc.disk.size).toBe(200);
});

it("leaves a change to the file once its save works while A is away", async () => {
  const { a, slowly } = await opened([], { offline: true });
  const file = slowly();
  a.queue.enqueue(create("Lisbon"));
  await pass();
  await turn(become(null));
  expect(hasWriteQueueForTests(scope)).toBe(true);
  await file.puts("Lisbon")[0]!.works();
  expect(hasWriteQueueForTests(scope)).toBe(false);
});

it("keeps here what came of a change while A was away, as main deletes the file once B signs in", async () => {
  const { a, pc } = await opened();
  a.queue.enqueue(create("Lisbon"));
  await pass();
  await turn(become(null));
  a.sent[0]!.answer.reject(new Error("lost"));
  await pass();
  await turn(become("B"));
  pc.disk.clear();
  await turn(become("A"));
  expect(seen(windowOn(pc).queue)).toEqual([["unconfirmed", "Lisbon"]]);
  expect(pc.entries().map(valuesOf)).toEqual(["Lisbon"]);
});

it("is forgotten once its last list closes with nothing left to do", async () => {
  const { a } = await opened();
  a.close();
  await pass();
  expect(tableFiles()).toEqual([]);
});

it("waits before a switch for the saves of the other workspaces only", async () => {
  const { a, slowly } = await opened([], { offline: true });
  const file = slowly(),
    ended: string[] = [];
  a.queue.enqueue(create("Lisbon"));
  await pass();
  void settleTableSaves("w", 1000).then(() => ended.push("w"));
  void settleTableSaves("other", 1000).then(() => ended.push("other"));
  await pass();
  expect(ended).toEqual(["w"]);
  await file.recovers();
  expect(ended).toEqual(["w", "other"]);
});

it("doesn't say it can't keep a change the person let go of in a copy", async () => {
  const { a, copy, slowly, words } = await opened(["Lisbon"]);
  slowly();
  for (const item of a.queue.attention()) if ("write" in item) a.queue.retry(item.write.id);
  await pass(2100);
  expect([sentRows(a), words()]).toEqual([["Lisbon", "Lisbon"], [notKept]]);
  await turn(stay("A", { expired: true }));
  copy().discard("Lisbon");
  await pass();
  expect(words()).toEqual([]);
});

describe("a change another list lets go of while its request is out", () => {
  it.each([
    ["no answer", () => new Error("lost")],
    ["main had no session", () => turnedAway("other_account")],
    ["the server refused it", () => refused("invalid_value")],
  ])("goes quietly: %s", async (_, why) => {
    const { a, pc, copy, slowly, all } = await opened();
    a.queue.enqueue(create("Lisbon"));
    await pass();
    await turn(stay("A", { expired: true }));
    const { discard, close } = copy();
    discard("Lisbon");
    await pass();
    const file = slowly();
    a.sent[0]!.answer.reject(why());
    await pass();
    expect([seen(a.queue), a.queue.size, all()]).toEqual([[], 0, []]);
    close();
    await turn(stay("A"));
    await pass();
    await file.recovers();
    expect(sentRows(a)).toEqual(["Lisbon"]);
    expect([pc.disk.size, tableChangesAtRisk()]).toEqual([0, []]);
  });
});

describe("a change saved more than once", () => {
  const change = (
    a: Awaited<ReturnType<typeof opened>>["a"],
    id: number,
    value: string,
  ): Promise<unknown> => {
    Object.assign(a.queue.find(id)!, { values: { name: { value, under: name } } });
    a.queue.dismissRecord(-1);
    return pass();
  };

  it.each(["fails", "hangs"] as const)(
    "is safe once it is again what the file holds, though a save between %s",
    async (how) => {
      const { a, slowly, words } = await opened([], { offline: true }),
        id = a.queue.enqueue(create("one"));
      await pass();
      const file = slowly();
      await change(a, id, "two");
      if (how === "fails") await file.puts("two")[0]!.fails();
      else await pass(2100);
      expect(words()).toEqual([notKept]);
      await change(a, id, "one");
      if (how === "hangs") {
        // The one that hangs may still replace it, so it is saved again.
        expect(words()).toEqual([notKept]);
        await file.puts("one")[0]!.works();
      }
      expect(words()).toEqual([]);
      expect(tableChangesAtRisk().filter(({ safe }) => !safe)).toEqual([]);
      expect(tableDelivery("w")).toBe("waiting");
      // What went wrong before says nothing of the next one.
      await change(a, id, "three");
      expect(words()).toEqual([]);
    },
  );

  it("is tried again when it is once more what had no room, after another was kept", async () => {
    const { a, pc, words } = await opened([], { offline: true });
    pc.refuse((entry) => (valuesOf(entry) === "long" ? "too long" : undefined));
    const id = a.queue.enqueue(create("long"));
    await pass();
    expect(words()).toEqual([notKept]);
    await change(a, id, "short");
    pc.refuse(() => undefined);
    await change(a, id, "long");
    expect([pc.entries().map(valuesOf), words()]).toEqual([["long"], []]);
  });

  it("says nothing more once an older save of the same works after Try again failed", async () => {
    const { a, slowly, words, tryAgain } = await opened([], { offline: true });
    const file = slowly();
    a.queue.enqueue(create("Lisbon"));
    await pass(2100);
    tryAgain();
    await pass();
    // Trying again, nothing has gone wrong yet.
    expect([words(), tableDelivery("w")]).toEqual([[], "waiting"]);
    const [hung, again] = file.puts("Lisbon");
    await again!.fails();
    expect(words()).toEqual([notKept]);
    await hung!.works();
    expect([words(), tableDelivery("w")]).toEqual([[], "waiting"]);
  });

  it("is no longer warned about once a slow save of it works, though the session is out", async () => {
    const { a, slowly, words } = await opened([], { offline: true });
    const file = slowly();
    a.queue.enqueue(create("Lisbon"));
    await pass(2100);
    await turn(stay("A", { expired: true }));
    expect(words()).toEqual([notKept]);
    await file.puts("Lisbon")[0]!.works();
    expect(words()).toEqual([]);
  });

  it("waits for its new save after one failed while the server was away", async () => {
    const { a, slowly } = await opened([], { offline: true });
    const file = slowly();
    a.queue.enqueue(create("Lisbon"));
    await pass();
    await file.puts("Lisbon")[0]!.fails();
    a.page.sync({ ...a, offline: false });
    await pass(500);
    expect(sentRows(a)).toEqual([]);
    await file.puts("Lisbon").at(-1)!.works();
    expect(sentRows(a)).toEqual(["Lisbon"]);
  });
});

describe("the warning", () => {
  it("goes as the address changes, and the change waiting for its save waits for one there", async () => {
    const { a, slowly, words } = await opened([], { offline: true });
    const file = slowly();
    a.queue.enqueue(create("Porto"));
    await pass();
    await file.puts("Porto")[0]!.fails();
    a.page.sync({ ...a, offline: false });
    await pass();
    expect(words()).toEqual([notKept]);
    const old = file.puts("Porto");
    await turn(stay("A", { relay: "new.test" }));
    expect(words()).toEqual([]);
    const saving = () => tableChangesAtRisk().filter(({ key }) => key.endsWith(":persist"));
    expect(saving()).toHaveLength(1);
    for (const call of old) await call.works();
    expect(sentRows(a)).toEqual([]);
    await file.recovers();
    expect(sentRows(a)).toEqual(["Porto"]);
  });

  it("stays away once dismissed, until it went and something fails again", async () => {
    const { a, slowly, words, dismiss } = await opened([], { offline: true });
    const file = slowly();
    a.queue.enqueue(create("Lisbon"));
    await pass();
    await file.puts("Lisbon")[0]!.fails();
    dismiss();
    a.queue.enqueue(create("Porto"));
    await pass();
    for (const call of file.puts("Lisbon")) await call.fails();
    expect(words()).toEqual([]);
    expect(tableDelivery("w")).toBe("attention");
    a.queue.enqueue(create("Faro"));
    await pass();
    await file.recovers();
    expect(tableDelivery("w")).toBe("waiting");
    a.queue.enqueue(create("Braga"));
    await pass();
    await file.puts("Braga")[0]!.fails();
    expect(words()).toEqual([notKept]);
  });

  it("tries a change that had no room once more on Try again", async () => {
    const { a, pc, words, tryAgain } = await opened([], { offline: true });
    pc.refuse(() => "full");
    a.queue.enqueue(create("Lisbon"));
    await pass();
    expect(words()).toEqual([notKept]);
    const asked = pc.puts.length;
    a.queue.dismissRecord(-1);
    await pass();
    expect(pc.puts).toHaveLength(asked);
    tryAgain();
    await pass();
    expect(words()).toEqual([notKept]);
    pc.refuse(() => undefined);
    tryAgain();
    await pass();
    expect([pc.disk.size, words()]).toEqual([1, []]);
  });
});

it("counts nothing for A while signed out once the save that was out works", async () => {
  const { a, slowly } = await opened([], { offline: true });
  const file = slowly();
  a.queue.enqueue(create("Lisbon"));
  await pass();
  await turn(become(null));
  expect(parkedWork()).toEqual([expect.objectContaining({ settling: true })]);
  await file.puts("Lisbon")[0]!.works();
  expect(parkedWork()).toEqual([]);
});

it("says a list needs the person though its file has everything", async () => {
  await opened(["Lisbon"]);
  expect([tableDelivery("w"), tableChangesAtRisk()]).toEqual(["attention", []]);
});

it("offers Discard at quitting only while the file can be told of it, as a restart would bring the change back", async () => {
  const pc = computer(),
    { queue, sent, close } = windowOn(pc),
    discards = () =>
      tableChangesAtRisk().flatMap(({ label, discard }) =>
        label.startsWith("New record") ? [typeof discard] : [],
      );
  pc.hold(() => Promise.reject(new Error("EIO")));
  queue.enqueue(create("Lisbon"));
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  sent[0]!.answer.reject(new Error("Lost reply"));
  await vi.waitFor(() => expect(discards()).toEqual(["function"]));
  close();
  closeCollectionChangeShellsForTests();
  expect(discards()).toEqual(["undefined"]);
  openWindow();
  expect(discards()).toEqual(["function"]);
});

it("is still saving while a confirmed change is being removed, and tries nothing again for another workspace", async () => {
  const { a, slowly, words } = await opened();
  a.queue.enqueue(create("Lisbon"));
  await pass();
  const file = slowly();
  a.sent[0]!.answer.resolve({ result: { id: 9 } });
  await pass();
  expect(tableDelivery("w")).toBe("pending");
  await file.calls[0]!.fails();
  for (const call of file.calls.filter(({ ended }) => !ended)) await call.fails();
  const asked = file.calls.length;
  const shell = { onError: vi.fn(), onSettled: vi.fn(), onNotice: vi.fn() };
  openCollectionChangeShell("other", shell);
  admitCollectionChanges("other");
  await pass();
  expect([words(), file.calls.length]).toEqual([[notRemoved], asked]);
});

it("sends nothing next to a request that is out for a change another window let go of, nor saves that again", async () => {
  const { a, slowly } = await opened();
  const file = slowly();
  a.queue.enqueue(create("Lisbon"));
  await pass(2100);
  const [save] = file.puts("Lisbon");
  await save!.answers({ notKept: [], gone: [save!.change.put[0]!.key] });
  a.queue.enqueue(create("Porto"));
  await pass(2100);
  expect([sentRows(a), file.puts("Lisbon")]).toEqual([["Lisbon"], []]);
  // Nor in the file of another address.
  await turn(stay("A", { relay: "new.test" }));
  expect(file.puts("Lisbon")).toEqual([]);
  a.sent[0]!.answer.resolve({ result: { id: 9 } });
  await pass();
  await file.recovers();
  expect(sentRows(a)).toEqual(["Lisbon", "Porto"]);
});

describe("what a person let go of stays gone", () => {
  it.each(["works", "fails"] as const)(
    "in a list opened again, though a first removal then %s",
    async (how) => {
      const { a, pc, slowly, tryAgain } = await opened(["Lisbon"]);
      const file = slowly();
      discard(a.queue, "Lisbon");
      await pass(SAVE_WAIT_MS + 100);
      tryAgain();
      await pass();
      const [hung, again] = file.calls;
      await again!.works();
      a.close();
      await pass();
      const next = windowOn(pc, { offline: true, saveChanges: a.saveChanges });
      next.queue.enqueue(create("Porto"));
      await pass();
      await file.puts("Porto")[0]!.works();
      await hung![how]();
      discard(next.queue, "Porto");
      await pass();
      expect(tableChangesAtRisk()).toEqual([settledRow]);
      await file.recovers();
      expect([pc.disk.size, tableChangesAtRisk()]).toEqual([0, []]);
    },
  );

  it("and only that, when the account's own list handed it back and closed with the session out", async () => {
    const other = { ...name, fieldId: "other", name: "Other" },
      two = {
        fields: [name, other],
        operations: operations.map((op) => ({ ...op, fieldIds: ["name", "other"] })),
      };
    const { pc, a } = await opened([], two);
    a.queue.enqueue({
      ...edit("Lisbon"),
      values: { name: { value: "Lisbon", under: name }, other: { value: "Faro", under: other } },
    });
    await pass();
    a.sent[0]!.answer.reject(new Error("lost"));
    await pass();
    a.page.sync({ ...a, ...newRules });
    a.queue.rulesChanged();
    await pass();
    expect(a.queue.attention()).toHaveLength(2);
    await turn(stay("A", { expired: true }));
    a.queue.dismiss("1", "other");
    a.close();
    await pass();
    await turn(stay("A"));
    const next = windowOn(pc, { ...two, ...newRules, checkChanges: a.checkChanges });
    await pass();
    expect(next.queue.attention()).toHaveLength(1);
    expect(pc.entries().map(({ values }) => Object.keys(values))).toEqual([["name"]]);
    await turn(stay("A", { expired: true }));
    next.queue.dismiss("1", "name");
    next.close();
    await pass();
    await turn(stay("A"));
    expect([pc.disk.size, tableChangesAtRisk()]).toEqual([0, []]);
  });

  it("in every signed-out copy, once discarded in one, though the list's rules changed", async () => {
    const { pc, copy } = await opened(["Lisbon"]);
    await turn(become(null));
    const one = copy(newRules),
      other = copy(newRules);
    one.discard("Lisbon");
    await pass();
    expect([seen(one.queue), seen(other.queue)]).toEqual([[], []]);
    expect([pc.disk.size, tableChangesAtRisk()]).toEqual([0, []]);
    await turn(become("A"));
    expect(seen(windowOn(pc).queue)).toEqual([]);
  });

  it("or is counted at quitting while its removal is out at the address before", async () => {
    const { a, keys, slowly } = await opened(["Lisbon"]);
    const file = slowly();
    discard(a.queue, "Lisbon");
    await pass();
    await turn(stay("A", { relay: "new.test" }));
    expect(tableChangesAtRisk()).toEqual([settledRow]);
    await file.removals(keys.Lisbon!)[0]!.works();
    expect(tableChangesAtRisk()).toEqual([]);
  });
});

describe("a signed-out copy lets go of nothing by itself, though the list's rules changed", () => {
  const gone = { ...edit("Lisbon"), kind: "delete" as const, operationId: "delete", values: {} };
  it.each([
    ["an edit behind a later one, signed out", edit("Lisbon"), false],
    ["a deletion, signed out", gone, false],
    ["an edit behind a later one, the session out", edit("Lisbon"), true],
    ["a deletion, the session out", gone, true],
  ])("%s", async (_, change, expired) => {
    const { pc, a, copy } = await opened();
    a.queue.enqueue(change);
    await pass();
    a.sent[0]!.answer.reject(new Error("lost"));
    await pass();
    if (change.kind === "edit") a.queue.enqueue(edit("Porto"));
    await pass();
    const kept = pc.entries().map(({ key }) => key);
    expect(kept).toHaveLength(change.kind === "edit" ? 2 : 1);
    await turn(expired ? stay("A", { expired }) : become(null));
    const { queue, close } = copy(newRules);
    await pass();
    expect(queue.attention()).toHaveLength(kept.length);
    close();
    await pass();
    await turn(expired ? stay("A") : become("A"));
    expect(pc.entries().map(({ key }) => key)).toEqual(kept);
    expect(windowOn(pc).queue.attention()).toHaveLength(kept.length);
  });
});

describe("the warning says what is so, whoever can act on it", () => {
  /** A's change that this computer doesn't keep, with A's session out and a copy open. */
  const notKeeping = async (rows: string[] = []) => {
    const all = await opened(rows, { offline: true });
    all.pc.refuse((entry) => (valuesOf(entry) === "Porto" ? "full" : undefined));
    all.a.queue.enqueue(create("Porto"));
    await pass();
    expect(all.words()).toEqual([notKept]);
    await turn(stay("A", { expired: true }));
    return { ...all, copied: all.copy() };
  };
  const back = async ({ a, pc, words }: Awaited<ReturnType<typeof notKeeping>>) => {
    expect([words(), tableDelivery("w")]).toEqual([[notKept], "attention"]);
    pc.refuse(() => undefined);
    await turn(stay("A"));
    // The server is asked first whether another window let go of it meanwhile.
    expect(words()).toEqual([notKept]);
    a.page.sync({ ...a, offline: false });
    await pass();
    expect([pc.entries().map(valuesOf), words()]).toEqual([["Porto"], []]);
  };

  it("still after Try again, while the session is out", async () => {
    const all = await notKeeping();
    all.tryAgain();
    await pass();
    all.pc.refuse(() => undefined);
    all.tryAgain();
    await pass();
    await back(all);
  });

  it("still after Try again, while the server has yet to be asked about it", async () => {
    const all = await notKeeping();
    await turn(stay("A"));
    all.tryAgain();
    await pass();
    expect([all.words(), tableDelivery("w")]).toEqual([[notKept], "attention"]);
  });

  it("still after a copy's removal made room", async () => {
    const all = await notKeeping(["Lisbon"]);
    all.copied.discard("Lisbon");
    await pass();
    expect(all.pc.disk.size).toBe(0);
    await back(all);
  });

  it("again once signed out, with its list closed", async () => {
    const { a, pc, copy, keys, slowly, words, tryAgain } = await opened(["Lisbon"]);
    a.close();
    await turn(stay("A", { expired: true }));
    const file = slowly(),
      { discard, close } = copy();
    discard("Lisbon");
    await pass();
    await file.removals(keys.Lisbon!)[0]!.fails();
    close();
    await pass();
    await turn(become(null));
    expect(words()).toEqual([notRemoved]);
    for (const call of file.removals(keys.Lisbon!)) await call.fails();
    expect(words()).toEqual([notRemoved]);
    tryAgain();
    await pass(SAVE_WAIT_MS + 100);
    expect([words(), file.removals(keys.Lisbon!)]).toEqual([[notRemoved], [expect.anything()]]);
    // One that hangs is asked for once more.
    tryAgain();
    await pass();
    expect([words(), file.removals(keys.Lisbon!)]).toEqual([[], Array(2).fill(expect.anything())]);
    await file.recovers();
    expect([pc.disk.size, words(), tableChangesAtRisk()]).toEqual([0, [], []]);
  });

  it("again when Try again fails, with the session out and no list open", async () => {
    const { a, slowly, words, tryAgain } = await opened(["Lisbon"]);
    const file = slowly();
    discard(a.queue, "Lisbon");
    await pass();
    a.close();
    await file.calls[0]!.fails();
    for (const call of file.calls.filter(({ ended }) => !ended)) await call.fails();
    await turn(stay("A", { expired: true }));
    for (const call of file.calls.filter(({ ended }) => !ended)) await call.fails();
    const asked = file.calls.length;
    tryAgain();
    await pass();
    expect([words(), file.calls.length]).toEqual([[], asked + 1]);
    await file.calls.at(-1)!.fails();
    expect(words()).toEqual([notRemoved]);
  });

  it("still after a sign-in that began with the session out ended with nobody", async () => {
    const { a, copy, keys, slowly, words } = await opened(["Lisbon"]);
    a.close();
    await turn(stay("A", { expired: true }));
    const file = slowly(),
      { discard, close } = copy();
    discard("Lisbon");
    await pass();
    await file.removals(keys.Lisbon!)[0]!.fails();
    close();
    await pass();
    await turn(signingIn());
    await turn(become(null));
    for (const call of file.removals(keys.Lisbon!)) await call.fails();
    expect([words(), tableChangesAtRisk()]).toEqual([[notRemoved], [settledRow]]);
  });

  it("in the next shell, when it went wrong with none open", async () => {
    const { a, slowly } = await opened([], { offline: true });
    const file = slowly();
    a.close();
    closeCollectionChangeShellsForTests();
    a.queue.page().sync({ ...a, saveChanges: a.saveChanges });
    a.queue.enqueue(create("Lisbon"));
    await pass();
    await file.puts("Lisbon")[0]!.fails();
    const onError = vi.fn();
    openCollectionChangeShell("w", { onError, onSettled: vi.fn(), onNotice: vi.fn() });
    a.queue.dismissRecord(-1);
    await pass();
    expect(onError.mock.calls.map(([said]) => said)).toEqual([notKept]);
  });

  /** A's change is in the file as it is, though saving it also went wrong, and the session is out. */
  type Opened = Awaited<ReturnType<typeof opened>>;
  const slowSave = async ({ a }: Opened, file: Disk, row = "Lisbon") => {
    a.queue.enqueue(create(row));
    await pass(SAVE_WAIT_MS + 100);
    return file.puts(row).at(-1)!;
  };
  /** The save of what is about to go is out as the session runs out, so the change is what it was before. */
  const takenBack = async ({ a }: Opened, file: Disk) => {
    a.queue.enqueue(create("Lisbon"));
    await pass();
    await file.puts("Lisbon")[0]!.works();
    a.page.sync({ ...a, offline: false });
    await pass();
    const call = file.puts("Lisbon")[0]!;
    await turn(stay("A", { expired: true }));
    return call;
  };
  it.each<[string, (all: Opened, file: Disk) => Promise<void>]>([
    [
      "slow",
      async (all, file) => {
        const slow = await slowSave(all, file);
        await turn(stay("A", { expired: true }));
        await slow.works();
      },
    ],
    [
      "slow, and another change was saved first",
      async (all, file) => {
        const slow = await slowSave(all, file),
          other = await slowSave(all, file, "Porto");
        await turn(stay("A", { expired: true }));
        await other.works();
        await slow.works();
      },
    ],
    [
      "slow, and Try again failed first",
      async (all, file) => {
        const slow = await slowSave(all, file);
        all.tryAgain();
        await pass();
        await file.puts("Lisbon")[1]!.fails();
        for (const call of file.puts("Lisbon").slice(1)) await call.fails();
        await turn(stay("A", { expired: true }));
        await slow.works();
      },
    ],
    ["taken back, and then failed", async (all, file) => (await takenBack(all, file)).fails()],
    [
      "taken back, had no room, and a copy's removal then made some",
      async (all, file) => {
        const { copy, keys } = all;
        const call = await takenBack(all, file);
        const { key } = call.change.put[0]!;
        await call.answers({ notKept: [{ key, reason: "full" }], gone: [] });
        const closed = copy();
        closed.discard("Faro");
        await pass();
        await file.removals(keys.Faro!)[0]!.works();
        closed.close();
      },
    ],
  ])("not of a new save, once the one before it was %s", async (was, before) => {
    const all = await opened(was.includes("copy") ? ["Faro"] : []),
      { a, slowly, words } = all;
    a.page.sync({ ...a, offline: true });
    const file = slowly();
    await before(all, file);
    expect(words()).toEqual([]);
    a.page.sync({ ...a, offline: false });
    await pass();
    await turn(stay("A"));
    expect(file.puts("Lisbon")).not.toEqual([]);
    expect([words(), tableDelivery("w")]).toEqual([[], "pending"]);
  });

  it.each(["fails", "hangs"] as const)(
    "when the last of three saves %s, though the first was the same",
    async (how) => {
      const { a, slowly, words, tryAgain } = await opened([], { offline: true });
      const file = slowly();
      a.queue.enqueue(create("Lisbon"));
      await pass(SAVE_WAIT_MS + 100);
      a.page.sync({ ...a, offline: false });
      await pass();
      a.page.sync({ ...a, offline: true });
      a.queue.rulesChanged();
      await pass();
      const [first, second, third] = file.puts("Lisbon");
      const [was, between, again] = [first, second, third].map((call) => call!.change.put[0]);
      expect(again).toEqual(was);
      expect(between).not.toEqual(was);
      await first!.works();
      await second!.works();
      if (how === "fails") for (const call of file.puts("Lisbon")) await call.fails();
      else await pass(SAVE_WAIT_MS + 100);
      expect([words(), tableDelivery("w"), a.sent]).toEqual([[notKept], "attention", []]);
      tryAgain();
      await file.recovers();
      expect([words(), tableDelivery("w")]).toEqual([[], "waiting"]);
    },
  );

  /** Saves of one form, another, and the first again, all out at once. */
  const threeSaves = async ({ a }: Opened, file: Disk) => {
    a.queue.enqueue(create("Lisbon"));
    await pass();
    a.page.sync({ ...a, offline: false });
    await pass();
    a.page.sync({ ...a, offline: true });
    a.queue.rulesChanged();
    await pass();
    const saves = file.puts("Lisbon");
    const [was, between, again] = saves.map((call) => call.change.put[0]!);
    expect([saves.length, again]).toEqual([3, was]);
    expect(between).not.toEqual(was);
    return { first: saves[0]!, second: saves[1]!, third: saves[2]!, wanted: was! };
  };

  it.each(["fails", "hangs"] as const)(
    "when the last of three saves %s before the first, which was the same, works",
    async (how) => {
      const all = await opened([], { offline: true }),
        file = all.slowly(),
        { first, second, third, wanted } = await threeSaves(all, file);
      const said = () => [all.words(), tableDelivery("w")];
      if (how === "fails") await third.fails();
      else await pass(SAVE_WAIT_MS + 100);
      expect(said()).toEqual([[notKept], "attention"]);
      await first.works();
      expect(said()).toEqual([[notKept], "attention"]);
      await second.works();
      expect(said()).toEqual([[notKept], "attention"]);
      await file.recovers();
      expect([said(), all.pc.entries(), all.a.sent]).toEqual([[[], "waiting"], [wanted], []]);
    },
  );

  it.each(["works", "fails", "hangs"] as const)(
    "as Try again asks for what a slow save may still replace, and the new save %s",
    async (how) => {
      const all = await opened([], { offline: true }),
        file = all.slowly(),
        { first, second, wanted } = await threeSaves(all, file);
      await first.works();
      await pass(SAVE_WAIT_MS + 100);
      all.tryAgain();
      await pass();
      const last = file.puts("Lisbon").at(-1)!;
      expect(file.puts("Lisbon")).toHaveLength(3);
      await second.works();
      await file.puts("Lisbon")[0]!.fails();
      if (how === "works") await last.works();
      else if (how === "fails") await last.fails();
      else await pass(SAVE_WAIT_MS + 100);
      expect([all.words(), tableDelivery("w")]).toEqual(
        how === "works" ? [[], "waiting"] : [[notKept], "attention"],
      );
      if (how === "works") expect(all.pc.entries()).toEqual([wanted]);
    },
  );

  it("not of the form about to go, which had no room, once the one the file has is wanted again", async () => {
    const all = await opened([], { offline: true }),
      call = await takenBack(all, all.slowly());
    const { key } = call.change.put[0]!;
    await call.answers({ notKept: [{ key, reason: "full" }], gone: [] });
    expect([all.words(), tableDelivery("w")]).toEqual([[], "waiting"]);
  });

  it("and what was saved last isn't asked for again with each change, though an older save hangs", async () => {
    const all = await opened([], { offline: true }),
      file = all.slowly(),
      { first, third } = await threeSaves(all, file);
    await first.works();
    await third.works();
    all.a.queue.enqueue(create("Porto"));
    await pass();
    expect([file.puts("Lisbon").length, file.puts("Porto").length]).toEqual([1, 1]);
  });

  it("nor lists a second save of what the file has, once the one between fails", async () => {
    const all = await opened([], { offline: true }),
      file = all.slowly(),
      { first, second } = await threeSaves(all, file);
    await first.works();
    await pass(SAVE_WAIT_MS + 100);
    await second.fails();
    expect([all.words(), tableDelivery("w"), tableChangesAtRisk()]).toEqual([[], "waiting", []]);
  });

  it("when the form about to go had no room, and the session then ran out", async () => {
    const { a, slowly, words } = await opened();
    const file = slowly();
    a.queue.enqueue(create("Lisbon"));
    await pass();
    const [save] = file.puts("Lisbon");
    await turn(stay("A", { expired: true }));
    const { key } = save!.change.put[0]!;
    await save!.answers({ notKept: [{ key, reason: "full" }], gone: [] });
    expect([words(), tableDelivery("w")]).toEqual([[notKept], "attention"]);
  });

  it("until a newer form is on its way, which the sync mark says at once", async () => {
    const { a, pc, slowly, words } = await opened([], { offline: true });
    const file = slowly();
    const marks: unknown[] = [];
    const stop = subscribeToTableChanges(() => marks.push(tableDelivery("w")));
    const full = async () => {
      const save = file.puts("Lisbon")[0]!;
      await save.answers({
        notKept: [{ key: save.change.put[0]!.key, reason: "full" }],
        gone: [],
      });
      expect([words(), marks.at(-1)]).toEqual([[notKept], "attention"]);
    };
    a.queue.enqueue(create("Lisbon"));
    await pass();
    await full();
    a.page.sync({ ...a, offline: false });
    await pass();
    expect([words(), marks.at(-1)]).toEqual([[], "pending"]);
    // The newer form has no room either, and goes. Then there is room for the earlier one, so for this one too.
    await full();
    a.sent[0]!.answer.reject(turnedAway("offline"));
    await pass();
    a.page.sync({ ...a, offline: true });
    a.page.sync({ ...a, offline: false });
    await pass();
    await file.recovers();
    expect(pc.entries()).toEqual([...a.queue.wanted().values()]);
    expect(pc.entries()[0]).toHaveProperty("sentRequest");
    stop();
  });

  it.each(["on its way", "not confirmed"])(
    "when only the form from before it went has room, the change is %s and the session ran out",
    async (state) => {
      const { a, pc, slowly, words } = await opened();
      const file = slowly();
      a.queue.enqueue(create("Lisbon"));
      await pass();
      const [save] = file.puts("Lisbon"),
        { key } = save!.change.put[0]!;
      await save!.answers({ notKept: [{ key, reason: "full" }], gone: [] });
      a.sent[0]!.answer.reject(turnedAway("offline"));
      await pass();
      a.page.sync({ ...a, offline: true });
      await pass();
      const [earlier] = file.puts("Lisbon");
      a.page.sync({ ...a, offline: false });
      await pass(SAVE_WAIT_MS + 100);
      if (state === "not confirmed") a.sent[1]!.answer.reject(new Error("lost"));
      await turn(stay("A", { expired: true }));
      await earlier!.works();
      expect(pc.entries()[0]).not.toHaveProperty("sentRequest");
      expect([words(), tableDelivery("w")]).toEqual([[notKept], "attention"]);
      await turn(stay("A"));
      await file.recovers();
      expect(pc.entries()[0]).toHaveProperty("sentRequest");
      expect(words()).toEqual([]);
    },
  );

  it("not when only the earlier form has room while the form about to go is saved again", async () => {
    const all = await opened([], { offline: true }),
      file = all.slowly(),
      { first, second, third } = await threeSaves(all, file);
    all.a.page.sync({ ...all.a, offline: false });
    await pass();
    await first.works();
    const { key } = second.change.put[0]!;
    await second.answers({ notKept: [{ key, reason: "full" }], gone: [] });
    await third.works();
    expect([all.words(), tableDelivery("w")]).toEqual([[], "pending"]);
    await file.recovers();
    expect(all.pc.entries()).toEqual([...all.a.queue.wanted().values()]);
  });

  /** Lisbon is entered, and there is no room for it in the form about to go. */
  const noRoom = async (a: Opened["a"], file: Disk) => {
    a.queue.enqueue(create("Lisbon"));
    await pass();
    const [save] = file.puts("Lisbon"),
      { key } = save!.change.put[0]!;
    return () => save!.answers({ notKept: [{ key, reason: "full" }], gone: [] });
  };
  /** The session runs out, and what is still out works in this order. Only the form from before it went gets there. */
  const onlyEarlierWorks = async (
    { a, pc, words }: Opened,
    file: Disk,
    state: string,
    saves: { works(): Promise<void> }[],
  ) => {
    if (state === "not confirmed") a.sent.at(-1)!.answer.reject(new Error("lost"));
    await turn(stay("A", { expired: true }));
    const lisbon = () => pc.entries().find((entry) => valuesOf(entry) === "Lisbon");
    for (const save of saves) {
      await save.works();
      expect(lisbon() ?? {}).not.toHaveProperty("sentRequest");
      expect([words(), tableDelivery("w")]).toEqual([[notKept], "attention"]);
    }
    await turn(stay("A"));
    await file.recovers();
    expect(lisbon()).toHaveProperty("sentRequest");
    expect(words()).toEqual([]);
  };
  it.each(["on its way", "not confirmed"])(
    "when a discarded change makes room for only the earlier form, the change is %s and the session ran out",
    async (state) => {
      const all = await opened(["Paris"]),
        { a, keys } = all,
        file = all.slowly();
      await (
        await noRoom(a, file)
      )();
      discard(a.queue, "Paris");
      await pass();
      const [removal] = file.removals(keys.Paris!);
      a.sent.at(-1)!.answer.reject(turnedAway("offline"));
      await pass();
      a.page.sync({ ...a, offline: true });
      await pass();
      const [earlier] = file.puts("Lisbon");
      a.page.sync({ ...a, offline: false });
      await pass(SAVE_WAIT_MS + 100);
      await onlyEarlierWorks(all, file, state, [removal!, earlier!]);
    },
  );
  it.each(["on its way", "not confirmed"])(
    "when the workspace was left and opened again, two saves of the earlier form are out, the change is %s and the session ran out",
    async (state) => {
      const all = await opened(),
        { a } = all,
        file = all.slowly(),
        full = await noRoom(a, file);
      admitCollectionChanges("w")();
      await full();
      a.page.sync({ ...a, offline: true });
      await pass();
      const saves = file.puts("Lisbon");
      expect(saves).toHaveLength(2);
      a.page.sync({ ...a, offline: false });
      admitCollectionChanges("w");
      await pass(SAVE_WAIT_MS + 100);
      await onlyEarlierWorks(all, file, state, saves);
    },
  );

  it("not for a moment as room comes back and the form about to go is saved again", async () => {
    const all = await opened(),
      { a, words } = all,
      file = all.slowly();
    await (
      await noRoom(a, file)
    )();
    a.sent[0]!.answer.reject(turnedAway("offline"));
    await pass();
    a.page.sync({ ...a, offline: true });
    await pass();
    const said: unknown[] = [];
    const stop = subscribeToTableChanges(() => said.push([words(), tableDelivery("w")]));
    a.page.sync({ ...a, offline: false });
    await pass();
    await file.puts("Lisbon")[0]!.works();
    expect(said).not.toContainEqual([[notKept], "attention"]);
    expect([words(), file.puts("Lisbon").length]).toEqual([[], 1]);
    stop();
  });

  it("not once there is room, though an earlier form asked for after it had none", async () => {
    const all = await opened(),
      { a, pc, words } = all,
      file = all.slowly();
    await (
      await noRoom(a, file)
    )();
    a.sent[0]!.answer.reject(turnedAway("offline"));
    await pass();
    a.page.sync({ ...a, offline: true });
    a.page.sync({ ...a, offline: false });
    await pass();
    for (const { change, answers } of file.puts("Lisbon"))
      if (!change.put[0]!.sentRequest)
        await answers({ notKept: [{ key: change.put[0]!.key, reason: "full" }], gone: [] });
    await file.recovers();
    expect(words()).toEqual([]);
    expect(pc.entries()).toEqual([...a.queue.wanted().values()]);
  });

  it("still once the session ran out, when what is wanted again had no room", async () => {
    const { a, slowly, words } = await opened();
    a.queue.enqueue(create("Lisbon"));
    await pass();
    const file = slowly();
    a.sent[0]!.answer.reject(turnedAway("offline"));
    await pass();
    a.page.sync({ ...a, offline: true });
    await pass();
    const [save] = file.puts("Lisbon");
    await save!.answers({
      notKept: [{ key: save!.change.put[0]!.key, reason: "full" }],
      gone: [],
    });
    expect([words(), tableDelivery("w")]).toEqual([[notKept], "attention"]);
    await turn(stay("A", { expired: true }));
    expect([words(), tableDelivery("w")]).toEqual([[notKept], "attention"]);
  });

  // Main names a new address and a session that ran out in one answer, or in two before anything is asked for.
  it.each(["at once", "before the save"])(
    "when the server's address changes and the session runs out %s, there and at the first address again",
    async (when) => {
      const { a, pc, words } = await opened(["Paris"]);
      const move = async (relay: string) => {
        pc.disk.clear();
        if (when === "before the save") void stay("A", { relay });
        await turn(stay("A", { relay, expired: true }));
        await pass(SAVE_WAIT_MS + 100);
        expect([words(), tableDelivery("w")]).toEqual([[notKept], "attention"]);
      };
      await move("new.test");
      await move("relay.test");
      await turn(stay("A"));
      expect(pc.entries()).toEqual([...a.queue.wanted().values()]);
      expect(words()).toEqual([]);
    },
  );

  it("when A signs in again, and the session ran out before what had no room is saved", async () => {
    const all = await opened(),
      { a, words } = all,
      file = all.slowly();
    await (
      await noRoom(a, file)
    )();
    await turn(become(null));
    expect(words()).toEqual([]);
    await turn(become("A", { expired: true }));
    await pass(SAVE_WAIT_MS + 100);
    expect([words(), tableDelivery("w")]).toEqual([[notKept], "attention"]);
    await turn(stay("A"));
    await file.recovers();
    expect(words()).toEqual([]);
  });

  it("when the file is read without the change, while the session is out", async () => {
    const { a, pc, words } = await opened(["Paris"]);
    pc.disk.clear();
    await turn(stay("A", { expired: true }));
    a.queue.hydrateOfflineWrites([]);
    await pass();
    expect([words(), tableDelivery("w")]).toEqual([[notKept], "attention"]);
    await turn(stay("A"));
    expect([words(), pc.entries().map(valuesOf)]).toEqual([[], ["Paris"]]);
  });

  it("not of a change entered while the session is out, which waits to be signed in for", async () => {
    const { a, words } = await opened();
    await turn(stay("A", { expired: true }));
    a.queue.enqueue(create("Lisbon"));
    await pass(SAVE_WAIT_MS + 100);
    expect([words(), tableDelivery("w")]).toEqual([[], "waiting"]);
    expect(tableChangesAtRisk()).toEqual([
      expect.objectContaining({ reason: "Sign in again to save this" }),
    ]);
  });

  it("of a failed removal no more once A signs in again and it's asked for, which the sync mark says too", async () => {
    const { copy, slowly, words } = await opened(["Lisbon"]);
    const file = slowly();
    await turn(become(null));
    const signedOut = copy();
    signedOut.discard("Lisbon");
    await pass();
    signedOut.close();
    let mark = tableDelivery("w");
    const stop = subscribeToTableChanges(() => (mark = tableDelivery("w")));
    await file.calls.at(-1)!.fails();
    expect([words(), mark]).toEqual([[notRemoved], "attention"]);
    await turn(become("A", { expired: true }));
    expect(words()).toEqual([]);
    expect(mark).not.toBe("attention");
    stop();
  });

  it("of a removal that failed while signed out, which the sync mark says as a copy opens", async () => {
    const { a, copy, slowly, words } = await opened(["Lisbon"]);
    const file = slowly();
    discard(a.queue, "Lisbon");
    await pass();
    await turn(become(null));
    for (const call of file.calls) await call.fails();
    const marks: unknown[] = [];
    const stop = subscribeToTableChanges(() => marks.push(tableDelivery("w")));
    copy();
    await pass();
    expect([words(), marks.at(-1)]).toEqual([[notRemoved], "attention"]);
    stop();
  });

  it("of a removal that failed while the server has yet to answer the change", async () => {
    const { a, copy, slowly, words } = await opened([]);
    a.queue.enqueue(create("Lisbon"));
    await pass();
    expect(a.sent).toHaveLength(1);
    await turn(stay("A", { expired: true }));
    const file = slowly();
    copy().discard("Lisbon");
    await pass();
    for (let at = 0; at < 3 && !file.calls.every(({ ended }) => ended); at++)
      await file.calls.find(({ ended }) => !ended)!.fails();
    expect([words(), tableDelivery("w"), tableChangesAtRisk()]).toEqual([
      [notRemoved],
      "attention",
      expect.arrayContaining([expect.objectContaining({ reason: notRemovedYet(true) })]),
    ]);
  });

  it("while a slow save may still replace what the file has, though another change was saved", async () => {
    const all = await opened([], { offline: true }),
      file = all.slowly();
    all.a.queue.enqueue(create("Lisbon"));
    await pass();
    await file.puts("Lisbon")[0]!.works();
    all.a.page.sync({ ...all.a, offline: false });
    await pass();
    all.a.queue.enqueue(create("Porto"));
    await pass();
    await turn(stay("A", { expired: true }));
    await pass(SAVE_WAIT_MS + 100);
    await file.puts("Porto")[0]!.works();
    expect([all.words(), tableDelivery("w")]).toEqual([[notKept], "attention"]);
    await file.puts("Lisbon")[0]!.works();
    expect([all.words(), tableDelivery("w")]).toEqual([[], "waiting"]);
  });

  it("and the sync mark says the same, each time either changes", async () => {
    const { a, slowly, words, tryAgain } = await opened([], { offline: true });
    const file = slowly();
    const marks: unknown[] = [];
    const stop = subscribeToTableChanges(() => marks.push(tableDelivery("w")));
    a.queue.enqueue(create("Lisbon"));
    await pass();
    await file.puts("Lisbon")[0]!.works();
    a.page.sync({ ...a, offline: false });
    await pass();
    await file.puts("Lisbon")[0]!.fails();
    expect([words(), marks.at(-1)]).toEqual([[notKept], "attention"]);
    // The change is once more what the file has.
    a.sent[0]!.answer.reject(turnedAway("offline"));
    await pass();
    expect([words(), marks.at(-1)]).toEqual([[], tableDelivery("w")]);
    expect(marks.at(-1)).not.toBe("attention");
    a.queue.enqueue(create("Porto"));
    await pass();
    await file.puts("Porto")[0]!.fails();
    for (const call of file.puts("Porto")) await call.fails();
    expect([words(), marks.at(-1)]).toEqual([[notKept], "attention"]);
    tryAgain();
    expect(marks.at(-1)).not.toBe("attention");
    stop();
  });

  it("not of a new save, once a slow one of an earlier form that was tried twice works", async () => {
    const { a, slowly, words, tryAgain } = await opened([], { offline: true });
    const file = slowly();
    a.queue.enqueue(create("Lisbon"));
    await pass(SAVE_WAIT_MS + 100);
    tryAgain();
    await pass(SAVE_WAIT_MS + 100);
    a.page.sync({ ...a, offline: false });
    await pass();
    expect(file.puts("Lisbon")).toHaveLength(3);
    await file.puts("Lisbon")[0]!.works();
    expect([words(), tableDelivery("w")]).toEqual([[], "pending"]);
  });

  it("not of a new save, as another change's removal makes room for an earlier form", async () => {
    const { a, keys, slowly, words } = await opened(["Faro"]);
    a.page.sync({ ...a, offline: true });
    const file = slowly();
    a.queue.enqueue(create("Lisbon"));
    await pass();
    const [save] = file.puts("Lisbon");
    await save!.answers({
      notKept: [{ key: save!.change.put[0]!.key, reason: "full" }],
      gone: [],
    });
    expect(words()).toEqual([notKept]);
    a.page.sync({ ...a, offline: false });
    await pass();
    discard(a.queue, "Faro");
    await pass();
    expect(words()).toEqual([]);
    await file.removals(keys.Faro!)[0]!.works();
    expect(words()).toEqual([]);
  });

  it("until the slow save of a change that was taken back works", async () => {
    const all = await opened([], { offline: true }),
      call = await takenBack(all, all.slowly());
    await pass(SAVE_WAIT_MS + 100);
    // It may still replace what the file has.
    expect(all.words()).toEqual([notKept]);
    await call.works();
    expect([all.words(), tableDelivery("w")]).toEqual([[], "waiting"]);
  });

  it.each(["before", "after"] as const)(
    "not of a second save of the same that hangs %s the first one worked",
    async (when) => {
      const all = await opened([], { offline: true }),
        file = all.slowly(),
        first = await slowSave(all, file);
      all.tryAgain();
      await pass(when === "before" ? SAVE_WAIT_MS + 100 : 20);
      await first.works();
      await pass(SAVE_WAIT_MS + 100);
      expect([all.words(), tableDelivery("w"), tableChangesAtRisk()]).toEqual([[], "waiting", []]);
    },
  );

  it("not of a file no longer used, once the address is known", async () => {
    resetWriteQueuesForTests();
    resetListAccountForTests();
    await turn(become("A", { relay: null }));
    const all = await opened([], { offline: true }),
      file = all.slowly();
    all.a.queue.enqueue(create("Lisbon"));
    await pass();
    await file.puts("Lisbon")[0]!.fails();
    expect(all.words()).toEqual([notKept]);
    await turn(stay("A"));
    await file.recovers();
    expect([all.pc.entries().map(valuesOf), all.words()]).toEqual([["Lisbon"], []]);
  });
});

it("keeps nothing of a list once it closed and its address changed", async () => {
  const { a } = await opened([], { offline: true });
  a.queue.dismissRecord(-1);
  await pass();
  await turn(stay("A", { relay: "new.test" }));
  a.close();
  await pass();
  await turn(stay("A", { relay: "newer.test" }));
  expect(tableFiles()).toEqual([]);
});
