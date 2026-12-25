import { parseAppBackendJson, type AppBackendJson } from "@dohc/security-contract/app-backend";
import type { DatasetOperation } from "@dohc/security-contract/dataset";
import type { TableCellStatus, TableCellStatuses } from "@dohc/collection-views/table";
import type { CollectionRecord, CollectionValue } from "@dohc/workspace-contracts";
import { isCollectionRulesReplaced } from "../ipc/errorWords";
import {
  MAX_OFFLINE_WRITES_PER_TABLE,
  type OfflineCollectionWritesRead,
  type PersistedOfflineWrite,
} from "../ipc/offlineCollectionWritesContract";
import {
  closeCollectionChangeShellsForTests,
  collectionChangeShell,
  collectionChangesAdmitted,
  onCollectionChangesResumed,
  type CollectionChangeReports,
} from "./collectionChangeShells";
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

/** One change the person made to a Data Collection, from when they made it until its host confirms or refuses it. */
export interface QueuedWrite {
  /** Rises with each change. The table knows a cell's saved edits by it. */
  readonly id: number;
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
  state: "queued" | "sending" | "unconfirmed";
  /** True while this write belongs to the owner's durable offline queue until confirmed, dropped, or discarded. */
  offlineQueued?: boolean;
  /** A send ended with no answer, so the change may have run, whatever a later try answers. */
  doubted?: boolean;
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
  /** True when the owner's copy is currently signed out (keeps already-queued writes waiting instead of dropping them). */
  signedOut?: boolean;
  /** True when the owner's copy failed to catch up (keeps already-queued writes waiting instead of dropping them). */
  updateFailed?: boolean;
  /** Host name shown in offline waiting copy. */
  offlineHost?: string;
  /** Durably saves offline-queued writes to the owner's copy folder. */
  persistOfflineWrites?(writes: readonly PersistedOfflineWrite[]): Promise<void> | void;
  /** Verifies server reachability and hostEpoch before replaying offline-queued writes. */
  verifyOfflineReplay?(): Promise<
    Pick<OfflineCollectionWritesRead, "hostEpochMismatch" | "serverOnline">
  >;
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
   */
  dropped(write: QueuedWrite, reason: string, refused: boolean): boolean;
  /**
   * The answer to a change this page made was no, for a reason of the change's own. Never for one
   * that found no connection or may have saved. `fields` leaves out what the person has replaced since.
   */
  denied?(write: QueuedWrite, fields: readonly string[]): void;
  unconfirmed(write: QueuedWrite): void;
  /** An in-flight write moved into the offline queue after a never-sent refusal, so a waiting form can close. */
  queuedOffline?(write: QueuedWrite): void;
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
  /** Call when a read of records starts, and pass what it returns to `readShown`. A saved offline page shows no change. */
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
const WAITING_BEHIND = "Waiting for an earlier change to this record";
const WAITING_OFFLINE = "Waiting to sync when back online";
const waitingOffline = (host?: string) =>
  host ? `Waiting to sync when ${host} is reachable` : WAITING_OFFLINE;
const WAITING_SIGN_IN = "Waiting for you to sign in to sync";
const WAITING_UPDATE = "Waiting for dohc to update this Collection's copy";
const HOST_EPOCH_RESET =
  "The Collection's server copy was reset while you were offline. Check the records before saving again.";
/** What an offline copy says of a change it did not send. dohc keeps no change to send later. */
const OFFLINE =
  "dohc did not save this change. This Collection is read-only until it is back online.";
const WAITING_READ = "Waiting for dohc to read this record again";
export const RULES_DISALLOW =
  "The Collection's rules no longer allow this change, so dohc did not save it.";
const FIELD_CHANGED =
  "This field changed, so dohc did not save this value. Enter a value the field takes.";
const FIELD_REMOVED = "This field was removed, so dohc did not save this value.";
const RULES_CHANGED =
  "The Collection's rules changed before dohc confirmed this change. Check the record, then make the change again.";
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
  recordId: string | number;
  name: string;
  fieldName: string;
  value: AppBackendJson;
  reason: string;
  uncertain?: true;
  /** The Collection refused the change, so its cell shows the stored value. */
  refused?: true;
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
/** One of the queue's own confirmed changes to a record: the version it was sent with, and the version its receipt gave. */
type Step = { sent: number; version: number; seq: number };
/**
 * What the queue knows of a record's version: the latest one, and each step its own confirmed changes took to
 * it, from the version a change was sent with to the version that change left.
 */
type Known = { version: number; seq: number; steps: Map<number, number> };
/** The version `steps` lead to from `version`: the record as the queue's own changes left it, and no further. */
function after(steps: ReadonlyMap<number, number> | undefined, version: number): number {
  for (
    let next = steps?.get(version);
    next !== undefined && next > version;
    next = steps!.get(version)
  )
    version = next;
  return version;
}
type Shown = { signature: string; status: TableCellStatus };
/** The one request in flight: a change, or a read of one record for its version. */
type Flight = { abort: AbortController; revisionSha256: string; write?: QueuedWrite };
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
  private rules: WriteQueueRules | null = null;
  /** The page that gave them, which may always give them again. */
  private rulesFrom: Page | null = null;
  /** The page that made each change, which hears first what became of it. */
  private readonly madeBy = new WeakMap<QueuedWrite, WriteQueuePage>();
  private readonly widgets = new WeakMap<QueuedWrite, SeenWidget>();
  /** The table's row in Notices for the changes that need the person, as its words and whether it offers Try again. Null while Notices holds none. */
  private reminded: string | null = null;
  /** The shell whose Notices hold that row and the rows below. A shell that opens later starts with none. */
  private filedIn: CollectionChangeReports | undefined;
  /** The changes dohc could not confirm that have a row of their own there, which the table's row leaves out. */
  private ownRows = new WeakSet<QueuedWrite>();
  /** The records with a row there for a read that failed or can't run, by key. */
  private readonly unreadRows = new Set<string>();
  private readonly pages = new Set<Page>();
  private nextId = 1;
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
  private persistenceReady = false;
  private epochVerified = false;
  private verifyingEpoch: Promise<void> | null = null;
  private hadPersistedEntries = false;
  private readonly retiredKeys = new Set<string>();
  private readonly persistedKeys = new Set<string>();
  private lastPersistedJson: string | null = null;
  private readonly persistInFlight = new Set<number>();
  private persistSeq = 0;
  private persistFailed = false;

