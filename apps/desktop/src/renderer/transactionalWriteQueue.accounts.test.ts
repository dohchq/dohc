import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../testing/deferred";
import {
  become,
  computer,
  create,
  openWindow,
  name,
  refused,
  scope,
  seen,
  stay,
  tick,
  valuesOf,
  windowOn,
  type Computer,
} from "../testing/listWindow";
import { resetAccountNoticesForTests } from "./accountNotices";
import { admitCollectionChanges, openCollectionChangeShell } from "./collectionChangeShells";
import { parkedWork, resetListAccountForTests } from "./listAccount";
import {
  resetWriteQueuesForTests,
  tableChangesAtRisk,
  tableDelivery,
  WriteQueue,
  tableReady,
  writeQueueFor,
  type WriteQueueHost,
} from "./transactionalWriteQueue";

// Whose changes are whose. Each account's changes to a table are its own queue's, and nothing of one account is
// shown, saved or sent while another's lists are open.
beforeEach(async () => {
  resetListAccountForTests();
  openWindow();
  await become("A");
});
afterEach(() => {
  vi.useRealTimers();
  resetWriteQueuesForTests();
  resetAccountNoticesForTests();
  resetListAccountForTests();
});

type Opened = ReturnType<typeof windowOn>;
/** The workspace's shell, with what it was told. */
const shell = () => {
  const told = { onError: vi.fn(), onSettled: vi.fn(), onNotice: vi.fn() };
  openCollectionChangeShell("w", told);
  admitCollectionChanges("w");
  return told;
};
const here = {
  onServer: false,
  allowOfflineQueue: false,
  saveChanges: undefined,
  checkChanges: undefined,
} as Partial<WriteQueueHost>;
const noFile = { ...here, onServer: true } as Partial<WriteQueueHost>;
const lists = {
  "on this computer": here,
  "on a server with a file": {},
  "on a server without one": noFile,
} satisfies Record<string, Partial<WriteQueueHost>>;
type List = keyof typeof lists;
const all = Object.keys(lists) as List[];
const file: List = "on a server with a file";
const lost = () => new Error("lost");

