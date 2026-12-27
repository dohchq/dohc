import { DatabaseSync } from "node:sqlite";
import type { HistoryDayPage } from "@dohc/workspace-engine-client";
import { describe, expect, it, onTestFinished } from "vitest";
import { finalizeWorkSummary, workBy, type ThisPerson } from "./workSummary";
import { createWorkSummaryStore, ensureWorkSummarySchema } from "./workSummaryStore";

const me: ThisPerson = { ids: new Set(["ana", "ana-relay"]), unattributedCounts: true };
const ana = [{ kind: "human" as const, humanId: "ana" }];
const anasAgent = [{ kind: "agent" as const, agentId: "helper", onBehalfOf: "ana" }];
const bo = [{ kind: "human" as const, humanId: "bo" }];
const DAY0 = new Date(2026, 11, 1, 15).getTime();
const at = (days: number, hour = 12) => new Date(2026, 11, 1 + days, hour).getTime();

function harness() {
  const db = new DatabaseSync(":memory:");
  onTestFinished(() => db.close());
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
  ensureWorkSummarySchema(db);
  const store = createWorkSummaryStore(db, transaction);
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
    readDay: (start: number, end: number) => Promise<HistoryDayPage[]>,
  ) =>
    finalizeWorkSummary({
      store,
      me,
      now,
      collectionFolders: async () => ["Inbox"],
      readDay,
    });
  const turnOn = () => store.setSwitch("island", true, 1, DAY0);
  return { db, store, page, finalize, turnOn };
}

it("keeps waiting arrivals until switched off and never reuses their IDs", () => {
  const { store, turnOn } = harness();
  const pick = { kind: "page", by: "person", first: true } as const;
  const record = () => {
    const root = store.pending()[0]!;
    expect(store.record(root, root.day, root.day, [pick])).toBe(true);
  };
  turnOn();
  record();
  store.setSwitch("island", true, 1, at(1));
  expect(store.pending()[0]?.enabledAt).toBe(DAY0);
  expect(store.read("island", 0)).toEqual([{ id: 1, ...pick }]);

  store.setSwitch("island", false, 1, at(1));
  expect(store.read("island", 0)).toBeNull();
  store.setSwitch("island", true, 1, at(2));
  expect(store.pending()[0]?.enabledAt).toBe(at(2));
  expect(store.read("island", 0)).toEqual([]);
  record();
  expect(store.read("island", 0)).toEqual([{ id: 2, ...pick }]);
});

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
});
