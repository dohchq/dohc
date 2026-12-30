import { parseAppBackendJson, type AppBackendJson } from "@dohc/security-contract/app-backend";
import type { DatasetOperation } from "@dohc/security-contract/dataset";
import type { TableCellStatus, TableCellStatuses } from "@dohc/collection-views/table";
import type { CollectionRecord, CollectionValue } from "@dohc/workspace-contracts";
import { isCollectionRulesReplaced } from "../ipc/errorWords";
import {
  MAX_OFFLINE_WRITES_PER_TABLE,
  type OfflineCollectionWritesChange,
  type OfflineCollectionWritesRead,
  type OfflineCollectionWritesSaved,
  type PersistedOfflineWrite,
} from "../ipc/offlineCollectionWritesContract";
import { accountReports, keepTyped, type ListReports } from "./accountNotices";
import {
  closeCollectionChangeShellsForTests,
  collectionChangeShell,
  collectionChangesAdmitted,
  onCollectionChangesResumed,
  type CollectionChangeReports,
} from "./collectionChangeShells";
import { accountIsOpen, holdAccountWork, listAccount } from "./listAccount";
import {
  letGoElsewhere,
  queues,
  renewTableFiles,
  resetTableFilesForTests,
  settle,
  settledKeys,
  tableFile,
  tableFiles,
  tellTableChanges,
  type TableFile,
} from "./tableFile";
import {
  cannotTake,
  emptyValue,
  fieldShape,
  isEmptyValue,
  sameValue,
  object,
  parsePage,
  type TransactionalField,
  type TransactionalRow,
} from "./transactionalCollectionModel";
import type { TransactionalInvoke } from "./TransactionalCollectionPage";
import { madeIn } from "./canvas/ownWrites";
import type { SeenWidget } from "./canvas/seen";

/** A value the person gave, with the field's definition they gave it under, so a later change to the field can tell whether it still fits. */
export type Typed = { value: AppBackendJson; under: TransactionalField };

/** The edit's own retry key and the rules it ran under, even before Undo has a request. */
export type UndoBinding = { readonly undoOf: string; readonly undoRevisionSha256: string };

/** One change the person made to a Data Collection, from when they made it until its host confirms or refuses it. */
export interface QueuedWrite extends Partial<UndoBinding> {
  /** Rises with each change this queue takes. The table knows a cell's saved edits by it. */
  readonly id: number;
  /** Rises with each change the person makes, over every start of dohc, so a restored change keeps its place. */
  order: number;
  readonly kind: "edit" | "create" | "delete";
  /** The record changed. A new record has none yet. */
  readonly record: { readonly id: string | number; readonly key: string } | null;
  /** What the person calls the record, such as `"Ada Lovelace"`. Without one, the record's id names it. */
  readonly name?: string;
  readonly operationId: string;
  /** What each field gets, by field id. A delete has none. */
  readonly values: Readonly<Record<string, Typed>>;
  /** The record's version when the person made the change. */
  readonly baseVersion: number;
  /** The stored value under each cell as its person last saw it, however many of their own changes covered it since. A change kept from before dohc started has none. */
  readonly seen?: Readonly<Record<string, AppBackendJson>>;
  /** The version the change was sent with. */
  sent?: number;
  /** The version a read gave this change, which waited for that read after a receipt that gave no version. */
  read?: number;
  readonly key: string;
  /** What a notice says once the change saved with no page open. */
  readonly label: string;
  readonly undo: boolean;
  /** An Undo pressed while this change saved: the page that runs it, and its place, after this change and before any made since. */
  undoNext?: {
    readonly from: WriteQueuePage;
    readonly order: number;
    readonly revisionSha256: string;
  };
  state: "queued" | "sending" | "unconfirmed";
  /** Made or held while its server was out of reach and never sent since, so it goes by itself once the server answers. */
  offlineQueued?: boolean;
  /** A send ended with no answer, or dohc closed before one came, so the change may have run, whatever a later try answers. */
  doubted?: boolean;
  /** Read from this computer's file after a restart, so no form holds what it gave. */
  restored?: true;
  /** The server answered that it still has the epoch the change was made under, so it may go. */
  checked?: boolean;
  /** Its account's session had run out, so main says whether another window let go of it before it is saved or sent. */
  waited?: boolean;
  /** The request as first sent. Try again sends it unchanged. */
  request?: TransactionalInvoke;
}

/** The Collection's rules as a page has them, which the queue checks and sends changes under. */
export interface WriteQueueRules {
  workspaceId: string;
  datasetId: string;
  revision: number;
  revisionSha256: string;
  tableName: string;
  fields: readonly TransactionalField[];
  /** The field a read finds one record by, when the table has one. */
  primaryKeyFieldId?: string;
  /** The operations that may run now. An offline copy has none that change records unless offline queueing is enabled. */
  operations: readonly DatasetOperation[];
  offline: boolean;
  /** True when the owner's synced Collection may hold unsent writes while offline and replay them on reconnect. */
  allowOfflineQueue?: boolean;
  /** True when the owner's copy is currently signed out (keeps already-queued writes waiting instead of dropping them). `copyOf`: whose it is. */
  signedOut?: boolean;
  copyOf?: string;
  /** True when the owner's copy failed to catch up (keeps already-queued writes waiting instead of dropping them). */
  updateFailed?: boolean;
  /** Host name shown in offline waiting copy. */
  offlineHost?: string;
  /** The Collection is on a server, so its changes belong to the account signed in there. */
  onServer?: boolean;
  /** Keeps and forgets changes in this computer's file for the Collection. */
  saveChanges?(change: OfflineCollectionWritesChange): Promise<OfflineCollectionWritesSaved>;
  /** Asks the server, now, whether it still has the epoch each change was made under. */
  checkChanges?(keys: string[]): Promise<Omit<OfflineCollectionWritesRead, "writes">>;
  invoke(request: TransactionalInvoke, signal: AbortSignal): Promise<{ result: AppBackendJson }>;
}

/**
 * What one page gives the queue, read again at each step: the rules as the
 * page has them, where it reports a failure while it is open, and how it
 * shows what became of a change.
 */
export interface WriteQueueHost
  extends WriteQueueRules, Pick<CollectionChangeReports, "onError" | "onSettled"> {
  /** The canvas widget the page is in. */
  widget?: SeenWidget | null;
  confirmed(write: QueuedWrite, receipt: AppBackendJson): void;
  /**
   * A change that will not be sent again. True when the page's form shows
   * what it held and why, so nothing else does. `refused`: the Collection
   * answered no, so a page may open a new record's form again for it.
   * `listed`: the queue lists it, so no form may take it.
   */
  dropped(write: QueuedWrite, reason: string, refused: boolean, listed: boolean): boolean;
  /**
   * The answer to a change this page made was no, for a reason of the change's own. Never for one
   * that found no connection or may have saved. `fields` leaves out what the person has replaced since.
   */
  denied?(write: QueuedWrite, fields: readonly string[]): void;
  unconfirmed(write: QueuedWrite): void;
  /** The records the page shows are older than a change, so it reads them again. */
  read(): void;
  /** The host answered under other rules than the page's, so the page describes the Collection again. */
  describe(): void;
}

/** A change that needs the person, for the page to list when no cell shows it. */
export type WriteAttention =
  | { kind: "unconfirmed"; write: QueuedWrite }
  | { kind: "waiting"; write: QueuedWrite; reason: string; discardable?: true }
  | {
      kind: "held";
      recordKey: string;
      recordId: string | number;
      name: string;
      fieldId: string;
      fieldName: string;
      value: AppBackendJson;
      reason: string;
      uncertain?: true;
    }
  | {
      kind: "record";
      id: number;
      values: Readonly<Record<string, Typed>>;
      reason: string;
      uncertain?: true;
    }
  | { kind: "deletion"; id: number; recordId: string | number; name: string; reason: string };

/** One open page's view of its table's queue. */
export interface WriteQueuePage {
  /** The table's view of each cell's change. One object for the page's life. */
  readonly statuses: TableCellStatuses;
  /** The highest change to this cell that its record's value already shows. */
  acknowledged(record: CollectionRecord, field: string): number;
  /**
   * Gives the page's rules and handlers. The page gives them before it opens,
   * and again at each commit. The queue takes its own rules from the newest
   * revision a page has given, so a page on an older one never replaces them.
   */
  sync(host: WriteQueueHost): void;
  /** The page opened. Returns what closes it. */
  open(): () => void;
  /** Call when a read of records starts, and pass what it returns to `readShown`, or -1 if an offline copy answered, which shows no change. */
  readStarted(): number;
  /**
   * What the Collection confirmed for a record and a read that started at `token` would show: its changed
   * values, and the version they leave a copy of the record that showed version `shown`. The version moves
   * on only by the receipts of changes sent with the version the copy showed, one after another: a copy that
   * never showed what someone else did to the record keeps its own version, and its next change is refused.
   * A page takes them for a record it shows that the read left out, before `readShown` ends their time on the cells.
   */
  confirmed(
    token: number,
    recordKey: string,
    shown: number,
  ): { values: Record<string, AppBackendJson>; version: number };
  readShown(token: number, rows: readonly TransactionalRow[]): void;
  /**
   * A cell of a record this page shows, for a change to it. `unseen`: its
   * stored value is one the person has not seen, as when it arrived behind
   * an open editor or behind their own unsaved value. `openedOn` is the
   * stored value they last saw, where an editor knows it. `seen` and
   * `version` go with the change.
   */
  cell(
    row: TransactionalRow,
    fieldId: string,
    openedOn?: AppBackendJson,
  ): { stored: AppBackendJson; unseen: boolean; seen?: AppBackendJson; version: number };
}

export const NOT_CONFIRMED = "dohc could not confirm this change.";
const REFUSED = "The Collection refused this change.";
const NOT_SAVED = "dohc has not saved this change yet.";
let queuesMade = 0;
// Over every queue, so two of one account can become one.
let nextId = 1;
/** The canvas widget each change was made in, whichever queue has the change now. */
const widgets = new WeakMap<QueuedWrite, SeenWidget>();
const isOnServer = (host: WriteQueueRules): boolean =>
  host.onServer === true || host.allowOfflineQueue === true;
const WAITING_BEHIND = "Waiting for an earlier change to this record";
const WAITING_OFFLINE = "Waiting to sync when back online";
const waitingOffline = (host?: string) =>
  host ? `Waiting to sync when ${host} is reachable` : WAITING_OFFLINE;
const WAITING_SIGN_IN = "Waiting for you to sign in to sync";
const WAITING_EXPIRED = "Sign in again to save this";
const WAITING_UPDATE = "Waiting for dohc to update this Collection's copy";
const HOST_EPOCH_RESET =
  "This Collection's server may have been reset since you made this change. Check the records before saving again.";
/** What an offline copy says of a change it did not send. dohc keeps no change to send later. */
const OFFLINE =
  "dohc did not save this change. This Collection is read-only until it is back online.";
const WAITING_READ = "Waiting for dohc to read this record again";
const needsPerson = (waits?: string): boolean =>
  waits === WAITING_BEHIND || waits === WAITING_READ || waits === WAITING_EXPIRED;
const WAITING_MOVED = "Waiting for dohc to read this Collection from your server";
export const RULES_DISALLOW =
  "The Collection's rules no longer allow this change, so dohc did not save it.";
const FIELD_CHANGED =
  "This field changed, so dohc did not save this value. Enter a value the field takes.";
const FIELD_REMOVED = "This field was removed, so dohc did not save this value.";
const RULES_CHANGED =
  "The Collection's rules changed before dohc confirmed this change. Check the record, then make the change again.";
const UNBOUND_UNDO = "dohc cannot match this Undo to the original edit.";
const UNDO_RULES_CHANGED = "The Collection's rules changed.";
const UNDO_REFUSED = "The Collection refused Undo. Check the current record.";
const STALE_UNDO =
  "dohc could not undo the edit. The record changed or its history could not be verified.";
const UNDO_UNCONFIRMED =
  "dohc could not confirm Undo. It may already have run. Check the current record.";
const RECORD_GONE = "This record is no longer in the Collection, so dohc did not save this change.";
// Another change to the record came first. The first is beside what the person gave, the second after "dohc did not delete…".
export const RECORD_CHANGED = "This record changed first, so dohc did not save this value.";
const CHANGED_BEFORE_DELETE = "This record changed first.";
const DISCARDED =
  "dohc could not confirm this change, and you discarded it. Check the record before you make the change again.";

const refusalCode = (cause: object): unknown =>
  "refusal" in cause &&
  typeof cause.refusal === "object" &&
  cause.refusal !== null &&
  "code" in cause.refusal
    ? cause.refusal.code
    : undefined;

/** The record a change is to, in the words of the change's sentence. */
export const recordOf = (write: QueuedWrite) => write.name ?? `record ${String(write.record?.id)}`;

