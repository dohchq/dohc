import type { ScopedEnds } from "../pages/pageLive";
import type { SignIn } from "../server/account";
import { requestGenerations, ServerError, shownProblem } from "../server/client";
import {
  collectionOperations,
  type AttachmentUpload,
  type ChangeAnswer,
  type CollectionDescription,
  type CollectionField,
  type CollectionRecord,
  type CollectionTable,
  type FieldChange,
  type HistoryChanged,
  type RecordCreate,
  type RecordCursor,
  type RecordDelete,
  type RecordId,
  type RecordSort,
  type RecordValue,
  type RelationLabels,
  type RelationOptionsPage,
  type UploadAnswer,
  type WidgetView,
  type WriteRefusal,
} from "../server/phoneCollections";
import type { ReadProblem } from "../server/workspaceData";
import { DATASET_STORAGE_FULL } from "@dohc/security-contract/dataset";
import { supportsDatasetSort } from "@dohc/security-contract/dataset-sort";
import { leadField, recordName, supportsSearch } from "./collectionFields";
import {
  createKeptChanges,
  type ChangeNames,
  type KeptChange,
  type KeptChanges,
  type Outcome,
  type Place,
  type Send,
  type Stop,
  type Submission,
} from "./keptChanges";

// The open workspace's transactional Collections on screen: the one shown, and its records. The list of Collections is a
// view of the workspace (`views.collections`). Each Collection opened stays in memory, so opening it again shows it at
// once while it reads again, its tables first whatever table is chosen meanwhile. One the server refuses shows as
// refused.
//
// One store per sign-in and workspace. Its answers land only while its sign-in is current and it hasn't stopped, and
// each read only while it is the latest of its kind, so a late answer never paints another workspace or table. The
// account clears it, dropping what it read and every read on its way, before other work at Sign out, a sign-in change
// (a 401 included), a workspace switch and Show on phone off (appTeardown). A Sign out that fails keeps the sign-in, so
// the store reads again when asked.
//
// Edits and new records belong to the app's `KeptChanges`, which outlives this store and the app: this one shows the
// workspace's and sends what the person asks. Undo and Delete stay here, in memory.
//
// A server that names a list's history starts another when the list is restored. Rows, versions and changes of one
// history mean nothing in another, so a read that meets another history drops what shows and starts again.

/** A record's last change and where it stands. An Undo isn't `reversible`, so nothing undoes it. */
export interface RecordChange {
  readonly change: FieldChange;
  readonly reversible: boolean;
  readonly relationLabels?: Readonly<Record<string, string>>;
  readonly fileNames?: Readonly<Record<string, string>>;
  readonly state:
    | { readonly kind: "saving" }
    | ChangeAnswer
    | HistoryChanged
    /** It may have saved. `problem` is null when the phone has no reason to give, as after a restart. */
    | { readonly kind: "failed"; readonly problem: ReadProblem | null };
  /** Reload has read the record since, so entering this again replaces what the record holds now. */
  readonly reread?: true;
  /** The change as the phone keeps it. Absent once it saves, and for an Undo. */
  readonly kept?: KeptChange;
}

/** A field of the open record as its editor opened: its value then, and the version and rules a change names. */
export interface FieldEdit {
  readonly field: CollectionField;
  readonly from: Omit<FieldChange, "idempotencyKey">;
  /** What the list, table and record were called then, since the list may not be readable when it's saved. */
  readonly names: ChangeNames;
  /** The unsent change of the field that the editor starts from, or an ID of its own. Save replaces no other change. */
  readonly id: string;
}

/** What came of Save in a field's editor. Only `taken` keeps the change; after any other the editor stays. */
export type Taken =
  | "taken"
  /** The home closed since, or the list was restored and its record with it. */
  | "gone"
  /** The phone holds another change to the record, which has to save or go first. */
  | "earlier"
  /** The change the editor started from, or sent, was discarded or saved since. */
  | "settled"
  /** The list was restored since the change this would replace: the person must agree first. */
  | "restored"
  /** The same, where nothing can tell whether it was. */
  | "unchecked"
  /** The phone couldn't replace its copy, so it sent nothing. */
  | "notReplaced";

/** A new record's form as it opened. */
export interface RecordForm {
  /** The unsent new record it corrects, or the ID a first one gets. */
  readonly id: string;
  readonly datasetId: string;
  readonly tableId: string;
  /** The history the person last saw the list, or this record, under. Another one asks before it's sent. */
  readonly history: string | undefined;
}

/**
 * `restored`: the list is of another history than the form, so nothing was sent and the person must agree first.
 * `unchecked`: the same, where nothing can tell whether it is.
 * `busy`: another new record of the table is still saving, so nothing was sent.
 * `discarded`: the unsent record the form opened on, or sent, is gone, so the form sends nothing more.
 */
export type Created = "opened" | "saved" | "kept" | "restored" | "unchecked" | "busy" | "discarded";

/** A new record per table, or a deletion per record; a saved deletion stays until its record shows again. */
export type RecordAction = (
  | { readonly kind: "create"; readonly request: RecordCreate; readonly kept?: KeptChange }
  | {
      readonly kind: "delete";
      readonly request: RecordDelete;
      readonly retired?: boolean;
      readonly needsServerUpdate?: boolean;
      readonly uncertain?: boolean;
      readonly edit?: KeptChange;
    }
) & {
  readonly state:
    | { readonly kind: "saving" }
    | { readonly kind: "saved" }
    | { readonly kind: "recordChanged" }
    | { readonly kind: "unconfirmed" }
    | HistoryChanged
    | WriteRefusal
    | { readonly kind: "failed"; readonly problem: ReadProblem | null };
};
export type DeleteAction = Extract<RecordAction, { kind: "delete" }>;

/** What came of Try again: `opened` for a new record that saved and opened, `ask` when the person must agree first. */
export type Again = "saved" | "opened" | "kept" | "ask";

export const recordKey = (datasetId: string, tableId: string, id: RecordId): string =>
  JSON.stringify([datasetId, tableId, id]);
export const newRecordKey = (datasetId: string, tableId: string): string =>
  JSON.stringify([datasetId, tableId]);
/** A record's key within its table: the number 1 and the string "1" are different records. */
export const recordRowKey = (record: { readonly id: RecordId }): string =>
  typeof record.id === "number" ? `n:${record.id}` : `s:${record.id}`;

export const canUndo = (last: RecordChange | undefined): boolean =>
  last?.state.kind === "saved" && last.reversible && "priorValue" in last.state;

/**
 * A record keeps one change, so until it saves or is discarded, only its own field takes another. One that may have
 * saved takes none until the record is read again.
 */
export const changeBlocks = (last: RecordChange | undefined, fieldId: string): boolean =>
  last !== undefined &&
  (last.state.kind === "saving" ||
    (last.state.kind !== "saved" && last.change.fieldId !== fieldId) ||
    (last.kept?.state === "unconfirmed" && !last.reread));

// An older read never undoes what the phone holds of a later version, such as a confirmed change's.
const newest = (read: CollectionRecord, held: CollectionRecord | undefined): CollectionRecord =>
  held && (held.version ?? 0) > (read.version ?? 0) ? held : read;

/** Undo's change: the prior value, at the saved version, under the rules the edit ran under, with a new key. */
export function undoChange(last: RecordChange): FieldChange | null {
  const { state } = last;
  if (!canUndo(last) || state.kind !== "saved") return null;
  return {
    ...last.change,
    value: state.priorValue ?? null,
    expectedVersion: state.version,
    idempotencyKey: crypto.randomUUID(),
  };
}

const mergeRelations = (base: RelationLabels, added: RelationLabels): RelationLabels => {
  if (!Object.keys(added).length) return base;
  const out: Record<string, Readonly<Record<string, string>>> = { ...base };
  for (const [fid, map] of Object.entries(added)) out[fid] = { ...out[fid], ...map };
  return out;
};

/** The record on its own screen, with its files' names and relation labels. */
export interface OpenRecord {
  readonly tableId: string;
  readonly record: CollectionRecord;
  readonly files: Readonly<Record<string, string>>;
  readonly relations: RelationLabels;
}