/** How far A's new row "Lisbon" had come when the account changed, and what its late answer does. */
interface State {
  on: readonly List[];
  before(opened: Opened, pc: Computer): Promise<unknown>;
  after?(opened: Opened, pc: Computer): unknown;
  /** What A finds again after B, whose sign-in deletes A's file. */
  back: (list: List) => unknown[];
  /** How many of A's changes quitting would lose while B is signed in, before the late answer. */
  counted: (list: List) => number;
}
const sentRow = async ({ queue, sent }: Opened) => {
  queue.enqueue(create("Lisbon"));
  await vi.waitFor(() => expect(sent).toHaveLength(1));
};
const states: Record<string, State> = {
  "sent, and then saved": {
    on: all,
    before: sentRow,
    after: ({ sent }) => sent[0]!.answer.resolve({ result: { id: 9 } }),
    back: () => [],
    counted: () => 1,
  },
  "sent, and then refused": {
    on: all,
    before: sentRow,
    after: ({ sent }) => sent[0]!.answer.reject(refused("not_unique")),
    back: () => [["record", "Lisbon", false]],
    counted: () => 1,
  },
  "sent, and then lost": {
    on: all,
    before: sentRow,
    after: ({ sent }) => sent[0]!.answer.reject(lost()),
    back: () => [["unconfirmed", "Lisbon"]],
    counted: () => 1,
  },
  "refused before": {
    on: all,
    before: async (opened, pc) => {
      await sentRow(opened);
      opened.sent[0]!.answer.reject(refused("not_unique"));
      await vi.waitFor(() => expect(seen(opened.queue)).toEqual([["record", "Lisbon", false]]));
      await tick();
      expect(pc.disk.size).toBeLessThan(2);
    },
    back: () => [["record", "Lisbon", false]],
    counted: () => 1,
  },
  "not confirmed": {
    on: all,
    before: async (opened) => {
      await sentRow(opened);
      opened.sent[0]!.answer.reject(lost());
      await vi.waitFor(() => expect(seen(opened.queue)).toEqual([["unconfirmed", "Lisbon"]]));
      await tick();
    },
    back: (list) => (list === file ? [] : [["unconfirmed", "Lisbon"]]),
    counted: (list) => (list === file ? 0 : 1),
  },
  "being saved, and then kept": {
    on: [file],
    before: async ({ queue }, pc) => {
      const gate = deferred<void>();
      pc.hold(() => gate.promise);
      Object.assign(pc, { release: () => gate.resolve() });
      queue.enqueue(create("Lisbon"));
      await tick();
    },
    after: (_, pc) => (pc as unknown as { release(): void }).release(),
    back: () => [],
    counted: () => 1,
  },
  "being saved, and then not kept": {
    on: [file],
    before: async ({ queue }, pc) => {
      const gate = deferred<void>();
      pc.hold(() => gate.promise);
      Object.assign(pc, { release: () => gate.reject(new Error("EIO")) });
      queue.enqueue(create("Lisbon"));
      await tick();
    },
    after: (_, pc) => {
      (pc as unknown as { release(): void }).release();
      pc.hold();
    },
    // It never went, so it goes now.
    back: () => ["goes"],
    counted: () => 1,
  },
  "waiting for its list to be read on a server": {
    on: ["on this computer"],
    before: async (opened) => {
      await sentRow(opened);
      opened.sent[0]!.answer.reject(refused("moved"));
      await vi.waitFor(() => expect(opened.describe).toHaveBeenCalled());
    },
    back: () => [["waiting", "Lisbon"]],
    counted: () => 1,
  },
  "sent, and then its list had moved": {
    on: ["on this computer"],
    before: sentRow,
    after: ({ sent }) => sent[0]!.answer.reject(refused("moved")),
    back: () => [["waiting", "Lisbon"]],
    counted: () => 1,
  },
};
const cases = Object.entries(states).flatMap(([state, { on }]) =>
  on.map((list) => [state, list] as const),
);

describe.each(cases)("A's row, %s, in a list %s", (state, list) => {
  const { before, after, back, counted } = states[state]!;
  const start = async () => {
    const pc = computer(),
      a = windowOn(pc, lists[list]);
    await before(a, pc);
    return { pc, a };
  };
  /** B's own row saves as B's, next to nothing of A's. */
  const asB = async (pc: Computer) => {
    const b = windowOn(pc, lists[list]);
    expect(seen(b.queue)).toEqual([]);
    b.queue.enqueue(create("Porto"));
    await vi.waitFor(() => expect(b.sent).toHaveLength(1));
    expect(b.sent[0]!.request.input).toEqual({ values: { name: "Porto" } });
    b.sent[0]!.answer.resolve({ result: { id: 20 } });
    await vi.waitFor(() => expect(b.queue.size).toBe(0));
    await tick();
    expect(b.sent).toHaveLength(1);
    return b;
  };

  it("is never B's, and is A's again once after B", async () => {
    const { pc, a } = await start(),
      sent = a.sent.length,
      said = a.onError.mock.calls.length;
    // Main asked, and B's sign-in deletes A's file.
    const wiped = computer();
    if (!after || state.startsWith("sent")) pc.disk.clear();
    await become("B");
    expect(parkedWork()).toHaveLength(counted(list));
    expect(tableChangesAtRisk()).toEqual([]);
    expect(tableDelivery("w")).toBeNull();
    await asB(wiped);
    after?.(a, pc);
    await tick();
    expect(a.sent).toHaveLength(sent);
    expect(a.onError.mock.calls).toHaveLength(said);
    const b = windowOn(wiped, lists[list]);
    expect(seen(b.queue)).toEqual([]);
    pc.disk.clear();
    await become("A");
    const again = windowOn(pc, lists[list]);
    await tick();
    const expected = back(list);
    if (expected[0] === "goes") {
      expect([...a.sent, ...again.sent].map(({ request }) => request.input)).toEqual([
        { values: { name: "Lisbon" } },
      ]);
    } else {
      expect(seen(again.queue)).toEqual(expected);
      expect([...a.sent, ...again.sent]).toHaveLength(sent);
    }
    expect(parkedWork()).toEqual([]);
  });

  it("is A's again once after A signed out, with what was typed meanwhile", async () => {
    const { pc, a } = await start(),
      before = a.sent.length;
    await become(null);
    // Only a list on this computer can be typed in while nobody is signed in.
    if (list === "on this computer") {
      const out = windowOn(pc, lists[list]);
      expect(seen(out.queue)).toEqual([]);
      out.queue.enqueue(create("Faro"));
      out.sent[0]!.answer.reject(refused("not_unique"));
      await vi.waitFor(() => expect(seen(out.queue)).toEqual([["record", "Faro", false]]));
    }
    await become("A");
    after?.(a, pc);
    await tick();
    const again = windowOn(pc, lists[list]);
    await tick();
    const values = seen(again.queue).map(([, value]) => value);
    const mine = values.filter((value) => value === "Lisbon"),
      requests = [...a.sent, ...again.sent].filter(
        ({ request }) =>
          JSON.stringify(request.input) === JSON.stringify({ values: { name: "Lisbon" } }),
      );
    if (state === "sent, and then saved") expect(mine).toEqual([]);
    else expect(mine.length + (requests.length > before ? 1 : 0)).toBeGreaterThan(0);
    expect(mine.length).toBeLessThan(2);
    expect(new Set(requests.map(({ request }) => request.idempotencyKey)).size).toBeLessThan(2);
    expect(values.filter((value) => value === "Faro")).toHaveLength(
      list === "on this computer" ? 1 : 0,
    );
    expect(parkedWork()).toEqual([]);
  });
});