/** What a table's row in Notices says of the changes that need the person: how many dohc could not confirm, did not save and did not delete, and how many wait. */
function reminderWords(tableName: string, items: readonly WriteAttention[]): string {
  const of = (kind: WriteAttention["kind"]) => items.filter((item) => item.kind === kind).length;
  // A value or new record kept from a change that may have saved is not said to be unsaved.
  const kept = items.filter((item) => item.kind === "held" || item.kind === "record"),
    unsure = kept.filter((item) => item.uncertain).length;
  const unconfirmed = of("unconfirmed") + unsure,
    waiting = of("waiting"),
    unsaved = kept.length - unsure;
  const deleted = items.flatMap((item) => (item.kind === "deletion" ? [item.name] : []));
  const changes = (count: number) => (count === 1 ? "a change" : `${count} changes`);
  const did: string[] = [];
  if (unconfirmed > 0) did.push(`could not confirm ${changes(unconfirmed)} to ${tableName}`);
  if (unsaved > 0)
    did.push(
      did.length > 0
        ? `did not save ${unsaved} more`
        : `did not save ${changes(unsaved)} to ${tableName}`,
    );
  if (deleted.length > 0) {
    const others = deleted.length - 1;
    did.push(
      `did not delete ${deleted[0]}${others === 0 ? "" : ` and ${others} other ${others === 1 ? "record" : "records"}`}${did.length > 0 ? "" : ` from ${tableName}`}`,
    );
  }
  const sentences =
    did.length === 0
      ? []
      : [
          `dohc ${did.length < 3 ? did.join(", and ") : `${did.slice(0, -1).join(", ")}, and ${did.at(-1)}`}.`,
        ];
  // A change that waits was not refused and did not fail, so the row says that it waits.
  if (waiting > 0)
    sentences.push(
      did.length > 0
        ? `${waiting === 1 ? "Another change is" : `${waiting} other changes are`} waiting.`
        : `${waiting === 1 ? "A change" : `${waiting} changes`} to ${tableName} ${waiting === 1 ? "is" : "are"} waiting.`,
    );
  return `${sentences.join(" ")} Open it to check its records.`;
}

/** `uncertain`: the change was sent and the host did not answer that it ran nothing, so it may have saved. */
type Held = {
  id: number;
  order: number;
  /** The change the value is from, when this computer's file may keep it. */
  key?: string;
  recordId: string | number;
  name: string;
  fieldName: string;
  value: AppBackendJson;
  reason: string;
  uncertain?: true;
  /** The Collection refused the change, so its cell shows the stored value. */
  refused?: true;
  /** The page that gave it as every list closed for another account. */
  closing?: WriteQueuePage;
  /** Only another change to the record stood in the way, so the value can go again. */
  conflict?: true;
  /** The row in Notices that says so. */
  notice?: string;
  /** The stored value under the cell as the person last saw it, and the version the value was given at. For a conflict, the first that can hold theirs. */
  seen?: AppBackendJson;
  base?: number;
};
type Deletion = {
  id: number;
  key: string;
  recordKey: string;
  recordId: string | number;
  name: string;
  reason: string;
};
/** A confirmed value. `refusal`: a later change's refusal, made to show this value as the stored one. */
type Settled = {
  id: number;
  seq: number;
  /** The version the change left, when its receipt gave one. */
  version: number | null;
  status: TableCellStatus;
  refusal?: { of: TableCellStatus; status: TableCellStatus };
};
/** One of the queue's own confirmed changes to a record: the version it was sent with, the version its receipt gave, and when the person made it. */
type Step = { sent: number; version: number; seq: number; order: number };
type Steps = ReadonlyMap<number, Pick<Step, "version" | "order">>;
/**
 * What the queue knows of a record's version: the latest one, and each step its own confirmed changes took to
 * it, from the version a change was sent with to the version that change left.
 */
type Known = { version: number; seq: number; steps: Steps };
/**
 * The version `steps` lead to from `version`: the record as the queue's own changes left it, and no further.
 * For a change made at `order`, only by changes made before it. One read late from this computer's file can
 * be older than a change that went, and must not save over it.
 */
function after(steps: Steps | undefined, version: number, order = Infinity): number {
  for (
    let next = steps?.get(version);
    next && next.version > version && next.order < order;
    next = steps!.get(version)
  )
    version = next.version;
  return version;
}

/** An Undo is valid only for the version in the receipt, even after another edit here. */
function expectedVersionOf(write: QueuedWrite, steps: Steps | undefined): number {
  if (write.undo) return write.baseVersion;
  return after(steps, write.read ?? write.baseVersion, write.order);
}

/** Old files can hold a reversal with no link to the edit, even a request that may have run. */
function undoProblem(write: QueuedWrite, rules: WriteQueueRules): string | null {
  if (!write.undo) return null;
  const { undoOf, undoRevisionSha256, request } = write;
  if (
    !undoOf ||
    undoOf === write.key ||
    !undoRevisionSha256 ||
    write.kind !== "edit" ||
    !write.record ||
    (request && (request.undoOf !== undoOf || request.revisionSha256 !== undoRevisionSha256))
  )
    return UNBOUND_UNDO;
  return undoRevisionSha256 === rules.revisionSha256 ? null : UNDO_RULES_CHANGED;
}

function undoFailure(reason: string, uncertain: boolean): string {
  if (reason === RULES_CHANGED) reason = UNDO_RULES_CHANGED;
  if (uncertain) {
    // A refusal on retry may only describe that try. Don't claim an earlier attempt failed.
    return reason === UNBOUND_UNDO || reason === UNDO_RULES_CHANGED || reason === HOST_EPOCH_RESET
      ? `${reason} ${UNDO_UNCONFIRMED}`
      : UNDO_UNCONFIRMED;
  }
  if (reason === STALE_UNDO || reason === UNDO_REFUSED) return reason;
  return `Undo did not run. ${reason}`;
}

type Shown = { signature: string; status: TableCellStatus };
/** The one request in flight: a change, or a read of one record for its version. */
type Flight = {
  abort: AbortController;
  revisionSha256: string;
  write?: QueuedWrite;
  /** The request left for the host. Until then the change waits for its save, and nothing ran. */
  handed: boolean;
  /** Which session of the account it was handed over in. */
  session?: number;
};
/** A record whose version no receipt reported. `lookup`: a page's read left it out, so the queue reads it by its key. `stuck`: that read can't run, or failed. */
type Unknown = { seq: number; lookup: boolean; stuck: boolean };
type Page = {
  /** The page's view, by which a change knows the page that made it. */
  view: WriteQueuePage | null;
  host: WriteQueueHost | null;
  /** Confirmed values this page's records do not show yet. */
  settled: CellMap<Settled>;
  /** The steps of the changes that confirmed them, by record. Each stays until a read shows the record past it, whatever later change replaced its value. */
  steps: Map<string, Step[]>;
  /** The last outcome this page's records show. */
  seen: number;
  /** The last outcome this page has not read past, or null. */
  unread: number | null;
  readAsked: boolean;
};
type CellMap<Value> = Map<string, Map<string, Value>>;

function put<Value>(cells: CellMap<Value>, record: string, field: string, value: Value): void {
  let fields = cells.get(record);
  if (!fields) cells.set(record, (fields = new Map()));
  fields.set(field, value);
}
function take<Value>(cells: CellMap<Value>, record: string, field: string): void {
  const fields = cells.get(record);
  if (fields?.delete(field) && fields.size === 0) cells.delete(record);
}

/** The record's version a receipt reports, or null when it reports none this record can use. */
function receiptVersion(write: QueuedWrite, raw: AppBackendJson): number | null {
  if (!write.record || write.kind !== "edit") return null;
  try {
    const result = object(parseAppBackendJson(raw));
    return typeof result.version === "number" &&
      Number.isSafeInteger(result.version) &&
      result.version >= 1 &&
      JSON.stringify(result.id) === write.record.key
      ? result.version
      : null;
  } catch {
    return null;
  }
}

/**
 * The changes made to one table that its host has not confirmed. Every page
 * that shows the table shares the one queue, and it sends without them.
 *
 * One request is in flight at a time, in the order the changes were made, so
 * a record's changes reach the host in order. A change dohc could not confirm
 * keeps its request and holds only its own record's later changes. Each
 * change after a confirmed one uses the version that receipt reports, or the
 * version a read returns when the receipt reports none.
 *
 * With no page open, an outcome goes to the toast and Notices of the
 * workspace's open shell. The queue sends only while main takes its
 * workspace's requests: from when main admits the session of that shell
 * until the shell closes. Until then its changes wait unsent, and none
 * fails.
 */
export class WriteQueue {
  private readonly writes: QueuedWrite[] = [];
  private flight: Flight | null = null;
  /** The rules changes are checked against and sent under: those of the newest revision a page has given. They stay once every page has closed. */
  rules: (WriteQueueRules & Partial<Pick<WriteQueueHost, "onSettled">>) | null = null;
  /** The page that gave them, which may always give them again. */
  private rulesFrom: Page | null = null;
  /** The page that made each change, which hears first what became of it. */
  private readonly madeBy = new WeakMap<QueuedWrite, WriteQueuePage>();
  /** The table's row in Notices for the changes that need the person, as its words and whether it offers Try again. Null while Notices holds none. */
  private reminded: string | null = null;
  /** The shell whose Notices hold that row and the rows below. A shell that opens later starts with none. */
  private filedIn: CollectionChangeReports | undefined;
  private filed: ListReports | undefined;
  /** The changes dohc could not confirm that have a row of their own there, which the table's row leaves out. */
  private ownRows = new WeakSet<QueuedWrite>();
  /** The records with a row there for a read that failed or can't run, by key. */
  private readonly unreadRows = new Set<string>();
  private readonly pages = new Set<Page>();
  private readonly made = ++queuesMade;
  /** Rises with each outcome. A read that starts at or after an outcome's number shows it. */
  private seq = 0;
  /** The newest version the queue knows of a record, from a receipt or a read, for the record's next change. */
  private readonly versions = new Map<string, Known>();
  /** Records changed with no version reported, whose next change waits for a read. */
  private readonly unknown = new Map<string, Unknown>();
  /** Values dohc did not save, kept for the person until they dismiss them. */
  private readonly held: CellMap<Held> = new Map();
  /** What each cell was last saved as from here, until a read shows someone else's value there. */
  private readonly saved: CellMap<{ value: AppBackendJson; version: number | null; seq: number }> =
    new Map();
  /** New records dohc did not save, kept the same way. */
  private readonly records: Array<{
    id: number;
    key: string;
    values: Readonly<Record<string, Typed>>;
    reason: string;
    uncertain?: true;
  }> = [];
  /** Deletions that did not happen, kept the same way. A deletion has no value to keep, so this is its only trace. */
  private deletions: Deletion[] = [];
  private shown: CellMap<Shown> = new Map();
  /** Why each change that waits does, by its id. */
  private waits = new Map<number, string>();
  private readonly listeners = new Set<() => void>();
  private readonly retiredListeners = new Set<(id: number) => void>();
  private changes = 0;
  private offlineHeld = false;
  /** The Collection moved to a server since its page read it, so its changes wait for the page to read it there. */
  private moved = false;
  /** A page read the Collection on its server. A page that still shows it as only on this computer is behind. */
  private server = false;
  /** Main had no session of the account for a change, so nothing goes until the window hears more of it. */
  private turnedAway = false;
  /** Rises each time main says the account has a session. */
  private sessions = 0;
  private checking: object | null = null;
  private lastOrder = 0;
  /** Handed-back changes this computer keeps until the person lets go of what they gave. */
  private readonly kept = new Map<string, PersistedOfflineWrite>();
  /** The changes in this computer's file are here too. */
  private fileRead = false;

  /**
   * `account`: whose changes these are. Nobody's become the next account's to sign in, and that is all that ever
   * changes it. `copy`: a view of the file while its account is signed out, which only lets go of changes.
   */
  constructor(
    readonly scope: string,
    public account: string | null = listAccount().account,
    readonly copy = false,
  ) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  /** Rises whenever anything the queue shows changes. */
  readonly version = (): number => this.changes;
  /** Tells the table which changes will never save or are undone, so it forgets what it carried for them. */
  readonly subscribeToDiscarded = (listener: (id: number) => void): (() => void) => {
    this.retiredListeners.add(listener);
    return () => {
      this.retiredListeners.delete(listener);
    };
  };

  get size(): number {
    return this.writes.length;
  }

  // A persisted offline change is safe to close, but still awaits delivery.
  delivery(workspaceId: string): TableDelivery {
    if (this.rules?.workspaceId !== workspaceId) return null;
    if (
      this.held.size ||
      this.records.length ||
      this.deletions.length ||
      this.writes.some((write) => write.state === "unconfirmed")
    )
      return "attention";
    if (this.waits.size || this.offlineQueuedCount()) return "waiting";
    return this.writes.length ? "pending" : null;
  }

  showChanges(workspaceId: string): void {
    if (this.rules?.workspaceId === workspaceId) this.remind(true);
  }
  /** The id the next change gets. */
  get nextWrite(): number {
    return nextId;
  }
  find(id: number): QueuedWrite | undefined {
    return this.writes.find((write) => write.id === id);
  }

