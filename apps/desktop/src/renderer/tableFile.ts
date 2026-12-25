import {
  MAX_LET_GO_AT_ONCE,
  MAX_OFFLINE_WRITES_PER_TABLE,
  type OfflineCollectionWritesSaved,
  type PersistedOfflineWrite,
} from "../ipc/offlineCollectionWritesContract";
import { accountReports } from "./accountNotices";
import { bridge } from "./bridge";
import { collectionChangeShell } from "./collectionChangeShells";
import { accountIsOpen, listAccount } from "./listAccount";
import type {
  TableDelivery,
  TableRisk,
  WriteQueue,
  WriteQueueRules,
} from "./transactionalWriteQueue";

/** How long a change waits for its save before it goes without it. */
export const SAVE_WAIT_MS = 2000;

/** The queue of each table with a page open or changes to keep, for each account that has any. */
export const queues = new Set<WriteQueue>();
/**
 * The changes these windows are done with: confirmed, or let go of by the person. Nothing saves or sends one again,
 * and a read of the file from before that never brings one back.
 */
export const settledKeys = new Set<string>();
/** The ones main didn't take. They go again with the next. */
let untold: string[] = [];
/** Main hears of one at once, apart from the file and whatever else is wrong, so that no window sends it. */
export function settle(key: string): void {
  if (settledKeys.has(key)) return;
  settledKeys.add(key);
  const keys = [key, ...untold.splice(0, MAX_LET_GO_AT_ONCE - 1)];
  const tell = async () => bridge().letGoOfListChanges({ keys });
  tell().catch(() => untold.push(...keys));
}

/** One request about a change. `json`: what it saves, or null when it removes the change. */
type Request = { json: string | null; call: number; slow: boolean; ready: Promise<void> };
/** What is known of one change in the file, from when main is first asked to keep it until it answers that it forgot it. */
type Note = {
  /** What the file holds, as last answered. */
  saved?: string;
  /** What main had no room for. */
  unfit?: string;
  /** The newest request that main answered either way. */
  answered?: number;
  /** The newest request that has not ended. */
  out?: Request;
  /** What each request that has not ended saves, oldest first. Any of them may still reach the file. */
  pending: Map<number, string | null>;
  /** What the newest one that failed or took too long was to save, or null for a removal. It stays while that is tried again. */
  trouble?: string | null;
};
/** Whether the file holds this, and nothing that is still out can replace it. */
const holds = (note: Note, json: string): boolean =>
  note.saved === json && [...note.pending.values()].every((out) => out === json);
/** Whether after a restart a change goes again by itself from what the file has, instead of waiting for the person. */
const goesByItself = (saved: string): boolean => {
  const { uncertain, sentRequest } = JSON.parse(saved) as PersistedOfflineWrite;
  return !uncertain && sentRequest === undefined;
};
/** Whether something else asked for since the last answer may still replace it. Main saves in the order it was asked. */
const replaceable = (note: Note, json: string): boolean =>
  [...note.pending].some(([call, out]) => out !== json && call > (note.answered ?? 0));

const files = new Map<string, TableFile>();
/** The server address main last named, which each account has a file of its own for. */
let address: string | null = null;
let calls = 0;
const idNow = (scope: string, owner: string | null) => JSON.stringify([scope, owner, address]);

/** The file `owner`'s changes to a table are kept in now. */
export function tableFile(scope: string, owner: string | null): TableFile {
  const id = idNow(scope, owner);
  let file = files.get(id);
  if (!file) files.set(id, (file = new TableFile(id, scope, owner, address)));
  return file;
}

/**
 * What this window knows of the file where main keeps one table's unconfirmed changes, for one account at one server
 * address. The account's own queue and a signed-out copy share it. Each change has its own note, so nothing that
 * happens to one is ever taken for another's.
 */