const waitingWords = ({ queue }: Opened) =>
  queue.attention().map((item) => (item.kind === "waiting" ? item.reason : item.kind));
const values = (opened: Opened) => opened.sent.map(({ request }) => request.input);

describe("what was typed while nobody was signed in", () => {
  const outside = async (list: Partial<WriteQueueHost> = here) => {
    await become(null);
    const pc = computer(),
      opened = windowOn(pc, list);
    opened.queue.enqueue(create("Faro"));
    return { pc, opened };
  };

  it("is the next account's, and never the one's after that", async () => {
    const { opened } = await outside();
    opened.sent[0]!.answer.reject(refused("not_unique"));
    await tick();
    await become("B");
    const b = windowOn(computer(), here);
    expect(b.queue).toBe(opened.queue);
    expect(seen(b.queue)).toEqual([["record", "Faro", false]]);
    await become("C");
    expect(seen(windowOn(computer(), here).queue)).toEqual([]);
    await become(null);
    expect(seen(windowOn(computer(), here).queue)).toEqual([]);
    await become("B");
    expect(seen(windowOn(computer(), here).queue)).toEqual([["record", "Faro", false]]);
  });

  it("goes with the first account to sign in when its list had moved", async () => {
    const { opened } = await outside();
    opened.sent[0]!.answer.reject(refused("moved"));
    await vi.waitFor(() => expect(opened.describe).toHaveBeenCalled());
    await become("A");
    const pc = computer(),
      a = windowOn(pc);
    await vi.waitFor(() => expect(a.sent).toHaveLength(1));
    expect(a.sent[0]!.request.idempotencyKey).toBe(opened.sent[0]!.request.idempotencyKey);
    expect(pc.entries().map(valuesOf)).toEqual(["Faro"]);
  });

  it("joins the account's own once neither has a request out, and a cell keeps the newer text", async () => {
    const a = windowOn(computer(), here);
    a.queue.enqueue(create("Lisbon"));
    a.queue.hold({ id: 1 }, name, "A's older text", "Not a name");
    a.queue.hold({ id: 2 }, name, "A's own text", "Not a name");
    const { opened } = await outside();
    opened.queue.hold({ id: 1 }, name, "newer text", "Not a name");
    const { onError } = shell();
    await become("A");
    expect(tableReady(scope)).toBe(false);
    a.sent[0]!.answer.reject(refused("not_unique"));
    await tick();
    expect(tableReady(scope)).toBe(false);
    opened.sent[0]!.answer.reject(refused("not_unique"));
    await tick();
    expect(writeQueueFor(scope)).toBe(a.queue);
    expect(seen(a.queue)).toHaveLength(4);
    expect(seen(a.queue)).toEqual(
      expect.arrayContaining([
        ["held", "newer text", false],
        ["held", "A's own text", false],
        ["record", "Lisbon", false],
        ["record", "Faro", false],
      ]),
    );
    expect(onError.mock.calls.filter(([words]) => words.includes("A's older text"))).toHaveLength(
      1,
    );
    expect(opened.queue.size).toBe(0);
    expect(opened.queue.attention()).toEqual([]);
  });

  it("keeps both apart again when the account leaves before its list was opened", async () => {
    const a = windowOn(computer(), here);
    a.queue.enqueue(create("Lisbon"));
    const { opened } = await outside();
    await become("A");
    await become(null);
    expect(parkedWork()).toHaveLength(2);
    const out = windowOn(computer(), here);
    expect(out.queue).not.toBe(a.queue);
    expect(out.queue).not.toBe(opened.queue);
    expect(seen(out.queue)).toEqual([]);
  });
});

