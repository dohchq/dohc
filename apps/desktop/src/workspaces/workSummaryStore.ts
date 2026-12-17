import type { JournalDb } from "@dohc/app-backend-runtime/journal";

export type WorkKind = "app" | "page";
export type WorkBy = "person" | "agent";
export interface WorkPick {
  kind: WorkKind;
  by: WorkBy;
  first: boolean;
}
export interface WorkArrival extends WorkPick {
  id: number;
}
/** The order a day's arrivals are picked in. A pair's bit in `seen_pairs` is its index. */
export const WORK_PAIRS = [
  ["app", "person"],
  ["app", "agent"],
  ["page", "person"],
  ["page", "agent"],
] as const satisfies ReadonlyArray<readonly [WorkKind, WorkBy]>;
export const pairBit = (pick: { kind: WorkKind; by: WorkBy }) =>
  1 << WORK_PAIRS.findIndex(([kind, by]) => kind === pick.kind && by === pick.by);
const MAX_WAITING = 3;

export const dayKey = (ms: number) => {
  const date = new Date(ms);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
};

/** The switch stays on only at the app root's revision it was turned on at, or carried to. */
export function ensureWorkSummarySchema(db: JournalDb) {
  db.exec(
    "CREATE TABLE IF NOT EXISTS local_app_work_summary(app_root TEXT PRIMARY KEY,root_revision INTEGER NOT NULL,next_day TEXT NOT NULL,acked_id INTEGER NOT NULL,seen_pairs INTEGER NOT NULL,enabled_at_ms INTEGER) STRICT;" +
      // Ids keep rising across a revocation, so an app never mistakes a new arrival for one it saw.
      "CREATE TABLE IF NOT EXISTS local_app_tide_ids(app_root TEXT PRIMARY KEY,next_id INTEGER NOT NULL) STRICT;" +
      "CREATE TABLE IF NOT EXISTS local_app_tide(app_root TEXT NOT NULL,id INTEGER NOT NULL,kind TEXT NOT NULL,by TEXT NOT NULL,first INTEGER NOT NULL,PRIMARY KEY(app_root,id)) STRICT;" +
      "CREATE TABLE IF NOT EXISTS local_work_marks(day TEXT NOT NULL,by TEXT NOT NULL,app_root TEXT NOT NULL,approved_at_ms INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(day,by,app_root)) STRICT",
  );
  const addColumn = (table: string, column: string, definition: string) => {
    if (!db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name=?").get(table, column))
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  };
  addColumn("local_app_work_summary", "enabled_at_ms", "INTEGER");
  addColumn("local_work_marks", "approved_at_ms", "INTEGER NOT NULL DEFAULT 0");
}

/** Keeps the switch through a new approval that still asks for the summary. Runs in that approval's commit. */
export function carryWorkSummary(db: JournalDb, appRoot: string, from: number, to: number) {
  db.prepare(
    "UPDATE local_app_work_summary SET root_revision=? WHERE app_root=? AND root_revision=?",
  ).run(to, appRoot, from);
}

/** Turns the switch on for a newly approved app that asks for the summary. Runs in that approval's commit. */
export function enableWorkSummary(
  db: JournalDb,
  appRoot: string,
  rootRevision: number,
  enabledAt: number,
) {
  const nextId = Number(
    (
      db.prepare("SELECT next_id FROM local_app_tide_ids WHERE app_root=?").get(appRoot) as
        | { next_id: number }
        | undefined
    )?.next_id ?? 1,
  );
  db.prepare("DELETE FROM local_app_work_summary WHERE app_root=?").run(appRoot);
  db.prepare("DELETE FROM local_app_tide WHERE app_root=?").run(appRoot);
  db.prepare(
    "INSERT INTO local_app_work_summary(app_root,root_revision,next_day,acked_id,seen_pairs,enabled_at_ms) VALUES(?,?,?,?,0,?)",
  ).run(appRoot, rootRevision, dayKey(enabledAt), nextId - 1, enabledAt);
}

type PendingSwitch = {
  appRoot: string;
  rootRevision: number;
  day: string;
  enabledAt: number | null;
};
type SwitchRow = PendingSwitch & { acked_id: number; seen_pairs: number };

export function createWorkSummaryStore(db: JournalDb, transaction: <T>(work: () => T) => T) {
  const nextId = (appRoot: string) =>
    Number(
      (
        db.prepare("SELECT next_id FROM local_app_tide_ids WHERE app_root=?").get(appRoot) as
          | { next_id: number }
          | undefined
      )?.next_id ?? 1,
    );
  // A switch whose root moved on was revoked: drop it and its arrivals.
  const live = (appRoot: string): SwitchRow | null => {
    const row = db
      .prepare(
        "SELECT s.app_root AS appRoot,s.root_revision AS rootRevision,s.next_day AS day,s.enabled_at_ms AS enabledAt,s.acked_id,s.seen_pairs FROM local_app_work_summary s JOIN local_app_roots r ON r.app_root=s.app_root WHERE s.app_root=? AND r.revision=s.root_revision AND r.active_publication_id IS NOT NULL",
      )
      .get(appRoot) as SwitchRow | undefined;
    if (row) return row;
    db.prepare("DELETE FROM local_app_work_summary WHERE app_root=?").run(appRoot);
    db.prepare("DELETE FROM local_app_tide WHERE app_root=?").run(appRoot);
    return null;
  };
  return {
    isOn: (appRoot: string) => transaction(() => live(appRoot) !== null),
    lastId: (appRoot: string) => transaction(() => nextId(appRoot) - 1),
    /** The roots whose switch is on, each with the next day to count. */
    pending: (): PendingSwitch[] =>
      transaction(() =>
        (db.prepare("SELECT app_root FROM local_app_work_summary").all() as { app_root: string }[])
          .map(({ app_root }) => live(app_root))
          .filter((row) => row !== null),
      ),
    /** `rootRevision` must be the root's current revision, whose active approval asks for the summary. */
    setSwitch(appRoot: string, on: boolean, rootRevision: number, enabledAt: number) {
      transaction(() => {
        if (on && live(appRoot)) return;
        db.prepare("DELETE FROM local_app_work_summary WHERE app_root=?").run(appRoot);
        db.prepare("DELETE FROM local_app_tide WHERE app_root=?").run(appRoot);
        if (on)
          db.prepare(
            "INSERT INTO local_app_work_summary(app_root,root_revision,next_day,acked_id,seen_pairs,enabled_at_ms) VALUES(?,?,?,?,0,?)",
          ).run(appRoot, rootRevision, dayKey(enabledAt), nextId(appRoot) - 1, enabledAt);
      });
    },
    /** Arrivals after `after`, which also marks everything up to it seen. Null while the switch is off. */
    read(appRoot: string, after: number): WorkArrival[] | null {
      return transaction(() => {
        const row = live(appRoot);
        if (!row) return null;
        const acked = Math.min(after, nextId(appRoot) - 1);
        if (acked > row.acked_id) {
          db.prepare("UPDATE local_app_work_summary SET acked_id=? WHERE app_root=?").run(
            acked,
            appRoot,
          );
          db.prepare("DELETE FROM local_app_tide WHERE app_root=? AND id<=?").run(appRoot, acked);
        }
        return (
          db
            .prepare(
              "SELECT id,kind,by,first FROM local_app_tide WHERE app_root=? AND id>? ORDER BY id",
            )
            .all(appRoot, after) as { id: number; kind: WorkKind; by: WorkBy; first: number }[]
        ).map((value) => ({ ...value, first: value.first === 1 }));
      });
    },
    seenPairs: (appRoot: string) => transaction(() => live(appRoot)?.seen_pairs ?? 0),
    /**
     * Stores one counted day if the switch still stands where counting began. Keeps three waiting,
     * firsts before the newest, and numbers only the arrivals it keeps.
     */
    record(root: PendingSwitch, day: string, nextDay: string, picks: WorkPick[]) {
      return transaction(() => {
        const { appRoot, rootRevision, enabledAt } = root;
        const row = live(appRoot);
        if (
          !row ||
          row.rootRevision !== rootRevision ||
          row.day !== day ||
          row.enabledAt !== enabledAt
        )
          return false;
        const waiting = (
          db
            .prepare("SELECT id,first FROM local_app_tide WHERE app_root=? AND id>? ORDER BY id")
            .all(appRoot, row.acked_id) as { id: number; first: number }[]
        ).map((value) => ({
          id: value.id,
          first: value.first === 1,
          pick: null as WorkPick | null,
        }));
        const all = [
          ...waiting,
          ...picks.map((pick) => ({ id: Infinity, first: pick.first, pick })),
        ];
        const kept = new Set(
          all
            .map((value, order) => ({ value, order }))
            .sort((a, b) => Number(b.value.first) - Number(a.value.first) || b.order - a.order)
            .slice(0, MAX_WAITING)
            .map(({ value }) => value),
        );
        for (const value of waiting)
          if (!kept.has(value))
            db.prepare("DELETE FROM local_app_tide WHERE app_root=? AND id=?").run(
              appRoot,
              value.id,
            );
        let id = nextId(appRoot);
        for (const value of all)
          if (value.pick && kept.has(value))
            db.prepare("INSERT INTO local_app_tide VALUES(?,?,?,?,?)").run(
              appRoot,
              id++,
              value.pick.kind,
              value.pick.by,
              value.pick.first ? 1 : 0,
            );
        db.prepare(
          "INSERT INTO local_app_tide_ids VALUES(?,?) ON CONFLICT(app_root) DO UPDATE SET next_id=excluded.next_id",
        ).run(appRoot, id);
        const seen = picks.reduce((mask, pick) => mask | pairBit(pick), row.seen_pairs);
        db.prepare(
          "UPDATE local_app_work_summary SET next_day=?,seen_pairs=? WHERE app_root=?",
        ).run(nextDay, seen, appRoot);
        return true;
      });
    },
    /** Notes an app approved on Main today, while any switch could still count the day. */
    markApp(approvedAt: number, by: WorkBy, appRoot: string) {
      transaction(() => {
        const day = dayKey(approvedAt);
        const since = db
          .prepare("SELECT MIN(next_day) AS day FROM local_app_work_summary")
          .get() as { day: string | null };
        db.prepare("DELETE FROM local_work_marks WHERE day<?").run(since.day ?? "~");
        if (since.day !== null && day >= since.day)
          db.prepare(
            "INSERT INTO local_work_marks(day,by,app_root,approved_at_ms) VALUES(?,?,?,?) ON CONFLICT(day,by,app_root) DO UPDATE SET approved_at_ms=MAX(approved_at_ms,excluded.approved_at_ms)",
          ).run(day, by, appRoot, approvedAt);
      });
    },
    /** The day's approvals of apps other than `appRoot`: an app's own update isn't work it sees. */
    marks: (day: string, appRoot: string, startMs: number) =>
      (
        db
          .prepare(
            "SELECT DISTINCT by FROM local_work_marks WHERE day=? AND app_root<>? AND approved_at_ms>=?",
          )
          .all(day, appRoot, startMs) as { by: WorkBy }[]
      ).map((value) => value.by),
  };
}
export type WorkSummaryStore = ReturnType<typeof createWorkSummaryStore>;