export class TableFile {
  private notes = new Map<string, Note>();
  /** The newest rules of a list of the file, a signed-out copy's before others, so a removal is asked for with none open. */
  private rules: WriteQueueRules | null = null;
  /** A copy was open since the account signed out or its session ran out, so what it let go of shows. */
  private copied = false;
  /** Someone else signed in after its account, so main asked the person first and then deleted the account's files. */
  discarded = false;
  private readonly requests = new Set<Promise<void>>();
  private syncing = false;
  /** The words of the row in Notices, also once the person dismissed it, and what takes it back. */
  private said: string | null = null;
  private unsay: (() => void) | null = null;

  constructor(
    readonly id: string,
    readonly scope: string,
    readonly owner: string | null,
    readonly address: string | null,
  ) {}

  private get current(): boolean {
    return this.address === address && files.get(this.id) === this;
  }
  private users(): WriteQueue[] {
    return this.current
      ? [...queues].filter(({ scope, owner }) => scope === this.scope && owner === this.owner)
      : [];
  }
  private desks(): WriteQueue[] {
    return this.users().filter((queue) => !queue.copy && !queue.parked);
  }
  /** With nobody signed in, what the signed-out copy let go of still shows. */
  private get shows(): boolean {
    const { phase, account } = listAccount();
    return accountIsOpen(this.owner) || (this.copied && account === null && phase !== "closing");
  }
  /** What main still has to remove from the file. At an address no longer used, only what it was asked to there. */
  private owed(): (Note & { key: string })[] {
    return [...this.notes].flatMap(([key, note]) =>
      settledKeys.has(key) && (this.current || note.trouble === null || note.out?.json === null)
        ? { ...note, key }
        : [],
    );
  }
  get busy(): boolean {
    return [...this.notes.values()].some(({ out }) => out);
  }

  /** What is known of a change main was ever asked to keep here, or that the file held. */
  get(key: string): Note | undefined {
    return this.notes.get(key);
  }
  private note(key: string): Note {
    let note = this.notes.get(key);
    if (!note) this.notes.set(key, (note = { pending: new Map() }));
    return note;
  }

  /** One main answered for that was not there when the file was read was lost, or let go of in another window. Asking again tells which. */
  read(keys: ReadonlySet<string>): void {
    for (const [key, note] of this.notes) if (!keys.has(key)) delete note.saved;
  }
  readEntry(entry: PersistedOfflineWrite): void {
    this.note(entry.key).saved ??= JSON.stringify(entry);
  }

  /** Who may ask main now: the account's own lists, or for a removal alone also the rules one of them had. */
  private asker(): {
    save: NonNullable<WriteQueueRules["saveChanges"]>;
    desks: WriteQueue[];
  } | null {
    if (!this.shows || !this.current) return null;
    const keeping = this.desks().filter((queue) => queue.rules?.saveChanges),
      desks = keeping.filter((queue) => !queue.waitsForAccount),
      // Letting go needs no session, and main says whose it is. Until the file has, a restart brings the change back.
      save = (desks[0]?.rules ?? this.rules)?.saveChanges;
    return save ? { save, desks } : null;
  }

  /** Asks main for what the file lacks and for what it should let go of, once for everything that changes in this turn. */
  sync(): void {
    if (this.syncing) return;
    this.syncing = true;
    queueMicrotask(() => {
      this.syncing = false;
      this.syncNow();
    });
  }
  syncNow(cause?: unknown): void {
    const { account, expired } = listAccount();
    for (const queue of this.users()) {
      queue.dropSettled();
      if (queue.copy && (account === null || expired)) this.copied = true;
      // A list may close before the file has all it needs.
      if (queue.rules && (queue.copy || !this.copied)) this.rules = queue.rules;
    }
    const asker = this.asker();
    if (asker) {
      const put: PersistedOfflineWrite[] = [];
      for (const [key, entry] of asker.desks.flatMap((queue) => [...queue.toSave()])) {
        const json = JSON.stringify(entry),
          note = this.notes.get(key);
        // What an older save may still replace goes again, behind it.
        const due = note?.out
          ? note.out.json !== json
          : note?.saved !== json || replaceable(note, json);
        if (due && json !== note?.unfit) put.push(entry);
      }
      const remove = this.owed().flatMap(({ key, out }) => (out?.json === null ? [] : key));
      // Main refuses a request whole, so what it should let go of never shares one with a save.
      this.ask(asker.save, [], remove.slice(0, MAX_LET_GO_AT_ONCE));
      for (let at = 0; at < put.length; at += MAX_OFFLINE_WRITES_PER_TABLE)
        this.ask(asker.save, put.slice(at, at + MAX_OFFLINE_WRITES_PER_TABLE), []);
    }
    this.report(cause);
  }