describe("a list on this computer", () => {
  it("finishes what an account entered after another signed in, without a word", async () => {
    const { onNotice } = shell(),
      a = windowOn(computer(), here);
    a.queue.enqueue(create("Lisbon"));
    a.queue.enqueue(create("Porto"));
    await become("B");
    a.sent[0]!.answer.resolve({ result: { id: 9 } });
    await vi.waitFor(() => expect(a.sent).toHaveLength(2));
    a.sent[1]!.answer.resolve({ result: { id: 10 } });
    await tick();
    expect(parkedWork()).toEqual([]);
    expect(onNotice).not.toHaveBeenCalled();
  });

  it("stops at once when it turns out to have moved, and goes on for its account", async () => {
    const a = windowOn(computer(), here);
    a.queue.enqueue(create("Lisbon"));
    a.queue.enqueue(create("Porto"));
    await become("B");
    a.sent[0]!.answer.reject(refused("moved"));
    await tick();
    expect(a.sent).toHaveLength(1);
    expect(parkedWork()).toHaveLength(2);
    await become("A");
    const again = windowOn(computer());
    await vi.waitFor(() => expect(again.sent).toHaveLength(1));
    again.sent[0]!.answer.resolve({ result: { id: 9 } });
    await vi.waitFor(() => expect(again.sent).toHaveLength(2));
    expect(values(again)).toEqual([{ values: { name: "Lisbon" } }, { values: { name: "Porto" } }]);
  });
});