  /** A page's view of the queue. It shows nothing of its own until the page opens it. */
  page(): WriteQueuePage {
    const page: Page = {
      view: null,
      host: null,
      settled: new Map(),
      steps: new Map(),
      seen: 0,
      unread: null,
      readAsked: false,
    };
    return (page.view = {
      statuses: {
        subscribe: this.subscribe,
        get: (recordId, field) => {
          const shown = this.shown.get(recordId)?.get(field)?.status,
            settled = page.settled.get(recordId)?.get(field);
          if (!settled) return shown;
          // A refused later change leaves the saved value, which a read of an offline copy may not show yet.
          if (shown?.state === "refused" && shown.stored) {
            if (settled.refusal?.of !== shown)
              settled.refusal = {
                of: shown,
                status: { ...shown, stored: { value: settled.status.value } },
              };
            return settled.refusal.status;
          }
          return shown ?? settled.status;
        },
      },
      acknowledged: (record, field) => {
        let lowest = nextId;
        for (const write of this.writes)
          if (write.record?.key === record.id && Object.hasOwn(write.values, field))
            lowest = Math.min(lowest, write.id);
        const settled = page.settled.get(record.id)?.get(field);
        if (settled) lowest = Math.min(lowest, settled.id);
        return lowest - 1;
      },
      sync: (host) => {
        const was = this.rules,
          onServer = isOnServer(host),
          found = onServer && !this.server;
        page.host = host;
        if (found) this.server = true;
        // Another page's rules replace the queue's only when they are newer, or as new once the page that gave the queue's has closed.
        // Of two as new, the ones read on the Collection's server are the later.
        const givenByOpenPage = this.rulesFrom !== null && this.pages.has(this.rulesFrom),
          behind = this.server && !onServer;
        if (
          was &&
          (host.revision < was.revision ||
            (host.revision === was.revision &&
              (behind || (this.rulesFrom !== page && givenByOpenPage && !found))))
        )
          return;
        this.rules = host;
        this.rulesFrom = page;
        if (host.offline) this.uncheck();
        if (was && was.offline && !host.offline) this.offlineHeld = false;
        const arrived = this.moved && host.onServer === true;
        if (arrived) this.moved = false;
        if (
          was &&
          (arrived ||
            found ||
            !was.saveChanges !== !host.saveChanges ||
            was.offline !== host.offline ||
            was.allowOfflineQueue !== host.allowOfflineQueue ||
            was.signedOut !== host.signedOut ||
            was.updateFailed !== host.updateFailed ||
            was.offlineHost !== host.offlineHost)
        ) {
          this.changed();
          this.pump();
        }
      },
      open: () => {
        this.pages.add(page);
        this.turnedAway = false;
        // A page that opens reads its records afresh.
        page.seen = this.seq;
        this.retain();
        for (const pending of this.unknown.values()) pending.stuck = false;
        // The rules may have changed since a page last gave them.
        this.rulesChanged();
        return () => {
          this.pages.delete(page);
          // An Undo pressed here goes with the page that would run it.
          for (const write of this.writes)
            if (write.undoNext?.from === page.view) write.undoNext = undefined;
          page.settled.clear();
          page.steps.clear();
          page.unread = null;
          page.readAsked = false;
          // No page is left to show that a record's changes wait for a read, so the queue tries that read again, and Notices says so if it can't.
          if (this.pages.size === 0)
            for (const pending of this.unknown.values()) pending.stuck = false;
          this.changed();
          // What waited for this page's read goes on without it.
          this.pump();
          if (this.copy) this.park();
        };
      },
      cell: (row, fieldId, openedOn) => {
        const key = JSON.stringify(row.id),
          own = this.own(key, fieldId),
          settled = page.settled.get(key)?.get(fieldId),
          // A record read before our own saved change shows what that change replaced.
          behind = settled && !(settled.version !== null && row.version > settled.version),
          stored = behind
            ? (settled.status.value as AppBackendJson)
            : (row.values[fieldId] ?? null);
        // Without the value they saw, the version it was at has the host decide.
        if (own && own.seen === undefined)
          return { stored, unseen: false, version: own.base ?? row.version };
        const seen = openedOn !== undefined ? openedOn : own ? own.seen! : stored;
        return this.knows(key, fieldId, stored, seen)
          ? { stored, unseen: false, seen: stored, version: row.version }
          : { stored, unseen: true, seen, version: row.version };
      },
      readStarted: () => this.seq,
      confirmed: (token, recordKey, shown) => {
        const values: Record<string, AppBackendJson> = {};
        for (const [fieldId, settled] of page.settled.get(recordKey) ?? [])
          if (settled.seq <= token) values[fieldId] = settled.status.value as AppBackendJson;
        const steps = new Map(
          (page.steps.get(recordKey) ?? [])
            .filter((step) => step.seq <= token)
            .map((step) => [step.sent, step]),
        );
        return { values, version: after(steps, shown) };
      },
      readShown: (token, rows) => {
        // Asked again at once, an offline copy would give the same records. The page reads again once it is online.
        if (token >= 0) page.readAsked = false;
        page.seen = Math.max(page.seen, token);
        for (const [recordKey, fields] of page.settled) {
          for (const [fieldId, settled] of fields) if (settled.seq <= token) fields.delete(fieldId);
          if (fields.size === 0) page.settled.delete(recordKey);
        }
        for (const [recordKey, steps] of page.steps) {
          const later = steps.filter((step) => step.seq > token);
          if (later.length === 0) page.steps.delete(recordKey);
          else page.steps.set(recordKey, later);
        }
        for (const [recordKey, pending] of this.unknown) {
          if (pending.seq > token) continue;
          const row = rows.find((candidate) => JSON.stringify(candidate.id) === recordKey);
          // The read shows the record after the change that reported no version. A read that leaves the record out says nothing of it.
          if (row) {
            this.unknown.delete(recordKey);
            this.versions.set(recordKey, this.read(row, pending.seq));
          } else {
            pending.lookup = true;
            pending.stuck = false;
          }
        }
        // Someone else saved the very value a refused change held, so nothing of it is unsaved.
        // A saved page from before the conflict says nothing.
        for (const row of rows) {
          const key = JSON.stringify(row.id);
          const shows = (fieldId: string, value: AppBackendJson) =>
            Object.hasOwn(row.values, fieldId) && sameValue(value, row.values[fieldId]!);
          for (const [fieldId, held] of this.held.get(key) ?? [])
            if (
              held.conflict &&
              shows(fieldId, held.value) &&
              !(held.base !== undefined && row.version < held.base)
            )
              this.release(key, fieldId);
          // Someone else changed what we saved, which is ours no more. A copy read from before it says nothing.
          for (const [fieldId, saved] of this.saved.get(key) ?? [])
            if (
              saved.seq <= token &&
              Object.hasOwn(row.values, fieldId) &&
              !shows(fieldId, saved.value) &&
              !(saved.version !== null && row.version < saved.version)
            )
              take(this.saved, key, fieldId);
        }
        if (page.unread !== null && page.unread <= token) page.unread = null;
        if (this.offlineHeld && !this.rules?.offline) this.offlineHeld = false;
        this.changed();
        this.pump();
      },
    });
  }