  private ask(
    save: NonNullable<WriteQueueRules["saveChanges"]>,
    put: PersistedOfflineWrite[],
    remove: string[],
  ): void {
    if (put.length + remove.length === 0) return;
    const notes = this.notes,
      call = ++calls,
      sent = new Map<string, string | null>(remove.map((key) => [key, null]));
    for (const entry of put) sent.set(entry.key, JSON.stringify(entry));
    let ready!: () => void;
    const until = new Promise<void>((resolve) => (ready = resolve));
    /** Only what nothing newer replaced is in trouble. */
    const trouble = (error: unknown, ended: boolean) => {
      for (const [key, json] of sent) {
        const note = notes.get(key);
        if (ended) note?.pending.delete(call);
        if (note?.out?.call !== call) continue;
        note.trouble = json;
        if (ended) delete note.out;
        else note.out.slow = true;
      }
      this.report(error);
    };
    const timer = setTimeout(() => {
      trouble(new Error("Saving took too long."), false);
      ready();
      tellTableChanges();
    }, SAVE_WAIT_MS);
    const request = Promise.resolve()
      .then(() => save({ put, remove }))
      .then(
        (answer) => this.answered(notes, call, sent, answer),
        (error: unknown) => trouble(error, true),
      )
      .finally(() => {
        clearTimeout(timer);
        this.requests.delete(request);
        ready();
        for (const queue of [...queues])
          if (queue.scope === this.scope && queue.owner === this.owner) queue.fileAnswered();
        this.prune();
        tellTableChanges();
      });
    this.requests.add(request);
    for (const [key, json] of sent) {
      this.note(key).out = { json, call, slow: false, ready: until };
      this.note(key).pending.set(call, json);
    }
  }

  private answered(
    notes: Map<string, Note>,
    call: number,
    sent: ReadonlyMap<string, string | null>,
    { notKept, gone }: OfflineCollectionWritesSaved,
  ): void {
    const full = new Set(notKept.map(({ key }) => key));
    let removed = false;
    for (const [key, json] of sent) {
      const note = notes.get(key);
      // Main writes nothing more of it, whatever an older save still carries.
      if (json === null) removed = notes.delete(key) || removed;
      else if (note) {
        note.pending.delete(call);
        if (note.out?.call === call) {
          delete note.out;
          delete note.trouble;
        }
        if ((note.answered ?? 0) > call) continue;
        note.answered = call;
        if (full.has(key)) note.unfit = json;
        else {
          note.saved = json;
          delete note.unfit;
          // Unless something still out may replace it, and no newer save that goes well follows.
          if (note.trouble === json && (holds(note, json) || (note.out && !note.out.slow)))
            delete note.trouble;
          // The person was asked about this one too, so it leaves memory, whatever address the file is for now.
          const now = this.discarded && files.get(idNow(this.scope, this.owner))?.get(key);
          if (now) now.saved = json;
        }
      }
    }
    // Main answers again, so what still hangs from before goes again. What was forgotten may have made room.
    for (const note of notes.values()) {
      if (note.out?.slow && note.out.call < call) delete note.out;
      if (removed) delete note.unfit;
    }
    letGoElsewhere(gone);
    this.syncNow(notKept[0] && new Error(notKept[0].reason));
  }

  /** What a change that is about to go waits for: the save of what it is now, for a while. */
  saving(key: string): Promise<void> | undefined {
    this.syncNow();
    return this.notes.get(key)?.out?.ready;
  }
  /** Ends once every request made by now has ended. */
  async settled(except: string): Promise<void> {
    if (!this.rules || this.rules.workspaceId === except) return;
    this.syncNow();
    await Promise.all(this.requests);
  }