describe("while an account's session has run out", () => {
  const expire = () => stay("A", { expired: true });

  it.each(["on a server with a file", "on a server without one"] as const)(
    "what is entered in a list %s waits, then goes once",
    async (list) => {
      const pc = computer(),
        a = windowOn(pc, lists[list]);
      await expire();
      a.queue.enqueue(create("Lisbon"), a.page);
      await tick();
      expect(a.sent).toHaveLength(0);
      expect(pc.puts).toEqual([]);
      expect(waitingWords(a)).toEqual(["Sign in again to save this"]);
      expect(a.dropped).not.toHaveBeenCalled();
      expect(tableChangesAtRisk().map(({ reason, settling }) => [reason, settling])).toEqual([
        ["Sign in again to save this", false],
      ]);
      // Main keeps none of it, so it knows no epoch for it either.
      a.checkChanges?.mockImplementation((async (keys: string[]) => ({
        serverOnline: true,
        otherEpoch: keys,
        gone: [],
      })) as never);
      await stay("A");
      await vi.waitFor(() => expect(a.sent).toHaveLength(1));
      a.sent[0]!.answer.resolve({ result: { id: 9 } });
      await vi.waitFor(() => expect(a.queue.size).toBe(0));
      await tick();
      expect(a.sent).toHaveLength(1);
      expect(a.onError).not.toHaveBeenCalled();
      expect(pc.disk.size).toBe(0);
    },
  );

  it("a change another window let go of never goes", async () => {
    const pc = computer(),
      a = windowOn(pc, { offline: true });
    a.queue.enqueue(create("Lisbon"));
    await vi.waitFor(() => expect(pc.disk.size).toBe(1));
    await expire();
    const [gone] = pc.disk.keys();
    pc.disk.clear();
    a.checkChanges.mockImplementation((async () => ({
      serverOnline: true,
      otherEpoch: [],
      gone: [gone],
    })) as never);
    a.page.sync({ ...a, offline: false });
    await stay("A");
    await tick();
    expect(a.sent).toHaveLength(0);
    expect(a.queue.size).toBe(0);
    expect(pc.disk.size).toBe(0);
  });

  it("is hidden from the next account, and its own again after", async () => {
    const a = windowOn(computer(), noFile);
    await expire();
    a.queue.enqueue(create("Lisbon"));
    await become("B");
    expect(seen(windowOn(computer(), noFile).queue)).toEqual([]);
    expect(parkedWork()).toHaveLength(1);
    await become("A");
    const again = windowOn(computer(), noFile);
    await tick();
    expect([...values(a), ...values(again)]).toEqual([{ values: { name: "Lisbon" } }]);
  });

  it("a list on this computer saves as usual", async () => {
    const a = windowOn(computer(), here);
    await expire();
    a.queue.enqueue(create("Lisbon"));
    expect(a.sent).toHaveLength(1);
  });

  it("a request main turns away for its account waits, and goes once main has the account", async () => {
    const a = windowOn(computer());
    a.queue.enqueue(create("Lisbon"));
    await vi.waitFor(() => expect(a.sent).toHaveLength(1));
    a.sent[0]!.answer.reject(refused("other_account"));
    await tick();
    expect(a.sent).toHaveLength(1);
    expect(waitingWords(a)).toEqual(["Sign in again to save this"]);
    await expire();
    await stay("A");
    await vi.waitFor(() => expect(a.sent).toHaveLength(2));
    expect(a.sent[1]!.request).toEqual(a.sent[0]!.request);
  });
});

// Another window lets go of a change while its account's session is out. What main said of it before is out of date.
describe("a change checked before its session ran out, and let go of meanwhile", () => {
  const saves = {
    "the next save works": async (_pc: Computer) => {},
    "the next save fails": async (pc: Computer) => {
      pc.hold(async () => {
        throw new Error("EIO");
      });
    },
    "the next save hangs": async (pc: Computer) => {
      pc.hold(() => new Promise(() => {}));
    },
  };
  const waitsForSave = { "the next save hangs": 2100 } as Record<string, number>;

  it.each(Object.keys(saves) as (keyof typeof saves)[])("never goes when %s", async (how) => {
    const pc = computer(),
      a = windowOn(pc, { offline: true });
    a.queue.enqueue(create("first"));
    a.queue.enqueue(create("second"));
    await vi.waitFor(() => expect(pc.disk.size).toBe(2));
    a.page.sync({ ...a, offline: false });
    await vi.waitFor(() => expect(a.sent).toHaveLength(1));
    const { key } = pc.entries().find((entry) => valuesOf(entry) === "second")!;
    await stay("A", { expired: true });
    a.sent[0]!.answer.resolve({ result: { id: 1 } });
    await tick();
    pc.disk.delete(key);
    pc.removed.add(key);
    a.checkChanges.mockImplementation((async () => ({
      serverOnline: true,
      otherEpoch: [],
      gone: [key],
    })) as never);
    await saves[how](pc);
    await stay("A");
    await new Promise((resolve) => setTimeout(resolve, waitsForSave[how] ?? 20));
    expect(a.sent).toHaveLength(1);
    expect(a.queue.size).toBe(0);
  });

  it("goes back to the person when the server was reset meanwhile", async () => {
    const pc = computer(),
      a = windowOn(pc, { offline: true });
    a.queue.enqueue(create("first"));
    a.queue.enqueue(create("second"));
    await vi.waitFor(() => expect(pc.disk.size).toBe(2));
    a.page.sync({ ...a, offline: false });
    await vi.waitFor(() => expect(a.sent).toHaveLength(1));
    await stay("A", { expired: true });
    a.sent[0]!.answer.resolve({ result: { id: 1 } });
    await tick();
    a.checkChanges.mockImplementation((async (keys: string[]) => ({
      serverOnline: true,
      otherEpoch: keys,
      gone: [],
    })) as never);
    await stay("A");
    await tick();
    expect(a.sent).toHaveLength(1);
    expect(seen(a.queue)).toEqual([["record", "second", false]]);
  });

  it("is asked about again when its own save was still out", async () => {
    const pc = computer(),
      a = windowOn(pc, { offline: true });
    a.queue.enqueue(create("Lisbon"));
    await vi.waitFor(() => expect(pc.disk.size).toBe(1));
    const slow = deferred<void>();
    pc.hold(() => slow.promise);
    a.page.sync({ ...a, offline: false });
    await tick();
    expect(a.sent).toHaveLength(0);
    const [key] = pc.disk.keys();
    await stay("A", { expired: true });
    pc.disk.clear();
    pc.removed.add(key!);
    a.checkChanges.mockImplementation((async () => ({
      serverOnline: true,
      otherEpoch: [],
      gone: [key],
    })) as never);
    await stay("A");
    slow.resolve();
    await tick();
    expect(a.sent).toHaveLength(0);
    expect(a.queue.size).toBe(0);
  });
});