  /** Adds a change after every change made before it. `from`: the page that made it. `order`: the place an Undo pressed earlier kept. */
  enqueue(
    change: {
      kind: QueuedWrite["kind"];
      record: Pick<TransactionalRow, "id" | "version"> | null;
      name?: string;
      operationId: string;
      values?: Record<string, Typed>;
      label: string;
      order?: number;
      seen?: Record<string, AppBackendJson>;
    } & ({ undo?: false } | ({ undo: true; kind: "edit" } & UndoBinding)),
    from?: WriteQueuePage,
  ): number {
    const record = change.record
      ? { id: change.record.id, key: JSON.stringify(change.record.id) }
      : null;
    const queuedOffline = this.isHeldOffline();
    const write: QueuedWrite = {
      id: nextId++,
      order: change.order ?? this.nextOrder(),
      kind: change.kind,
      record,
      name: change.name,
      operationId: change.operationId,
      values: change.values ?? {},
      baseVersion: change.record?.version ?? 0,
      ...(change.seen ? { seen: change.seen } : {}),
      key: crypto.randomUUID(),
      label: change.label,
      undo: change.undo ?? false,
      ...(change.undo && { undoOf: change.undoOf, undoRevisionSha256: change.undoRevisionSha256 }),
      state: "queued",
      ...(queuedOffline ? { offlineQueued: true } : {}),
    };
    if (this.expired) write.waited = true;
    if (from) this.madeBy.set(write, from);
    const widget = [...this.pages].find((page) => page.view === from)?.host?.widget;
    if (widget) widgets.set(write, widget);
    // Another page may already have newer rules, even while the queue is offline.
    const problem = this.rules && undoProblem(write, this.rules);
    if (problem) {
      this.drop(write, problem);
      this.changed();
      this.pump();
      return write.id;
    }
    const waiting = queuedOffline ? this.wanted().size : 0;
    if (waiting >= MAX_OFFLINE_WRITES_PER_TABLE) {
      const reason = `Offline queue limit exceeded: maximum ${MAX_OFFLINE_WRITES_PER_TABLE} queued changes per table (got ${waiting + 1}).`;
      this.drop(write, reason, { refused: true, denied: true });
      if (!write.undo) this.reports()?.onError(reason, new Error(reason), null);
      this.retain();
      this.changed();
      return write.id;
    }
    // A new change to a cell replaces the value dohc did not save there, unless that one was typed since.
    if (record && !write.undo)
      for (const fieldId of Object.keys(write.values))
        if ((this.held.get(record.key)?.get(fieldId)?.order ?? 0) < write.order)
          this.release(record.key, fieldId);
    // A new deletion of a record replaces the one that did not happen.
    if (record && write.kind === "delete")
      this.deletions = this.deletions.filter((kept) => kept.recordKey !== record.key);
    const later = this.writes.findIndex((each) => each.order > write.order);
    this.writes.splice(later < 0 ? this.writes.length : later, 0, write);
    this.retain();
    this.changed();
    this.pump();
    return write.id;
  }
  /**
   * An Undo pressed while the newest change still saves. `from` reverses that change once it is confirmed, and no
   * other. False when it is no edit that can be reversed, a value dohc did not save is newer, or anything here waits
   * for more than its answer. Pressed again, the last press counts.
   */
  undoOnceSaved(from: WriteQueuePage): boolean {
    const last = this.writes.at(-1);
    if (
      last?.kind !== "edit" ||
      last.undo ||
      !this.rules?.operations.some(
        (operation) => operation.operationId === last.operationId && operation.reversible,
      ) ||
      this.stopped ||
      this.waits.size > 0 ||
      [...this.held.values()].some((cells) =>
        [...cells.values()].some((held) => held.order > last.order),
      ) ||
      this.writes.some(
        (write) =>
          write.state === "unconfirmed" || write.offlineQueued || write.doubted || write.waited,
      )
    )
      return false;
    last.undoNext = { from, order: this.nextOrder(), revisionSha256: this.rules.revisionSha256 };
    this.changed();
    return true;
  }
  /** Whether an Undo pressed while a cell's newest change saves will take its value back. */
  undoes(recordKey: string, fieldId: string): boolean {
    const newest = this.writes.findLast(
      (write) => write.record?.key === recordKey && Object.hasOwn(write.values, fieldId),
    );
    return newest?.undoNext !== undefined;
  }
  /** Nothing is sent now: the server is out of reach, or the account is away. */
  private get stopped(): boolean {
    return this.rules?.offline === true || this.offlineHeld || this.waitsForAccount;
  }
  /** A change that saves nothing, such as a value the cell already has. */
  skip(): number {
    return nextId++;
  }
  /**
   * Keeps a value dohc will not send, with why, on its cell. `conflict`:
   * someone else's value came first, so the cell shows theirs, with this one
   * beside it to use again. `seen` and `base`: what the person last saw there.
   */
  hold(
    row: Pick<TransactionalRow, "id">,
    field: TransactionalField,
    value: AppBackendJson,
    reason: string,
    {
      name = `record ${String(row.id)}`,
      conflict = false,
      seen,
      base,
      from,
    }: {
      name?: string;
      conflict?: boolean;
      seen?: AppBackendJson;
      base?: number;
      from?: WriteQueuePage;
    } = {},
  ): number {
    const id = nextId++,
      key = JSON.stringify(row.id),
      closing = listAccount().phase === "closing" ? from : undefined,
      before = this.held.get(key)?.get(field.fieldId);
    // Two places closed on one cell. The later text stays on it.
    if (closing && before?.closing && before.closing !== closing) this.keepReplaced(before);
    this.release(key, field.fieldId);
    put(this.held, key, field.fieldId, {
      id,
      closing,
      order: this.nextOrder(),
      recordId: row.id,
      name,
      fieldName: field.name,
      value,
      reason,
      ...(conflict ? { refused: true as const, conflict: true as const } : {}),
      ...(seen !== undefined ? { seen } : {}),
      ...(base !== undefined ? { base } : {}),
    });
    this.retire(id);
    this.retain();
    this.changed();
    return id;
  }
  /** Lets go of the value kept on a cell, and of its row in Notices. */
  private release(recordKey: string, fieldId: string): void {
    const notice = this.held.get(recordKey)?.get(fieldId)?.notice;
    take(this.held, recordKey, fieldId);
    if (notice !== undefined) this.reports()?.onSettled?.(notice);
  }
  dismiss(recordKey: string, fieldId: string): void {
    this.release(recordKey, fieldId);
    this.changed();
  }
  /** Lets go of a new record dohc did not save. */
  dismissRecord(id: number): void {
    const at = this.records.findIndex((entry) => entry.id === id);
    if (at >= 0) this.records.splice(at, 1);
    this.changed();
  }
  /** Lets go of a deletion that did not happen. */
  dismissDeletion(id: number): void {
    this.deletions = this.deletions.filter((kept) => kept.id !== id);
    this.changed();
  }
  /** Sends a change dohc could not confirm again, with the same request, while it still waits. An offline copy sends nothing, so the change keeps its Try again. */
  retry(id: number): void {
    const write = this.find(id);
    if (!write || write.state !== "unconfirmed" || this.rules?.offline) return;
    write.state = "queued";
    write.checked = false;
    // An earlier answer found the server out of reach. The person asks for a new one.
    this.offlineHeld = false;
    this.changed();
    this.pump();
  }
  /**
   * Gives up a change dohc could not confirm. Its request is never sent
   * again. The change may have landed, so its record's next change waits for
   * a read, and what the person gave stays for them to check.
   */
  discard(id: number): void {
    const write = this.find(id);
    if (!write || write.state !== "unconfirmed") return;
    // A signed-out copy reads no record again, and holds nothing of the account's for whoever signs in next.
    if (this.copy) this.remove(write);
    else {
      this.outcome();
      this.forget(write);
      this.drop(write, DISCARDED);
    }
    this.changed();
    this.pump();
  }
  /** Gives up an unsent change queued while offline, before it ever reaches the host. */
  discardQueued(id: number): void {
    const write = this.find(id);
    if (!write || write.state !== "queued" || write.request) return;
    this.remove(write);
    this.changed();
  }
  /** Takes a change out with no word to the person: they let go of it, or another window did. A panel that waits for it closes. */
  private remove(write: QueuedWrite): void {
    const at = this.writes.indexOf(write);
    if (at >= 0) this.writes.splice(at, 1);
    settle(write.key);
    this.retire(write.id);
    this.reports()?.onSettled?.(this.identity(write));
    for (const page of this.pages) page.host?.unconfirmed(write);
  }
  private nextOrder(): number {
    return (this.lastOrder = Math.max(Date.now() * 1000, this.lastOrder + 1));
  }
  /** The server went out of reach, so what it answered before, or answers late, says nothing of it when it is back. */
  private uncheck(): void {
    this.checking = null;
    for (const write of this.writes) write.checked = false;
  }
  /** A value on a cell that a newer one took the place of, where the person can still copy it. */
  private keepReplaced({ fieldName, name, value, notice }: Held): void {
    if (notice !== undefined) this.reports()?.onSettled?.(notice);
    if (!this.rules) return;
    const { workspaceId, tableName } = this.rules;
    keepTyped(this.account, {
      workspaceId,
      collection: tableName,
      words: `dohc kept a newer value for ${fieldName} of ${name} in ${tableName}.`,
      values: { [fieldName]: value as CollectionValue },
    });
  }
  /** Its account's lists are not the ones open, so nothing here shows, saves or asks the server anything. */
  get parked(): boolean {
    return !this.copy && !accountIsOpen(this.account);
  }
  /** Whose file its changes are in. A signed-out copy hears that with what the file held. */
  get owner(): string | null {
    return this.copy ? (this.rules?.copyOf ?? "") : this.account;
  }
  private get file(): TableFile {
    return tableFile(this.scope, this.owner);
  }
  private get onServer(): boolean {
    return this.moved || this.server || (!!this.rules && isOnServer(this.rules));
  }
  private get expired(): boolean {
    return this.onServer && (listAccount().expired || this.turnedAway);
  }
  /** Nothing goes now. A list only on this computer needs no account, so what was entered in it always finishes. */
  get waitsForAccount(): boolean {
    const { phase, changing } = listAccount();
    if (phase === "closing") return true;
    return this.onServer && (this.parked || changing || this.expired);
  }
  /** Its account's lists closed. A late answer still comes here. */
  park(): void {
    this.takeBackUnhanded();
    this.checking = null;
    this.fileRead = false;
    this.reminded = null;
    this.filedIn = this.filed = undefined;
    this.unreadRows.clear();
    this.changed();
  }
  /**
   * What this computer's file holds is the file's alone while the account is away: signing in as another may delete
   * it, as main told the person. A change the file has only an older form of stays here if it may have run.
   */
  private leaveToFile(): void {
    const wanted = this.wanted();
    const left = new Set(
      [...wanted].flatMap(([key, entry]) => {
        const { saved } = this.file.get(key) ?? {},
          write = this.writes.find((candidate) => candidate.key === key);
        if (saved === undefined || (write && this.flight?.write === write)) return [];
        const same = saved === JSON.stringify(entry);
        return same || (write && !write.doubted && !write.request) ? [key] : [];
      }),
    );
    if (left.size === 0) return;
    for (const write of this.writes.filter(({ key }) => left.has(key))) {
      this.writes.splice(this.writes.indexOf(write), 1);
      this.retire(write.id);
    }
    for (const [record, fields] of this.held)
      for (const [field, { key }] of fields)
        if (key !== undefined && left.has(key)) take(this.held, record, field);
    for (let at = this.records.length - 1; at >= 0; at--)
      if (left.has(this.records[at]!.key)) this.records.splice(at, 1);
    this.deletions = this.deletions.filter(({ key }) => !left.has(key));
    for (const key of left) this.kept.delete(key);
  }
  /** Its account's lists may open again, so what is still here shows, is saved afresh, and goes on. */
  resumeAccount(): void {
    if (this.copy) return this.changed();
    // A list on this computer finishes what was entered in it, whoever is here.
    if (this.parked) return this.pump();
    this.sessions++;
    this.turnedAway = this.offlineHeld = false;
    this.changed();
    this.remind(true);
    this.pump();
  }
  /** Something about the account changed while its lists stayed open. */
  accountChanged(): void {
    if (this.copy) return this.changed();
    if (!listAccount().expired) {
      this.sessions++;
      this.turnedAway = this.offlineHeld = false;
    }
    if (this.expired) this.sessionOut();
    this.changed();
    this.pump();
  }
  /** What main said of a change before says nothing of it once the account is back, as another window can let go of it meanwhile. */
  private sessionOut(): void {
    this.takeBackUnhanded();
    this.uncheck();
    for (const write of this.writes) write.waited ||= write.state === "queued";
  }
  /**
   * Its account can have a second queue of the table: the one someone typed in before the account signed in. They
   * become one once neither has a request out.
   */
  private joinOthers(): void {
    if (this.copy || this.parked) return;
    const [queue, ...others] = desksOf(this.scope);
    if (!queue || others.length === 0 || [queue, ...others].some((held) => held.flight)) return;
    for (const other of others) queue.join(other);
  }
  private join(other: WriteQueue): void {
    this.writes.push(...other.writes);
    this.writes.sort((a, b) => a.order - b.order);
    this.records.push(...other.records);
    this.deletions.push(...other.deletions);
    for (const [key, entry] of other.kept) this.kept.set(key, entry);
    this.lastOrder = Math.max(this.lastOrder, other.lastOrder);
    this.moved ||= other.moved;
    this.server ||= other.server;
    this.rules ??= other.rules;
    this.seq++;
    for (const [key, { version, steps }] of other.versions) {
      const mine = this.versions.get(key);
      this.versions.set(key, {
        version: Math.max(version, mine?.version ?? 0),
        seq: this.seq,
        steps: new Map([...(mine?.steps ?? []), ...steps]),
      });
    }
    for (const [record, fields] of other.saved)
      for (const [field, cell] of fields)
        put(this.saved, record, field, { ...cell, seq: this.seq });
    for (const key of other.unknown.keys())
      this.unknown.set(key, { seq: this.seq, lookup: false, stuck: false });
    const both = [...this.held, ...other.held];
    this.held.clear();
    // A cell keeps the newest of what was typed there.
    for (const [record, fields] of both)
      for (const [field, held] of fields) {
        const there = this.held.get(record)?.get(field),
          replaced = !there ? null : there.order > held.order ? held : there;
        if (replaced !== held) put(this.held, record, field, held);
        if (replaced) this.keepReplaced(replaced);
      }
    for (const [record, fields] of this.held)
      for (const [field, held] of fields)
        if (
          this.writes.some(
            (write) =>
              !write.undo &&
              write.order > held.order &&
              write.record?.key === record &&
              Object.hasOwn(write.values, field),
          )
        ) {
          take(this.held, record, field);
          this.keepReplaced(held);
        }
    queues.delete(other);
    other.writes.length = other.records.length = 0;
    other.deletions = [];
    for (const taken of [other.held, other.kept, other.unknown]) taken.clear();
    this.changed();
    this.pump();
  }
  private holdsNothing(): boolean {
    return (
      this.flight === null &&
      this.writes.length === 0 &&
      this.held.size === 0 &&
      this.records.length === 0 &&
      this.deletions.length === 0
    );
  }
  /** Whether this window knows more of the table's changes than their file does. */
  get knowsFile(): boolean {
    return this.fileRead;
  }
  /** Takes in the changes this computer kept, in the order they were made, before those made since dohc started. */
  hydrateOfflineWrites(entries: readonly PersistedOfflineWrite[]): void {
    this.fileRead = true;
    this.file.read(new Set(entries.map((entry) => entry.key)));
    const known = new Set([...this.writes.map((write) => write.key), ...this.kept.keys()]);
    const fresh = entries
      .filter((entry) => !known.has(entry.key) && !settledKeys.has(entry.key))
      .sort((a, b) => a.order - b.order || (a.key < b.key ? -1 : 1));
    if (fresh.length === 0) return this.changed();
    this.lastOrder = Math.max(this.lastOrder, fresh.at(-1)!.order);
    const firstUnsent = this.writes.findIndex(
      (write) => write.state === "queued" && !write.request,
    );
    const restored = fresh.map((entry): QueuedWrite => {
      const uncertain =
        entry.uncertain === true ||
        entry.sentRequest !== undefined ||
        (entry.undo && entry.sent !== undefined);
      return {
        id: nextId++,
        order: entry.order,
        kind: entry.kind,
        record: entry.record,
        name: entry.name,
        operationId: entry.operationId,
        values: entry.values,
        baseVersion: entry.baseVersion,
        ...(entry.sent !== undefined ? { sent: entry.sent } : {}),
        key: entry.key,
        label: entry.label,
        undo:
          entry.undo ||
          entry.undoOf !== undefined ||
          entry.undoRevisionSha256 !== undefined ||
          entry.sentRequest?.undoOf !== undefined,
        ...(entry.undo && { undoOf: entry.undoOf, undoRevisionSha256: entry.undoRevisionSha256 }),
        restored: true,
        ...(uncertain
          ? { state: "unconfirmed", doubted: true }
          : { state: "queued", offlineQueued: true }),
        ...(entry.sentRequest ? { request: entry.sentRequest } : {}),
      };
    });
    for (const write of restored) this.file.readEntry(this.entryOf(write));
    // A clock set back gives a new change a number under the kept ones, and it still came after them.
    for (const write of this.writes)
      if (write.order <= fresh.at(-1)!.order && !write.request) write.order = this.nextOrder();
    this.writes.splice(firstUnsent < 0 ? this.writes.length : firstUnsent, 0, ...restored);
    this.retain();
    if (this.rules) this.rulesChanged();
    else this.changed();
  }
  /** The number of unsent changes that go by themselves when back online. */
  offlineQueuedCount(): number {
    if (!this.isHeldOffline()) return 0;
    return this.writes.filter(
      (write) =>
        write.state === "queued" && !write.request && !needsPerson(this.waits.get(write.id)),
    ).length;
  }
  /** How many of the changes here won't go by themselves once the server answers. */
  needPersonCount(): number {
    return this.attention().filter((item) => item.kind !== "waiting" || needsPerson(item.reason))
      .length;
  }
  /** The changes that need the person: those dohc could not confirm, those that wait, the values and new records it did not save, and the deletions that did not happen. */
  attention(): WriteAttention[] {
    const waiting: WriteAttention[] = [];
    const heldOffline = this.isHeldOffline();
    for (const write of this.writes) {
      const reason = this.waits.get(write.id);
      if (write.state === "unconfirmed") waiting.push({ kind: "unconfirmed", write });
      else if (reason !== undefined)
        waiting.push({
          kind: "waiting",
          write,
          reason,
          ...((heldOffline || this.expired) && write.state === "queued" && !write.request
            ? { discardable: true as const }
            : {}),
        });
    }
    for (const [recordKey, fields] of this.held)
      for (const [fieldId, held] of fields)
        waiting.push({
          kind: "held",
          recordKey,
          fieldId,
          recordId: held.recordId,
          name: held.name,
          fieldName: held.fieldName,
          value: held.value,
          reason: held.reason,
          ...(held.uncertain ? { uncertain: true as const } : {}),
        });
    for (const { key: _, ...record } of this.records) waiting.push({ kind: "record", ...record });
    for (const { id, recordId, name, reason } of this.deletions)
      waiting.push({ kind: "deletion", id, recordId, name, reason });
    return waiting;
  }
  /** What quitting now would lose. `safe`: this computer keeps the change, so quitting waits a little for its answer and then goes. */
  atRisk(): TableRisk[] {
    const rules = this.rules,
      sends =
        !!rules &&
        !rules.offline &&
        !this.waitsForAccount &&
        collectionChangesAdmitted(rules.workspaceId),
      list = rules?.tableName ?? "a Data Collection",
      wanted = this.wanted();
    const onDisk = (key: string | undefined) => {
      const entry = key === undefined ? undefined : wanted.get(key);
      return !!entry && this.file.get(key!)?.saved === JSON.stringify(entry);
    };
    const risk = (
      id: number,
      what: string,
      reason: string,
      { settling = false, discardable = true, safe = false } = {},
    ) => ({
      key: `tx:${this.made}:${id}`,
      label: `${what} in ${list}`,
      reason,
      settling,
      ...(safe ? { safe: true as const } : {}),
      // The file takes requests only for the open workspace, so one let go of elsewhere would come back after a restart.
      ...(discardable && (!rules?.saveChanges || collectionChangesAdmitted(rules.workspaceId))
        ? { discard: () => this.letGo(id) }
        : {}),
    });
    return [
      ...this.writes.flatMap((write) => {
        const safe = onDisk(write.key),
          waits = this.waits.get(write.id),
          settling =
            write.state !== "unconfirmed" &&
            ((sends && !waits) || (this.flight?.handed === true && this.flight.write === write));
        if (safe && !settling) return [];
        // A list that never leaves this computer has no file for its changes, and a lost deletion there loses nothing.
        if (write.kind === "delete" && !this.onServer) return [];
        const what =
          write.kind === "delete"
            ? `Deletion of ${recordOf(write)}`
            : write.record
              ? `${Object.values(write.values)
                  .map((typed) => typed.under.name)
                  .join(", ")} of ${recordOf(write)}`
              : "New record";
        if (write.state === "unconfirmed") return [risk(write.id, what, NOT_CONFIRMED)];
        return [
          risk(write.id, what, waits ?? NOT_SAVED, {
            settling,
            safe,
            // One with a request may have run, and waits for its answer. Its page offers no Discard either.
            discardable:
              write.offlineQueued === true &&
              write.state === "queued" &&
              !write.request &&
              !settling,
          }),
        ];
      }),
      ...[...this.held.values()].flatMap((cells) =>
        [...cells.values()].flatMap((held) =>
          onDisk(held.key) ? [] : [risk(held.id, `${held.fieldName} of ${held.name}`, held.reason)],
        ),
      ),
      ...this.records.flatMap((record) =>
        onDisk(record.key) ? [] : [risk(record.id, "New record", record.reason)],
      ),
    ];
  }
  /** The same for quitting while its account is away: which changes, and whether an answer may still come. */
  parkedWork(): { key: string; settling: boolean }[] {
    return this.atRisk().map(({ key, settling }) => ({
      key,
      settling: this.file.busy || settling,
    }));
  }
  private letGo(id: number): void {
    this.discard(id);
    this.discardQueued(id);
    for (const [recordKey, fields] of this.held)
      for (const [fieldId, held] of fields) if (held.id === id) this.release(recordKey, fieldId);
    this.dismissRecord(id);
  }
  private isHeldOffline(): boolean {
    return Boolean(
      this.rules && (this.rules.offline || this.offlineHeld) && this.rules.allowOfflineQueue,
    );
  }
  /**
   * A change as this computer keeps it. `uncertain`, except for one that goes by itself: dohc can close
   * between a request and its answer, and a disk that hangs would leave the entry from before the request.
   */
  private entryOf(write: QueuedWrite): PersistedOfflineWrite {
    const byItself = write.offlineQueued && !write.doubted && !write.request;
    const steps = write.record ? this.versions.get(write.record.key)?.steps : undefined;
    return {
      key: write.key,
      order: write.order,
      kind: write.kind,
      record: write.record,
      ...(write.name !== undefined ? { name: write.name.slice(0, 1050) } : {}),
      operationId: write.operationId,
      values: write.values,
      baseVersion: write.sent ?? expectedVersionOf(write, steps),
      ...(write.sent !== undefined ? { sent: write.sent } : {}),
      ...(byItself ? {} : { uncertain: true as const }),
      ...(write.request ? { sentRequest: write.request } : {}),
      label: write.label.slice(0, 200),
      undo: write.undo,
      ...(write.undo && { undoOf: write.undoOf, undoRevisionSha256: write.undoRevisionSha256 }),
    };
  }
  /** Every change this computer should keep now: those not confirmed, and those handed back that the person still sees. */
  wanted(): Map<string, PersistedOfflineWrite> {
    const wanted = new Map(this.writes.map((write) => [write.key, this.entryOf(write)]));
    if (this.kept.size === 0) return wanted;
    const fields = new Map<string, Set<string>>();
    for (const cells of this.held.values())
      for (const [fieldId, { key }] of cells)
        if (key !== undefined) fields.set(key, (fields.get(key) ?? new Set()).add(fieldId));
    const whole = new Set([...this.records, ...this.deletions].map((entry) => entry.key));
    for (const [key, entry] of this.kept) {
      const shown = fields.get(key);
      if (whole.has(key)) wanted.set(key, entry);
      else if (shown)
        wanted.set(key, {
          ...entry,
          values: Object.fromEntries(
            Object.entries(entry.values).filter(([fieldId]) => shown.has(fieldId)),
          ),
        });
    }
    return wanted;
  }
  /** One handed back is settled once the person cleared all of it. */
  private settleCleared(): void {
    if (this.kept.size === 0) return;
    const cells = [...this.held.values()].flatMap((fields) => [...fields.values()]),
      here = new Set([...cells, ...this.records, ...this.deletions].map(({ key }) => key));
    for (const key of this.kept.keys()) if (!here.has(key) && this.kept.delete(key)) settle(key);
  }
  /** The ones to save now. */
  toSave(): Map<string, PersistedOfflineWrite> {
    const rules = this.rules!,
      wanted = this.wanted();
    // Nothing keeps one again that another window let go of, or may have while the session was out.
    for (const write of this.writes)
      if (settledKeys.has(write.key) || (write.waited && this.unchecked(write, rules)))
        wanted.delete(write.key);
    return wanted;
  }
  /** Takes out what another list or window settled or discarded. Nothing sends it again, and its record is read again. */
  dropSettled(): void {
    for (const key of this.kept.keys()) if (settledKeys.has(key)) this.kept.delete(key);
    // For one already with the host, its answer says how it ended.
    const gone = this.writes.filter(
      (write) =>
        settledKeys.has(write.key) && !(this.flight?.handed && this.flight.write === write),
    );
    if (gone.length === 0) return;
    this.outcome();
    for (const write of gone) {
      if (this.flight?.write === write) this.flight = null;
      this.forget(write);
      this.remove(write);
    }
    this.changed();
    this.pump();
  }
  /** A request about the file ended. */
  fileAnswered(): void {
    if (this.parked) this.leaveToFile();
    this.pruneIfEmpty();
  }