/** The Collection on screen: its tables, and the records of one, read a page at a time. */
export interface CollectionView {
  readonly datasetId: string;
  readonly target?: TableTarget;
  readonly description: CollectionDescription | null;
  readonly tableId: string | null;
  readonly rows: readonly CollectionRecord[];
  readonly files: Readonly<Record<string, string>>;
  readonly relations: RelationLabels;
  readonly next: RecordCursor | null;
  readonly search: string;
  readonly sort: RecordSort | null;
  /** `first` reads the table from its start, `refresh` reads it again while it shows, `more` its next page. */
  readonly reading: "first" | "refresh" | "more" | null;
  /** Nothing in the Collection reads this table. */
  readonly refused: boolean;
  readonly queryUnsupported: boolean;
  /** Why the last read failed, and whether it was the next page's, which Try again reads again. */
  readonly problem: { readonly cause: CollectionProblem; readonly more: boolean } | null;
  readonly opened: OpenRecord | null;
}

/** Why a Collection's records could not be read: any read's problem, or no storage left to open the Collection. */
export type CollectionProblem = ReadProblem | "storage-full";
export function collectionProblem(error: unknown): CollectionProblem | null {
  return error instanceof ServerError && error.code === DATASET_STORAGE_FULL
    ? "storage-full"
    : shownProblem(error);
}

export type TableTarget = { tableId: string; recordId?: RecordId } & Partial<WidgetView>;

const queriedRows = (view: CollectionView) =>
  Boolean(view.search || view.sort || view.target?.filters?.length);

function supportsWidget(table: CollectionTable, target: TableTarget) {
  const field = (id: string) => table.fields.find((f) => f.fieldId === id);
  if (
    target.filters?.some(({ fieldId }) => {
      const f = field(fieldId);
      return !f || (f.type === "relation" && !f.relation);
    })
  )
    return false;
  if (
    target.sort &&
    !table.fields.some((f) => f.fieldId === target.sort!.fieldId && supportsDatasetSort(f))
  )
    return false;
  if (target.search && !supportsSearch(table.fields)) return false;
  if (target.kind === "board" || target.kind === "calendar") {
    const f = target.field && field(target.field);
    return !!f && (target.kind === "calendar" ? f.type === "date" : supportsDatasetSort(f));
  }
  return true;
}

const NO_ROWS = { rows: [], files: {}, relations: {}, next: null } as const;

export interface WorkspaceCollections {
  readonly workspaceId: string;
  view(): CollectionView | null;
  subscribe(listener: () => void): () => void;
  /** Starts reading `datasetId` before it opens, so `open` joins it. */
  prefetch(datasetId: string): Promise<void>;
  /** Puts `datasetId` on screen and reads it, replacing the last one. */
  open(datasetId: string, target?: TableTarget): Promise<void>;
  /** Leaves `datasetId`, unless another Collection replaced it. */
  close(datasetId: string): void;
  /** Reads the Collection on screen again: its tables, then its table's first page. */
  reload(): Promise<void>;
  chooseTable(tableId: string): Promise<void>;
  setQuery(patch: { readonly search?: string; readonly sort?: RecordSort | null }): Promise<void>;
  relationOptions(
    tableId: string,
    fieldId: string,
    search: string,
    after: RecordCursor | null,
    signal?: AbortSignal,
  ): Promise<RelationOptionsPage>;
  /** Reads the next page, unless the table has none or a read is running. */
  more(): Promise<void>;
  /** Keeps a record of the table on screen for its own screen. */
  openRecord(record: CollectionRecord): boolean;
  /** Opens one record directly from a canvas or app, without loading a list underneath it. */
  openRecordAt(
    datasetId: string,
    tableId: string,
    id: RecordId,
    current: () => boolean,
  ): Promise<boolean>;
  /** The record's screen closed, so a Reload on its way no longer lands. */
  closeRecord(): void;
  /** Each record's last change, by `recordKey`. */
  changes(): ReadonlyMap<string, RecordChange>;
  /** A field of the open record as its editor starts, or null when the phone can't change it. */
  edit(fieldId: string): FieldEdit | null;
  /**
   * Sends `value` as `edit` opened it, unless it says why not. A correction of a change the phone keeps resolves once
   * it has replaced that one. `agreed`: the key of the change the person agreed to replace, whatever happened to the list.
   */
  change(
    edit: FieldEdit,
    value: RecordValue,
    relationLabels?: Readonly<Record<string, string>>,
    fileNames?: Readonly<Record<string, string>>,
    agreed?: string,
  ): Taken | Promise<Taken>;
  uploadAttachment(
    input: Omit<AttachmentUpload, "datasetId" | "revision" | "revisionSha256"> & {
      readonly revision?: number;
      readonly revisionSha256?: string;
    },
    signal?: AbortSignal,
  ): Promise<UploadAnswer>;
  /** Sends a failed Undo again, as it was. */
  retry(key: string): void;
  /** Drops a change that isn't saving. False when the phone still has it. */
  discard(key: string): Promise<boolean>;
  undo(key: string): void;
  /** Reads the Collection's rules and the open record again. False when that failed. A change that didn't save stays. */
  reloadRecord(): Promise<boolean>;
  /**
   * After Reload, lets a change that didn't save be entered again over the record as it is now. False when it's no
   * longer the record's last change, or its field takes no change any more.
   */
  reopen(change: RecordChange): boolean;
  actions(): ReadonlyMap<string, RecordAction>;
  /** A form for the table on screen, for a new record or for the unsent one `id`. Null when it takes none. */
  newRecord(id?: string): RecordForm | null;
  /**
   * Adds a record to the form's table and lists it first; `opened` unless another record opened meanwhile. It replaces
   * only the unsent record the form opened on, once that was refused or the person has been asked to check for it.
   * `agreed`: the key of the unsent record the person agreed to replace, whatever happened to the list.
   */
  create(
    form: RecordForm,
    values?: Readonly<Record<string, RecordValue>>,
    shown?: Pick<Submission, "relationLabels" | "fileNames">,
    agreed?: string,
  ): Promise<Created>;
  canDelete(opened: OpenRecord): boolean;
  /** Capture the record before asking. A later confirmation can only use that choice. */
  deleteIntent(opened: OpenRecord, active: () => boolean): (() => Promise<boolean>) | null;
  retryAction(action: DeleteAction, active: () => boolean): Promise<boolean>;
  discardAction(key: string, seen: DeleteAction): void;
  /** The workspace's edits and new records that haven't saved, in every Collection. */
  unsent(): readonly KeptChange[];
  /** The phone couldn't read every change it kept. */
  unsentUnread(): boolean;
  /**
   * Sends one again, exactly as it was. `ask`, until the person has `agreed`, when it names no history, so nothing can
   * tell whether the list was restored since.
   */
  sendAgain(id: string, agreed?: boolean): Promise<Again>;
  /** Discards one. False when the phone still has it. */
  discardUnsent(id: string, expectedKey?: string): Promise<boolean>;
  /** Opens an edit's record over the list on screen, whose view stays. `gone` when the list no longer has it. */
  openUnsent(id: string): Promise<"opened" | "gone" | "failed">;
  stop(): void;
}

interface PrefetchedCollection {
  readonly datasetId: string;
  readonly own: AbortController;
  readonly done: Promise<void>;
  readonly promise: Promise<{
    readonly description: CollectionDescription;
    readonly table: CollectionTable | undefined;
    readonly page: Awaited<ReturnType<ReturnType<typeof collectionOperations>["records"]>> | null;
  }>;
}

const NONE: readonly KeptChange[] = [];

/**
 * What the person must agree to before a change to a list of `history` replaces `last`, unless `agreed` names `last`.
 * Asked at each send, never when a form or editor opens, since one may stay open while its change is sent and refused.
 */
function asks(
  last: KeptChange | undefined,
  history: string | undefined,
  agreed: string | undefined,
): "restored" | "unchecked" | null {
  if (!last || last.change.request.idempotencyKey === agreed) return null;
  // One that failed because the list was restored has said so already.
  if (last.why?.kind !== "historyChanged" && last.change.request.history !== history)
    return "restored";
  return history === undefined ? "unchecked" : null;
}