it("a late word that main had no session finds the account back, and goes again", async () => {
  const a = windowOn(computer(), noFile);
  a.queue.enqueue(create("Lisbon"));
  expect(a.sent).toHaveLength(1);
  await stay("A", { expired: true });
  await stay("A");
  a.sent[0]!.answer.reject(refused("other_account"));
  await vi.waitFor(() => expect(a.sent).toHaveLength(2));
  expect(a.sent[1]!.request).toEqual(a.sent[0]!.request);
});

describe("a new relay address while a save to the old one's file is out", () => {
  const moved = async (offline = true) => {
    const old = computer(),
      now = computer(),
      slow = deferred<void>();
    old.hold(() => slow.promise);
    let pc = old;
    const a = windowOn(old, { offline, saveChanges: (change) => pc.save(change) });
    a.queue.enqueue(create("Lisbon"));
    await tick();
    pc = now;
    return { old, now, slow, a };
  };

  it("saves again there, with no page of the list open, whatever the old save says", async () => {
    const { now, slow, a } = await moved();
    a.close();
    await stay("A", { relay: "new.test" });
    await vi.waitFor(() => expect(now.entries().map(valuesOf)).toEqual(["Lisbon"]));
    slow.reject(new Error("EIO"));
    await tick();
    expect(tableChangesAtRisk()).toEqual([]);
  });

  it("isn't safe to quit when only the old file has it", async () => {
    const { now, slow, a } = await moved();
    now.hold(async () => {
      throw new Error("EIO");
    });
    a.close();
    await stay("A", { relay: "new.test" });
    slow.resolve();
    await tick();
    expect(now.disk.size).toBe(0);
    expect(tableChangesAtRisk()).toHaveLength(1);
  });

  it("a request still waiting for the old save goes once the new file has it", async () => {
    const { now, slow, a } = await moved(false);
    const there = deferred<void>();
    now.hold(() => there.promise);
    await stay("A", { relay: "new.test" });
    slow.resolve();
    await tick();
    expect(a.sent).toHaveLength(0);
    there.resolve();
    await vi.waitFor(() => expect(a.sent).toHaveLength(1));
    expect(now.entries().map(valuesOf)).toEqual(["Lisbon"]);
  });
});

it("saves again for a new relay address, with no page of the list open", async () => {
  const pc = computer(),
    a = windowOn(pc, { offline: true });
  a.queue.enqueue(create("Lisbon"));
  await vi.waitFor(() => expect(pc.disk.size).toBe(1));
  a.close();
  // Another address has a file of its own.
  pc.disk.clear();
  await stay("A", { relay: "new.test" });
  await vi.waitFor(() => expect(pc.entries().map(valuesOf)).toEqual(["Lisbon"]));
});