  /** Whether a change that should be in the file can't be put there. */
  private lacks(): boolean {
    return this.desks().some((queue) => {
      const asksFor = queue.rules && !queue.waitsForAccount ? queue.toSave() : null;
      return [...queue.wanted()].some(([key, entry]) => {
        const note = this.notes.get(key);
        if (!note || settledKeys.has(key)) return false;
        const json = JSON.stringify(entry);
        if (holds(note, json)) return false;
        if (note.trouble !== undefined || note.out) return note.trouble !== undefined;
        // It is asked for next, unless there was no room.
        if (asksFor?.has(key)) return note.unfit === json;
        // Nothing asks for it now, so what counts is what the file has.
        if (note.saved === undefined || note.unfit !== undefined) return true;
        return note.saved !== json && goesByItself(note.saved);
      });
    });
  }
  private words(): string | null {
    const list = this.rules?.tableName ?? "a Data Collection";
    if (!this.shows || !this.current) return null;
    if (this.lacks())
      return `dohc can't keep changes to ${list} on this computer right now. Keep dohc open until they're saved.`;
    return this.owed().some(({ trouble }) => trouble === null)
      ? `dohc could not remove settled changes to ${list} from this computer. Retry before closing, or they may come back and be sent.`
      : null;
  }
  /** Keeps one row in Notices to what is wrong now. `cause`: something just went wrong. */
  private report(cause?: unknown): void {
    // Once the file has a change, what went wrong is over, and whatever else was asked to save the same has nothing to do.
    for (const [key, entry] of this.desks().flatMap((queue) => [...queue.wanted()])) {
      const note = this.notes.get(key);
      if (!note || settledKeys.has(key) || !holds(note, JSON.stringify(entry))) continue;
      delete note.trouble;
      delete note.out;
    }
    const words = this.words();
    if (words === this.said) return;
    if (words === null) return this.quiet();
    const workspaceId = this.rules!.workspaceId,
      shell = collectionChangeShell(workspaceId),
      reports =
        this.users()
          .map((queue) => queue.reports())
          .find(Boolean) ??
        (shell && accountReports({ account: listAccount().account }, () => shell)),
      identity = `collection-offline-save:${this.scope}`;
    // With no shell open, the next one hears it.
    if (!reports) return;
    this.said = words;
    this.unsay = () => reports.onSettled?.(identity);
    reports.onError(words, cause ?? new Error(words), () => this.tryAgain(), identity);
    tellTableChanges();
  }
  quiet(): void {
    if (this.said === null) return;
    this.unsay?.();
    this.said = this.unsay = null;
    tellTableChanges();
  }
  /** Asks for everything again as if nothing had gone wrong. One that hangs may never answer, so what it carries goes too. */
  private tryAgain(): void {
    this.quiet();
    const asker = this.asker(),
      saves = new Map(asker?.desks.flatMap((queue) => [...queue.toSave()]));
    for (const [key, note] of asker ? this.notes : [])
      // What is said of a save that can't be asked for now still holds.
      if (saves.has(key) || settledKeys.has(key)) {
        delete note.trouble;
        delete note.unfit;
        if (note.out?.slow) delete note.out;
      }
    this.syncNow();
    tellTableChanges();
  }
  /** Main takes the workspace's requests again, and its Notices start empty. */
  resume(workspaceId: string): void {
    if (this.rules?.workspaceId === workspaceId && this.words() !== null) this.tryAgain();
  }