/** A change with a file isn't kept: the server drops an upload that no saved record names. */
const unkept = (
  fields: readonly { readonly fieldId: string; readonly type: string }[],
  values: Readonly<Record<string, RecordValue>>,
) =>
  fields.some((field) => field.type === "attachment" && values[field.fieldId])
    ? { unkept: true as const }
    : {};

export function createWorkspaceCollections(
  signIn: Pick<SignIn, "client" | "isCurrent" | "origin" | "userId">,
  workspaceId: string,
  ends: Pick<ScopedEnds, "add">,
  open: () => boolean = () => true,
  kept: KeptChanges = createKeptChanges({ store: null }),
): WorkspaceCollections {
  const place: Place = { signIn, workspaceId };
  let controller = new AbortController();
  let operations = collectionOperations(signIn.client, workspaceId, controller.signal);
  let stopped = false;
  const viewReads = requestGenerations();
  let receiptRead: number | undefined;
  let formGeneration = 0;
  const recordReads = requestGenerations();
  /** The new records that saved, by their form's ID, so a form still open never adds its record again. */
  const added = new Set<string>();
  // The forms and editors that opened on an unsent change or have sent one. Without that change they send nothing: only
  // it says what must be asked first.
  const used = new Set<string>();
  // Which record the person last asked for. Unlike `recordReads`, reading a restored list again doesn't end it.
  const recordAsks = requestGenerations();
  const listeners = new Set<() => void>();
  let view: CollectionView | null = null;
  const held = new Map<string, CollectionView | Pick<CollectionView, "tableId">>();
  const latestRead = new Map<string, number>();
  const nextRead = (datasetId: string) => {
    const next = (latestRead.get(datasetId) ?? 0) + 1;
    latestRead.set(datasetId, next);
    return next;
  };
  let prefetched: PrefetchedCollection | null = null;
  let described: string | null = null;
  // Saved edits, for their Undo, Undos, deletions, and new records being read after they saved.
  let changes: ReadonlyMap<string, RecordChange> = new Map();
  let actions: ReadonlyMap<string, RecordAction> = new Map();
  // A retained page or record can outlive its description. Never assign it a newer stamp.
  const origins = new WeakMap<CollectionRecord, CollectionDescription>();
  let authorized: CollectionDescription | null = null;
  // Descriptions and single-record reads can overlap. An earlier read can never
  // reauthorize a delete after a different read has withdrawn permission.
  let authorityEpoch = {};
  let deleteEpoch = {};
  const permits = (rules: CollectionDescription | null | undefined, tableId: string) =>
    !!rules?.supportsDeleteHistory &&
    !!rules.history &&
    rules.tables.some((table) => table.tableId === tableId && table.canRead && table.canDelete);
  const matches = (
    rules: CollectionDescription | null | undefined,
    request: Omit<RecordDelete, "idempotencyKey">,
  ) =>
    rules?.datasetId === request.datasetId &&
    permits(rules, request.tableId) &&
    rules.revision === request.revision &&
    rules.revisionSha256 === request.revisionSha256 &&
    rules.history === request.history;
  function endDeletes() {
    deleteEpoch = {};
    actions = new Map([...actions].filter(([, a]) => a.kind !== "delete"));
    merged = null;
  }
  function invalidateDelete(
    datasetId: string,
    reason:
      | "historyChanged"
      | "rulesChanged"
      | "recordChanged"
      | "unconfirmed"
      | CollectionDescription = "unconfirmed",
  ) {
    if (view?.datasetId !== datasetId) return;
    authorized = null;
    authorityEpoch = {};
    described = null;
    deleteEpoch = {};
    for (const [key, a] of actions) {
      if (
        a.kind !== "delete" ||
        a.request.datasetId !== datasetId ||
        a.retired ||
        a.state.kind === "saved"
      )
        continue;
      const observed = typeof reason === "string" ? undefined : reason;
      const kind =
        typeof reason === "string"
          ? reason
          : reason.history && reason.history !== a.request.history
            ? "historyChanged"
            : reason.revision !== a.request.revision ||
                reason.revisionSha256 !== a.request.revisionSha256
              ? "rulesChanged"
              : "unconfirmed";
      setAction(key, {
        ...a,
        retired: true,
        needsServerUpdate:
          observed &&
          !observed.supportsDeleteHistory &&
          observed.tables.some((t) => t.tableId === a.request.tableId && t.canRead && t.canDelete),
        uncertain: a.uncertain || a.state.kind === "saving" || a.state.kind === "failed",
        state: { kind },
      });
    }
  }
  function observeDelete(rules: CollectionDescription) {
    if (view?.datasetId !== rules.datasetId) return;
    const last = authorized ?? view.description;
    const table = view.opened?.tableId ?? view.tableId;
    if (
      last &&
      (last.history !== rules.history ||
        last.revision !== rules.revision ||
        last.revisionSha256 !== rules.revisionSha256 ||
        (table && !permits(rules, table)))
    ) {
      invalidateDelete(rules.datasetId, rules);
      return;
    }
    for (const a of actions.values())
      if (a.kind === "delete" && !a.retired && !matches(rules, a.request)) {
        invalidateDelete(rules.datasetId, rules);
        return;
      }
  }
  /** The record's version that Reload read for an unsaved edit, and of which history, by the edit's key. */
  const reread = new Map<
    string,
    { readonly version: number; readonly history: string | undefined }
  >();
  const isLive = () => !stopped && signIn.isCurrent() && open();
  const unsent = () => (stopped || !signIn.isCurrent() ? NONE : kept.list(place));
  const failed = ({ why }: KeptChange) => ({
    kind: "failed" as const,
    problem: why?.kind === "problem" ? why.problem : null,
  });
  /** `changes` and `actions` with the unsent ones, which show in place of what they follow. */
  const merge = () => {
    const allChanges = new Map(changes);
    const allActions = new Map(actions);
    for (const entry of unsent()) {
      const { change, state, refusal } = entry;
      const now = state === "saving" ? { kind: state } : (refusal ?? failed(entry));
      if (change.kind === "create") {
        const { request } = change;
        const key = newRecordKey(request.datasetId, request.tableId);
        // Of several, the one that's saving shows, or else the newest.
        if (allActions.get(key)?.state.kind === "saving") continue;
        allActions.set(key, {
          kind: "create",
          request,
          state: now,
          kept: entry,
        });
        continue;
      }
      const { request, relationLabels, fileNames } = change;
      const { datasetId, tableId, recordId } = request;
      const here = view?.datasetId === datasetId ? view : null;
      const history = here?.description?.history;
      const read = reread.get(request.idempotencyKey);
      // A refused edit of another history starts over from the record on screen: its own version means nothing here.
      const record =
        refusal &&
        here?.description &&
        history !== request.history &&
        here.opened?.tableId === tableId &&
        here.opened.record.id === recordId
          ? here.opened.record.version
          : null;
      const version = (read && read.history === history ? read.version : record) ?? undefined;
      allChanges.set(recordKey(datasetId, tableId, recordId), {
        change: version === undefined ? request : { ...request, expectedVersion: version },
        reversible: change.reversible,
        ...(relationLabels?.[request.fieldId]
          ? { relationLabels: relationLabels[request.fieldId] }
          : {}),
        ...(fileNames ? { fileNames } : {}),
        state: now,
        ...(version === undefined ? {} : { reread: true }),
        kept: entry,
      });
    }
    return { changes: allChanges, actions: allActions };
  };
  let merged: ReturnType<typeof merge> | null = null;
  const all = () => (merged ??= merge());
  const busy = (key: string) => {
    const action = actions.get(key)?.state.kind;
    return (
      action === "saving" || action === "saved" || all().changes.get(key)?.state.kind === "saving"
    );
  };
  const emit = () => {
    merged = null;
    for (const listener of listeners) listener();
  };
  const unfollow = kept.subscribe(emit);
  void kept.load(place);
  const update = (datasetId: string, change: Partial<CollectionView>) => {
    if (view?.datasetId !== datasetId) return;
    view = { ...view, ...change };
    emit();
  };
  const clear = () => {
    controller.abort();
    controller = new AbortController();
    operations = collectionOperations(signIn.client, workspaceId, controller.signal);
    viewReads.next();
    recordReads.next();
    view = null;
    authorized = null;
    deleteEpoch = {};
    held.clear();
    latestRead.clear();
    prefetched = null;
    changes = new Map();
    actions = new Map();
    reread.clear();
    emit();
  };
  const remove = ends.add({ signIn, workspaceId }, { end: clear });

  const setChange = (key: string, next: RecordChange | null) => {
    const copy = new Map(changes);
    if (next) copy.set(key, next);
    else copy.delete(key);
    changes = copy;
    emit();
  };
  /** The Collection's records are of another history now, so nothing read or changed before shows or reverses. */
  const restarted = (datasetId: string) => {
    invalidateDelete(datasetId, "historyChanged");
    recordReads.next();
    const others = <T>(map: ReadonlyMap<string, T>) =>
      new Map([...map].filter(([key]) => (JSON.parse(key) as unknown[])[0] !== datasetId));
    changes = others(changes);
    actions = new Map(
      [...actions].filter(
        ([, a]) => a.request.datasetId !== datasetId || (a.kind === "delete" && a.retired),
      ),
    );
    update(datasetId, { ...NO_ROWS, opened: null });
  };
  const saved = (
    { datasetId, tableId, recordId, fieldId, value, history }: FieldChange,
    version: number,
    relationLabels?: Readonly<Record<string, string>>,
    fileNames?: Readonly<Record<string, string>>,
  ) => {
    const now = view;
    if (now?.datasetId !== datasetId) return;
    if (now.description?.history !== history) return void read("refresh", true);
    // A replayed receipt can be older than what a later read showed; that read wins.
    const patch = (record: CollectionRecord) => {
      if (record.id !== recordId || (record.version ?? 0) >= version) return record;
      const next = { ...record, version, values: { ...record.values, [fieldId]: value } };
      const origin = origins.get(record);
      if (origin) origins.set(next, origin);
      return next;
    };
    const added: RelationLabels =
      relationLabels && Object.keys(relationLabels).length ? { [fieldId]: relationLabels } : {};
    const { opened } = now;
    update(datasetId, {
      rows: now.tableId === tableId ? now.rows.map(patch) : now.rows,
      files: now.tableId === tableId && fileNames ? { ...now.files, ...fileNames } : now.files,
      relations: now.tableId === tableId ? mergeRelations(now.relations, added) : now.relations,
      opened:
        opened?.tableId === tableId
          ? {
              ...opened,
              record: patch(opened.record),
              files: fileNames ? { ...opened.files, ...fileNames } : opened.files,
              relations: mergeRelations(opened.relations, added),
            }
          : opened,
    });
    if (now.tableId === tableId && queriedRows(now)) void read("refresh", false);
  };
  const takes = (key: string, fieldId: string) =>
    isLive() &&
    kept.loaded(place) !== "loading" &&
    !busy(key) &&
    !changeBlocks(all().changes.get(key), fieldId);
  // Sends an Undo. Its answer lands only while it is still the record's change, so one Discard dropped, or a store
  // cleared, never comes back.
  async function send(key: string, entry: Omit<RecordChange, "state">) {
    if (!takes(key, entry.change.fieldId)) return;
    const sent: RecordChange = { ...entry, state: { kind: "saving" } };
    setChange(key, sent);
    const lands = () => isLive() && changes.get(key) === sent;
    try {
      const answer = await operations.change(sent.change);
      if (!lands()) return;
      setChange(key, { ...sent, state: answer });
      if (answer.kind === "saved")
        saved(sent.change, answer.version, sent.relationLabels, sent.fileNames);
    } catch (error) {
      const problem = shownProblem(error);
      // A cancelled change belongs to a store cleared already, and a 401 clears it.
      if (!lands() || problem === null) return;
      setChange(key, { ...sent, state: { kind: "failed", problem } });
    }
  }

  const setAction = (key: string, next: RecordAction | null) => {
    const copy = new Map(actions);
    if (next) copy.set(key, next);
    else copy.delete(key);
    actions = copy;
    emit();
  };
  // A saved deletion's record that shows again was added again.
  const forget = (key: string) => {
    if (actions.get(key)?.state.kind === "saved") setAction(key, null);
  };
  // A read of the table on its way may have started before a write saved, so it starts again.
  const readAgain = (reading: CollectionView["reading"]) => {
    if (reading) void read(reading, reading !== "more");
  };
  const shown = (datasetId: string, tableId: string) =>
    view?.datasetId === datasetId && view.tableId === tableId ? view : null;
  async function act(entry: DeleteAction, active: () => boolean): Promise<boolean> {
    const { request } = entry;
    const { datasetId, tableId, recordId, expectedVersion } = request;
    const key = recordKey(datasetId, tableId, recordId);
    const retry = entry.state.kind === "failed";
    if (
      !active() ||
      !isLive() ||
      entry.retired ||
      busy(key) ||
      (retry ? actions.get(key) !== entry : actions.has(key))
    )
      return false;
    const epoch = deleteEpoch;
    const sent: DeleteAction = { ...entry, state: { kind: "saving" }, uncertain: retry };
    // A hidden screen can still learn that a retry is no longer valid.
    const owns = () =>
      isLive() &&
      view?.datasetId === datasetId &&
      deleteEpoch === epoch &&
      actions.get(key) === sent;
    const current = () => owns() && active();
    const lost = () => {
      if (owns())
        setAction(key, { ...sent, state: { kind: "failed", problem: null }, uncertain: true });
      return false;
    };
    const compatible = () => {
      const opened = view?.opened;
      const row = view?.tableId === tableId ? view.rows.find((row) => row.id === recordId) : null;
      return (
        (!row || row.version === expectedVersion) &&
        (opened
          ? opened.tableId === tableId &&
            opened.record.id === recordId &&
            opened.record.version === expectedVersion
          : retry)
      );
    };
    setAction(key, sent);
    if (!current()) return lost();
    let checking = retry;
    try {
      if (retry) {
        // A transport failure can follow commit. Recheck access and the record before replay,
        // including when it disappeared from the list.
        const fresh = await operations.describe(datasetId);
        if (!owns()) return false;
        observeDelete(fresh);
        const table = fresh.tables.find((t) => t.tableId === tableId);
        if (!current() || !table || !matches(fresh, request)) return lost();
        const result = await operations.record(datasetId, table, recordId);
        if (!owns()) return false;
        if (
          result.history !== request.history ||
          (result.record && result.record.version !== expectedVersion)
        ) {
          invalidateDelete(
            datasetId,
            result.history === request.history
              ? "recordChanged"
              : result.history
                ? "historyChanged"
                : "unconfirmed",
          );
          return false;
        }
        if (!current()) return lost();
        authorized = fresh;
        checking = false;
      }
      if (!current() || !matches(authorized, request) || !compatible()) return lost();
      const answer = await operations.remove(request);
      if (!owns()) return false;
      if (answer.kind === "historyChanged" || answer.kind === "rulesChanged") {
        invalidateDelete(datasetId, answer.kind);
        return false;
      }
      if (!matches(authorized, request) || !compatible()) return lost();
      if (answer.kind === "refused") {
        setAction(key, {
          ...sent,
          retired: true,
          state: retry ? { kind: "failed", problem: null } : answer,
        });
        return false;
      }
      if (!current()) return lost();
      const edit = all().changes.get(key)?.kept;
      if (edit?.change !== sent.edit?.change) return lost();
      // Apply the answer before notifying any subscriber that could open a different record.
      const remaining = new Map(changes);
      remaining.delete(key);
      changes = remaining;
      const now = shown(datasetId, tableId);
      if (now) view = { ...now, rows: now.rows.filter((row) => row.id !== recordId) };
      const saved: DeleteAction = { ...sent, state: { kind: "saved" }, uncertain: false };
      setAction(key, saved);
      const remains = () =>
        active() && isLive() && epoch === deleteEpoch && actions.get(key) === saved;
      if (!remains()) return false;
      if (edit && all().changes.get(key)?.kept?.change === edit.change)
        void kept.discard(place, edit.id);
      if (remains() && now) readAgain(now.reading);
      return remains();
    } catch (error) {
      if (checking && owns() && shownProblem(error) === "refused") invalidateDelete(datasetId);
      return lost();
    }
  }

  /** Sends an unsent change with the requests of the store as it is now, so clearing the store ends it. */
  const sender = (): Send => {
    const { change, create } = operations;
    return async (submission) => {
      if (!isLive()) throw new ServerError("cancelled");
      const { datasetId, tableId } = submission.request;
      if (submission.kind === "create") {
        const answer = await create(submission.request);
        // Still saving, on screen, until `land` has read the record.
        if (answer.kind === "saved" && isLive())
          setAction(newRecordKey(datasetId, tableId), {
            kind: "create",
            request: submission.request,
            state: { kind: "saving" },
          });
        return answer;
      }
      const { request, relationLabels, fileNames } = submission;
      const answer = await change(request);
      if (answer.kind !== "saved" || !isLive()) return answer;
      const labels = relationLabels?.[request.fieldId];
      setChange(recordKey(datasetId, tableId, request.recordId), {
        change: request,
        // Without the list's history, an Undo could reach a restored list.
        reversible: submission.reversible && request.history === view?.description?.history,
        ...(labels ? { relationLabels: labels } : {}),
        ...(fileNames ? { fileNames } : {}),
        state: answer,
      });
      saved(request, answer.version, labels, fileNames);
      return answer;
    };
  };

  /** Lists a new record once it has saved. */
  async function land(
    id: string,
    { datasetId, tableId }: RecordCreate,
    sending: Promise<Outcome>,
  ): Promise<"opened" | "saved" | "kept"> {
    const key = newRecordKey(datasetId, tableId);
    // It opens only if no record opened or closed while it saved.
    const screen = recordReads.next();
    const outcome = await sending;
    if (outcome.kind !== "saved" || !("id" in outcome.answer)) {
      // Entering it again needs the rules and the history as they are now.
      const keptChange = unsent().find((each) => each.id === id);
      const reason = keptChange?.why?.kind;
      if (
        (reason === "rulesChanged" || reason === "historyChanged") &&
        isLive() &&
        shown(datasetId, tableId)
      )
        void read("refresh", true);
      return "kept";
    }
    added.add(id);
    const recordId = outcome.answer.id;
    const landing = actions.get(key);
    const done = (opened: boolean) => {
      if (landing && actions.get(key) === landing) setAction(key, null);
      return opened ? "opened" : "saved";
    };
    const original = shown(datasetId, tableId)?.description;
    const table = original?.tables.find((each) => each.tableId === tableId);
    if (!isLive() || !table) return done(false);
    try {
      // The record as it is now: with the rules' defaults, and any change since, if this answer was a replay.
      const created = recordKey(datasetId, tableId, recordId);
      const deletionBefore = actions.get(created);
      const current = await operations.record(datasetId, table, recordId);
      if (!isLive()) return done(false);
      const now = shown(datasetId, tableId);
      if (now && current.history !== now.description?.history) {
        invalidateDelete(datasetId, "historyChanged");
        void read("refresh", true);
        return done(false);
      }
      // A deletion that saved while this read was on its way wins over what the read saw.
      if (!now || !current.record || actions.get(created) !== deletionBefore) return done(false);
      if (original && original.history === current.history) origins.set(current.record, original);
      forget(created);
      const record = newest(
        current.record,
        now.rows.find((row) => row.id === recordId),
      );
      const queried = queriedRows(now);
      const opens = recordReads.isLatest(screen);
      if (opens) endDeletes();
      update(datasetId, {
        rows: queried ? now.rows : [record, ...now.rows.filter((row) => row.id !== record.id)],
        files: { ...now.files, ...current.files },
        relations: mergeRelations(now.relations, current.relations),
        ...(opens
          ? { opened: { tableId, record, files: current.files, relations: current.relations } }
          : {}),
      });
      if (queried) void read("refresh", false);
      else readAgain(now.reading);
      return done(opens);
    } catch {
      // It saved, so the list shows it, or says why it can't be read.
      if (isLive() && view?.datasetId === datasetId) void read("refresh", false);
      return done(false);
    }
  }

  // A page of the table on screen, after the Collection's tables when `describe` is set or none are known yet: from the
  // table's start, replacing what shows once it lands, or for `more` after the last, adding to it.
  async function read(
    mode: "first" | "refresh" | "more",
    describe: boolean,
    again = false,
    afterReceipt = false,
  ): Promise<void> {
    const now = view;
    if (!now) return;
    const { datasetId } = now;
    const request = viewReads.next();
    receiptRead = afterReceipt ? request : undefined;
    let authority = authorityEpoch;
    const lands = () => isLive() && viewReads.isLatest(request) && view?.datasetId === datasetId;
    const more = mode === "more";
    const reuse =
      mode === "first" &&
      !now.target &&
      describe &&
      now.search === "" &&
      now.sort === null &&
      prefetched?.datasetId === datasetId
        ? prefetched.promise
        : null;
    if (reuse) prefetched = null;
    else nextRead(datasetId);
    update(datasetId, { reading: mode });
    try {
      let description: CollectionDescription;
      let table: CollectionTable | undefined;
      let activeSort: RecordSort | null;
      let sameSort: boolean;
      let page: Awaited<ReturnType<typeof operations.records>> | null;
      if (reuse) {
        ({ description, table, page } = await reuse);
        if (!lands() || !view) return;
        activeSort = null;
        sameSort = true;
      } else {
        description =
          describe || now.target?.kind || !now.description || described !== datasetId
            ? await operations.describe(datasetId)
            : now.description;
        if (!lands()) return;
        const crossed = authority !== authorityEpoch;
        observeDelete(description);
        if (!crossed) authority = authorityEpoch;
        table = description.tables.find((each) => each.tableId === now.tableId);
        if (!table && now.target) throw new ServerError("refused");
        table ??= description.tables[0];
        activeSort =
          table &&
          now.sort &&
          table.fields.some((f) => f.fieldId === now.sort!.fieldId && supportsDatasetSort(f))
            ? now.sort
            : null;
        sameSort = activeSort === now.sort;
        if (table && now.target?.recordId !== undefined) {
          if (!table.canRead) throw new ServerError("refused");
          const { record, ...details } = await operations.record(
            datasetId,
            table,
            now.target.recordId,
          );
          page = { ...details, status: "ready", rows: record ? [record] : [], next: null };
        } else if (
          now.target &&
          table &&
          (!sameSort ||
            !supportsWidget(table, now.target) ||
            (now.search && !supportsSearch(table.fields)))
        )
          page = { status: "unsupported-query" };
        else
          page = table
            ? await operations.records(datasetId, table, more && sameSort ? now.next : null, {
                search: now.search,
                sort: activeSort,
                filters: now.target?.filters,
              })
            : null;
        if (!lands() || !view) return;
      }
      const { history } = description;
      const before = view.description ? view.description.history : history;
      if ((page?.status === "ready" && page.history !== history) || (more && before !== history)) {
        // The list was restored between two of these reads.
        restarted(datasetId);
        if (again) throw new ServerError("server-busy");
        return await read("first", true, true, afterReceipt);
      }
      if (before !== history) {
        const crossed = authority !== authorityEpoch;
        restarted(datasetId);
        if (!crossed) authority = authorityEpoch;
      }
      described = authority === authorityEpoch ? datasetId : null;
      if (page?.status === "unsupported-query") {
        update(datasetId, {
          description,
          tableId: table?.tableId ?? null,
          sort: now.sort,
          ...NO_ROWS,
          refused: false,
          queryUnsupported: true,
          opened: null,
          reading: null,
          problem: null,
        });
        return;
      }
      const ready = page?.status === "ready" ? page : null;
      if (ready) {
        if (authority === authorityEpoch) authorized = description;
        for (const row of ready.rows) origins.set(row, description);
        for (const a of actions.values())
          if (
            a.kind === "delete" &&
            a.request.tableId === table?.tableId &&
            ready.rows.some(
              (row) => row.id === a.request.recordId && row.version !== a.request.expectedVersion,
            )
          )
            invalidateDelete(datasetId, "recordChanged");
      } else invalidateDelete(datasetId);
      const { opened } = view;
      const held = new Map(
        view.tableId === table?.tableId ? view.rows.map((row) => [recordRowKey(row), row]) : [],
      );
      const rows = (ready?.rows ?? []).map((row) => newest(row, held.get(recordRowKey(row))));
      const pageRows = new Map(rows.map((row) => [recordRowKey(row), row]));
      const fresh =
        opened?.tableId === table?.tableId
          ? rows.find((row) => row.id === opened?.record.id)
          : undefined;
      update(datasetId, {
        description,
        tableId: table?.tableId ?? null,
        sort: activeSort,
        // A record added here can come again in a later page.
        rows:
          more && sameSort && ready
            ? [
                ...view.rows.map((row) => pageRows.get(recordRowKey(row)) ?? row),
                ...rows.filter((row) => !held.has(recordRowKey(row))),
              ]
            : rows,
        files: !ready
          ? {}
          : !(more && sameSort)
            ? ready.files
            : Object.keys(ready.files).length
              ? { ...view.files, ...ready.files }
              : view.files,
        relations: !ready
          ? {}
          : more && sameSort
            ? mergeRelations(view.relations, ready.relations)
            : ready.relations,
        next: ready?.next ?? null,
        refused: page?.status === "refused",
        queryUnsupported: false,
        reading: null,
        problem: null,
        opened:
          (page?.status === "refused" && opened?.tableId === table?.tableId) ||
          (now.target?.recordId !== undefined && !fresh)
            ? null
            : opened && fresh && ready && newest(fresh, opened.record) === fresh
              ? { ...opened, record: fresh, files: ready.files, relations: ready.relations }
              : opened,
      });
    } catch (error) {
      const cause = collectionProblem(error);
      if (!lands()) return;
      const refused =
        cause === "refused" && !(error instanceof ServerError && error.status === 413);
      if (refused) invalidateDelete(datasetId);
      if (refused && !now.target) held.delete(datasetId);
      update(datasetId, {
        ...(refused
          ? {
              description: null,
              ...NO_ROWS,
              queryUnsupported: false,
              opened: null,
            }
          : {}),
        reading: null,
        problem: cause ? { cause, more } : (view?.problem ?? null),
      });
    }
  }

  // Reserve the request before reading the list. An earlier launch may finish after a new one.
  function recordRequest(current?: () => boolean) {
    const asked = recordAsks.next();
    return () => isLive() && recordAsks.isLatest(asked) && (!current || current());
  }

  /** Opens a record of the list on screen, whichever of its tables shows. */
  async function show(
    datasetId: string,
    tableId: string,
    id: RecordId,
    current = recordRequest(),
    again = false,
  ): Promise<"opened" | "gone" | "failed"> {
    const original = view?.description;
    const table = original?.tables.find((table) => table.tableId === tableId);
    if (!current() || view?.datasetId !== datasetId || !table) return "failed";
    const request = recordReads.next();
    const lands = () => current() && recordReads.isLatest(request) && view?.datasetId === datasetId;
    try {
      const answer = await operations.record(datasetId, table, id);
      if (!lands()) return "failed";
      if (answer.history !== view?.description?.history) {
        invalidateDelete(datasetId, "historyChanged");
        // The list was restored since it was read, so the record opens once the list is read again.
        const refreshed = read("refresh", true);
        if (again) return "failed";
        await refreshed;
        return view?.problem ? "failed" : show(datasetId, tableId, id, current, true);
      }
      if (!answer.record) return "gone";
      endDeletes();
      if (original && original.history === answer.history) origins.set(answer.record, original);
      forget(recordKey(datasetId, tableId, id));
      update(datasetId, {
        opened: {
          tableId,
          record: answer.record,
          files: answer.files,
          relations: answer.relations,
        },
      });
      return "opened";
    } catch (error) {
      const cause = shownProblem(error);
      if (lands() && cause) update(datasetId, { problem: { cause, more: false } });
      return "failed";
    }
  }

  return {
    workspaceId,
    view: () => view,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    prefetch(datasetId) {
      if (!isLive() || view?.datasetId === datasetId) return Promise.resolve();
      const signal = controller.signal;
      if (prefetched?.datasetId === datasetId) return prefetched.done;
      prefetched?.own.abort();
      const readId = nextRead(datasetId);
      const own = new AbortController();
      const abort = () => own.abort();
      signal.addEventListener("abort", abort);
      const ops = collectionOperations(signIn.client, workspaceId, own.signal);
      const promise = (async () => {
        const description = await ops.describe(datasetId);
        const preferred = held.get(datasetId)?.tableId ?? null;
        const table =
          description.tables.find((each) => each.tableId === preferred) ?? description.tables[0];
        const page = table ? await ops.records(datasetId, table, null) : null;
        return { description, table, page };
      })();
      const settle = (refused: boolean) => {
        signal.removeEventListener("abort", abort);
        if (prefetched === entry) prefetched = null;
        if (refused && !own.signal.aborted && isLive() && latestRead.get(datasetId) === readId)
          held.delete(datasetId);
      };
      const done = promise.then(
        ({ page }) => settle(page?.status === "refused"),
        (error: unknown) =>
          settle(
            shownProblem(error) === "refused" &&
              !(error instanceof ServerError && error.status === 413),
          ),
      );
      const entry: PrefetchedCollection = { datasetId, own, promise, done };
      prefetched = entry;
      return done;
    },
    open(datasetId, target) {
      if (!isLive()) return Promise.resolve();
      endDeletes();
      authorized = null;
      void kept.load(place);
      // A widget can change rows. Keep only the table selected in All work until it reads again.
      const previous = held.get(datasetId);
      if (target && previous) held.set(datasetId, { tableId: previous.tableId });
      const last = !target && previous && "rows" in previous ? previous : undefined;
      const queried = Boolean(last && (last.search || last.sort || last.queryUnsupported));
      described = null;
      view = last
        ? {
            ...last,
            ...(queried ? NO_ROWS : {}),
            search: "",
            sort: null,
            queryUnsupported: false,
            problem: null,
            opened: null,
          }
        : {
            datasetId,
            target,
            description: null,
            tableId: target?.tableId ?? previous?.tableId ?? null,
            ...NO_ROWS,
            search: target?.search ?? "",
            sort: target?.sort ?? null,
            reading: null,
            refused: false,
            queryUnsupported: false,
            problem: null,
            opened: null,
          };
      emit();
      return read("first", true);
    },
    close(datasetId) {
      if (view?.datasetId !== datasetId) return;
      endDeletes();
      authorized = null;
      viewReads.next();
      if (!view.target && view.refused) held.delete(datasetId);
      else if (!view.target) held.set(datasetId, { ...view, reading: null });
      view = null;
      emit();
    },
    reload() {
      if (isLive()) void kept.load(place);
      return read("refresh", true);
    },
    chooseTable(tableId) {
      if (
        !view ||
        view.target?.kind ||
        view.target?.recordId !== undefined ||
        view.tableId === tableId
      )
        return Promise.resolve();
      endDeletes();
      authorized = null;
      update(view.datasetId, {
        opened: null,
        tableId,
        ...NO_ROWS,
        search: "",
        sort: null,
        refused: false,
        queryUnsupported: false,
      });
      return read("first", false);
    },
    setQuery(patch) {
      if (!view) return Promise.resolve();
      const search = patch.search !== undefined ? patch.search.slice(0, 200) : view.search;
      const sort = patch.sort !== undefined ? patch.sort : view.sort;
      if (
        search === view.search &&
        JSON.stringify(sort) === JSON.stringify(view.sort) &&
        !view.queryUnsupported
      )
        return Promise.resolve();
      update(view.datasetId, {
        search,
        sort,
        next: null,
        queryUnsupported: false,
        ...(view.target?.kind ? NO_ROWS : {}),
      });
      return read("first", false);
    },
    relationOptions(tableId, fieldId, search, after, signal) {
      if (!isLive() || !view) return Promise.reject(new ServerError("cancelled"));
      return operations.relationOptions(view.datasetId, tableId, fieldId, search, after, signal);
    },
    more: () =>
      view?.next && view.reading === null && !view.refused && !view.queryUnsupported
        ? read("more", false)
        : Promise.resolve(),
    openRecord(record) {
      if (!isLive() || !view?.tableId || !view.rows.includes(record)) return false;
      endDeletes();
      recordReads.next();
      recordAsks.next();
      forget(recordKey(view.datasetId, view.tableId, record.id));
      update(view.datasetId, {
        opened: { tableId: view.tableId, record, files: view.files, relations: view.relations },
      });
      return true;
    },
    async openRecordAt(datasetId, tableId, id, active) {
      const current = recordRequest(active);
      const target = { tableId, recordId: id };
      await this.open(datasetId, target);
      if (view?.target !== target) return false;
      const row = view.rows[0];
      if (current() && row?.id === id && this.openRecord(row)) return true;
      this.close(datasetId);
      return false;
    },
    closeRecord() {
      endDeletes();
      recordReads.next();
      recordAsks.next();
      if (view?.target?.recordId !== undefined) this.close(view.datasetId);
    },
    changes: () => all().changes,
    edit(fieldId) {
      const opened = view?.opened;
      const description = view?.description;
      const table = description?.tables.find((table) => table.tableId === opened?.tableId);
      const field = table?.fields.find((field) => field.fieldId === fieldId);
      if (
        !view ||
        !opened ||
        !description ||
        !table ||
        !field?.editable ||
        opened.record.version === null
      )
        return null;
      const key = recordKey(view.datasetId, opened.tableId, opened.record.id);
      const last = all().changes.get(key);
      if (!takes(key, fieldId)) return null;
      // The editor shows the unsaved text, not a value read since, so saving it again must not pass over that value.
      const unsaved = last && last.state.kind !== "saved" ? last.change : null;
      const id = last?.kept?.id ?? crypto.randomUUID();
      if (last?.kept) used.add(id);
      return {
        field,
        from: {
          datasetId: view.datasetId,
          tableId: opened.tableId,
          recordId: opened.record.id,
          fieldId,
          value: opened.record.values[fieldId] ?? null,
          expectedVersion: unsaved?.expectedVersion ?? opened.record.version,
          revision: description.revision,
          revisionSha256: description.revisionSha256,
          ...(description.history ? { history: description.history } : {}),
        },
        names: {
          list: description.name,
          table: table.name,
          record: recordName(
            leadField(table) ?? null,
            opened.record.values,
            opened.files,
            opened.relations,
          ),
          fields: [{ fieldId: field.fieldId, name: field.name, type: field.type }],
        },
        id,
      };
    },
    change({ field, from, names, id }, value, relationLabels, fileNames, agreed) {
      const key = recordKey(from.datasetId, from.tableId, from.recordId);
      const last = all().changes.get(key)?.kept;
      if (isLive() && last && last.id !== id) return "earlier";
      if (isLive() && !last && used.has(id)) return "settled";
      if (!takes(key, from.fieldId)) return isLive() && last ? "earlier" : "gone";
      const now = view?.datasetId === from.datasetId ? view : null;
      // The list was restored, or its server stopped or started naming its history, since the editor opened.
      if (now?.description && now.description.history !== from.history) return "gone";
      const question = asks(last, from.history, agreed);
      if (question) return question;
      const submission: Submission = {
        kind: "edit",
        request: { ...from, value, idempotencyKey: crypto.randomUUID() },
        reversible: field.reversible,
        names,
        ...(relationLabels ? { relationLabels: { [field.fieldId]: relationLabels } } : {}),
        ...(fileNames ? { fileNames } : {}),
        ...unkept([field], { [field.fieldId]: value }),
      };
      const send = sender();
      used.add(id);
      if (last)
        return new Promise((taken) => {
          void kept
            .replace(place, last.id, submission, (change) => {
              taken("taken");
              return send(change);
            })
            .then(() => taken("notReplaced"));
        });
      changes = new Map([...changes].filter(([each]) => each !== key));
      void kept.submit(place, submission, send);
      return "taken";
    },
    uploadAttachment(input, signal) {
      const description = view?.description;
      if (!isLive() || !view || !description) return Promise.reject(new ServerError("cancelled"));
      return operations.uploadAttachment(
        {
          ...input,
          datasetId: view.datasetId,
          revision: input.revision ?? description.revision,
          revisionSha256: input.revisionSha256 ?? description.revisionSha256,
        },
        signal,
      );
    },
    retry(key) {
      const last = changes.get(key);
      if (last?.state.kind === "failed") void send(key, last);
    },
    discard(key) {
      const last = all().changes.get(key);
      if (last?.kept) return kept.discard(place, last.kept.id);
      if (last && last.state.kind !== "saving") setChange(key, null);
      return Promise.resolve(true);
    },
    undo(key) {
      const last = all().changes.get(key);
      const change = last && undoChange(last);
      if (change) void send(key, { change, reversible: false });
    },
    async reloadRecord() {
      const now = view;
      const opened = now?.opened;
      if (!isLive() || !now || !opened) return false;
      const { datasetId } = now;
      const { tableId } = opened;
      const id = opened.record.id;
      nextRead(datasetId);
      const request = recordReads.next();
      const before = authorityEpoch;
      const lands = () =>
        isLive() &&
        recordReads.isLatest(request) &&
        view?.datasetId === datasetId &&
        view.opened?.tableId === tableId &&
        view.opened.record.id === id;
      try {
        const description = await operations.describe(datasetId);
        if (!lands()) return false;
        const crossed = before !== authorityEpoch;
        observeDelete(description);
        if (crossed) return false;
        const authority = authorityEpoch;
        const table = description.tables.find((table) => table.tableId === tableId);
        const result = table
          ? await operations.record(datasetId, table, id)
          : { record: null, files: {}, relations: {}, history: description.history };
        if (!lands() || !view?.opened || authority !== authorityEpoch) return false;
        if (
          result.history !== description.history ||
          description.history !== view.description?.history
        ) {
          restarted(datasetId);
          void read("first", true);
          return false;
        }
        const held = view.opened.record;
        if (result.record) origins.set(result.record, description);
        authorized = description;
        if (result.record && result.record.version !== held.version) {
          invalidateDelete(datasetId, "recordChanged");
          authorized = description;
        }
        const record = result.record && newest(result.record, held);
        const shown = view.tableId === tableId;
        const recheck = shown && queriedRows(view);
        // A record that's gone leaves its screen, which says so.
        update(datasetId, {
          description,
          rows: !shown
            ? view.rows
            : record && !recheck
              ? view.rows.map((row) => (row.id === id ? newest(record, row) : row))
              : view.rows.filter((row) => row.id !== id),
          files: shown ? { ...view.files, ...result.files } : view.files,
          relations: shown ? mergeRelations(view.relations, result.relations) : view.relations,
          problem: null,
          opened: record
            ? {
                ...view.opened,
                record,
                files: record === held ? view.opened.files : result.files,
                relations: record === held ? view.opened.relations : result.relations,
              }
            : null,
        });
        if (recheck) void read("refresh", false);
        return record !== null;
      } catch (error) {
        const cause = collectionProblem(error);
        if (lands() && cause === "refused") invalidateDelete(datasetId);
        if (lands() && cause) update(datasetId, { problem: { cause, more: false } });
        return false;
      }
    },
    reopen(last) {
      const { datasetId, tableId, recordId, fieldId, idempotencyKey } = last.change;
      const opened = view?.datasetId === datasetId ? view.opened : null;
      const version = opened?.record.version;
      const field = view?.description?.tables
        .find((table) => table.tableId === tableId)
        ?.fields.find((field) => field.fieldId === fieldId);
      if (opened?.tableId !== tableId || opened.record.id !== recordId || version == null)
        return false;
      const key = recordKey(datasetId, tableId, recordId);
      const now = all().changes.get(key);
      if (!isLive() || busy(key) || !field?.editable) return false;
      if (now?.change.idempotencyKey !== idempotencyKey) return false;
      if (now.kept) {
        if (now.kept.state === "unconfirmed" && !now.kept.check) return false;
        reread.set(idempotencyKey, { version, history: view?.description?.history });
        emit();
        return true;
      }
      if (now !== last) return false;
      setChange(key, {
        ...last,
        reread: true,
        change: { ...last.change, expectedVersion: version },
      });
      return true;
    },
    actions: () => all().actions,
    newRecord(id) {
      const { datasetId, tableId, description } = view ?? {};
      if (!isLive() || !datasetId || !tableId || !description) return null;
      const last = unsent().find((each) => each.id === id && each.change.kind === "create");
      // Its line was showing a record that has saved or been discarded since.
      if (id !== undefined && (!last || last.state === "checking" || last.state === "saved"))
        return null;
      // A background receipt refresh must not replace the table under a new form.
      formGeneration++;
      if (receiptRead !== undefined && viewReads.isLatest(receiptRead) && view?.reading) {
        viewReads.next();
        update(datasetId, { reading: null });
      }
      if (last) used.add(last.id);
      return {
        id: last?.id ?? crypto.randomUUID(),
        datasetId,
        tableId,
        // One that failed because the list was restored has said so already.
        history:
          last && last.why?.kind !== "historyChanged"
            ? last.change.request.history
            : description.history,
      };
    },
    async create(form, values, labels = {}, agreed) {
      if (added.has(form.id)) return "saved";
      if (kept.loaded(place) === "loading") await kept.load(place);
      const now = view;
      const description = now?.description;
      const table = description?.tables.find((table) => table.tableId === now?.tableId);
      if (!isLive() || !now || !description || !table?.canCreate) return "kept";
      if (now.datasetId !== form.datasetId || table.tableId !== form.tableId) return "kept";
      const existing = all().actions.get(newRecordKey(now.datasetId, table.tableId));
      const last = unsent().find((each) => each.id === form.id);
      if (!last && used.has(form.id)) return "discarded";
      if (existing?.state.kind === "saving") return "busy";
      // One that may have saved waits for Try again, Discard, or for the person to check the list. Without values, one
      // the phone hadn't read when the person asked is the same record.
      if (last ? last.state !== "refused" && !last.check : existing && !values) return "kept";
      // The rules may take no values any more. Adding it without them would drop what the person entered.
      if (last?.change.kind === "create" && last.change.request.values && !values) return "kept";
      if (form.history !== description.history) return "restored";
      const question = asks(last, description.history, agreed);
      if (question) return question;
      const submission: Submission = {
        kind: "create",
        request: {
          datasetId: now.datasetId,
          tableId: table.tableId,
          revision: description.revision,
          revisionSha256: description.revisionSha256,
          ...(description.history ? { history: description.history } : {}),
          idempotencyKey: crypto.randomUUID(),
          ...(values ? { values } : {}),
        },
        names: {
          list: description.name,
          table: table.name,
          fields: table.createFields.map(({ fieldId, name, type }) => ({ fieldId, name, type })),
        },
        ...labels,
        ...unkept(table.createFields, values ?? {}),
      };
      used.add(form.id);
      return land(
        form.id,
        submission.request,
        last
          ? kept.replace(place, last.id, submission, sender())
          : kept.submit(place, submission, sender(), form.id),
      );
    },
    canDelete(opened) {
      const now = view;
      const description = now?.description;
      if (
        !now ||
        now.opened !== opened ||
        !description?.history ||
        opened.record.version === null ||
        now.problem ||
        now.refused ||
        now.queryUnsupported ||
        !isLive()
      )
        return false;
      const target = {
        datasetId: now.datasetId,
        tableId: opened.tableId,
        recordId: opened.record.id,
        expectedVersion: opened.record.version,
        revision: description.revision,
        revisionSha256: description.revisionSha256,
        history: description.history,
      };
      return (
        matches(description, target) &&
        matches(authorized, target) &&
        matches(origins.get(opened.record), target)
      );
    },
    deleteIntent(opened, active) {
      const now = view;
      const description = now?.description;
      const { tableId, record } = opened;
      if (
        !active() ||
        !this.canDelete(opened) ||
        !now ||
        !description?.history ||
        record.version === null
      )
        return null;
      const request: RecordDelete = {
        datasetId: now.datasetId,
        tableId,
        recordId: record.id,
        expectedVersion: record.version,
        revision: description.revision,
        revisionSha256: description.revisionSha256,
        history: description.history,
        idempotencyKey: crypto.randomUUID(),
      };
      const key = recordKey(now.datasetId, tableId, record.id);
      const edit = all().changes.get(key)?.kept;
      const epoch = deleteEpoch;
      const valid = () =>
        active() &&
        epoch === deleteEpoch &&
        view?.opened === opened &&
        !view.problem &&
        matches(origins.get(record), request) &&
        matches(view.description, request) &&
        matches(authorized, request) &&
        !busy(key) &&
        !actions.has(key) &&
        all().changes.get(key)?.kept?.change === edit?.change;
      if (!valid()) return null;
      return () =>
        valid()
          ? act({ kind: "delete", request, edit, state: { kind: "saving" } }, active)
          : Promise.resolve(false);
    },
    retryAction(action, active) {
      return action.state.kind === "failed" ? act(action, active) : Promise.resolve(false);
    },
    discardAction(key, seen) {
      if (actions.get(key) !== seen) return;
      if (seen.state.kind !== "saving" && seen.state.kind !== "saved") setAction(key, null);
    },
    unsent,
    unsentUnread: () => kept.loaded(place) === "unread",
    async sendAgain(id, agreed = false) {
      const entry = unsent().find((each) => each.id === id);
      if (!isLive() || entry?.state !== "unconfirmed" || entry.check || entry.waiting)
        return "kept";
      const { request } = entry.change;
      const { datasetId, tableId, history } = request;
      const record =
        entry.change.kind === "edit"
          ? recordKey(datasetId, tableId, entry.change.request.recordId)
          : null;
      if (record && busy(record)) return "kept";
      if (history === undefined && !agreed) return "ask";
      // Whether the list is still of the change's history, unless the one on screen says so.
      const stops = async (): Promise<Stop | null> => {
        if (
          history === undefined ||
          (view?.datasetId === datasetId &&
            described === datasetId &&
            view.description?.history === history)
        )
          return null;
        try {
          const now = await operations.describe(datasetId);
          if (!isLive()) return { why: null, check: false };
          observeDelete(now);
          return now.history === history ? null : { why: { kind: "historyChanged" }, check: true };
        } catch (error) {
          const problem = isLive() ? shownProblem(error) : null;
          if (problem === "refused") invalidateDelete(datasetId);
          return {
            why: problem && { kind: "problem", problem },
            check:
              problem === "refused" &&
              !(
                entry.change.kind === "create" &&
                error instanceof ServerError &&
                error.problem === "not-found"
              ),
          };
        }
      };
      const sending = kept.again(place, id, sender(), stops);
      if (entry.change.kind === "edit") return (await sending).kind;
      return land(id, entry.change.request, sending);
    },
    async discardUnsent(id, expectedKey) {
      const before = unsent().find((each) => each.id === id);
      if (expectedKey && before?.change.request.idempotencyKey !== expectedKey) return false;
      const generation = formGeneration;
      const removed = await kept.discard(place, id);
      // Refresh only on OK, after the sheet can close. A late receipt alone must
      // never replace a different draft or a different table in the same list.
      if (removed && before?.state === "saved" && generation === formGeneration && isLive()) {
        const { datasetId, tableId } = before.change.request;
        const current = shown(datasetId, tableId);
        if (current && !current.opened) void read("refresh", true, false, true);
      }
      return removed;
    },
    async openUnsent(id) {
      const change = unsent().find((each) => each.id === id)?.change;
      if (change?.kind !== "edit") return "failed";
      const { datasetId, tableId, recordId } = change.request;
      return show(datasetId, tableId, recordId);
    },
    stop() {
      if (stopped) return;
      stopped = true;
      unfollow();
      remove();
      clear();
    },
  };
}