  /**
   * Main admitted the session of the queue's workspace, so it takes the
   * workspace's requests again. One row in Notices says what here needs the
   * person, since no page may be open to show it, and the changes not sent
   * yet go on.
   */
  resume(workspaceId: string): void {
    if (this.rules?.workspaceId !== workspaceId) return;
    if (this.parked) return this.pump();
    this.remind(true);
    this.pump();
  }
  /**
   * Keeps the table's row in Notices to what still needs the person. `first`
   * files the row, with its toast. After that the row changes where it
   * stands, and goes once nothing needs the person.
   */
  private remind(first = false): void {
    const rules = this.rules,
      shell = this.shell();
    if (!rules || !shell || (!first && this.reminded === null)) return;
    // A change or a record with a row of its own in these Notices is not said twice.
    const items = this.attention().filter((item) =>
      item.kind === "unconfirmed"
        ? !this.ownRows.has(item.write)
        : item.kind !== "waiting" ||
          item.reason !== WAITING_READ ||
          !this.unreadRows.has(item.write.record!.key),
    );
    if (items.length === 0) {
      if (this.reminded !== null) {
        this.reminded = null;
        shell.onSettled?.(this.reminder());
      }
      return;
    }
    const words = reminderWords(rules.tableName, items);
    // Try again sends what dohc could not confirm, and reads again the records it could not read, where the table's read can find one by its key.
    const reads = this.keyRead(rules) !== null;
    const again =
      !rules.offline &&
      items.some(
        (item) =>
          item.kind === "unconfirmed" ||
          (reads && item.kind === "waiting" && item.reason === WAITING_READ),
      );
    const row = JSON.stringify([words, again]);
    if (!first && row === this.reminded) return;
    this.reminded = row;
    const retry = again
      ? () => {
          // The shell takes a row away as its Try again runs, so the row is filed again below while anything still needs the person.
          this.reminded = "";
          if (reads) for (const pending of this.unknown.values()) pending.stuck = false;
          for (const write of [...this.writes]) this.retry(write.id);
          this.changed();
          this.pump();
        }
      : null;
    // A row the person dismissed stays gone until the workspace opens again. Its changes still show on the table's page.
    const dismissed = () => {
      this.reminded = null;
    };
    shell.onError(words, new Error(words), retry, this.reminder(), !first, dismissed);
  }
  private reminder(): string {
    return `collection-changes:${this.scope}`;
  }

  /**
   * The Collection's rules changed. A request sent under the old rules can't
   * be confirmed or sent again, so its change goes, and its value stays on
   * its cell. A change not sent yet is checked against the new rules when it
   * goes.
   */
  rulesChanged(): void {
    const rules = this.rules;
    if (!rules) return;
    const waiting = this.flight;
    if (waiting?.write && !waiting.handed && waiting.revisionSha256 !== rules.revisionSha256)
      this.unsend(waiting, waiting.write);
    const stale = this.writes.filter(
      (write) =>
        // A signed-out copy only shows what the file has, so its account's own list hands it back.
        !this.copy &&
        (undoProblem(write, rules) !== null ||
          (write.request &&
            (write.request.revision !== rules.revision ||
              write.request.revisionSha256 !== rules.revisionSha256))),
    );
    if (
      this.flight &&
      this.flight.revisionSha256 !== rules.revisionSha256 &&
      (!this.flight.write || stale.includes(this.flight.write))
    ) {
      this.flight.abort.abort();
      this.flight = null;
    }
    if (stale.length > 0) {
      this.outcome();
      for (const write of stale) {
        // The change may have landed, so its record's version is unknown until a read.
        if (write.request || write.doubted) {
          this.forget(write);
          write.doubted = true;
        }
        this.drop(write, undoProblem(write, rules) ?? RULES_CHANGED, { keep: true });
      }
      if (stale.some((write) => !write.undo))
        this.reports()?.onError(
          "The Collection's rules changed. Check the records before making another change.",
          new Error(
            "The Collection's rules changed before this change was confirmed. Check the records before making another change.",
          ),
          null,
        );
    }
    this.changed();
    this.pump();
  }

  /** The open shell of the queue's workspace, while its account's lists are open. One that opened since the queue last looked holds none of the queue's rows. */
  private shell(): ListReports | undefined {
    if (this.copy || this.parked) return undefined;
    const shell = this.rules ? collectionChangeShell(this.rules.workspaceId) : undefined;
    if (shell !== this.filedIn) {
      this.filedIn = shell;
      this.filed = shell && accountReports(this, () => shell);
      this.reminded = null;
      this.ownRows = new WeakSet();
      this.unreadRows.clear();
    }
    return this.filed;
  }
  /** Where an outcome is reported: an open page, or with none open the shell of the queue's workspace while that is open. */
  reports(): Pick<CollectionChangeReports, "onError" | "onSettled"> | undefined {
    const shell = this.shell();
    for (const page of this.pages) if (page.host) return page.host;
    return shell;
  }

  private pump(): void {
    const rules = this.rules;
    if (this.waitsForAccount) return;
    // Until main has admitted this workspace's session, it refuses the workspace's changes, so they wait unsent.
    if (rules?.offline || this.offlineHeld) {
      if (rules?.allowOfflineQueue) return this.holdUnsent();
      return this.refuseUnsent(OFFLINE);
    }
    if (!rules || this.moved || !collectionChangesAdmitted(rules.workspaceId)) return;
    this.check(rules);
    if (this.flight) return;
    let waitsForRead = false,
      stuck = false;
    const blocked = new Set<string>();
    for (const write of [...this.writes]) {
      const key = write.record?.key;
      if (key !== undefined && blocked.has(key)) continue;
      if (write.state === "unconfirmed" || this.needsCheck(write, rules)) {
        if (key !== undefined) blocked.add(key);
        continue;
      }
      const pending = key === undefined ? undefined : this.unknown.get(key);
      if (pending) {
        blocked.add(key!);
        if (pending.stuck) continue;
        // An open page reads first. Its read may show the record, and it shows the person the change either way.
        if (!pending.lookup && this.pages.size > 0) {
          waitsForRead = true;
          continue;
        }
        if (this.lookup(write.record!, pending, rules)) return;
        stuck = pending.stuck = true;
        // No page is open to show that the record's changes wait, and only a page's read can return the record, so Notices says so.
        const shell = this.pages.size === 0 ? this.shell() : undefined;
        if (shell) {
          const words = `dohc could not look up record ${String(write.record!.id)} in ${rules.tableName}, so its changes are waiting. Open ${rules.tableName} and find the record.`;
          this.unreadRows.add(key!);
          shell.onError(words, new Error(words), null, this.recordRow(key!));
        }
        continue;
      }
      if (this.send(write, rules)) return;
    }
    if (stuck) this.changed();
    // Nothing more to send: each page reads once for every outcome since its last read.
    for (const page of this.pages)
      if ((waitsForRead || page.unread !== null) && !page.readAsked) {
        page.readAsked = true;
        page.host?.read();
      }
  }

