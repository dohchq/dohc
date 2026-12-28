import type { SignIn } from "../server/account";
import { each, isFields, text } from "../server/api";
import { ServerError, shownProblem } from "../server/client";
import { savedCreate } from "../server/phoneCollections";
import { StoreError, type KeptStore, type Row, type Sql } from "../server/keptStore";
import type {
  ChangeAnswer,
  CreateAnswer,
  FieldChange,
  HistoryChanged,
  RecordCreate,
  WriteRefusal,
} from "../server/phoneCollections";
import type { ReadProblem } from "../server/workspaceData";

// Edits and new records sent to the account's own Collections, kept in kept.db from before their first send until the
// server confirms them or the person discards them, so closing the app doesn't lose one. This store belongs to the app,
// not to the open workspace's, and each change names the account and workspace it was made in.
//
// Nothing here sends by itself after the first try. One change is one row of kept.db, under an ID it keeps: a
// correction overwrites the row with a new request and key, so two versions of a change are never both on disk. A
// request goes only while its row is known to hold it, or to hold nothing that could come back. A first try is the one
// exception: after WAIT_MS it goes whatever the disk has said, and takes no other action until the disk has answered.
//
// A change is `refused` only when its first try was, since a refusal of a later try doesn't say what the first one did.
// Anything else leaves it `unconfirmed`: it may have saved.

const WAIT_MS = 2_000;
const AGAIN_MS = 5_000;

/** What the change's Collection, table and fields were called, so it can be shown when the list can't be read. */
export interface ChangeNames {
  readonly list: string;
  readonly table: string;
  /** An edit's record. */
  readonly record?: string;
  readonly fields: readonly {
    readonly fieldId: string;
    readonly name: string;
    readonly type: string;
  }[];
}

interface Shown {
  readonly names: ChangeNames;
  /** Labels of the records a relation names, by field. */
  readonly relationLabels?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly fileNames?: Readonly<Record<string, string>>;
  /** Not kept on the phone, as one with a file, whose upload the server drops when nothing takes it. */
  readonly unkept?: true;
}

export type Submission = Shown &
  (
    | { readonly kind: "edit"; readonly request: FieldChange; readonly reversible: boolean }
    | { readonly kind: "create"; readonly request: RecordCreate }
  );

type Refused = Extract<WriteRefusal, { kind: "refused" }>;
/** The server's answer to a try, or why there was none. */
export type Answer = ChangeAnswer | CreateAnswer | HistoryChanged;

/** Why the change isn't saved, or why the last thing the person asked of it didn't happen. */
export type Why =
  | { readonly kind: "problem"; readonly problem: ReadProblem }
  | WriteRefusal
  /** The list was restored, or its server stopped or started naming its history. */
  | HistoryChanged
  /** The phone couldn't replace its copy, so the correction wasn't sent. */
  | { readonly kind: "notReplaced" }
  /** The phone's copy was another version of the change, which this now is. Nothing was sent. */
  | { readonly kind: "otherVersion" }
  /** The phone can't tell what its copy holds, so nothing was sent. */
  | { readonly kind: "copyUnread" }
  /** A Sign out that didn't finish holds kept.db, so nothing is kept or sent until one does. */
  | { readonly kind: "signingOut" }
  /** Discard couldn't delete the phone's copy. */
  | { readonly kind: "notDiscarded" };

export interface KeptChange {
  readonly id: string;
  readonly change: Submission;
  /** `saving` while a request, or a write, read or delete of its row, is running. */
  readonly state: "saving" | "checking" | "saved" | "unconfirmed" | "refused";
  /** The refusal of a `refused` change. */
  readonly refusal: Refused | null;
  /** Trying again can't settle it: the person checks the list, then enters it again or discards it. */
  readonly check: boolean;
  readonly why: Why | null;
  /** The phone has no copy of it and isn't about to, so closing the app loses it. */
  readonly atRisk: boolean;
  /** Its first copy is still being written, so it takes nothing yet. */
  readonly waiting: boolean;
}

