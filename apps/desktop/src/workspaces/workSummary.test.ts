import { DatabaseSync } from "node:sqlite";
import type { HistoryDayPage } from "@dohc/workspace-engine-client";
import { EngineRequestError } from "@dohc/workspace-engine-client/daemon";
import { describe, expect, it } from "vitest";
import { finalizeWorkSummary, workBy, type ThisPerson } from "./workSummary";
import { createWorkSummaryStore, dayKey, ensureWorkSummarySchema } from "./workSummaryStore";

const me: ThisPerson = { ids: new Set(["ana", "ana-relay"]), unattributedCounts: true };
const ana = [{ kind: "human" as const, humanId: "ana" }];
const anasAgent = [{ kind: "agent" as const, agentId: "helper", onBehalfOf: "ana" }];
const bo = [{ kind: "human" as const, humanId: "bo" }];
const DAY0 = new Date(2026, 11, 1, 15).getTime();
const at = (days: number, hour = 12) => new Date(2026, 11, 1 + days, hour).getTime();

function harness(shippedSchema = false) {
  const db = new DatabaseSync(":memory:");
  const transaction = <T>(work: () => T): T => {
    if (db.isTransaction) return work();
    db.exec("BEGIN");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
  db.exec(
    "CREATE TABLE local_app_roots(app_root TEXT PRIMARY KEY,revision INTEGER NOT NULL,active_kind TEXT,active_publication_id TEXT) STRICT",
  );
  db.exec("INSERT INTO local_app_roots VALUES('island',1,'unconnected','p1')");
  if (shippedSchema) {
    db.exec(
      "CREATE TABLE local_app_work_summary(app_root TEXT PRIMARY KEY,root_revision INTEGER NOT NULL,next_day TEXT NOT NULL,acked_id INTEGER NOT NULL,seen_pairs INTEGER NOT NULL) STRICT;" +
        "CREATE TABLE local_work_marks(day TEXT NOT NULL,by TEXT NOT NULL,app_root TEXT NOT NULL,PRIMARY KEY(day,by,app_root)) STRICT;",
    );
    db.prepare("INSERT INTO local_app_work_summary VALUES('island',1,?,0,0)").run(dayKey(at(1)));
    db.prepare("INSERT INTO local_work_marks VALUES(?,'person','tools')").run(dayKey(at(1)));
  }
  ensureWorkSummarySchema(db);
  const store = createWorkSummaryStore(db, transaction);
  const days = new Map<string, HistoryDayPage[]>();
  const reads: string[] = [];
  const page = (path: string, before: number, after: number, authors: unknown[][]) =>
    ({
      objectId: path,
      path,
      beforeByteLength: before,
      afterByteLength: after,
      authors,
    }) as HistoryDayPage;
  const finalize = (
    now: number,
    readDay?: (start: number, end: number) => Promise<HistoryDayPage[]>,
  ) =>
    finalizeWorkSummary({
      store,
      me,
      now,
      collectionFolders: async () => ["Inbox"],
      readDay:
        readDay ??
        (async (start) => {
          reads.push(dayKey(start));
          return days.get(dayKey(start)) ?? [];
        }),
    });
  const turnOn = () => store.setSwitch("island", true, 1, DAY0);
  return { db, store, days, reads, page, finalize, turnOn };
}

describe("workBy", () => {
  it("names this person, their agent, or nobody", () => {
    expect(workBy(ana, me)).toBe("person");
    expect(
      workBy([{ kind: "named", userId: "ana-relay", grantId: "g", grantGeneration: 1 }], me),
    ).toBe("person");
    expect(workBy(anasAgent, me)).toBe("agent");
    expect(workBy([{ kind: "agent", agentId: "helper" }], me)).toBeNull();
    expect(workBy(bo, me)).toBeNull();
    expect(workBy([...ana, ...anasAgent], me)).toBeNull();
    expect(workBy([{ kind: "unattributed" }], me)).toBe("person");
    expect(workBy(null, me)).toBe("person");
    expect(workBy([{ kind: "unattributed" }], { ...me, unattributedCounts: false })).toBeNull();
    expect(
      workBy([{ kind: "automation", automationId: "a", onBehalfOf: "ana", depth: 1 }], me),
    ).toBeNull();
    expect(workBy([{ corrupt: true }], me)).toBeNull();
  });
});

describe("finalizeWorkSummary", () => {
  it("counts only growth after the switch, once the first day has ended", async () => {
    const h = harness();
    h.turnOn();
    h.db.exec("INSERT INTO local_app_roots VALUES('other',1,'unconnected','p2')");
    h.store.setSwitch("other", true, 1, at(0, 13));
    const windows: number[][] = [];
    const read = async (start: number, end: number) => {
      windows.push([start, end]);
      return [
        ...(start <= at(0, 14) ? [h.page("before.md", 0, 900, [anasAgent])] : []),
        h.page("after.md", 300, 580, [ana]),
      ];
    };
    await h.finalize(at(0, 18), read);
    expect(windows).toEqual([]);
    await h.finalize(at(1), read);
    expect(windows).toEqual([
      [DAY0 + 1, at(1, 0)],
      [at(0, 13) + 1, at(1, 0)],
    ]);
    expect(h.store.read("island", 0)).toEqual([{ id: 1, kind: "page", by: "person", first: true }]);
    expect(h.store.read("other", 0)).toEqual([
      { id: 1, kind: "page", by: "person", first: true },
      { id: 2, kind: "page", by: "agent", first: true },
    ]);
    await h.finalize(at(1, 20), read);
    expect(windows).toHaveLength(2);
  });

  it("counts a page that grew 280 bytes by one author, outside Collections", async () => {
    const h = harness();
    h.turnOn();
    h.days.set(dayKey(at(1)), [
      h.page("short.md", 100, 379, [ana]),
      h.page("Inbox/mail.md", 0, 900, [ana]),
      h.page("shared.md", 0, 900, [ana, bo]),
      h.page("theirs.md", 0, 900, [bo]),
      h.page("mixed.md", 0, 900, [ana, anasAgent]),
      h.page("gone.md", 900, null as unknown as number, [ana]),
    ]);
    h.days.set(dayKey(at(2)), [h.page("agent.md", 100, 380, [anasAgent, anasAgent])]);
    await h.finalize(at(3));
    expect(h.store.read("island", 0)).toEqual([{ id: 1, kind: "page", by: "agent", first: true }]);
  });

  it("keeps three waiting, firsts before the newest, and numbers only those it keeps", async () => {
    const h = harness();
    h.turnOn();
    for (let day = 1; day <= 4; day++)
      h.days.set(dayKey(at(day)), [h.page(`p${day}.md`, 0, 900, [ana])]);
    h.days.set(dayKey(at(2)), [h.page("a.md", 0, 900, [anasAgent])]);
    await h.finalize(at(5));
    expect(h.store.read("island", 0)).toEqual([
      { id: 1, kind: "page", by: "person", first: true },
      { id: 2, kind: "page", by: "agent", first: true },
      { id: 4, kind: "page", by: "person", first: false },
    ]);
    expect(h.store.read("island", 2)).toEqual([
      { id: 4, kind: "page", by: "person", first: false },
    ]);
    h.days.set(dayKey(at(5)), [h.page("p5.md", 0, 900, [ana])]);
    await h.finalize(at(6));
    expect(h.store.read("island", 2)).toEqual([
      { id: 4, kind: "page", by: "person", first: false },
      { id: 5, kind: "page", by: "person", first: false },
    ]);
  });

  it("skips a day too large for one engine reply, and stops on any other failure", async () => {
    const h = harness();
    h.turnOn();
    h.days.set(dayKey(at(2)), [h.page("p.md", 0, 900, [ana])]);
    const tooLarge = new EngineRequestError(1, {
      code: "INTERNAL",
      message: "response-wire-limit-exceeded",
      retry: "afterBackoff",
    });
    await h.finalize(at(3), async (start) => {
      if (dayKey(start) === dayKey(at(1))) throw tooLarge;
      return h.days.get(dayKey(start)) ?? [];
    });
    expect(h.store.read("island", 0)).toEqual([{ id: 1, kind: "page", by: "person", first: true }]);
    await expect(
      h.finalize(at(4), async () => {
        throw new Error("The workspace engine is not running.");
      }),
    ).rejects.toThrow("not running");
  });
});
