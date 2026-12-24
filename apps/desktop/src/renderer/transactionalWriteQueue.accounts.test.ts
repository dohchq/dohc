import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../testing/deferred";
import {
  become,
  computer,
  create,
  edit,
  kill,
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
  turnedAway,
} from "../testing/listWindow";
import { makerOf } from "./canvas/ownWrites";
import type { SeenWidget } from "./canvas/seen";
import { accountReports, resetAccountNoticesForTests, type ListReports } from "./accountNotices";
import {
  admitCollectionChanges,
  collectionChangeShell,
  openCollectionChangeShell,
} from "./collectionChangeShells";
import { hearListAccount, listAccount, parkedWork, resetListAccountForTests } from "./listAccount";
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
/** The workspace's shell, with the rows its Notices show about this computer's file. */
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
    tryAgain() {
      const [identity, { retry }] = ofFile().at(-1)!;
      rows.delete(identity);
      retry!();
    },
  };
};
/** How a page of the account whose lists are open reports. */
const pageReports = () =>
  accountReports(
    { account: listAccount().account },
    () => collectionChangeShell("w") as ListReports,
  );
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
      opened.sent[0]!.answer.reject(turnedAway("moved"));
      await vi.waitFor(() => expect(opened.describe).toHaveBeenCalled());
    },
    back: () => [["waiting", "Lisbon"]],
    counted: () => 1,
  },
  "sent, and then its list had moved": {
    on: ["on this computer"],
    before: sentRow,
    after: ({ sent }) => sent[0]!.answer.reject(turnedAway("moved")),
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
    opened.sent[0]!.answer.reject(turnedAway("moved"));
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

  it("joins the account's own, and each change still goes out as its own widget's", async () => {
    const pc = computer(),
      a = windowOn(pc, here);
    a.queue.hold({ id: 2 }, name, "A's own text", "Not a name");
    await become(null);
    const widget = {} as SeenWidget,
      out = windowOn(pc, { ...here, widget } as Partial<WriteQueueHost>);
    out.queue.enqueue(create("Faro"), out.page);
    out.queue.enqueue(create("Porto"), out.page);
    await vi.waitFor(() => expect(out.sent).toHaveLength(1));
    await become("A");
    out.sent[0]!.answer.resolve({ result: { id: 9 } });
    await tick();
    const again = windowOn(pc, here);
    await vi.waitFor(() => expect(a.sent.length + out.sent.length + again.sent.length).toBe(2));
    const { request } = [...a.sent, ...again.sent, ...out.sent.slice(1)][0]!;
    expect(makerOf(request, null)).toBe(widget);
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

  it.each(["B signs in", "A stays"])(
    "says at quitting that a deletion waits once its list turns out to have moved, when %s",
    async (then) => {
      const a = windowOn(computer(), here);
      a.queue.enqueue({ ...edit(""), kind: "delete", operationId: "delete", values: {} });
      expect(tableChangesAtRisk()).toEqual([]);
      if (then === "B signs in") await become("B");
      a.sent[0]!.answer.reject(turnedAway("moved"));
      await tick();
      if (then === "B signs in") expect(parkedWork()).toHaveLength(1);
      else
        expect(tableChangesAtRisk()).toEqual([
          expect.objectContaining({ label: expect.stringMatching(/^Deletion of /) }),
        ]);
    },
  );

  it("stops at once when it turns out to have moved, and goes on for its account", async () => {
    const a = windowOn(computer(), here);
    a.queue.enqueue(create("Lisbon"));
    a.queue.enqueue(create("Porto"));
    await become("B");
    a.sent[0]!.answer.reject(turnedAway("moved"));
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
    a.sent[0]!.answer.reject(turnedAway("other_account"));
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

  it.each(["edit", "create"] as const)(
    "is asked about after the session is back when its save was still out: %s",
    async (kind) => {
      const pc = computer(),
        a = windowOn(pc),
        slow = deferred<void>();
      pc.hold(() => slow.promise);
      a.queue.enqueue(kind === "edit" ? edit("Lisbon") : create("Lisbon"));
      await tick();
      expect(a.sent).toHaveLength(0);
      await stay("A", { expired: true });
      slow.resolve();
      await vi.waitFor(() => expect(pc.disk.size).toBe(1));
      // Another window lets go of it.
      const [key] = pc.disk.keys();
      pc.disk.clear();
      pc.removed.add(key!);
      a.checkChanges.mockImplementation((async () => ({
        serverOnline: true,
        otherEpoch: [],
        gone: [key],
      })) as never);
      await stay("A");
      await tick();
      expect(a.sent).toHaveLength(0);
      expect(a.queue.size).toBe(0);
    },
  );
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

  it("is not saved again while the server is still out of reach", async () => {
    const pc = computer(),
      a = windowOn(pc);
    a.queue.enqueue(create("first"), a.page);
    a.queue.enqueue(create("second"), a.page);
    await vi.waitFor(() => expect(a.sent).toHaveLength(1));
    await vi.waitFor(() => expect(pc.disk.size).toBe(2));
    const { key } = pc.entries().find((entry) => valuesOf(entry) === "second")!;
    await stay("A", { expired: true });
    a.sent[0]!.answer.resolve({ result: { id: 1 } });
    await tick();
    pc.disk.delete(key);
    pc.removed.add(key);
    pc.puts.length = 0;
    a.page.sync({ ...a, offline: true });
    await stay("A");
    await tick();
    expect(pc.puts.flat().map(valuesOf)).toEqual([]);
    a.checkChanges.mockImplementation((async () => ({
      serverOnline: true,
      otherEpoch: [],
      gone: [key],
    })) as never);
    a.page.sync({ ...a, offline: false });
    await tick();
    expect(a.sent).toHaveLength(1);
    expect(a.queue.size).toBe(0);
  });
});

describe("a change typed while the session is out, once its account is back and the server is not", () => {
  type Check = WriteQueueHost["checkChanges"];
  const ways: Record<string, { check?: Check; offline?: "before" | "after" }> = {
    "is slow to answer": { check: () => new Promise(() => {}), offline: "after" },
    "was already out of reach": { offline: "before" },
    "can't be asked": { check: () => Promise.reject(new Error("no answer")) },
    "says it is out of reach": {
      check: async () => ({ serverOnline: false, otherEpoch: [], gone: [] }),
    },
  };
  const typed = async (
    { check, offline }: (typeof ways)[string],
    list: Partial<WriteQueueHost> = {},
  ) => {
    const pc = computer(),
      a = windowOn(pc, list);
    if (offline === "before") a.page.sync({ ...a, offline: true });
    await stay("A", { expired: true });
    a.queue.enqueue(create("Lisbon"), a.page);
    a.queue.enqueue(edit("Porto"), a.page);
    await tick();
    expect(pc.disk.size).toBe(0);
    if (check) a.checkChanges.mockImplementation(check as never);
    await stay("A");
    if (offline === "after") a.page.sync({ ...a, offline: true });
    await tick();
    return { pc, a };
  };

  it.each(Object.keys(ways))("is on this computer when the server %s", async (way) => {
    const { pc, a } = await typed(ways[way]!);
    expect(pc.entries().map(valuesOf)).toEqual(["Lisbon", "Porto"]);
    expect(a.sent).toHaveLength(0);
    kill(pc);
    await stay("A");
    const again = windowOn(pc, { offline: true });
    expect(seen(again.queue)).toEqual([
      ["waiting", "Lisbon"],
      ["waiting", "Porto"],
    ]);
  });

  it("is still asked about before it goes", async () => {
    const { pc, a } = await typed(ways["was already out of reach"]!);
    a.checkChanges.mockClear();
    a.checkChanges.mockImplementation((async (keys: string[]) => ({
      serverOnline: true,
      otherEpoch: keys,
      gone: [],
    })) as never);
    a.page.sync({ ...a, offline: false });
    await tick();
    expect(a.checkChanges).toHaveBeenCalledWith([...pc.disk.keys()]);
    expect(a.sent).toHaveLength(0);
    expect(seen(a.queue)).toEqual([
      ["held", "Porto", false],
      ["record", "Lisbon", false],
    ]);
  });

  it("goes when an earlier change finds the server out of reach before the account is back", async () => {
    const pc = computer(),
      a = windowOn(pc);
    a.queue.enqueue(edit("Porto"), a.page);
    await vi.waitFor(() => expect(a.sent).toHaveLength(1));
    await stay("A", { expired: true });
    a.queue.enqueue(create("Lisbon"), a.page);
    a.sent[0]!.answer.reject(turnedAway("offline"));
    await tick();
    // Main names no epoch for a change it has not heard of.
    a.checkChanges.mockImplementation((async (keys: string[]) => ({
      serverOnline: true,
      otherEpoch: keys.filter((key) => !pc.disk.has(key)),
      gone: [],
    })) as never);
    await stay("A");
    await vi.waitFor(() => expect(a.sent.length).toBeGreaterThan(1));
    for (const { answer } of a.sent.slice(1)) answer.resolve({ result: { id: 1 } });
    await tick();
    expect(a.sent.map(({ request }) => request.input)).toContainEqual({
      values: { name: "Lisbon" },
    });
    expect(seen(a.queue).filter(([, value]) => value === "Lisbon")).toEqual([]);
  });

  it.each(["can't be asked", "says it is out of reach"])(
    "is on this computer when a list that queues nothing offline finds its server %s",
    async (way) => {
      const { pc, a } = await typed(ways[way]!, { allowOfflineQueue: false });
      expect(seen(a.queue)).toEqual([
        ["unconfirmed", "Lisbon"],
        ["unconfirmed", "Porto"],
      ]);
      expect(pc.entries().map(valuesOf)).toEqual(["Lisbon", "Porto"]);
    },
  );
});

it.each(["fails", "hangs"])(
  "a change that another window let go of never reaches the server when its next save %s",
  async (how) => {
    const pc = computer(),
      onError = vi.fn(),
      ran: unknown[] = [];
    // Main looks once more as it sends.
    const a = windowOn(pc, {
      onError,
      invoke: (async (request: { idempotencyKey: string; input: unknown }) => {
        if (pc.removed.has(request.idempotencyKey)) throw turnedAway("let_go");
        ran.push(request.input);
        return first.promise;
      }) as never,
    });
    const first = deferred<never>();
    for (const row of ["first", "second", "third"]) a.queue.enqueue(create(row), a.page);
    await vi.waitFor(() => expect(pc.disk.size).toBe(3));
    const { key } = pc.entries().find((entry) => valuesOf(entry) === "second")!;
    pc.disk.delete(key);
    pc.removed.add(key);
    pc.hold(how === "hangs" ? () => new Promise(() => {}) : async () => Promise.reject("EIO"));
    first.reject(new Error("lost"));
    await vi.waitFor(() => expect(ran).toHaveLength(2), { timeout: 6000 });
    expect(ran).toEqual([{ values: { name: "first" } }, { values: { name: "third" } }]);
    expect(seen(a.queue).map(([, value]) => value)).not.toContain("second");
    expect(onError.mock.calls.flat().join()).not.toContain("let_go");
  },
);

it("a late word that main had no session finds the account back, and goes again", async () => {
  const a = windowOn(computer(), noFile);
  a.queue.enqueue(create("Lisbon"));
  expect(a.sent).toHaveLength(1);
  await stay("A", { expired: true });
  await stay("A");
  a.sent[0]!.answer.reject(turnedAway("other_account"));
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

describe("a change handed back because the list's rules changed", () => {
  const failing = async () => {
    throw new Error("EIO");
  };
  const handedBack = async (inForm = false) => {
    const pc = computer(),
      a = windowOn(pc, { dropped: vi.fn(() => inForm) as never });
    a.queue.enqueue(create("Lisbon"));
    await vi.waitFor(() => expect(a.sent).toHaveLength(1));
    a.sent[0]!.answer.reject(lost());
    await tick();
    a.page.sync({ ...a, revision: 2, revisionSha256: "b".repeat(64) });
    if (inForm) pc.hold(failing);
    a.queue.rulesChanged();
    await tick();
    expect(seen(a.queue)).toEqual(inForm ? [] : [["record", "Lisbon", true]]);
    expect(pc.disk.size).toBe(1);
    return { pc, a };
  };
  const rules = { revision: 2, revisionSha256: "b".repeat(64) };

  it("is still there when its account signs out and in again", async () => {
    const { pc } = await handedBack();
    await become(null);
    await become("A");
    const again = windowOn(pc, rules);
    await tick();
    expect(seen(again.queue)).toEqual([["record", "Lisbon", true]]);
    expect(pc.disk.size).toBe(1);
  });

  it("stays away once the person let go of it, though the file could not", async () => {
    const { pc, a } = await handedBack();
    pc.hold(failing);
    const [item] = a.queue.attention();
    if (item?.kind === "record") a.queue.dismissRecord(item.id);
    await tick();
    await become(null);
    await become("A");
    const again = windowOn(pc, rules);
    await tick();
    expect(seen(again.queue)).toEqual([]);
    pc.hold();
    await stay("A", { expired: true });
    await stay("A");
    await vi.waitFor(() => expect(pc.disk.size).toBe(0));
  });

  it("isn't listed as well when a form of the page took it, though the file could not let go of it", async () => {
    const { pc } = await handedBack(true);
    await become(null);
    await become("A");
    expect(seen(windowOn(pc, rules).queue)).toEqual([]);
  });

  it("isn't listed twice when another window let go of it, and the file could not", async () => {
    const { pc } = await handedBack();
    pc.removed.add([...pc.disk.keys()][0]!);
    // Every change is saved afresh, and main says this one is gone. Then the disk fails.
    let saves = 0;
    pc.hold(async () => (saves++ > 0 ? failing() : undefined));
    await stay("A", { relay: "new.test" });
    await tick();
    await become(null);
    await become("A");
    expect(seen(windowOn(pc, rules).queue)).toEqual([["record", "Lisbon", true]]);
  });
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

describe("a signed-out copy that closed", () => {
  const failing = async () => {
    throw new Error("EIO");
  };
  const notRemoved = expect.stringContaining("could not remove settled changes"),
    notKept = expect.stringContaining("can't keep changes");
  /** A's changes, then the signed-out copy of them, where `Lisbon` is let go of while the disk fails. */
  const letGo = async (
    changes: (a: Opened) => unknown,
    {
      expired = false,
      leaves = true,
      rules = {},
    }: { expired?: boolean; leaves?: boolean; rules?: Partial<WriteQueueHost> } = {},
  ) => {
    const pc = computer(),
      a = windowOn(pc, rules);
    changes(a);
    await vi.waitFor(() => expect(a.sent).toHaveLength(1));
    for (let at = 0; at < a.sent.length; at++) {
      a.sent[at]!.answer.reject(lost());
      await tick();
    }
    if (expired) await stay("A", { expired: true });
    else await become(null);
    a.close();
    const asked: (string | null)[] = [],
      copy = new WriteQueue(scope, null, true),
      page = copy.page(),
      host = {
        ...a,
        ...pageReports(),
        offline: true,
        signedOut: true,
        copyOf: "A",
        // Main takes a removal for the account that is signed in, or with nobody signed in.
        saveChanges: async (change: Parameters<Computer["save"]>[0]) => {
          const { account, expired: out } = listAccount();
          asked.push(out ? null : account);
          // A queue that never stops asking fails its test here, where it would otherwise hang it.
          if (asked.length > 50) return new Promise<never>(() => {});
          if (account !== null && account !== "A") throw new Error("other_account");
          return pc.save(change);
        },
      };
    page.sync(host);
    const close = page.open();
    copy.hydrateOfflineWrites(pc.entries());
    pc.hold(failing);
    const item = copy
      .attention()
      .find((entry) => "write" in entry && valuesOf(entry.write) === "Lisbon");
    if (item?.kind === "unconfirmed") copy.discard(item.write.id);
    await tick();
    if (leaves) close();
    await tick();
    return { pc, a, copy, page, host, close, asked };
  };
  const restart = async (pc: Computer) => {
    kill(pc);
    if (listAccount().account !== "A") await become("A");
    const again = windowOn(pc);
    await tick();
    return again;
  };

  it.each([false, true])(
    "gives what it still has to remove to its own account, whose list need not open: session run out %s",
    async (expired) => {
      const { words } = notices();
      const { pc, asked } = await letGo((a) => a.queue.enqueue(create("Lisbon")), { expired });
      expect(tableChangesAtRisk()).toEqual([
        expect.objectContaining({ label: "Settled changes in People" }),
      ]);
      expect(words()).toEqual([notRemoved]);
      await tick();
      asked.length = 0;
      pc.hold();
      await (expired ? stay("A") : become("A"));
      await vi.waitFor(() => expect(pc.disk.size).toBe(0));
      await tick();
      // Once, with the account's own list closed.
      expect(asked.filter((account) => account === "A")).toHaveLength(1);
      // The notice the copy's page left goes too.
      expect(words()).toEqual([]);
      expect(tableChangesAtRisk()).toEqual([]);
      expect(tableDelivery("w")).toBeNull();
      const again = await restart(pc);
      expect(seen(again.queue)).toEqual([]);
      expect(again.sent).toEqual([]);
    },
  );

  it("tells its own account while the disk still fails, until Try again works", async () => {
    const { pc } = await letGo((a) => a.queue.enqueue(create("Lisbon")), { expired: true });
    const { onError } = shell();
    await stay("A");
    const told = () =>
      onError.mock.calls.find(([words]) => words.includes("could not remove settled changes"));
    await vi.waitFor(() => expect(told()).toBeDefined());
    const [, , retry] = told()!;
    // The list shows nothing of it and sends nothing.
    const again = windowOn(pc);
    await tick();
    expect(seen(again.queue)).toEqual([]);
    expect(again.sent).toEqual([]);
    again.close();
    pc.hold();
    retry();
    await vi.waitFor(() => expect(pc.disk.size).toBe(0));
    expect(tableChangesAtRisk()).toEqual([]);
    expect(seen((await restart(pc)).queue)).toEqual([]);
  });

  it("takes it from the account's own queue too, which still held it", async () => {
    // The request was out as A signed out, so A's queue kept the change.
    const pc = computer(),
      a = windowOn(pc);
    a.queue.enqueue(create("Lisbon"));
    await vi.waitFor(() => expect(a.sent).toHaveLength(1));
    await become(null);
    const copy = new WriteQueue(scope, null, true),
      page = copy.page();
    page.sync({ ...a, offline: true, signedOut: true, copyOf: "A" });
    const close = page.open();
    copy.hydrateOfflineWrites(pc.entries());
    pc.hold(failing);
    const [item] = copy.attention();
    if (item?.kind === "unconfirmed") copy.discard(item.write.id);
    await tick();
    close();
    a.sent[0]!.answer.reject(lost());
    await tick();
    // It counts once, as the copy's own.
    expect([tableChangesAtRisk(), parkedWork()]).toEqual([[expect.anything()], []]);
    await become("A");
    await tick();
    expect(seen(windowOn(pc).queue)).toEqual([]);
  });

  it("asks nothing as another account, and tells it nothing", async () => {
    const { asked, pc } = await letGo((a) => a.queue.enqueue(create("Lisbon")));
    const { onError } = shell();
    // The shell that opened had it try once more, and hears that it failed.
    await tick();
    expect(onError).toHaveBeenCalledTimes(1);
    onError.mockClear();
    asked.length = 0;
    await become("B");
    await tick();
    expect(asked).not.toContain("B");
    expect(onError).not.toHaveBeenCalled();
    expect([tableChangesAtRisk(), tableDelivery("w"), parkedWork()]).toEqual([[], null, []]);
    // B's own list opens on B's own file.
    pc.disk.clear();
    pc.hold();
    expect(seen(windowOn(pc).queue)).toEqual([]);
  });

  it.each([false, true])(
    "leaves the changes nobody let go of to its own account, the list's rules changed: %s",
    async (changed) => {
      const { pc, copy, page, host, close } = await letGo(
        (a) => {
          a.queue.enqueue(create("Lisbon"));
          a.queue.enqueue(create("Porto"));
        },
        { leaves: false },
      );
      if (changed) {
        page.sync({ ...host, revision: 2, fields: [] });
        copy.rulesChanged();
        expect(seen(copy)).toEqual([["unconfirmed", "Porto"]]);
      }
      expect(copy.attention()).toHaveLength(1);
      close();
      pc.hold();
      await become("A");
      await vi.waitFor(() => expect(pc.entries().map(valuesOf)).toEqual(["Porto"]));
      await tick();
      // It shows in the same window, and after a restart.
      const now = windowOn(pc);
      await tick();
      expect(seen(now.queue)).toEqual([["unconfirmed", "Porto"]]);
      expect(pc.disk.size).toBe(1);
      expect((await restart(pc)).queue.size).toBe(1);
    },
  );

  it("names no record under another account when the list's rules changed while it was open", async () => {
    const { copy, page, host, close } = await letGo(
      (a) => {
        a.queue.enqueue(edit("Porto"));
        a.queue.enqueue(create("Lisbon"));
      },
      { leaves: false },
    );
    page.sync({ ...host, revision: 2, fields: [] });
    copy.rulesChanged();
    expect(copy.attention()).not.toEqual([]);
    close();
    await become("B");
    await tick();
    expect([tableChangesAtRisk(), tableDelivery("w")]).toEqual([[], null]);
  });

  it("keeps its warning, and tries again, when a sign-in ends with nobody", async () => {
    const { words } = notices();
    const { pc } = await letGo((a) => a.queue.enqueue(create("Lisbon")));
    expect(tableChangesAtRisk()).toHaveLength(1);
    expect(words()).toEqual([notRemoved]);
    pc.hold();
    const said = { account: null, expired: false, relay: null, changes: 1e6 };
    hearListAccount({ ...said, answer: 1e6 }, false);
    await vi.waitFor(() => expect(pc.disk.size).toBe(0));
    await tick();
    expect(tableChangesAtRisk()).toEqual([]);
    expect(words()).toEqual([]);
  });

  it.each([
    ["nothing more once B signs in", () => become("B"), []],
    ["nothing more once A signs out", () => become(null), []],
    ["again once A's session runs out", () => stay("A", { expired: true }), [null]],
  ])("asks %s, with A's list closed all along", async (_, change, more) => {
    const { pc, asked } = await letGo((a) => a.queue.enqueue(create("Lisbon")));
    await become("A");
    await vi.waitFor(() => expect(asked.at(-1)).toBe("A"));
    asked.length = 0;
    await change();
    await tick();
    expect(asked).toEqual(more);
    pc.hold();
    await (listAccount().expired ? stay("A") : become("A"));
    await vi.waitFor(() => expect(pc.disk.size).toBe(0));
    expect(tableChangesAtRisk()).toEqual([]);
  });

  it.each(["as it closes", "after it closed"])(
    "leaves no warning when the removal works %s, the session still out",
    async (when) => {
      const { words, tryAgain } = notices();
      const { pc, close } = await letGo((a) => a.queue.enqueue(create("Lisbon")), {
        expired: true,
        leaves: false,
      });
      expect(words()).toEqual([notRemoved]);
      const gate = deferred<void>();
      if (when === "as it closes") pc.hold();
      else {
        // Try again takes the warning away, and a slow disk brings it back.
        vi.useFakeTimers();
        pc.hold(() => gate.promise);
        tryAgain();
        await vi.advanceTimersByTimeAsync(2100);
        vi.useRealTimers();
        expect(words()).toEqual([notRemoved]);
      }
      close();
      gate.resolve();
      await vi.waitFor(() => expect(pc.disk.size).toBe(0));
      await tick();
      expect(tableChangesAtRisk()).toEqual([]);
      expect(words()).toEqual([]);
      await stay("A");
      expect(words()).toEqual([]);
    },
  );

  describe("next to the account's own list, which this computer can't keep a change of", () => {
    const both = async (rows = ["Lisbon"]) => {
      const { words, tryAgain } = notices();
      const pc = computer(),
        a = windowOn(pc, pageReports());
      for (const [at, row] of rows.entries()) {
        a.queue.enqueue(create(row));
        await vi.waitFor(() => expect(a.sent).toHaveLength(at + 1));
        a.sent[at]!.answer.reject(lost());
        await tick();
      }
      await stay("A", { expired: true });
      const copy = () => {
        const queue = new WriteQueue(scope, null, true),
          page = queue.page();
        page.sync({ ...a, ...pageReports(), offline: true, signedOut: true, copyOf: "A" });
        const close = page.open();
        queue.hydrateOfflineWrites(pc.entries());
        const discard = (which = rows) => {
          for (const item of queue.attention())
            if (item.kind === "unconfirmed" && which.includes(String(valuesOf(item.write))))
              queue.discard(item.write.id);
        };
        return { queue, close, discard };
      };
      return { pc, a, copy, words, tryAgain };
    };
    const notKeeping = async () => {
      const opened = await both();
      await stay("A");
      opened.pc.hold(failing);
      opened.a.queue.enqueue(create("Porto"));
      await vi.waitFor(() => expect(opened.words()).toEqual([notKept]));
      await stay("A", { expired: true });
      const copy = opened.copy();
      copy.discard();
      await tick();
      // One warning for the list, and quitting names both.
      expect(opened.words()).toEqual([notKept]);
      expect(tableChangesAtRisk()).toContainEqual(
        expect.objectContaining({ label: "Settled changes in People" }),
      );
      return { ...opened, copy };
    };

    it("keeps that list's warning while the disk still fails", async () => {
      const { pc, words, tryAgain, copy } = await notKeeping();
      copy.close();
      await stay("A");
      await tick();
      expect(words()).toEqual([notKept]);
      expect(tableChangesAtRisk()).not.toEqual([]);
      pc.hold();
      tryAgain();
      await vi.waitFor(() => expect(pc.entries().map(valuesOf)).toEqual(["Porto"]));
      await tick();
      expect(words()).toEqual([]);
    });

    it("keeps that list's warning when only the copy's removal works", async () => {
      const { pc, words, copy } = await notKeeping();
      pc.hold();
      copy.close();
      await vi.waitFor(() => expect(pc.disk.size).toBe(0));
      await tick();
      expect(words()).toEqual([notKept]);
      await stay("A");
      await vi.waitFor(() => expect(pc.entries().map(valuesOf)).toEqual(["Porto"]));
      await tick();
      expect(words()).toEqual([]);
    });

    it("takes back the warnings of two copies once one of them removed the change", async () => {
      const { pc, copy, words, tryAgain } = await both();
      const copies = [copy(), copy()];
      pc.hold(failing);
      for (const { discard } of copies) discard();
      await tick();
      expect(words().length).toBeGreaterThan(0);
      pc.hold();
      tryAgain();
      await vi.waitFor(() => expect(pc.disk.size).toBe(0));
      await tick();
      expect(words()).toEqual([]);
    });

    it("takes back its own list's warning when the copy's slow removal works after all", async () => {
      const { pc, copy, words } = await both();
      const { discard, close } = copy(),
        gate = deferred<void>();
      let first = true;
      pc.hold(() => {
        if (!first) return failing();
        first = false;
        return gate.promise;
      });
      discard();
      await tick();
      close();
      await stay("A");
      await vi.waitFor(() => expect(words()).toEqual([notRemoved]));
      gate.resolve();
      await vi.waitFor(() => expect(pc.disk.size).toBe(0));
      await tick();
      expect(words()).toEqual([]);
      expect([tableChangesAtRisk(), tableDelivery("w")]).toEqual([[], null]);
    });

    describe("while the disk is slow, and the same removal is asked for twice", () => {
      /** Each save waits for its own turn at the disk. */
      const slowly = (pc: Computer) => {
        const turns = [deferred<void>(), deferred<void>()];
        let at = 0;
        pc.hold(async () => turns[at++]?.promise);
        return turns.map((turn) => () => turn.resolve());
      };
      const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

      it.each([
        ["a second copy", "has not warned yet", 0],
        ["a second copy", "has warned too", 1500],
        ["the account's own list", "has not warned yet", 0],
        ["the account's own list", "has warned too", 1500],
      ])("takes back every warning once one worked, when %s %s", async (second, _, more) => {
        const { pc, copy, words } = await both();
        const first = copy(),
          other = copy();
        vi.useFakeTimers();
        const [firstEnds, secondEnds] = slowly(pc);
        first.discard();
        await pass(1000);
        if (second === "a second copy") other.discard();
        else {
          first.close();
          other.close();
          void stay("A");
        }
        await pass(1100 + more);
        // One removal, asked for once, whoever let go of the change.
        expect(words()).toEqual([notRemoved]);
        firstEnds!();
        await pass(5000);
        expect(pc.disk.size).toBe(0);
        expect([words(), tableChangesAtRisk(), tableDelivery("w")]).toEqual([[], [], null]);
        secondEnds!();
        await pass(5000);
        expect([words(), tableChangesAtRisk(), tableDelivery("w")]).toEqual([[], [], null]);
      });

      it("keeps the warning of one that still has another change to remove", async () => {
        const { pc, copy, words } = await both(["Lisbon", "Porto"]);
        const one = copy(),
          two = copy();
        vi.useFakeTimers();
        const [oneEnds, twoEnds] = slowly(pc);
        one.discard(["Lisbon"]);
        await pass(100);
        two.discard();
        await pass(2500);
        expect(words()).toEqual([notRemoved]);
        oneEnds!();
        await pass(100);
        expect(pc.entries().map(valuesOf)).toEqual(["Porto"]);
        expect(words()).toEqual([notRemoved]);
        expect(tableChangesAtRisk()).not.toEqual([]);
        twoEnds!();
        await pass(100);
        expect(pc.disk.size).toBe(0);
        expect([words(), tableChangesAtRisk()]).toEqual([[], []]);
      });

      it("asks again for the rest of one that hangs, once saving works", async () => {
        const { pc, copy, words } = await both(["Lisbon", "Porto", "Faro"]);
        const one = copy(),
          two = copy();
        vi.useFakeTimers();
        const [oneEnds] = slowly(pc);
        one.discard(["Lisbon"]);
        await pass(100);
        two.discard(["Lisbon", "Porto"]);
        await pass(2500);
        oneEnds!();
        await pass(100);
        two.discard(["Faro"]);
        await pass(100);
        expect(pc.disk.size).toBe(0);
        expect([words(), tableChangesAtRisk()]).toEqual([[], []]);
      });
    });
  });

  it("says that a change could not be removed, also while it shows others", async () => {
    const { words } = notices();
    const { copy } = await letGo(
      (a) => {
        a.queue.enqueue(create("Lisbon"));
        a.queue.enqueue(create("Porto"));
      },
      { leaves: false },
    );
    expect(copy.attention()).toHaveLength(1);
    expect(words()).toEqual([notRemoved]);
  });

  it("can't keep a change away once dohc closed with the disk still failing: the person is asked", async () => {
    const { pc } = await letGo((a) => a.queue.enqueue(create("Lisbon")));
    pc.hold();
    const again = await restart(pc);
    expect(seen(again.queue)).toEqual([["unconfirmed", "Lisbon"]]);
    expect(again.sent).toEqual([]);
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
    places[at]!.queue.hold({ id: 1 }, name, texts[at]!, "Not saved", {
      name: "Ana",
      from: places[at]!.page,
    });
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