/** Whose change it is. Both parts are checked before it's shown or sent. */
export interface Place {
  readonly signIn: Pick<SignIn, "origin" | "userId" | "isCurrent" | "client">;
  readonly workspaceId: string;
}

/** Why a try sent nothing, if the phone can say. `check`: trying again can't settle the change. */
export type Stop = { readonly why: Why | null; readonly check: boolean };
export type Send = (change: Submission) => Promise<Answer>;
export type Outcome =
  | { readonly kind: "saved"; readonly answer: Answer }
  | { readonly kind: "kept" };

export interface KeptChanges {
  subscribe(listener: () => void): () => void;
  /** The place's changes, oldest first. The same array until one changes. */
  list(place: Place): readonly KeptChange[];
  /** Reads the place's changes from kept.db. A read that failed runs again at the next call. Never rejects. */
  load(place: Place): Promise<void>;
  /** `loading` until the first read ends, then whether the phone could read every change it kept. */
  loaded(place: Place): "loading" | "read" | "unread";
  /** Keeps a new change, under `id` when given one no change has, then sends it. */
  submit(place: Place, change: Submission, send: Send, id?: string): Promise<Outcome>;
  /** Sends the change again, exactly as it was, unless `stops` says why not. Nothing else takes it meanwhile. */
  again(place: Place, id: string, send: Send, stops?: () => Promise<Stop | null>): Promise<Outcome>;
  /** Replaces the change with `change`, which has its own key, then sends that. */
  replace(place: Place, id: string, change: Submission, send: Send): Promise<Outcome>;
  /** Deletes the change. False when the phone's copy may still be there, and then it still shows. */
  discard(place: Place, id: string): Promise<boolean>;
  /**
   * Takes the answer to the request with `key`, unless the change has since been given another. An error is a request
   * without one. `first`: nothing sent this request before.
   */
  settle(
    id: string,
    key: string,
    answer: Answer | { readonly error: unknown },
    first: boolean,
  ): Outcome;
  /** How many unconfirmed changes Sign out would delete across workspaces. Rejects when kept.db can't be read. */
  count(signIn: Place["signIn"]): Promise<number>;
  /** Drops from memory the changes of the accounts whose rows Sign out deleted. Null: it deleted every account's. */
  forget(accounts: readonly { readonly origin: string; readonly userId: string }[] | null): void;
}

interface Entry {
  readonly id: string;
  readonly origin: string;
  readonly userId: string;
  readonly workspaceId: string;
  change: Submission;
  state: "unconfirmed" | "refused" | "saved";
  checking?: boolean;
  refusal: Refused | null;
  check: boolean;
  why: Why | null;
  /** The key of the request its row holds, null for no row, or undefined while the phone doesn't know. */
  row: string | null | undefined;
  /** How many times this request has been sent. One read from kept.db counts as sent. */
  tries: number;
  busy: boolean;
  waiting: boolean;
  /** Its first copy took longer than WAIT_MS. */
  late: boolean;
}

const keyOf = (change: Submission) => change.request.idempotencyKey;
const KEPT: Outcome = { kind: "kept" };

function parseChange(value: unknown): Submission | null {
  const change: unknown = typeof value === "string" ? JSON.parse(value) : null;
  if (!isFields(change) || !isFields(change.request) || !isFields(change.names)) return null;
  const { request, names } = change;
  if (
    !text(request.datasetId, 64) ||
    !text(request.tableId, 64) ||
    !text(request.idempotencyKey, 64) ||
    !(request.history === undefined || text(request.history, 64)) ||
    // Names only label the change, so one that's empty or long never makes it unreadable.
    typeof names.list !== "string" ||
    typeof names.table !== "string" ||
    !each(names.fields, (field) =>
      isFields(field) && text(field.fieldId, 64) && typeof field.name === "string" ? field : null,
    )
  )
    return null;
  if (change.kind === "create")
    return request.values === undefined || isFields(request.values)
      ? (change as unknown as Submission)
      : null;
  return change.kind === "edit" &&
    text(request.fieldId, 64) &&
    Object.hasOwn(request, "value") &&
    Number.isSafeInteger(request.expectedVersion)
    ? (change as unknown as Submission)
    : null;
}