  /** Whether the change waits for the server's epoch: it was made while the server was out of reach, or may have run. */
  private needsCheck(write: QueuedWrite, rules: WriteQueueRules): boolean {
    return write.state === "queued" && this.unchecked(write, rules);
  }
  private unchecked(write: QueuedWrite, rules: WriteQueueRules): boolean {
    return (
      !!rules.checkChanges &&
      !write.checked &&
      (write.offlineQueued === true || write.doubted === true || write.waited === true)
    );
  }
  /**
   * Asks the server once for every change that waits for its epoch. A server
   * restored from a recovery file has another one and no receipts, so a
   * change from before that goes back to the person. The other changes go on.
   */
  private check(rules: WriteQueueRules): void {
    if (this.checking) return;
    const waiting = this.writes.filter((write) => this.needsCheck(write, rules));
    if (waiting.length === 0) return;
    const asked = (this.checking = {});
    const answered = (answer: Omit<OfflineCollectionWritesRead, "writes"> | null) => {
      if (this.checking !== asked) return;
      this.checking = null;
      if (this.waitsForAccount) return;
      if (answer) letGoElsewhere(answer.gone);
      const still = waiting.filter(
        (write) => this.writes.includes(write) && this.needsCheck(write, rules),
      );
      if (!answer?.serverOnline) {
        // An answer from before says nothing of the server that comes back.
        this.uncheck();
        for (const write of still)
          if (write.doubted || !rules.allowOfflineQueue)
            this.cannotConfirm(write, new Error(NOT_CONFIRMED));
          else this.offlineHeld = true;
      } else {
        // Main names no epoch for a change it was never asked to keep, which no server can have run either.
        const other = new Set(answer.otherEpoch.filter((key) => this.file.get(key)));
        if (still.some((write) => other.has(write.key))) this.outcome();
        for (const write of still)
          if (other.has(write.key)) {
            this.forget(write);
            this.drop(write, HOST_EPOCH_RESET, {
              refused: true,
              ranNothing: !write.doubted,
              keep: true,
            });
          } else write.checked = true;
      }
      if (answer) for (const write of still) write.waited = false;
      this.changed();
      this.pump();
    };
    Promise.resolve()
      .then(() => rules.checkChanges!(waiting.map((write) => write.key)))
      .then(answered, () => answered(null));
  }

  /** Why the rules now refuse a change made under earlier ones, or null. */
  private problem(write: QueuedWrite, rules: WriteQueueRules): string | null {
    const operation = rules.operations.find(
      (candidate) => candidate.operationId === write.operationId && !candidate.readOnly,
    );
    if (!operation || (write.undo && !operation.reversible)) return RULES_DISALLOW;
    for (const [fieldId, typed] of Object.entries(write.values)) {
      const now = rules.fields.find((field) => field.fieldId === fieldId);
      if (!now) return FIELD_REMOVED;
      if (cannotTake(typed.under, now, typed.value)) return FIELD_CHANGED;
      if (!operation.fieldIds.includes(fieldId)) return RULES_DISALLOW;
    }
    return null;
  }

  /** Sends the change. False when the rules no longer allow it, so it went. */
  private send(write: QueuedWrite, rules: WriteQueueRules): boolean {
    // A reconnect can start the pump before the page announces its new rules.
    const problem =
      undoProblem(write, rules) ?? (write.request ? null : this.problem(write, rules));
    if (problem) {
      this.dropUnsent(write, problem, rules);
      this.changed();
      return false;
    }
    if (!write.request) {
      // A value emptied under a field's old definition is empty in the new one's own way.
      const values = Object.fromEntries(
        Object.entries(write.values).map(([fieldId, typed]) => {
          const now = rules.fields.find((field) => field.fieldId === fieldId)!;
          return [
            fieldId,
            !write.undo && isEmptyValue(typed.value) && fieldShape(now) !== fieldShape(typed.under)
              ? emptyValue(now)
              : typed.value,
          ];
        }),
      );
      // A change goes with the version its page showed when it was made, moved on by the queue's own confirmed
      // changes to the record, one after another from that version, and by nothing else. Where someone else changed
      // the record and the change's page had not shown it, no step starts at the page's version: the change goes
      // with that version, and the Collection refuses it over a value the person did not see. A change that waited
      // for a read, after a receipt that gave no version, starts from the version that read gave it.
      const expectedVersion = write.record
        ? expectedVersionOf(write, this.versions.get(write.record.key)?.steps)
        : 0;
      write.sent = expectedVersion;
      const input: AppBackendJson =
        write.kind === "create"
          ? { values }
          : write.kind === "delete"
            ? { id: write.record!.id, expectedVersion }
            : { id: write.record!.id, expectedVersion, values };
      write.request = {
        workspaceId: rules.workspaceId,
        datasetId: rules.datasetId,
        revision: rules.revision,
        revisionSha256: rules.revisionSha256,
        operationId: write.operationId,
        input,
        idempotencyKey: write.key,
        ...(write.undo && { undoOf: write.undoOf }),
      };
    }
    write.state = "sending";
    const flight: Flight = {
      write,
      abort: new AbortController(),
      revisionSha256: write.request.revisionSha256,
      handed: false,
    };
    this.flight = flight;
    // One that may have run is saved once more though nothing in it changed, since main answers whether another window let go of it.
    if (write.doubted) delete this.file.get(write.key)?.saved;
    this.changed();
    // The change goes once this computer keeps it with its request, so whatever ends dohc next, the person sees it again.
    const saving = rules.saveChanges && this.file.saving(write.key);
    if (saving) void saving.then(() => this.hand(flight, write));
    else this.hand(flight, write);
    return true;
  }
  /** Hands the request over, unless something changed while its save ran: then the change waits again, and nothing ran. */
  private hand(flight: Flight, write: QueuedWrite): void {
    if (this.flight !== flight || flight.handed) return;
    const rules = this.rules!,
      request = write.request!;
    if (
      rules.offline ||
      this.offlineHeld ||
      this.waitsForAccount ||
      this.unchecked(write, rules) ||
      request.revision !== rules.revision ||
      request.revisionSha256 !== rules.revisionSha256 ||
      !collectionChangesAdmitted(rules.workspaceId)
    ) {
      this.unsend(flight, write);
      this.rulesChanged();
      return;
    }
    flight.handed = true;
    flight.session = this.sessions;
    let answer: Promise<{ result: AppBackendJson }>;
    try {
      madeIn(request, widgets.get(write) ?? null);
      answer = rules.invoke(request, flight.abort.signal);
    } catch (cause) {
      answer = Promise.reject(cause);
    }
    answer.then(
      (response) => this.confirm(flight, write, response.result),
      (cause) => this.fail(flight, write, cause),
    );
  }
  /** Takes back a request the host did not run. One an earlier try may have run stays as it was sent. */
  private unsend(flight: Flight, write: QueuedWrite): void {
    if (this.flight === flight) this.flight = null;
    write.state = "queued";
    write.checked = false;
    if (write.doubted) return;
    write.request = undefined;
    write.sent = undefined;
  }

  /**
   * Reads one record by its key, as the page reads an open record, for the
   * version its next change needs. False when the table's read can't find a
   * record by its key.
   */
  private lookup(
    record: NonNullable<QueuedWrite["record"]>,
    pending: Unknown,
    rules: WriteQueueRules,
  ): boolean {
    const found = this.keyRead(rules);
    if (!found) return false;
    const { read, key } = found;
    const flight: Flight = {
      abort: new AbortController(),
      revisionSha256: rules.revisionSha256,
      handed: true,
    };
    this.flight = flight;
    const request: TransactionalInvoke = {
      workspaceId: rules.workspaceId,
      datasetId: rules.datasetId,
      revision: rules.revision,
      revisionSha256: rules.revisionSha256,
      operationId: read.operationId,
      input: { limit: 1, filters: [{ fieldId: key, value: record.id }] },
      idempotencyKey: crypto.randomUUID(),
    };
    const failed = (cause: unknown) => {
      pending.stuck = true;
      const reports = this.reports();
      if (reports) this.unreadRows.add(record.key);
      // Try again reads the record once more, while its changes still wait for it.
      reports?.onError(
        `dohc could not read record ${String(record.id)} in ${rules.tableName}, so its changes are waiting.`,
        cause,
        () => {
          if (this.unknown.get(record.key) !== pending) return;
          pending.stuck = false;
          this.changed();
          this.pump();
        },
        this.recordRow(record.key),
      );
    };
    const ended = (run: () => void) => {
      if (this.flight !== flight) return;
      this.flight = null;
      // A page's read, or a later change, has answered or replaced what this read was for, so its answer says nothing now.
      if (this.unknown.get(record.key) === pending) run();
      this.changed();
      this.pump();
    };
    let answer: Promise<{ result: AppBackendJson }>;
    try {
      answer = rules.invoke(request, flight.abort.signal);
    } catch (cause) {
      answer = Promise.reject(cause);
    }
    answer.then(
      (response) =>
        ended(() => {
          let rows: TransactionalRow[];
          try {
            rows = parsePage(response.result, read.fieldIds).rows;
          } catch (cause) {
            failed(cause);
            return;
          }
          const row = rows.find((candidate) => JSON.stringify(candidate.id) === record.key);
          this.unknown.delete(record.key);
          if (row) {
            this.versions.set(record.key, this.read(row, this.seq));
            return;
          }
          // The record is gone, so nothing queued for it can save.
          for (const write of this.writes.filter(
            (candidate) => candidate.record?.key === record.key,
          ))
            this.dropUnsent(write, RECORD_GONE, rules);
        }),
      (cause) => ended(() => failed(cause)),
    );
    return true;
  }

  /** The table's read and its key field, when that read can find one record by its key. */
  private keyRead(rules: WriteQueueRules): { read: DatasetOperation; key: string } | null {
    const key = rules.primaryKeyFieldId;
    const read = rules.operations.find(
      (operation) => operation.kind === "read" && operation.readOnly,
    );
    return key !== undefined && read?.fieldIds.includes(key) ? { read, key } : null;
  }

  private identity(write: QueuedWrite): string {
    return `collection-change:${this.scope}:${write.key}`;
  }
  /** The row in Notices for a record the queue could not read. */
  private recordRow(recordKey: string): string {
    return `collection-record:${this.scope}:${recordKey}`;
  }

  /**
   * A change was confirmed, refused, or dropped, so each page's records are
   * older than it. A page may be asked to read again, even after a read it
   * was asked for failed.
   */
  private outcome(): void {
    this.seq++;
    for (const page of this.pages) {
      page.unread = this.seq;
      page.readAsked = false;
    }
  }

  /** The change may have moved its record's version, which is not known until a read returns it. */
  private forget({ record }: QueuedWrite): void {
    if (!record) return;
    this.versions.delete(record.key);
    this.unknown.set(record.key, { seq: this.seq, lookup: false, stuck: false });
  }

  private confirm(flight: Flight, write: QueuedWrite, receipt: AppBackendJson): void {
    // A request the rules made stale changes nothing.
    if (this.flight !== flight) return;
    this.flight = null;
    const rules = this.rules!;
    const at = this.writes.indexOf(write);
    if (at >= 0) this.writes.splice(at, 1);
    settle(write.key);
    this.outcome();
    if (write.record) {
      const version = receiptVersion(write, receipt);
      if (version !== null) {
        // The receipt's version follows the one the change was sent with, and joins the steps that led there.
        const steps = new Map(this.versions.get(write.record.key)?.steps);
        if (write.sent !== undefined) steps.set(write.sent, { version, order: write.order });
        this.versions.set(write.record.key, { version, seq: this.seq, steps });
      } else if (write.kind === "edit") this.forget(write);
      else this.versions.delete(write.record.key);
      // A deleted record has no later version for a page's copy of it to move to.
      if (write.kind === "delete")
        for (const page of this.pages) page.steps.delete(write.record.key);
      for (const [fieldId, typed] of Object.entries(write.values))
        put(this.saved, write.record.key, fieldId, { value: typed.value, version, seq: this.seq });
      for (const page of this.pages)
        for (const [fieldId, typed] of Object.entries(write.values)) {
          put(page.settled, write.record.key, fieldId, {
            id: write.id,
            seq: this.seq,
            version,
            status: { state: "pending", value: typed.value as CollectionValue },
          });
        }
      if (version !== null && write.sent !== undefined)
        for (const page of this.pages)
          page.steps.set(write.record.key, [
            ...(page.steps.get(write.record.key) ?? []),
            { sent: write.sent, version, seq: this.seq, order: write.order },
          ]);
    }
    for (const listener of saveListeners) listener(rules);
    // An open page shows its table's change. With none open, a notice in the workspace's open shell says the change saved, and in which Collection.
    if (this.pages.size === 0) this.shell()?.onNotice?.(`${write.label} in ${rules.tableName}`);
    else {
      // Deliver the receipt to the view that took Undo last. If it runs the
      // reversal, it retires the offer in every view that just received it.
      let origin: WriteQueueHost | null = null;
      for (const page of this.pages) {
        if (page.view === write.undoNext?.from) origin = page.host;
        else page.host?.confirmed(write, receipt);
      }
      origin?.confirmed(write, receipt);
    }
    // The row an earlier failure of this change left in Notices goes.
    this.reports()?.onSettled?.(this.identity(write));
    this.changed();
    this.pump();
  }