  constructor(private readonly scope: string) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  /** Rises whenever anything the queue shows changes. */
  readonly version = (): number => this.changes;
  /** Tells the table which changes will never save, so it forgets what it carried for them. */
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
      this.persistFailed ||
      this.held.size ||
      this.records.length ||
      this.deletions.length ||
      this.writes.some((write) => write.state === "unconfirmed")
    )
      return "attention";
    if (this.waits.size || this.offlineQueuedCount()) return "waiting";
    return this.writes.length || this.persistInFlight.size ? "pending" : null;
  }

  showChanges(workspaceId: string): void {
    if (this.rules?.workspaceId === workspaceId) this.remind(true);
  }
  /** The id the next change gets. */
  get nextWrite(): number {
    return this.nextId;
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
        let lowest = this.nextId;
        for (const write of this.writes)
          if (write.record?.key === record.id && Object.hasOwn(write.values, field))
            lowest = Math.min(lowest, write.id);
        const settled = page.settled.get(record.id)?.get(field);
        if (settled) lowest = Math.min(lowest, settled.id);
        return lowest - 1;
      },
      sync: (host) => {
        const was = this.rules;
        page.host = host;
        // Another page's rules replace the queue's only when they are newer, or as new once the page that gave the queue's has closed.
        const givenByOpenPage = this.rulesFrom !== null && this.pages.has(this.rulesFrom);
        if (
          was &&
          this.rulesFrom !== page &&
          (host.revision < was.revision || (host.revision === was.revision && givenByOpenPage))
        )
          return;
        this.rules = host;
        this.rulesFrom = page;
        if (host.offline) this.epochVerified = false;
        if (was && was.offline && !host.offline) this.offlineHeld = false;
        if (
          was &&
          (was.offline !== host.offline ||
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
        // A page that opens reads its records afresh.
        page.seen = this.seq;
        this.retain();
        for (const pending of this.unknown.values()) pending.stuck = false;
        // The rules may have changed since a page last gave them.
        this.rulesChanged();
        return () => {
          this.pages.delete(page);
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
      readStarted: () => (page.host?.offline ? -1 : this.seq),
      confirmed: (token, recordKey, shown) => {
        const values: Record<string, AppBackendJson> = {};
        for (const [fieldId, settled] of page.settled.get(recordKey) ?? [])
          if (settled.seq <= token) values[fieldId] = settled.status.value as AppBackendJson;
        const steps = new Map(
          (page.steps.get(recordKey) ?? [])
            .filter((step) => step.seq <= token)
            .map((step) => [step.sent, step.version]),
        );
        return { values, version: after(steps, shown) };
      },
      readShown: (token, rows) => {
        page.readAsked = false;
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

  /** Adds a change after every change made before it. `from`: the page that made it. */
  enqueue(
    change: {
      kind: QueuedWrite["kind"];
      record: Pick<TransactionalRow, "id" | "version"> | null;
      name?: string;
      operationId: string;
      values?: Record<string, Typed>;
      label: string;
      undo?: boolean;
      seen?: Record<string, AppBackendJson>;
    },
    from?: WriteQueuePage,
  ): number {
    const record = change.record
      ? { id: change.record.id, key: JSON.stringify(change.record.id) }
      : null;
    const queuedOffline = this.isHeldOffline();
    const write: QueuedWrite = {
      id: this.nextId++,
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
      state: "queued",
      ...(queuedOffline ? { offlineQueued: true } : {}),
    };
    if (from) this.madeBy.set(write, from);
    const widget = [...this.pages].find((page) => page.view === from)?.host?.widget;
    if (widget) this.widgets.set(write, widget);
    if (queuedOffline && this.serializeOfflineWrites().length >= MAX_OFFLINE_WRITES_PER_TABLE) {
      const actual = this.serializeOfflineWrites().length + 1;
      const reason = `Offline queue limit exceeded: maximum ${MAX_OFFLINE_WRITES_PER_TABLE} queued changes per table (got ${actual}).`;
      this.drop(write, reason, { refused: true, denied: true });
      this.reports()?.onError(reason, new Error(reason), null);
      this.retain();
      this.changed();
      return write.id;
    }
    // A new change to a cell replaces the value dohc did not save there.
    if (record) for (const fieldId of Object.keys(write.values)) this.release(record.key, fieldId);
    // A new deletion of a record replaces the one that did not happen.
    if (record && write.kind === "delete")
      this.deletions = this.deletions.filter((kept) => kept.recordKey !== record.key);
    this.writes.push(write);
    this.retain();
    this.changed();
    this.pump();
    return write.id;
  }
  /** A change that saves nothing, such as a value the cell already has. */
  skip(): number {
    return this.nextId++;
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
    }: { name?: string; conflict?: boolean; seen?: AppBackendJson; base?: number } = {},
  ): number {
    const id = this.nextId++,
      key = JSON.stringify(row.id);
    this.release(key, field.fieldId);
    put(this.held, key, field.fieldId, {
      id,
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
    this.outcome();
    if (write.record) this.forget(write.record.key);
    this.drop(write, DISCARDED);
    this.changed();
    this.pump();
  }
  /** Gives up an unsent change queued while offline, before it ever reaches the host. */
  discardQueued(id: number): void {
    const write = this.find(id);
    if (!write || write.state !== "queued" || write.request) return;
    const at = this.writes.indexOf(write);
    if (at >= 0) this.writes.splice(at, 1);
    this.retiredKeys.add(write.key);
    this.retire(write.id);
    this.reports()?.onSettled?.(this.identity(write));
    this.changed();
  }
  private toQueuedWrite(entry: PersistedOfflineWrite): QueuedWrite {
    const restoredRequest = entry.sentRequest;
    const uncertain = entry.uncertain === true || restoredRequest !== undefined;
    return {
      id: this.nextId++,
      kind: entry.kind,
      record: entry.record,
      name: entry.name,
      operationId: entry.operationId,
      values: entry.values,
      baseVersion: entry.baseVersion,
      ...(entry.sent !== undefined ? { sent: entry.sent } : {}),
      key: entry.key,
      label: entry.label,
      undo: entry.undo,
      state: uncertain ? "unconfirmed" : "queued",
      offlineQueued: true,
      ...(uncertain ? { doubted: true } : {}),
      ...(restoredRequest ? { request: restoredRequest } : {}),
    };
  }
  private rejectOfflineForEpochReset(): void {
    const queued = this.writes.filter((write) => write.offlineQueued);
    if (queued.length === 0) return;
    this.outcome();
    for (const write of queued) {
      const ranNothing = !write.doubted && !write.request;
      this.drop(write, HOST_EPOCH_RESET, { refused: true, ranNothing });
    }
    this.lastPersistedJson = null;
    this.changed();
  }
  /** Clears in-memory offline-queued writes on cloud session changes so another account never sees them. */
  clearOfflineSessionState(): void {
    const offline = this.writes.filter((write) => write.offlineQueued);
    if (
      offline.length === 0 &&
      !this.persistenceReady &&
      this.persistedKeys.size === 0 &&
      !this.hadPersistedEntries &&
      !this.persistFailed
    )
      return;
    if (this.flight?.write?.offlineQueued) {
      this.flight.abort.abort();
      this.flight = null;
    }
    for (const write of offline) {
      const at = this.writes.indexOf(write);
      if (at >= 0) this.writes.splice(at, 1);
      this.retire(write.id);
      this.reports()?.onSettled?.(this.identity(write));
    }
    this.persistSeq++;
    this.persistInFlight.clear();
    this.persistFailed = false;
    this.offlineHeld = false;
    this.persistenceReady = false;
    this.epochVerified = false;
    this.verifyingEpoch = null;
    this.hadPersistedEntries = false;
    this.retiredKeys.clear();
    this.persistedKeys.clear();
    this.lastPersistedJson = null;
    this.changed();
  }
  /** Restores durably saved offline writes from the owner's copy folder without duplicating active or finished ones. */
  hydrateOfflineWrites(
    entries: readonly PersistedOfflineWrite[],
    options?: { hostEpochMismatch?: boolean },
  ): void {
    this.persistenceReady = true;
    const seen = new Set(this.writes.map((write) => write.key));
    const fresh = entries.filter(
      (entry) => !seen.has(entry.key) && !this.retiredKeys.has(entry.key),
    );
    if (entries.length > 0) this.hadPersistedEntries = true;
    if (options?.hostEpochMismatch) {
      if (fresh.length > 0) {
        this.outcome();
        for (const entry of fresh) {
          this.retiredKeys.add(entry.key);
          const ranNothing = !entry.uncertain && !entry.sentRequest;
          this.drop(this.toQueuedWrite(entry), HOST_EPOCH_RESET, { refused: true, ranNothing });
        }
        this.retain();
      }
      this.rejectOfflineForEpochReset();
      this.lastPersistedJson = null;
      this.changed();
      return;
    }
    if (fresh.length > 0) {
      const restored = fresh.map((entry) => {
        this.persistedKeys.add(entry.key);
        return this.toQueuedWrite(entry);
      });
      const firstUnsent = this.writes.findIndex(
        (write) => write.state === "queued" && !write.request,
      );
      if (firstUnsent < 0) this.writes.push(...restored);
      else this.writes.splice(firstUnsent, 0, ...restored);
      if (this.writes.length === restored.length) {
        this.lastPersistedJson = JSON.stringify(this.serializeOfflineWrites());
      }
      this.retain();
      if (this.rules) {
        this.rulesChanged();
      } else {
        this.changed();
        this.pump();
      }
      return;
    }
    this.syncPersistence();
  }
  /** The number of unsent changes currently waiting to sync when back online. */
  offlineQueuedCount(): number {
    if (!this.isHeldOffline()) return 0;
    return this.writes.filter((write) => write.state === "queued" && !write.request).length;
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
          ...(heldOffline && write.state === "queued" && !write.request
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
    for (const record of this.records) waiting.push({ kind: "record", ...record });
    for (const { id, recordId, name, reason } of this.deletions)
      waiting.push({ kind: "deletion", id, recordId, name, reason });
    return waiting;
  }
  /** What quitting now would lose. A deletion that did not happen loses nothing. */
  atRisk() {
    const rules = this.rules,
      sends = !!rules && !rules.offline && collectionChangesAdmitted(rules.workspaceId);
    const risk = (id: number, what: string, reason: string, settling = false, kept = true) => ({
      key: `tx:${this.made}:${id}`,
      label: `${what} in ${rules?.tableName ?? "a Data Collection"}`,
      reason,
      settling,
      ...(kept ? { discard: () => this.letGo(id) } : {}),
    });
    const flushing: Array<{
      key: string;
      label: string;
      reason: string;
      settling: boolean;
      discard?: () => void;
    }> =
      this.persistInFlight.size > 0
        ? [
            {
              key: `tx:${this.made}:persist`,
              label: `Queued offline changes in ${rules?.tableName ?? "a Data Collection"}`,
              reason: "dohc is still saving queued offline changes to this device.",
              settling: true,
            },
          ]
        : this.persistFailed && this.hasPendingPersistenceRemoval()
          ? [
              {
                key: `tx:${this.made}:persist-removal`,
                label: `Removed offline changes in ${rules?.tableName ?? "a Data Collection"}`,
                reason:
                  "dohc could not update the saved offline changes on this device. Retry before closing so removed changes are not restored.",
                settling: false,
              },
            ]
          : [];
    return [
      ...flushing,
      ...this.writes.flatMap((write) => {
        const persisted =
          write.offlineQueued === true &&
          write.state === "queued" &&
          !write.request &&
          !write.doubted &&
          rules?.allowOfflineQueue &&
          rules.persistOfflineWrites &&
          this.persistedKeys.has(write.key) &&
          this.persistInFlight.size === 0;
        if (persisted) return [];
        if (write.kind === "delete" && !write.offlineQueued) return [];
        const what =
          write.kind === "delete"
            ? `Deletion of ${recordOf(write)}`
            : write.record
              ? `${Object.values(write.values)
                  .map((typed) => typed.under.name)
                  .join(", ")} of ${recordOf(write)}`
              : "New record";
        const waits = this.waits.get(write.id);
        if (write.state === "unconfirmed") return [risk(write.id, what, NOT_CONFIRMED)];
        if (write.offlineQueued && rules?.allowOfflineQueue) {
          const saving = this.persistInFlight.size > 0;
          return [risk(write.id, what, waits ?? NOT_SAVED, saving, !saving)];
        }
        return [risk(write.id, what, waits ?? NOT_SAVED, sends && !waits, false)];
      }),
      ...[...this.held.values()].flatMap((cells) =>
        [...cells.values()].map((held) =>
          risk(held.id, `${held.fieldName} of ${held.name}`, held.reason),
        ),
      ),
      ...this.records.map((record) => risk(record.id, "New record", record.reason)),
    ];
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
  private persistenceErrorIdentity(): string {
    return `collection-offline-save:${this.scope}`;
  }
  private serializeOfflineWrites(): PersistedOfflineWrite[] {
    return this.writes
      .filter((write) => write.offlineQueued === true)
      .map((write) => ({
        key: write.key,
        kind: write.kind,
        record: write.record,
        ...(write.name !== undefined ? { name: write.name.slice(0, 1050) } : {}),
        operationId: write.operationId,
        values: write.values,
        baseVersion: write.sent ?? write.read ?? write.baseVersion,
        ...(write.sent !== undefined ? { sent: write.sent } : {}),
        ...(write.state === "unconfirmed" || write.doubted || write.state === "sending"
          ? { uncertain: true as const }
          : {}),
        ...(write.request ? { sentRequest: write.request } : {}),
        label: write.label,
        undo: write.undo,
      }));
  }
  private hasPendingPersistenceRemoval(): boolean {
    if (!this.hadPersistedEntries && this.persistedKeys.size === 0) return false;
    const currentKeys = new Set(this.serializeOfflineWrites().map((entry) => entry.key));
    if (this.hadPersistedEntries && currentKeys.size === 0) return true;
    for (const key of this.persistedKeys) {
      if (!currentKeys.has(key)) return true;
    }
    return false;
  }
  private retryPersistence(): void {
    this.lastPersistedJson = null;
    this.persistFailed = false;
    this.syncPersistence();
    for (const listener of [...anyChange]) listener();
  }
  private syncPersistence(): void {
    const rules = this.rules;
    if (!rules?.allowOfflineQueue || !rules.persistOfflineWrites || !this.persistenceReady) return;
    const entries = this.serializeOfflineWrites();
    if (entries.length === 0 && !this.hadPersistedEntries && this.persistedKeys.size === 0) return;
    if (rules.signedOut && entries.some((entry) => !this.persistedKeys.has(entry.key))) return;
    const json = JSON.stringify(entries);
    if (json === this.lastPersistedJson) return;
    this.lastPersistedJson = json;
    if (entries.length > 0) this.hadPersistedEntries = true;
    const seq = ++this.persistSeq;
    const keys = entries.map((entry) => entry.key);
    this.persistInFlight.add(seq);
    let saving: Promise<void>;
    try {
      saving = Promise.resolve(rules.persistOfflineWrites(entries));
    } catch (error) {
      saving = Promise.reject(error);
    }
    saving
      .then(
        () => {
          if (this.persistSeq === seq) {
            this.persistFailed = false;
            this.persistedKeys.clear();
            for (const key of keys) this.persistedKeys.add(key);
            if (keys.length === 0) this.hadPersistedEntries = false;
            this.reports()?.onSettled?.(this.persistenceErrorIdentity());
          }
        },
        (error: unknown) => {
          if (this.persistSeq === seq) {
            this.persistFailed = true;
            this.lastPersistedJson = null;
            const message =
              error instanceof Error && error.message
                ? error.message
                : "dohc could not save queued offline changes on this device.";
            this.reports()?.onError(
              message,
              error,
              () => this.retryPersistence(),
              this.persistenceErrorIdentity(),
            );
          }
        },
      )
      .finally(() => {
        this.persistInFlight.delete(seq);
        this.pruneIfEmpty();
        for (const listener of [...anyChange]) listener();
      });
  }

  /**
   * Main admitted the session of the queue's workspace, so it takes the
   * workspace's requests again. One row in Notices says what here needs the
   * person, since no page may be open to show it, and the changes not sent
   * yet go on.
   */
  resume(workspaceId: string): void {
    if (this.rules?.workspaceId !== workspaceId) return;
    if (this.persistFailed) this.syncPersistence();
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
    const stale = this.writes.filter(
      (write) =>
        write.request &&
        (write.request.revision !== rules.revision ||
          write.request.revisionSha256 !== rules.revisionSha256),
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
        if (write.record) this.forget(write.record.key);
        this.drop(write, RULES_CHANGED);
      }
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

  /** The open shell of the queue's workspace. One that opened since the queue last looked holds none of the queue's rows. */
  private shell(): CollectionChangeReports | undefined {
    const shell = this.rules ? collectionChangeShell(this.rules.workspaceId) : undefined;
    if (shell !== this.filedIn) {
      this.filedIn = shell;
      this.reminded = null;
      this.ownRows = new WeakSet();
      this.unreadRows.clear();
    }
    return shell;
  }
  /** Where an outcome is reported: an open page, or with none open the shell of the queue's workspace while that is open. */
  private reports(): Pick<CollectionChangeReports, "onError" | "onSettled"> | undefined {
    const shell = this.shell();
    for (const page of this.pages) if (page.host) return page.host;
    return shell;
  }

  private pump(): void {
    const rules = this.rules;
    // Until main has admitted this workspace's session, it refuses the workspace's changes, so they wait unsent.
    if (rules?.offline || this.offlineHeld) {
      if (rules?.allowOfflineQueue) return;
      return this.refuseUnsent(OFFLINE);
    }
    if (
      !rules ||
      this.flight ||
      this.verifyingEpoch ||
      !collectionChangesAdmitted(rules.workspaceId)
    )
      return;
    const needsEpochCheck =
      !this.epochVerified &&
      rules.verifyOfflineReplay !== undefined &&
      this.writes.some((write) => write.offlineQueued && write.state === "queued");
    if (needsEpochCheck) {
      const verify = rules.verifyOfflineReplay!;
      const run = Promise.resolve()
        .then(() => verify())
        .then(
          (result) => {
            if (this.verifyingEpoch !== run) return;
            this.verifyingEpoch = null;
            if (result.hostEpochMismatch) {
              this.rejectOfflineForEpochReset();
              return;
            }
            if (!result.serverOnline) {
              this.offlineHeld = true;
              this.changed();
              return;
            }
            this.epochVerified = true;
            this.pump();
          },
          () => {
            if (this.verifyingEpoch !== run) return;
            this.verifyingEpoch = null;
            this.offlineHeld = true;
            this.changed();
          },
        );
      this.verifyingEpoch = run;
      return;
    }
    let waitsForRead = false,
      stuck = false;
    const blocked = new Set<string>();
    for (const write of [...this.writes]) {
      const key = write.record?.key;
      if (key !== undefined && blocked.has(key)) continue;
      if (write.state === "unconfirmed") {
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

  /** Why the rules now refuse a change made under earlier ones, or null. */
  private problem(write: QueuedWrite, rules: WriteQueueRules): string | null {
    const operation = rules.operations.find(
      (candidate) => candidate.operationId === write.operationId && !candidate.readOnly,
    );
    if (!operation) return RULES_DISALLOW;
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
    if (!write.request) {
      const problem = this.problem(write, rules);
      if (problem !== null) {
        this.dropUnsent(write, problem, rules);
        this.changed();
        return false;
      }
      // A value emptied under a field's old definition is empty in the new one's own way.
      const values = Object.fromEntries(
        Object.entries(write.values).map(([fieldId, typed]) => {
          const now = rules.fields.find((field) => field.fieldId === fieldId)!;
          return [
            fieldId,
            isEmptyValue(typed.value) && fieldShape(now) !== fieldShape(typed.under)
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
        ? after(this.versions.get(write.record.key)?.steps, write.read ?? write.baseVersion)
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
      };
    }
    write.state = "sending";
    const flight: Flight = {
      write,
      abort: new AbortController(),
      revisionSha256: write.request.revisionSha256,
    };
    this.flight = flight;
    this.changed();
    let answer: Promise<{ result: AppBackendJson }>;
    try {
      madeIn(write.request, this.widgets.get(write) ?? null);
      answer = rules.invoke(write.request, flight.abort.signal);
    } catch (cause) {
      answer = Promise.reject(cause);
    }
    answer.then(
      (response) => this.confirm(flight, write, response.result),
      (cause) => this.fail(flight, write, cause),
    );
    return true;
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
    const flight: Flight = { abort: new AbortController(), revisionSha256: rules.revisionSha256 };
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

  /** The record's version is not known until a read returns it. */
  private forget(recordKey: string): void {
    this.versions.delete(recordKey);
    this.unknown.set(recordKey, { seq: this.seq, lookup: false, stuck: false });
  }

  private confirm(flight: Flight, write: QueuedWrite, receipt: AppBackendJson): void {
    // A request the rules made stale changes nothing.
    if (this.flight !== flight) return;
    this.flight = null;
    const rules = this.rules!;
    const at = this.writes.indexOf(write);
    if (at >= 0) this.writes.splice(at, 1);
    this.retiredKeys.add(write.key);
    this.outcome();
    if (write.record) {
      const version = receiptVersion(write, receipt);
      if (version !== null) {
        // The receipt's version follows the one the change was sent with, and joins the steps that led there.
        const steps = new Map(this.versions.get(write.record.key)?.steps);
        if (write.sent !== undefined) steps.set(write.sent, version);
        this.versions.set(write.record.key, { version, seq: this.seq, steps });
      } else if (write.kind === "edit") this.forget(write.record.key);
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
            { sent: write.sent, version, seq: this.seq },
          ]);
    }
    // An open page shows its table's change. With none open, a notice in the workspace's open shell says the change saved, and in which Collection.
    if (this.pages.size === 0)
      collectionChangeShell(rules.workspaceId)?.onNotice?.(`${write.label} in ${rules.tableName}`);
    else for (const page of this.pages) page.host?.confirmed(write, receipt);
    // The row an earlier failure of this change left in Notices goes.
    this.reports()?.onSettled?.(this.identity(write));
    this.changed();
    this.pump();
  }

  private holdAllUnsentOffline(): void {
    this.offlineHeld = true;
    this.epochVerified = false;
    for (const candidate of this.writes) {
      if (candidate.state !== "queued" || candidate.request) continue;
      candidate.offlineQueued = true;
      for (const page of this.pages) page.host?.queuedOffline?.(candidate);
    }
    for (const page of this.pages) page.host?.describe();
  }
  private fail(flight: Flight, write: QueuedWrite, cause: unknown): void {
    if (this.flight !== flight) return;
    this.flight = null;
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
      offline = code === "offline";
    if (offline && !write.doubted) {
      if (rules.allowOfflineQueue) {
        // The connection never opened, so the server ran nothing. Keep this write and all later unsent ones queued until reconnect.
        write.request = undefined;
        write.sent = undefined;
        write.state = "queued";
        this.holdAllUnsentOffline();
      } else {
        // This computer refused the change, as the Collection's server is out of reach: nothing ran, and the changes after it would meet the same.
        this.outcome();
        const reason = cause instanceof Error && cause.message ? cause.message : OFFLINE;
        this.drop(write, reason, { refused: true });
        this.refuseUnsent(reason, false);
        reports?.onError(open ? reason : `${rules.tableName}: ${reason}`, cause, null);
      }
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
      if (write.record) this.forget(write.record.key);
      this.drop(write, RULES_CHANGED, { ranNothing: !write.doubted, denied: !write.doubted });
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
      write.state = "unconfirmed";
      write.doubted = true;
      // A try of this change before the refused one may have run, so it keeps its Try again; the changes after it wait or are refused.
      if (offline) {
        if (rules.allowOfflineQueue) {
          this.holdAllUnsentOffline();
        } else {
          this.refuseUnsent(
            cause instanceof Error && cause.message ? cause.message : OFFLINE,
            false,
          );
        }
      }
      if (reports) this.ownRows.add(write);
      for (const page of this.pages) page.host?.unconfirmed(write);
      const words = open
        ? NOT_CONFIRMED
        : `dohc could not confirm the change to ${rules.tableName}. Open it to check its records.`;
      // Try again sends the change only while it still waits, so a row left in Notices can't send it twice.
      // The refused connection's words say the change didn't save, which only this try proves.
      reports?.onError(
        words,
        offline ? new Error(words) : cause,
        () => this.retry(write.id),
        this.identity(write),
      );
    }
    this.changed();
    this.pump();
  }

  /**
   * A record's version as a read gave it, after a receipt that gave none. The changes that waited for that read
   * start from it, whatever version their pages showed: nothing else says what the record's version is. A change
   * made after the read starts from what its own page showed, as any change does.
   */
  private read(row: TransactionalRow, seq: number): Known {
    const key = JSON.stringify(row.id);
    for (const write of this.writes.filter((each) => each.record?.key === key)) {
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
    if (write && write.id > (held?.id ?? 0))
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

  /**
   * Drops every change not yet sent, as an offline copy sends nothing and dohc keeps nothing to send later.
   * A change sent before, waiting to go again, may have run, so it keeps its Try again.
   */
  private refuseUnsent(reason: string, report = true): void {
    const unsent = this.writes.filter((write) => write.state === "queued");
    if (unsent.length === 0) return;
    for (const write of unsent)
      if (write.request) write.state = "unconfirmed";
      else this.drop(write, reason, { refused: true });
    if (report && this.rules)
      this.reports()?.onError(
        this.pages.size > 0 ? reason : `${this.rules.tableName}: ${reason}`,
        new Error(reason),
        null,
      );
    this.changed();
  }

  /** Drops a change that was never sent, and says so when no page is open to show why. */
  private dropUnsent(write: QueuedWrite, reason: string, rules: WriteQueueRules): void {
    this.drop(write, reason, { denied: true });
    if (this.pages.size === 0)
      this.reports()?.onError(
        `dohc did not save a change to ${rules.tableName}. Open it to check its records.`,
        new Error(reason),
        null,
      );
  }

  /** Whether a change to the cell made after `id`, sent or kept, took its place. */
  private replaced(id: number, key: string, fieldId: string): boolean {
    return (
      (this.held.get(key)?.get(fieldId)?.id ?? 0) > id ||
      this.writes.some(
        (later) =>
          later.id > id && later.record?.key === key && Object.hasOwn(later.values, fieldId),
      )
    );
  }

  /**
   * Takes a change out for good. What the person gave stays for them: in a
   * page's form that shows why, on its cells, or, for a new record or a
   * deletion, in the page's list. `ranNothing`: the host answered that it
   * did not run the change. `conflict`: another change to the record came first.
   * `denied`: see the host's own.
   */
  private drop(
    write: QueuedWrite,
    reason: string,
    {
      refused = false,
      ranNothing = refused,
      conflict,
      denied = false,
    }: { refused?: boolean; ranNothing?: boolean; conflict?: number; denied?: boolean } = {},
  ): void {
    const at = this.writes.indexOf(write);
    if (at >= 0) this.writes.splice(at, 1);
    this.retiredKeys.add(write.key);
    this.retire(write.id);
    // Its Try again in Notices has nothing left to send.
    this.reports()?.onSettled?.(this.identity(write));
    // The page that made the change shows how it ended. Another page takes it, as by opening a new record's form again, only once that page has closed.
    const from = this.madeBy.get(write),
      maker = from && [...this.pages].find((page) => page.view === from);
    const given = Object.keys(write.values);
    const latest = given.filter(
      (fieldId) => !write.record || !this.replaced(write.id, write.record.key, fieldId),
    );
    if (denied && (latest.length || !given.length)) maker?.host?.denied?.(write, latest);
    if (
      maker
        ? maker.host?.dropped(write, reason, refused)
        : [...this.pages].some((page) => page.host?.dropped(write, reason, refused))
    )
      return;
    if (write.kind === "delete") {
      // A deletion leaves no value behind, so one that did not happen stays for the person: one never sent, or one the host did not run.
      // One that may have happened does not stay, and neither does one whose record is gone, as the person asked.
      const { key, id } = write.record!;
      if ((ranNothing || !write.request) && reason !== RECORD_GONE)
        this.deletions = [
          ...this.deletions.filter((kept) => kept.recordKey !== key),
          {
            id: write.id,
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
    const doubt = write.request && !ranNothing ? { uncertain: true as const } : {};
    if (!write.record) {
      this.records.push({ id: write.id, values: write.values, reason, ...doubt });
      return;
    }
    const { key, id } = write.record;
    for (const [fieldId, typed] of fields) {
      // A later change to the cell, or a later value kept on it, replaced this one.
      if (this.replaced(write.id, key, fieldId)) continue;
      const fieldName =
        this.rules?.fields.find((field) => field.fieldId === fieldId)?.name ?? typed.under.name;
      const seen = write.seen?.[fieldId];
      this.release(key, fieldId);
      put(this.held, key, fieldId, {
        id: write.id,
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

  private retire(id: number): void {
    for (const listener of this.retiredListeners) listener(id);
  }

  /** Works out each cell's status again, keeps the object of each one that did not change, and tells the listeners. */
  private changed(): void {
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
              : heldOffline && write.state === "queued" && !write.request
                ? offlineReason
                : undefined;
      if (typeof reason === "string") waits.set(write.id, reason);
      if (record === undefined) continue;
      for (const [field, typed] of Object.entries(write.values)) {
        // A value kept on the cell since shows over a change that was already on its way.
        if ((this.held.get(record)?.get(field)?.id ?? 0) > write.id) continue;
        const seen = write.seen?.[field],
          value = {
            value: typed.value as CollectionValue,
            ...(seen === undefined ? {} : { seen: seen as CollectionValue }),
          };
        show(
          record,
          field,
          [reason === null ? "unconfirmed" : (reason ?? "pending"), write.id, typed.value, seen],
          () =>
            reason === null
              ? {
                  state: "unconfirmed",
                  ...value,
                  reason: NOT_CONFIRMED,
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
    this.syncPersistence();
    for (const listener of [...this.listeners]) listener();
    // A queue with no page open and nothing left to keep goes once any pending disk flush finishes.
    this.pruneIfEmpty();
    for (const listener of [...anyChange]) listener();
  }

  private pruneIfEmpty(): void {
    if (
      this.pages.size === 0 &&
      this.flight === null &&
      this.persistInFlight.size === 0 &&
      !this.persistFailed &&
      !this.hasPendingPersistenceRemoval() &&
      this.writes.length === 0 &&
      this.held.size === 0 &&
      this.records.length === 0 &&
      this.deletions.length === 0 &&
      queues.get(this.scope) === this
    )
      queues.delete(this.scope);
  }

  /** Stays in the list while a page is open or it holds anything. */
  private retain(): void {
    if (!queues.has(this.scope)) queues.set(this.scope, this);
  }
}

// The one queue of each table with a page open or changes to keep, by workspace, Collection and table.
const queues = new Map<string, WriteQueue>();
/**
 * A table's queue: the one its other pages share, or a new one. A render
 * that never commits leaves an empty queue here until a page of its table
 * opens and closes.
 */
export function writeQueueFor(scope: string): WriteQueue {
  let queue = queues.get(scope);
  if (!queue) queues.set(scope, (queue = new WriteQueue(scope)));
  return queue;
}
const anyChange = new Set<() => void>();
export function subscribeToTableChanges(listener: () => void): () => void {
  anyChange.add(listener);
  return () => anyChange.delete(listener);
}
export type TableDelivery = "attention" | "waiting" | "pending" | null;
export function tableDelivery(workspaceId: string): TableDelivery {
  let result: TableDelivery = null;
  for (const queue of queues.values()) {
    const state = queue.delivery(workspaceId);
    if (state === "attention") return state;
    if (state === "waiting" || !result) result = state;
  }
  return result;
}
export function showTableChanges(workspaceId: string): void {
  for (const queue of queues.values()) queue.showChanges(workspaceId);
}
export function tableChangesAtRisk() {
  return [...queues.values()].flatMap((queue) => queue.atRisk());
}
// Tracks the most recently observed signed-in cloud session key so same-account
// sign-out / token rotation preserves unpersisted in-memory offline writes, while
// signing in as another account (or signing in after starting signed out) clears them.
let lastSignedInSessionKey: string | null = null;
let sessionChangeObserved = false;
/**
 * Seeds the initial signed-in session key from cloudStatus at startup. Ignored
 * once any live cloud session broadcast has arrived.
 */
export function seedOfflineWriteSessionKey(sessionKey: string | null): void {
  if (sessionChangeObserved || lastSignedInSessionKey !== null || sessionKey === null) return;
  lastSignedInSessionKey = sessionKey;
}
/**
 * Updates offline queue session isolation on cloud session broadcasts.
 * Signing out (`sessionKey === null`) keeps in-memory offline writes (including
 * any that failed to save to disk) so signing back in as the same account never
 * loses them; signing in under a different session key clears all offline queues.
 */
export function handleOfflineWriteSessionChange(sessionKey: string | null): void {
  sessionChangeObserved = true;
  if (sessionKey === null) return;
  if (lastSignedInSessionKey === sessionKey) return;
  lastSignedInSessionKey = sessionKey;
  clearOfflineWriteQueues();
}
/** Clears offline-queued state across all queues when the signed-in account changes. */
export function clearOfflineWriteQueues(): void {
  for (const queue of [...queues.values()]) queue.clearOfflineSessionState();
}
/** Whether a table has a queue, for tests of when one goes. */
export function hasWriteQueueForTests(scope: string): boolean {
  return queues.has(scope);
}
// Main takes a workspace's requests again: its tables' queues say what needs the person, and send what waited.
onCollectionChangesResumed((workspaceId) => {
  for (const queue of [...queues.values()]) queue.resume(workspaceId);
});
/** Tests start without changes an earlier test's page kept, and with no shell open. */
export function resetWriteQueuesForTests(): void {
  queues.clear();
  lastSignedInSessionKey = null;
  sessionChangeObserved = false;
  closeCollectionChangeShellsForTests();
}