function parseRow(row: Row) {
  try {
    const change = parseChange(row.change);
    if (!change || keyOf(change) !== row.idempotency_key) return null;
    const refusal: unknown = typeof row.refusal === "string" ? JSON.parse(row.refusal) : null;
    const refused =
      isFields(refusal) && text(refusal.code, 64) && text(refusal.message, 1024)
        ? { kind: "refused" as const, code: refusal.code, message: refusal.message }
        : null;
    return { change, refusal: refused };
  } catch {
    return null;
  }
}

export function createKeptChanges({
  store,
  held = () => false,
}: {
  /** Null keeps changes in memory only. */
  readonly store: KeptStore | null;
  /** Whether a Sign out holds kept.db, so nothing is added after its delete. */
  readonly held?: () => boolean;
}): KeptChanges {
  const entries = new Map<string, Entry>();
  /** Saved changes whose row may still be there, with the key it held. */
  const leaving = new Map<string, string>();
  const reads = new Map<string, { state: "loading" | "read" | "unread"; done: Promise<void> }>();
  const lists = new Map<string, readonly KeptChange[]>();
  const listeners = new Set<() => void>();
  let sweeping: ReturnType<typeof setTimeout> | undefined;

  const placeKey = ({ signIn, workspaceId }: Place) =>
    JSON.stringify([signIn.origin, signIn.userId, workspaceId]);
  const isIn = (entry: Entry, { signIn, workspaceId }: Place) =>
    entry.origin === signIn.origin &&
    entry.userId === signIn.userId &&
    entry.workspaceId === workspaceId;
  const emit = () => {
    lists.clear();
    for (const listener of listeners) listener();
  };
  /** The place's change, when it can take what the person asks of it. */
  const free = (place: Place, id: string) => {
    const entry = entries.get(id);
    return entry && isIn(entry, place) && !entry.busy && !entry.waiting ? entry : null;
  };

  /** Runs `body` in a transaction that adds nothing for an account that is signing out or has gone. */
  const write = (place: Place, body: (sql: Sql) => Promise<void>) =>
    store!.transaction(async (sql) => {
      if (held() || !place.signIn.isCurrent()) throw new Error("This account is signing out.");
      await body(sql);
    });

  /** Reads what the change's row holds, once every earlier write has ended. */
  async function look(entry: Entry): Promise<Row | null> {
    entry.row = undefined;
    try {
      const [row] = await store!.read(
        "SELECT idempotency_key, change, refusal FROM list_changes WHERE entry_id = ?",
        [entry.id],
      );
      entry.row = row ? String(row.idempotency_key) : null;
      return row ?? null;
    } catch {
      return null;
    }
  }

  /** Writes `change` as the entry's row, over any version there, and leaves `entry.row` saying what is known of it. */
  async function put(place: Place, entry: Entry, change: Submission): Promise<Row | null> {
    const before = entry.row;
    entry.row = undefined;
    let wrote = false;
    try {
      await write(place, async (sql) => {
        if (!entries.has(entry.id)) return;
        await sql.run(
          "INSERT INTO list_changes (entry_id, origin, account_id, workspace_id, idempotency_key, change, refusal) VALUES (?, ?, ?, ?, ?, ?, NULL) ON CONFLICT (entry_id) DO UPDATE SET idempotency_key = excluded.idempotency_key, change = excluded.change, refusal = NULL",
          [
            entry.id,
            entry.origin,
            entry.userId,
            entry.workspaceId,
            keyOf(change),
            JSON.stringify(change),
          ],
        );
        wrote = true;
      });
      entry.row = wrote ? keyOf(change) : before;
      return null;
    } catch (error) {
      // Only a failed COMMIT may have stood. Any other failure changed nothing.
      if (!(error instanceof StoreError && error.kind === "uncertain")) entry.row = before;
      return entry.row === undefined ? look(entry) : null;
    }
  }

  async function remove(entry: Entry): Promise<void> {
    if (!store || entry.row === null) return;
    try {
      await store.transaction((sql) =>
        sql.run("DELETE FROM list_changes WHERE entry_id = ?", [entry.id]),
      );
      entry.row = null;
    } catch (error) {
      if (error instanceof StoreError && error.kind === "uncertain") await look(entry);
    }
  }

  /** The row holds a version other than the one shown, so that is the change from here on. */
  function adopt(entry: Entry, row: Row | null): boolean {
    const kept = row && row.idempotency_key !== keyOf(entry.change) ? parseRow(row) : null;
    if (!kept) return false;
    entry.change = kept.change;
    entry.refusal = kept.refusal;
    entry.state = kept.refusal ? "refused" : "unconfirmed";
    entry.tries = 1;
    entry.check = false;
    entry.why = { kind: "otherVersion" };
    return true;
  }

  /** Whether `change` may go: its row holds exactly it, or holds nothing that could come back. */
  async function secure(place: Place, entry: Entry, change: Submission): Promise<boolean> {
    if (!store) return true;
    if (change.unkept) {
      await remove(entry);
      if (entry.row !== null) entry.why = { kind: "notReplaced" };
      return entry.row === null;
    }
    const key = keyOf(change);
    const correction = change !== entry.change;
    if (entry.row === key) return true;
    let row = entry.row !== null && !correction ? await look(entry) : null;
    if (entry.row === key) return true;
    if (entry.row === null || correction) row = await put(place, entry, change);
    if (entry.row === key || entry.row === null) return true;
    // It wasn't written: the row's own version, if it's another than the one shown, is the change now.
    if (entry.row === undefined || !adopt(entry, row))
      entry.why = { kind: correction ? "notReplaced" : "copyUnread" };
    return false;
  }

  /** Deletes the rows of saved changes, until each delete has committed. */
  async function sweep() {
    clearTimeout(sweeping);
    if (!store) return leaving.clear();
    for (const [id, key] of leaving)
      try {
        await store.transaction((sql) =>
          sql.run("DELETE FROM list_changes WHERE entry_id = ? AND idempotency_key = ?", [id, key]),
        );
        leaving.delete(id);
      } catch {
        clearTimeout(sweeping);
        sweeping = setTimeout(() => void sweep(), AGAIN_MS);
      }
  }

  /** Called only while holding this entry busy. A receipt never removes the person's local copy. */
  async function lookup(place: Place, entry: Entry) {
    if (entry.change.kind !== "create" || !place.signIn.isCurrent() || held()) return null;
    entry.checking = true;
    emit();
    const saved = await savedCreate(
      place.signIn.client,
      { workspaceId: place.workspaceId },
      entry.change.request,
    );
    entry.checking = false;
    if (!place.signIn.isCurrent() || entries.get(entry.id) !== entry) return null;
    if (saved) {
      entry.state = "saved";
      entry.check = false;
      entry.why = null;
    }
    return saved;
  }

  function settle(
    id: string,
    key: string,
    answer: Answer | { readonly error: unknown },
    first: boolean,
  ): Outcome {
    const entry = entries.get(id);
    if (!entry || entry.state === "saved" || entry.checking || keyOf(entry.change) !== key)
      return KEPT;
    entry.busy = false;
    if ("error" in answer) {
      // A cancelled request, or one a 401 ended, says nothing more: it may have saved.
      const problem = shownProblem(answer.error);
      entry.why = problem && { kind: "problem", problem };
      entry.check =
        !first &&
        problem === "refused" &&
        !(
          entry.change.kind === "create" &&
          answer.error instanceof ServerError &&
          answer.error.problem === "not-found"
        );
    } else if (answer.kind === "saved") {
      entries.delete(id);
      if (!entry.change.unkept && entry.row !== null) {
        leaving.set(id, key);
        void sweep();
      }
      emit();
      return { kind: "saved", answer };
    } else if (answer.kind === "refused" && first) {
      entry.state = "refused";
      entry.refusal = answer;
      entry.why = answer;
      entry.check = false;
      // If this fails, a relaunch shows the change as unconfirmed, and Try again is refused the same way.
      if (store && entry.row !== null)
        void store
          .transaction((sql) =>
            sql.run(
              "UPDATE list_changes SET refusal = ? WHERE entry_id = ? AND idempotency_key = ?",
              [JSON.stringify({ code: answer.code, message: answer.message }), id, key],
            ),
          )
          .catch(() => undefined);
    } else {
      entry.why = answer;
      entry.check = true;
    }
    emit();
    return KEPT;
  }

  async function run(place: Place, entry: Entry, send: Send): Promise<Outcome> {
    const { change } = entry;
    // The account may have gone while the phone wrote its copy.
    if (held() || !place.signIn.isCurrent() || !entries.has(entry.id)) {
      entry.busy = false;
      if (held()) entry.why = { kind: "signingOut" };
      emit();
      return KEPT;
    }
    entry.tries += 1;
    const first = entry.tries === 1;
    let answer: Answer | { readonly error: unknown };
    try {
      answer = await send(change);
    } catch (error) {
      answer = { error };
    }
    if (
      !first &&
      change.kind === "create" &&
      ("error" in answer
        ? shownProblem(answer.error) === "refused" &&
          !(answer.error instanceof ServerError && answer.error.problem === "not-found")
        : answer.kind !== "saved")
    ) {
      const saved = await lookup(place, entry);
      if (saved !== false) {
        entry.busy = false;
        emit();
        return KEPT;
      }
    }
    return settle(entry.id, keyOf(change), answer, first);
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },

    list(place) {
      const key = placeKey(place);
      let list = lists.get(key);
      if (!list) {
        list = [...entries.values()]
          .filter((entry) => isIn(entry, place))
          .map((entry): KeptChange => ({
            id: entry.id,
            change: entry.change,
            state: entry.checking ? "checking" : entry.busy ? "saving" : entry.state,
            refusal: entry.refusal,
            check: entry.check,
            why: entry.why,
            atRisk:
              entry.row !== keyOf(entry.change) &&
              (entry.change.unkept === true || entry.late || !entry.waiting),
            waiting: entry.waiting,
          }));
        lists.set(key, list);
      }
      return list;
    },

    load(place) {
      if (!store) return Promise.resolve();
      const key = placeKey(place);
      const last = reads.get(key);
      if (last && last.state !== "unread") return last.done;
      const { signIn, workspaceId } = place;
      const read = { state: "loading" as "loading" | "read" | "unread", done: Promise.resolve() };
      reads.set(key, read);
      read.done = (async () => {
        try {
          const rows = await store.read(
            "SELECT entry_id, idempotency_key, change, refusal FROM list_changes WHERE origin = ? AND account_id = ? AND workspace_id = ? ORDER BY rowid",
            [signIn.origin, signIn.userId, workspaceId],
          );
          if (reads.get(key) !== read) return;
          let whole = true;
          const since = [...entries];
          for (const row of rows) {
            const id = String(row.entry_id);
            if (entries.has(id) || leaving.has(id)) continue;
            const kept = parseRow(row);
            // A row that can't be read stays where it is.
            if (!kept) whole = false;
            else
              entries.set(id, {
                id,
                origin: signIn.origin,
                userId: signIn.userId,
                workspaceId,
                change: kept.change,
                state: kept.refusal ? "refused" : "unconfirmed",
                refusal: kept.refusal,
                check: false,
                why: kept.refusal,
                row: keyOf(kept.change),
                tries: 1,
                busy: false,
                waiting: false,
                late: false,
              });
          }
          // Read late, as after a failed read, they still come before the changes made since.
          for (const [id, entry] of since) {
            entries.delete(id);
            entries.set(id, entry);
          }
          read.state = whole ? "read" : "unread";
        } catch {
          read.state = "unread";
        }
        emit();
      })();
      return read.done;
    },

    loaded: (place) => (store ? (reads.get(placeKey(place))?.state ?? "loading") : "read"),

    async submit(place, change, send, id = crypto.randomUUID()) {
      if (entries.has(id)) return KEPT;
      const entry: Entry = {
        id,
        origin: place.signIn.origin,
        userId: place.signIn.userId,
        workspaceId: place.workspaceId,
        change,
        state: "unconfirmed",
        refusal: null,
        check: false,
        why: null,
        row: null,
        tries: 0,
        busy: true,
        waiting: false,
        late: false,
      };
      entries.set(entry.id, entry);
      if (store && !change.unkept) {
        entry.waiting = true;
        emit();
        const kept = put(place, entry, change).then(() => {
          entry.waiting = false;
          emit();
        });
        let timer: ReturnType<typeof setTimeout> | undefined;
        const slow = new Promise<void>((done) => {
          timer = setTimeout(() => {
            entry.late = true;
            emit();
            done();
          }, WAIT_MS);
        });
        await Promise.race([kept, slow]);
        clearTimeout(timer);
      } else emit();
      return run(place, entry, send);
    },

    async again(place, id, send, stops) {
      const entry = free(place, id);
      if (!entry || entry.state !== "unconfirmed" || entry.check) return KEPT;
      entry.busy = true;
      entry.why = null;
      emit();
      const stop = (await stops?.()) ?? null;
      if (stop) {
        if (
          !stop.check ||
          entry.change.kind !== "create" ||
          (await lookup(place, entry)) === false
        ) {
          entry.why = stop.why;
          entry.check = stop.check;
        }
      } else if (await secure(place, entry, entry.change)) return run(place, entry, send);
      entry.busy = false;
      emit();
      return KEPT;
    },

    async replace(place, id, change, send) {
      const entry = free(place, id);
      if (!entry || entry.state === "saved") return KEPT;
      entry.busy = true;
      emit();
      if (!(await secure(place, entry, change))) {
        entry.busy = false;
        emit();
        return KEPT;
      }
      entry.change = change;
      entry.state = "unconfirmed";
      entry.refusal = null;
      entry.check = false;
      entry.why = null;
      entry.tries = 0;
      emit();
      return run(place, entry, send);
    },

    async discard(place, id) {
      const entry = free(place, id);
      if (!entry || !place.signIn.isCurrent()) return false;
      entry.busy = true;
      if (entry.state === "unconfirmed" && entry.change.kind === "create") {
        const saved = await lookup(place, entry);
        if (saved || !place.signIn.isCurrent() || entries.get(id) !== entry) {
          entry.busy = false;
          emit();
          return false;
        }
      }
      emit();
      await remove(entry);
      entry.busy = false;
      if (entry.row === null) entries.delete(id);
      else entry.why = { kind: "notDiscarded" };
      emit();
      return entry.row === null;
    },

    settle,

    async count(signIn) {
      const rows = store
        ? await store.read(
            "SELECT entry_id FROM list_changes WHERE origin = ? AND account_id = ?",
            [signIn.origin, signIn.userId],
          )
        : [];
      const ids = new Set<string>();
      for (const row of rows) if (!leaving.has(String(row.entry_id))) ids.add(String(row.entry_id));
      // A confirmed record still has a row until OK. Only this session knows it saved.
      for (const entry of entries.values()) {
        if (entry.origin !== signIn.origin || entry.userId !== signIn.userId) continue;
        if (entry.state === "saved") ids.delete(entry.id);
        else ids.add(entry.id);
      }
      return ids.size;
    },

    forget(accounts) {
      const gone = (origin: unknown, userId: unknown) =>
        !accounts || accounts.some((each) => each.origin === origin && each.userId === userId);
      for (const [id, entry] of entries) if (gone(entry.origin, entry.userId)) entries.delete(id);
      for (const key of reads.keys()) {
        const [origin, userId] = JSON.parse(key) as unknown[];
        if (gone(origin, userId)) reads.delete(key);
      }
      emit();
    },
  };
}