  /** With no answer about it, a change that main was never asked to keep is saved: no other window can have let go of it. */
  private keepNow(write: QueuedWrite): boolean {
    if (!write.waited || this.waitsForAccount || this.file.get(write.key)) return false;
    write.waited = false;
    return true;
  }
  /** Every change not sent yet goes by itself once the server answers. One that may have run goes back to the person. */
  private holdUnsent(): void {
    let held = false;
    this.takeBackUnhanded();
    for (const write of [...this.writes]) {
      if (write.state !== "queued") continue;
      if (write.doubted) {
        held = true;
        this.cannotConfirm(write, new Error(NOT_CONFIRMED));
        continue;
      }
      if (this.keepNow(write)) held = true;
      if (write.request || write.offlineQueued) continue;
      write.offlineQueued = held = true;
      for (const page of this.pages) page.host?.unconfirmed(write);
    }
    if (held) this.changed();
  }
  private holdAllUnsentOffline(): void {
    this.offlineHeld = true;
    this.uncheck();
    this.holdUnsent();
    for (const page of this.pages) page.host?.describe();
  }
  private cannotConfirm(write: QueuedWrite, cause: unknown): void {
    const open = this.pages.size > 0,
      reports = this.reports(),
      words = write.undo ? UNDO_UNCONFIRMED : NOT_CONFIRMED;
    write.state = "unconfirmed";
    write.doubted = true;
    this.keepNow(write);
    if (reports) this.ownRows.add(write);
    for (const page of this.pages) page.host?.unconfirmed(write);
    // Try again sends the change only while it still waits, so a row left in Notices can't send it twice.
    reports?.onError(
      open
        ? words
        : write.undo
          ? `${this.rules!.tableName}: ${words}`
          : `dohc could not confirm the change to ${this.rules!.tableName}. Open it to check its records.`,
      cause,
      () => this.retry(write.id),
      this.identity(write),
    );
  }
  private fail(flight: Flight, write: QueuedWrite, cause: unknown): void {
    if (this.flight !== flight) return;
    this.flight = null;
    // The file may go before its account is back, so what came of it stays here.
    if (this.parked) delete this.file.get(write.key)?.saved;
    if (settledKeys.has(write.key)) {
      // The person let go of it in another list while it was out.
      this.outcome();
      this.forget(write);
      this.remove(write);
      this.changed();
      return this.pump();
    }
    // With no page open, a failure still reaches the toast and Notices of the workspace's open shell, and names the Collection.
    // With no shell open either, the change stays as it ended, and Notices says so when the shell opens.
    const rules = this.rules!,
      open = this.pages.size > 0,
      reports = this.reports();
    const refused =
      cause !== null &&
      typeof cause === "object" &&
      "code" in cause &&
      cause.code === "operation_refused";
    const code = refused ? refusalCode(cause) : undefined,
      // Main says of its own answers that it sent nothing. The Collection's rules can use the same codes.
      turnedAway = refused && "nothingSent" in cause && cause.nothingSent === true ? code : null,
      offline = turnedAway === "offline";
    if (turnedAway === "let_go") {
      // Another window let go of it, and nothing ran.
      letGoElsewhere([write.key]);
    } else if (turnedAway === "moved") {
      // The Collection moved to a server since its page read it, and nothing ran. The page reads it there, and the change goes once this computer keeps it.
      this.unsend(flight, write);
      if (write.doubted) write.state = "unconfirmed";
      this.moved = true;
      for (const page of this.pages) page.host?.describe();
      // With no page open, only the person can have one read it.
      if (!open) this.remind(true);
    } else if (turnedAway === "other_account") {
      // Main had no session of this change's account, and nothing ran. When it has said since that there is one, the change goes on.
      this.unsend(flight, write);
      this.turnedAway = flight.session === this.sessions;
      this.sessionOut();
    } else if (turnedAway === "let_go_full") {
      // Main can't say whether another window let go of it until dohc restarts, and an earlier try may have run.
      this.cannotConfirm(write, cause);
    } else if (offline && !write.doubted) {
      if (rules.allowOfflineQueue) {
        // The connection never opened, so the server ran nothing. Keep this write and all later unsent ones queued until reconnect.
        this.unsend(flight, write);
        this.holdAllUnsentOffline();
      } else {
        // This computer refused the change, as the Collection's server is out of reach: nothing ran, and the changes after it would meet the same.
        this.outcome();
        const reason = cause instanceof Error && cause.message ? cause.message : OFFLINE;
        this.drop(write, reason, { refused: true });
        this.refuseUnsent(reason, false);
        if (!write.undo)
          reports?.onError(open ? reason : `${rules.tableName}: ${reason}`, cause, null);
      }
    } else if (
      write.undo &&
      write.doubted &&
      !offline &&
      (turnedAway !== null || code === "undo_unsupported")
    ) {
      // Neither main nor an older relay could check the earlier attempt's receipt.
      this.cannotConfirm(write, new Error(UNDO_UNCONFIRMED));
    } else if (write.undo && refused && !offline) {
      const reason =
        code === "stale_record"
          ? STALE_UNDO
          : code === "undo_unsupported" && cause instanceof Error
            ? cause.message
            : UNDO_REFUSED;
      this.drop(write, reason, { refused: true });
    } else if (code === "stale_record" && write.record) {
      this.outcome();
      // Theirs came after the version the host was sent.
      this.conflicted(write, (write.sent ?? write.read ?? write.baseVersion) + 1);
    } else if (refused && !offline) {
      this.outcome();
      this.drop(
        write,
        cause instanceof Error && cause.message ? `${REFUSED} ${cause.message}` : REFUSED,
        { refused: true, denied: true },
      );
      reports?.onError(
        open
          ? REFUSED
          : `The Collection ${rules.tableName} refused the change. Open it to check its records.`,
        cause,
        null,
      );
    } else if (isCollectionRulesReplaced(cause)) {
      // The host ran nothing this time: the request names rules it has replaced, so the same request can never save.
      // The host checks the rules before it looks for the request's receipt, so an earlier try with no answer may still have run.
      this.outcome();
      this.forget(write);
      this.drop(write, RULES_CHANGED, {
        ranNothing: !write.doubted,
        keep: true,
        denied: !write.doubted,
      });
      if (!write.undo)
        reports?.onError(
          open
            ? "The Collection's rules changed. Check the records before making another change."
            : write.doubted
              ? `The rules of ${rules.tableName} changed before dohc could confirm a change. Open it to check its records.`
              : `The rules of ${rules.tableName} changed, so dohc did not save the change. Open it to check its records.`,
          cause,
          null,
        );
      for (const page of this.pages) page.host?.describe();
    } else {
      // The refused connection's words say the change didn't save, which only this try proves.
      this.cannotConfirm(write, offline ? new Error(NOT_CONFIRMED) : cause);
      // A try of this change before the refused one may have run, so it keeps its Try again; the changes after it wait or are refused.
      if (offline) {
        if (rules.allowOfflineQueue) this.holdAllUnsentOffline();
        else
          this.refuseUnsent(
            cause instanceof Error && cause.message ? cause.message : OFFLINE,
            false,
          );
      }
    }
    this.changed();
    this.pump();
  }

  /**
   * A record's version as a read gave it, after a receipt that gave none. The changes that waited for that read
   * start from it, whatever version their pages showed: nothing else says what the record's version is. A change
   * made after the read starts from what its own page showed, as any change does. So does one this computer kept
   * since before dohc started: the record may show a newer change by now, which it must not save over.
   */
  private read(row: TransactionalRow, seq: number): Known {
    const key = JSON.stringify(row.id);
    for (const write of this.writes.filter(
      (each) => each.record?.key === key && !each.restored && !each.undo,
    )) {
      // The version may already hold a value its person has not seen, which it must not replace.
      const unseen = Object.entries(write.seen ?? {}).some(
        ([fieldId, seen]) =>
          Object.hasOwn(row.values, fieldId) &&
          !this.knows(key, fieldId, row.values[fieldId]!, seen),
      );
      if (unseen && !write.request) this.conflicted(write, row.version);
      else write.read = row.version;
    }
    return { version: row.version, seq, steps: new Map() };
  }

  /** Another change to the record came first, at `since` or later, so this one did not save. */
  private conflicted(write: QueuedWrite, since: number): void {
    const deletes = write.kind === "delete",
      reason = deletes ? CHANGED_BEFORE_DELETE : RECORD_CHANGED;
    this.drop(write, reason, { refused: true, conflict: since, denied: true });
    // A later change of theirs took its place, so there is nothing of it to deal with.
    const kept = [...(this.held.get(write.record!.key)?.values() ?? [])].some(
      (held) => held.id === write.id,
    );
    if (!deletes && !kept) return;
    const words = deletes ? `dohc did not delete ${recordOf(write)}. ${reason}` : reason;
    // The row goes with the value: once the person deals with it, or a read shows the same one.
    this.reports()?.onError(
      this.pages.size > 0 ? words : `${this.rules!.tableName}: ${words}`,
      new Error(words),
      null,
      deletes ? undefined : this.identity(write),
    );
  }

  /** The person's own unsaved value that a cell shows, if it shows one: their newest change to it, or a value kept on it. */
  private own(recordKey: string, fieldId: string): Pick<Held, "seen" | "base"> | null {
    const held = this.held.get(recordKey)?.get(fieldId),
      write = this.writes.findLast(
        (each) => each.record?.key === recordKey && Object.hasOwn(each.values, fieldId),
      );
    if (write && write.order > (held?.order ?? 0))
      return { seen: write.seen?.[fieldId], base: write.read ?? write.baseVersion };
    // A refused value stands beside the stored one, which the cell shows.
    return held && !held.refused ? held : null;
  }
  /** Whether a stored value is one the person knows: the one they saw, one they saved here, or one of theirs on its way. */
  private knows(
    recordKey: string,
    fieldId: string,
    stored: AppBackendJson,
    seen: AppBackendJson,
  ): boolean {
    const saved = this.saved.get(recordKey)?.get(fieldId);
    return (
      sameValue(stored, seen) ||
      (saved !== undefined && sameValue(stored, saved.value)) ||
      this.writes.some(
        (write) =>
          write.record?.key === recordKey &&
          write.request !== undefined &&
          Object.hasOwn(write.values, fieldId) &&
          sameValue(stored, write.values[fieldId]!.value),
      )
    );
  }

  /** Takes back a request still being saved, which has not gone. */
  takeBackUnhanded(): void {
    const out = this.flight;
    if (out?.write && !out.handed) this.unsend(out, out.write);
  }
  /**
   * Drops every change not yet sent, as an offline copy sends nothing and dohc keeps nothing to send later.
   * A change that may have run goes back to the person, with its Try again.
   */
  private refuseUnsent(reason: string, report = true): void {
    this.takeBackUnhanded();
    const unsent = this.writes.filter((write) => write.state === "queued");
    if (unsent.length === 0) return;
    let dropped = false;
    for (const write of unsent)
      if (write.doubted || write.request) this.cannotConfirm(write, new Error(NOT_CONFIRMED));
      else {
        if (!write.undo) dropped = true;
        this.drop(write, reason, { refused: true });
      }
    if (dropped && report && this.rules)
      this.reports()?.onError(
        this.pages.size > 0 ? reason : `${this.rules.tableName}: ${reason}`,
        new Error(reason),
        null,
      );
    this.changed();
  }

  /** Drops a change that was never sent, and says so when no page is open to show why. */
  private dropUnsent(write: QueuedWrite, reason: string, rules: WriteQueueRules): void {
    this.drop(write, reason, { ranNothing: !write.doubted, keep: true, denied: !write.doubted });
    if (!write.undo && this.pages.size === 0)
      this.reports()?.onError(
        `dohc did not save a change to ${rules.tableName}. Open it to check its records.`,
        new Error(reason),
        null,
      );
  }

  private reportUndoFailure(reason: string, uncertain: boolean): void {
    const words = undoFailure(reason, uncertain);
    this.reports()?.onError(
      this.pages.size ? words : `${this.rules!.tableName}: ${words}`,
      new Error(words),
      null,
    );
  }

  /** Whether a change to the cell made after `order`, sent or kept, took its place. */
  private replaced(order: number, key: string, fieldId: string): boolean {
    return (
      (this.held.get(key)?.get(fieldId)?.order ?? 0) > order ||
      this.writes.some(
        (later) =>
          !later.undo &&
          later.order > order &&
          later.record?.key === key &&
          Object.hasOwn(later.values, fieldId),
      )
    );
  }