  delivery(workspaceId: string): TableDelivery {
    if (this.rules?.workspaceId !== workspaceId || !this.shows) return null;
    if (this.words() !== null) return "attention";
    return this.current && this.busy ? "pending" : null;
  }
  /** What quitting now would leave undone in the file. The changes themselves have rows of their own. */
  atRisk(): TableRisk[] {
    if (!this.shows) return [];
    const list = this.rules?.tableName ?? "a Data Collection",
      key = `tx:${this.id}:persist`,
      owed = this.owed(),
      rows: TableRisk[] = [];
    if (
      this.current &&
      accountIsOpen(this.owner) &&
      [...this.notes.values()].some(({ out }) => out?.json)
    )
      rows.push({
        key,
        label: `Unsaved changes in ${list}`,
        reason: "dohc is still saving these changes on this computer.",
        settling: true,
      });
    if (owed.length > 0)
      rows.push({
        key: `${key}-removal`,
        label: `Settled changes in ${list}`,
        reason: owed.some(({ trouble }) => trouble === null)
          ? "dohc could not remove these changes from this computer. Retry before closing, or they may come back and be sent."
          : "dohc has not removed these changes from this computer yet. If it closes now, they may come back and be sent.",
        settling: owed.every(({ out }) => out?.json === null),
      });
    return rows;
  }
  /** The same while the account is away, with nothing of what they were. */
  parkedWork(): { key: string; settling: boolean }[] {
    if (this.shows || listAccount().account !== null) return [];
    return this.owed().map(({ key, out }) => ({ key: `tx:${key}`, settling: out?.json === null }));
  }

  /** Takes the place of another file. What that one still has to remove is its own, unless it was this one by another name. */
  take(other: TableFile): void {
    const same = other.address === null || other.address === this.address;
    for (const key of other.notes.keys()) if (same || !settledKeys.has(key)) this.note(key);
    this.rules ??= other.rules;
  }
  /** The file is another one now, or a new one, so nothing is known of what it holds. A late answer about the old one says nothing of it. */
  renew(): void {
    this.notes = new Map(
      [...this.notes.keys()].map((key): [string, Note] => [key, { pending: new Map() }]),
    );
  }
  /** Its account's session came back or ran out, or a sign-in ended with nobody. */
  accountChanged(): void {
    const { account, expired } = listAccount();
    if (account !== null && !(expired && account === this.owner)) this.copied = false;
    this.sync();
  }
  prune(): void {
    const needed = this.current ? this.users().length + this.owed().length : this.notes.size;
    if (needed === 0) {
      this.quiet();
      // A list opened again may have a new one by now.
      if (files.get(this.id) === this) files.delete(this.id);
    }
  }
}

/** Changes another window settled or discarded. Nothing sends them again, whichever queue has them. */
export function letGoElsewhere(keys: readonly string[]): void {
  if (keys.length === 0) return;
  for (const key of keys) settledKeys.add(key);
  for (const queue of [...queues]) queue.dropSettled();
}

/** Main's files are other ones now: lists opened again, or its server's address changed. */
export function renewTableFiles(reopened: boolean): void {
  const { account, relay } = listAccount(),
    was = address;
  // Main names no address while nobody is signed in.
  address = relay ?? was;
  for (const file of [...files.values()]) {
    if (file.address !== was) continue;
    // What nobody owned is the account's now.
    const now = tableFile(file.scope, file.owner ?? account);
    if (now === file) continue;
    now.take(file);
    // Before the other one says anything, as both have one row in Notices.
    file.quiet();
    if (was !== null && file.owner !== null) continue;
    files.delete(file.id);
  }
  for (const file of [...files.values()]) {
    if (account !== null) file.discarded = file.owner !== account;
    file.accountChanged();
    // Main deleted the files of everyone else as somebody signed in.
    if (file.address === address && (account !== null || !reopened)) file.renew();
    file.prune();
  }
}
export const tableFiles = (): TableFile[] => [...files.values()];

const anyChange = new Set<() => void>();
export function subscribeToTableChanges(listener: () => void): () => void {
  anyChange.add(listener);
  return () => anyChange.delete(listener);
}
export function tellTableChanges(): void {
  for (const listener of [...anyChange]) listener();
}
export function resetTableFilesForTests(): void {
  queues.clear();
  settledKeys.clear();
  untold = [];
  files.clear();
  address = null;
}