describe("a removal the file never confirmed", () => {
  const owed = async () => {
    const pc = computer(),
      a = windowOn(pc);
    a.queue.enqueue(create("Lisbon"));
    await vi.waitFor(() => expect(a.sent).toHaveLength(1));
    pc.hold(async () => {
      throw new Error("EIO");
    });
    a.sent[0]!.answer.resolve({ result: { id: 9 } });
    await tick();
    return { pc, a };
  };

  it("stays owed while its account is away, and is asked for again when it returns", async () => {
    const { pc } = await owed();
    await become(null);
    expect(parkedWork()).toHaveLength(1);
    pc.hold();
    await become("A");
    await vi.waitFor(() => expect(pc.disk.size).toBe(0));
    expect(seen(windowOn(pc).queue)).toEqual([]);
    expect(tableChangesAtRisk()).toEqual([]);
  });

  it("is done by the signed-out copy too, which every other queue of the table hears", async () => {
    const pc = computer(),
      a = windowOn(pc, { offline: true });
    a.queue.enqueue(create("Lisbon"));
    a.queue.hold({ id: 1 }, name, "A's text", "Not a name");
    await vi.waitFor(() => expect(pc.disk.size).toBe(1));
    await become(null);
    const copy = new WriteQueue(scope, null, true),
      page = copy.page();
    page.sync({ ...a, offline: true, signedOut: true });
    const close = page.open();
    copy.hydrateOfflineWrites(pc.entries());
    // Only what the file holds, and nothing A still had in this window.
    expect(seen(copy)).toEqual([["waiting", "Lisbon"]]);
    const [item] = copy.attention();
    if (item?.kind === "waiting") copy.discardQueued(item.write.id);
    await vi.waitFor(() => expect(pc.disk.size).toBe(0));
    close();
    await become("A");
    const again = windowOn(pc);
    await tick();
    expect(seen(again.queue)).toEqual([["held", "A's text", false]]);
    expect(again.sent).toHaveLength(0);
    expect(pc.disk.size).toBe(0);
  });
});

it.each([
  ["first", 0, 1],
  ["second", 1, 0],
])("keeps both texts of one cell when the %s of two places closes first", async (_, one, two) => {
  const { onError } = shell();
  const places = [windowOn(computer(), here), windowOn(computer(), here)],
    texts = ["left", "right"];
  // As each place closes, its editor hands over its text.
  const turn = become("B");
  for (const at of [one, two])
    places[at]!.queue.hold({ id: 1 }, name, texts[at]!, "Not saved", "Ana", places[at]!.page);
  await turn;
  expect(onError).not.toHaveBeenCalled();
  expect(parkedWork()).toHaveLength(2);
  await become("A");
  expect(seen(windowOn(computer(), here).queue)).toEqual([["held", texts[two], false]]);
  const typed = onError.mock.calls.filter(([words]) => words.includes("You typed"));
  expect(typed.map(([words]) => words)).toEqual([
    expect.stringContaining(`You typed: Name: ${texts[one]}`),
  ]);
});

it("a save that answers after its account came back neither loses nor repeats the change", async () => {
  const pc = computer(),
    gates = [deferred<void>(), deferred<void>()];
  let at = 0;
  pc.hold(() => gates[at++]?.promise ?? Promise.resolve());
  const a = windowOn(pc, { offline: true });
  a.queue.enqueue(create("Lisbon"));
  await tick();
  await become("B");
  await become("A");
  const again = windowOn(pc, { offline: true });
  gates[1]!.resolve();
  await tick();
  gates[0]!.reject(new Error("EIO"));
  await tick();
  expect(seen(again.queue)).toEqual([["waiting", "Lisbon"]]);
  expect(pc.entries().map(valuesOf)).toEqual(["Lisbon"]);
  again.page.sync({ ...again, offline: false });
  await vi.waitFor(() => expect([...a.sent, ...again.sent]).toHaveLength(1));
});