  /**
   * Takes a change out for good. What the person gave stays for them: in a
   * page's form that shows why, on its cells, or, for a new record or a
   * deletion, in the page's list. `ranNothing`: the host answered that it
   * did not run the change. `keep`: neither the rules nor the person turned
   * it down, so this computer keeps it until the person lets go of it.
   * `conflict`: another change to the record came first.
   * `denied`: see the host's own.
   */
  private drop(
    write: QueuedWrite,
    reason: string,
    {
      refused = false,
      ranNothing = refused,
      keep = false,
      conflict,
      denied = false,
    }: {
      refused?: boolean;
      ranNothing?: boolean;
      keep?: boolean;
      conflict?: number;
      denied?: boolean;
    } = {},
  ): void {
    // Prior values belong only to the receipt. Never offer them as a draft or a conflict's Use mine.
    if (write.undo) {
      this.remove(write);
      this.outcome();
      this.reportUndoFailure(reason, !ranNothing && write.doubted === true);
      return;
    }
    // Kept, it never goes by itself again: the person was told that it did not save.
    const entry =
        keep && this.rules?.saveChanges ? this.entryOf({ ...write, doubted: true }) : null,
      listed = entry !== null || write.restored === true,
      doubted = !ranNothing && write.doubted === true;
    const at = this.writes.indexOf(write);
    if (at >= 0) this.writes.splice(at, 1);
    if (!entry) settle(write.key);
    this.retire(write.id);
    // Its Try again in Notices has nothing left to send.
    this.reports()?.onSettled?.(this.identity(write));
    // The page that made the change shows how it ended. Another page takes it, as by opening a new record's form again, only once that page has closed.
    const from = this.madeBy.get(write),
      maker = from && [...this.pages].find((page) => page.view === from);
    const given = Object.keys(write.values);
    const latest = given.filter(
      (fieldId) => !write.record || !this.replaced(write.order, write.record.key, fieldId),
    );
    if (denied && (latest.length || !given.length)) maker?.host?.denied?.(write, latest);
    if (
      maker
        ? maker.host?.dropped(write, reason, refused, listed)
        : [...this.pages].some((page) => page.host?.dropped(write, reason, refused, listed))
    )
      return settle(write.key);
    if (entry) this.kept.set(write.key, entry);
    if (write.kind === "delete") {
      // A deletion leaves no value behind, so one that did not happen stays for the person: one never sent, or one the host did not run.
      // One that may have happened does not stay, and neither does one whose record is gone, as the person asked.
      const { key, id } = write.record!;
      if (!doubted && reason !== RECORD_GONE)
        this.deletions = [
          ...this.deletions.filter((kept) => kept.recordKey !== key),
          {
            id: write.id,
            key: write.key,
            recordKey: key,
            recordId: id,
            name: recordOf(write),
            reason,
          },
        ];
      return;
    }
    const fields = Object.entries(write.values);
    if (fields.length === 0) return;
    // A change that was sent may have saved, unless the host answered that it ran nothing.
    const doubt = doubted ? { uncertain: true as const } : {};
    if (!write.record) {
      this.records.push({ id: write.id, key: write.key, values: write.values, reason, ...doubt });
      return;
    }
    const { key, id } = write.record;
    for (const [fieldId, typed] of fields) {
      // A later change to the cell, or a later value kept on it, replaced this one.
      if (this.replaced(write.order, key, fieldId)) continue;
      const fieldName =
        this.rules?.fields.find((field) => field.fieldId === fieldId)?.name ?? typed.under.name;
      const seen = write.seen?.[fieldId];
      this.release(key, fieldId);
      put(this.held, key, fieldId, {
        id: write.id,
        order: write.order,
        key: write.key,
        recordId: id,
        name: recordOf(write),
        fieldName,
        value: typed.value,
        reason,
        ...doubt,
        ...(refused ? { refused: true as const } : {}),
        ...(conflict !== undefined
          ? { conflict: true as const, notice: this.identity(write) }
          : {}),
        ...(seen !== undefined ? { seen } : {}),
        base: conflict ?? write.read ?? write.baseVersion,
      });
    }
  }

  retire(id: number): void {
    for (const listener of this.retiredListeners) listener(id);
  }

  /** Works out each cell's status again, keeps the object of each one that did not change, and tells the listeners. */
  private changed(): void {
    this.joinOthers();
    this.settleCleared();
    if (this.parked) this.leaveToFile();
    const next: CellMap<Shown> = new Map();
    const show = (
      record: string,
      field: string,
      signature: unknown[],
      status: () => TableCellStatus,
    ) => {
      const text = JSON.stringify(signature),
        before = this.shown.get(record)?.get(field);
      put(
        next,
        record,
        field,
        before?.signature === text ? before : { signature: text, status: status() },
      );
    };
    for (const [record, fields] of this.held)
      for (const [field, held] of fields) {
        const { id, value, reason, refused, conflict, seen } = held;
        show(record, field, ["refused", id, value, reason, refused, conflict, seen], () => ({
          state: "refused",
          value: held.value as CollectionValue,
          reason: held.reason,
          ...(held.refused ? { stored: true as const } : {}),
          ...(held.conflict ? { conflict: true as const } : {}),
          ...(held.refused || seen === undefined ? {} : { seen: seen as CollectionValue }),
          dismiss: () => this.dismiss(record, field),
        }));
      }
    // Later changes to a cell show over earlier ones. A record's first change dohc could not confirm holds the rest.
    const blocked = new Set<string>(),
      waits = new Map<number, string>();
    const heldOffline = this.isHeldOffline();
    const offlineReason = this.rules?.signedOut
      ? WAITING_SIGN_IN
      : this.rules?.updateFailed
        ? WAITING_UPDATE
        : waitingOffline(this.rules?.offlineHost);
    for (const write of this.writes) {
      const record = write.record?.key;
      const behind = record !== undefined && blocked.has(record);
      if (write.state === "unconfirmed" && record !== undefined) blocked.add(record);
      const reason =
        write.state === "unconfirmed" && !behind
          ? null
          : behind
            ? WAITING_BEHIND
            : record !== undefined && this.unknown.get(record)?.stuck
              ? WAITING_READ
              : this.expired && write.state === "queued"
                ? WAITING_EXPIRED
                : this.moved && write.state === "queued"
                  ? WAITING_MOVED
                  : heldOffline && write.state === "queued" && !write.request
                    ? offlineReason
                    : undefined;
      if (typeof reason === "string") waits.set(write.id, reason);
      // An Undo never waits for longer than the save it was pressed in.
      if (write.undoNext && write.undoNext.revisionSha256 !== this.rules?.revisionSha256) {
        write.undoNext = undefined;
        this.reportUndoFailure(UNDO_RULES_CHANGED, false);
      } else if (reason !== undefined || this.stopped) write.undoNext = undefined;
      if (record === undefined) continue;
      for (const [field, typed] of Object.entries(write.values)) {
        // A value kept on the cell since shows over a change that was already on its way.
        if ((this.held.get(record)?.get(field)?.order ?? 0) > write.order) continue;
        const seen = write.seen?.[field],
          value = {
            value: typed.value as CollectionValue,
            ...(seen === undefined ? {} : { seen: seen as CollectionValue }),
            ...(write.undoNext ? { undone: true as const } : {}),
          };
        show(
          record,
          field,
          [
            reason === null ? "unconfirmed" : (reason ?? "pending"),
            write.id,
            typed.value,
            seen,
            write.undoNext !== undefined,
          ],
          () =>
            reason === null
              ? {
                  state: "unconfirmed",
                  ...value,
                  reason: write.undo ? UNDO_UNCONFIRMED : NOT_CONFIRMED,
                  retry: () => this.retry(write.id),
                  discard: () => this.discard(write.id),
                }
              : reason === undefined
                ? { state: "pending", ...value }
                : { state: "waiting", ...value, reason },
        );
      }
    }
    // A record with a change still queued keeps its version, which that change was made after.
    for (const [recordKey, known] of this.versions) {
      if (
        !this.writes.some((write) => write.record?.key === recordKey) &&
        [...this.pages].every((page) => page.seen >= known.seq)
      )
        this.versions.delete(recordKey);
    }
    this.shown = next;
    this.waits = waits;
    this.changes++;
    // A record that was read, or has no change left to wait for it, takes back the row its read left in Notices.
    const reports = this.reports();
    for (const key of [...this.unreadRows]) {
      if (this.unknown.get(key)?.stuck && this.writes.some((write) => write.record?.key === key))
        continue;
      this.unreadRows.delete(key);
      reports?.onSettled?.(this.recordRow(key));
    }
    this.remind();
    if (this.rules?.saveChanges) this.file.sync();
    for (const listener of [...this.listeners]) listener();
    this.pruneIfEmpty();
    tellTableChanges();
  }

  /** With no page open and nothing left to keep it goes, and so does a signed-out copy. Its file does what is left. */
  private pruneIfEmpty(): void {
    if (this.pages.size > 0 || !(this.copy || this.holdsNothing())) return;
    const { file } = this;
    queues.delete(this);
    file.prune();
  }

  /** Stays in the list while a page is open or it holds anything. */
  private retain(): void {
    queues.add(this);
  }
}

const saveListeners = new Set<(saved: { workspaceId: string; datasetId: string }) => void>();
/** Hears of each change as its Collection confirms it, also once every page of the table has closed. */
export function subscribeToSaves(
  listener: (saved: { workspaceId: string; datasetId: string }) => void,
): () => void {
  saveListeners.add(listener);
  return () => void saveListeners.delete(listener);
}

const openQueues = () => [...queues].filter((queue) => !queue.parked);
const desksOf = (scope: string) =>
  openQueues().filter((queue) => queue.scope === scope && !queue.copy);
/**
 * A table's queue for the account whose lists are open: the one its other pages share, or a new one. A render
 * that never commits leaves an empty queue here until a page of its table opens and closes.
 */
export function writeQueueFor(scope: string): WriteQueue {
  const [queue = new WriteQueue(scope)] = desksOf(scope);
  queues.add(queue);
  return queue;
}
/** False while the account has two queues of the table that can't become one yet. No page of it opens until then. */
export const tableReady = (scope: string): boolean => desksOf(scope).length < 2;
export { subscribeToTableChanges } from "./tableFile";
export interface TableRisk {
  key: string;
  label: string;
  reason: string;
  /** Its answer may come in a moment, so quitting waits a little for it. */
  settling: boolean;
  safe?: true;
  discard?: () => void;
}
export type TableDelivery = "attention" | "waiting" | "pending" | null;
export function tableDelivery(workspaceId: string): TableDelivery {
  let result: TableDelivery = null;
  for (const each of [...tableFiles(), ...openQueues()]) {
    const state = each.delivery(workspaceId);
    if (state === "attention") return state;
    if (state === "waiting" || !result) result = state;
  }
  return result;
}
/** Whether this window knows more of the table's changes than their file does. */
export function holdsTable(workspaceId: string, datasetId: string, tableId: string): boolean {
  return desksOf(JSON.stringify([workspaceId, datasetId, tableId])).some(
    (queue) => queue.knowsFile,
  );
}
export function showTableChanges(workspaceId: string): void {
  for (const queue of openQueues()) queue.showChanges(workspaceId);
}
export function tableChangesAtRisk() {
  return [...tableFiles(), ...openQueues()].flatMap((each) => each.atRisk());
}
/** Waits, at most `ms`, until the changes of every workspace but `except` are on this computer, while main still takes their saves. */
export async function settleTableSaves(except: string, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all(tableFiles().map((file) => file.settled(except))),
    new Promise((resolve) => (timer = setTimeout(resolve, ms))),
  ]);
  clearTimeout(timer);
}
holdAccountWork({
  park(account) {
    for (const queue of queues) if (queue.account === account) queue.park();
    // Their notices go with the account's own. What still holds is said again once lists open.
    for (const file of tableFiles()) file.quiet();
  },
  claim(account) {
    for (const queue of queues) if (!queue.copy) queue.account ??= account;
  },
  opened() {
    renewTableFiles(true);
    for (const queue of [...queues]) queue.resumeAccount();
  },
  changed(now, before) {
    const open = openQueues();
    // Another relay address has a file of its own, so what waits for its save waits for one there.
    if (now.relay !== before.relay) {
      for (const queue of open) queue.takeBackUnhanded();
      renewTableFiles(false);
    }
    for (const queue of open) queue.accountChanged();
    for (const file of tableFiles()) file.accountChanged();
  },
  parked: () =>
    [...tableFiles(), ...[...queues].filter((queue) => queue.parked)].flatMap((each) =>
      each.parkedWork(),
    ),
});
/** Whether a table has a queue, for tests of when one goes. */
export function hasWriteQueueForTests(scope: string): boolean {
  return [...queues].some((queue) => queue.scope === scope);
}
// Main takes a workspace's requests again: its tables' queues say what needs the person, and send what waited.
onCollectionChangesResumed((workspaceId) => {
  for (const each of [...tableFiles(), ...queues]) each.resume(workspaceId);
});
/** Tests start without changes an earlier test's page kept, and with no shell open. */
export function resetWriteQueuesForTests(): void {
  resetTableFilesForTests();
  closeCollectionChangeShellsForTests();
}
