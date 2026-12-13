import { activityAffectsFiles } from "../ipc/bridgeConstants";
import { useRequestSequence } from "./useRequestSequence";
import { collectionReadError, normalizeCollectionIcon } from "@dohc/workspace-contracts/collection";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type DragEvent,
  type ReactNode,
} from "react";
import {
  Archive,
  FolderInput,
  History,
  LayoutList,
  PanelsTopLeft,
  Plus,
  SlidersHorizontal,
  Undo2,
  Zap,
} from "lucide-react";
import { INBOX_COLLECTION_PATH } from "@dohc/workspace-contracts/inbox";
import { onEditHistory } from "./editHistory";
import { MoveInboxDialog } from "./MoveInboxDialog";
import {
  BoardView,
  CalendarView,
  createCollectionStore,
  deriveColumns,
  recordLabel,
  RecordProperties,
  TableView,
  useCollectionStore,
  type CollectionCellChange,
  type CollectionOptionCreate,
  type RelationChipTarget,
  type RelationChipWrapper,
  type TableAbandonedDraft,
  type TableNewRecord,
} from "@dohc/collection-views";
import { CellStatusNote } from "@dohc/collection-views/record";
import { parseIsoDate } from "@dohc/collection-views/calendar-dates";
import type {
  CollectionQueryParams,
  CollectionQueryResult,
  CollectionRecord,
  CollectionSchema,
  CollectionValue,
  FieldDefinition,
  OptionColor,
  ViewDefinition,
} from "@dohc/workspace-contracts";
import { type WorkspaceActivityEvent } from "../ipc/bridgeContract";
import { bridge } from "./bridge";
import { createActivityCoalescer } from "./workspaceActivityCoalescer";
import { useWorkspaceQuery } from "./workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "./workspace/workspaceSession";
import { SecondaryButton } from "./ui/controls";
import { PendingState } from "./ui/PendingState";
import { QueryBody } from "./ui/QueryBody";
import { TextNotSavedError } from "./shell/copyDetails";
import { ShellNoticeClear } from "./shell/useShellError";
import {
  CollectionCustomizeDialog,
  documentCollectionFiles,
} from "./collections/CollectionCustomizeDialog";
import {
  CollectionFrame,
  type CollectionFrameViews,
  type NewCollectionView,
} from "./collections/CollectionFrame";
import { FieldsDialog } from "./collections/FieldsDialog";
import { filterFields, QuickFilter, useColumnTools } from "./collections/QuickFilter";
import { ViewsDialog } from "./collections/ViewsDialog";
import { collectionChangeShell } from "./collectionChangeShells";
import {
  collectionFieldWriteLandings,
  collectionWritesPaused,
  createCollectionCellStatuses,
  currentCollectionWriteLineage,
  EDITS_PAUSED_MESSAGE,
  enqueueCollectionFieldWrite,
  type CollectionFieldUndo,
  retainUnsavedCollectionRecord,
  retainUnsavedFieldText,
  useCollectionWriteLineage,
  useCollectionWritesPaused,
  useCollectionWriteStatus,
} from "./collections/recordFieldWrites";
import { rewriteCollectionSchema } from "./collections/schemaWrite";
import {
  addView,
  addViewPreservingTable,
  deleteView,
  insertViewAt,
  orderGroupFields,
  renameView,
  setOptionColor,
  viewPlace,
} from "./collections/schemaAuthoring";
import { withErrorWords } from "../ipc/errorWords";
import { openLink } from "./linkActivation";
import { useCollectionFieldMarks, useTableFieldMarks } from "./collections/collectionFieldMarks";
import {
  AUTOMATIONS_FILE,
  automationCount,
  automationsFileMade,
  AutomationsPanel,
  useCollectionAutomations,
  type AutomationFocus,
} from "./collections/AutomationsPanel";
import { buttonAutomation } from "./collections/automationDraft";
import { useAutomationsPanelState } from "./collections/useAutomationsPanelState";
import { RecordButton } from "./collections/RecordButton";
import { CalendarNeedsDateField } from "./collections/CalendarNeedsDateField";
import { useAutomationButtons, useButtonStates } from "./collections/useAutomationButtons";
import { RecordPanel, type RecordPanelCommand } from "./collections/RecordPanel";
import { findCollectionRecord, type RecordPlace } from "./collections/findCollectionRecord";
import { invalidateRelationPeekCache } from "./collections/relationPeekCache";
import { RelationPeekCard, type SameCollectionPeekContext } from "./collections/RelationPeekCard";
import { useRecordPanel, type RecordPanelHost } from "./collections/useRecordPanel";
import type { RecordHistoryTarget } from "./collections/useRecordHistory";
import { useDocumentCollectionChangeMarks } from "./collections/collectionChangeMarks";

// The collection surface behind a tab://collection/<path> tab uses the shared
// @dohc/collection-views components bound to the desktop's collections.*
// bridge. Reads come from the engine's index; writes ride the record's live
// document frontmatter map — the same path agents and the PropertiesPanel
// take, so attribution and history stay parallel.

// How many records a board or calendar drains before the page-by-page
// drain stops. Ten default engine pages: enough for every view we have
// seen, small enough that a 10,000-record collection does not issue 100
// queries and mount them all. Exported for CollectionPage.test.tsx.
export const DRAIN_RECORD_LIMIT = 1000;

const RECORD_GONE = "This record is no longer in this Collection.";
const RECORD_NOT_FOUND =
  "dohc could not find this record in the first 5,000 records. Close it, then open it from its view.";
const RECORD_NOT_READ = "dohc could not read this record. Close it, then open it again.";

type FoundRecord =
  | { record: CollectionRecord; place: RecordPlace }
  | { record: null; problem: string };

/** Answers null once `superseded`, having read no further page. */
async function findRecord(
  read: (params: CollectionQueryParams) => Promise<CollectionQueryResult>,
  collectionPath: string,
  recordId: string,
  known: { place: RecordPlace } | null,
  superseded: () => boolean,
): Promise<FoundRecord | null> {
  const result = await findCollectionRecord(read, collectionPath, recordId, {
    known,
    resolveRelations: true,
    superseded,
  });
  if (!result) return null;
  if (result.status === "found") return { record: result.record, place: result.place };
  return { record: null, problem: result.status === "gone" ? RECORD_GONE : RECORD_NOT_FOUND };
}

/**
 * The field a record's name is a value of, as `recordLabel` reads it: its
 * `title`, then its `name`, where that holds text. Null for a record named
 * by its file.
 */
function labelField(
  values: ReadonlyArray<{ field: string; value: CollectionValue }>,
): string | null {
  for (const preferred of ["title", "name"]) {
    const matches = values.filter((entry) => entry.field.toLowerCase() === preferred);
    const entry =
      matches.find((candidate) => candidate.field === preferred) ??
      matches.sort((a, b) => (a.field < b.field ? -1 : 1))[0];
    if (entry && typeof entry.value === "string" && entry.value.trim().length > 0)
      return entry.field;
  }
  return null;
}

/** How the shell makes a record the page asks for. */
export interface NewRecordOptions {
  /** The record's name, which names its file as a new page's title does. Absent, the file is Untitled. */
  title?: string;
  /** False keeps the record's file out of a tab. */
  open?: boolean;
  /**
   * Receives why the record was not made, and what finishes a creation that
   * stopped part way. True when the page reports it with what was typed, so
   * the shell reports nothing more.
   */
  onFailure?(failure: {
    reason: string;
    retry: (() => void) | null;
    /** The record's file exists and the record is not finished. `retry` finishes that same creation. */
    partial?: boolean;
    /** The record a failed resume belongs to. Its only retry is that resume. */
    recordId?: string;
  }): boolean;
}

/**
 * The text field a Collection's records are named in: `title`, then `name`,
 * by `recordLabel`'s rule for a record's values. Undefined where the
 * Collection has neither.
 */
function nameFieldOf(schema: CollectionSchema): FieldDefinition | undefined {
  for (const preferred of ["title", "name"]) {
    const matches = schema.fields.filter(
      (field) => field.type === "text" && field.name.toLowerCase() === preferred,
    );
    const field =
      matches.find((candidate) => candidate.name === preferred) ??
      matches.sort((a, b) => (a.name < b.name ? -1 : 1))[0];
    if (field) return field;
  }
  return undefined;
}

export interface CollectionRecordReturn {
  collectionPath: string;
  recordId: string;
  label: string;
}

export interface CollectionRecordFocus {
  recordId: string;
  seq: number;
  returnTrail?: readonly CollectionRecordReturn[];
}

export interface OpenRelatedRecordRequest {
  collectionPath: string;
  recordId: string;
  returnTrail?: readonly CollectionRecordReturn[];
}

export interface CollectionPageProps extends RecordPanelHost {
  readOnly?: boolean;
  // A received share's Collection: a share view's, or one under shared-with-me/.
  // It can be writable, at Edit level. Change marks name authors as the
  // record's own page does.
  receivedShare?: boolean;
  accessEnded?: boolean;
  writeRefusal?: string;
  workspaceId: string;
  collectionPath: string;
  // Which view is open is per-user local state the shell persists in the
  // workbench UI state, keyed by collection path — closing the tab or
  // restarting the app must not reset it. null means "no stored choice":
  // the page falls back to the schema's first view.
  activeViewName: string | null;
  onActiveViewChange: (viewName: string | null) => void;
  // The shell creates the record file (naming it needs the file listing,
  // which the shell owns) and opens it in a tab unless asked not to;
  // adoption mints the id. `created` runs once the record exists, before it opens.
  onNewRecord: (
    collectionPath: string,
    created?: (record: { path: string; recordId: string }) => void,
    options?: NewRecordOptions,
  ) => void;
  // The md file IS the record. A record opens in the panel beside its view;
  // this opens its file in a tab, as the panel's Open as page does.
  onOpenRecord: (recordPath: string) => void;
  // Draws a record's page body under its fields in the panel, by the
  // record's file. The shell owns the file's editor, so the body is the
  // document a file tab shows. Absent, the panel shows the fields alone.
  renderRecordBody?: (recordPath: string) => ReactNode;
  // Runs `then` once the body's unsaved text is saved, as closing a file
  // tab does: before the record leaves the panel, and before its file opens
  // in a tab. A save that fails keeps the record open, and `then` never runs.
  settleRecordBody?: (then: () => void) => void;
  onOpenRecordHistory?: (record: RecordHistoryTarget) => void;
  onOpenMomentDiff?: (momentId: string, path: string) => void;
  onOpenFile: (path: string) => void;
  onOpenScheduleSettings: () => void;
  // The shell's error hook and success notices: a toast, then a row in
  // Notices. A success notice can carry an Undo. A row with an identity
  // replaces the row of that identity.
  onError: (
    fallback: string,
    error: unknown,
    retry?: (() => void) | null,
    identity?: string,
  ) => void;
  onNotice: (message: string, undo?: () => void) => void;
  // A notice asked to open one automation here, at its runs or its switch.
  // The page reports when it has taken the ask.
  automationFocus: AutomationFocus | null;
  onAutomationFocused: () => void;
  onQuickCapture?: () => void;
  onDropToInbox?: (files: File[]) => void;
  onOpenRelatedRecord?: (request: OpenRelatedRecordRequest) => boolean | void;
  recordFocus?: CollectionRecordFocus | null;
  onRecordFocused?: (seq: number) => void;
  initialBackTrail?: readonly CollectionRecordReturn[];
  onBackTrailChange?: (trail: readonly CollectionRecordReturn[], recordId: string | null) => void;
}

const openCellLink = (url: string) => void openLink(url);

export function CollectionPage({
  readOnly = false,
  receivedShare = false,
  accessEnded = false,
  writeRefusal,
  workspaceId,
  collectionPath,
  activeViewName,
  onActiveViewChange,
  onNewRecord,
  onOpenRecord,
  renderRecordBody,
  settleRecordBody,
  onOpenRecordHistory,
  onOpenMomentDiff,
  onOpenFile,
  onOpenScheduleSettings,
  onError,
  onNotice,
  automationFocus,
  onAutomationFocused,
  onQuickCapture,
  onDropToInbox,
  onOpenRelatedRecord,
  recordFocus,
  onRecordFocused,
  initialBackTrail,
  onBackTrailChange,
  initialOpenRecord,
  onOpenRecordChange,
  initialRecordPanelWidth,
  onRecordPanelWidthChange,
  suppressRightPanel = false,
  onOpenRightPanel,
}: CollectionPageProps) {
  const [details, setDetails] = useState<{ schema: CollectionSchema; objectId: string } | null>(
    null,
  );
  const [loadError, setLoadError] = useState<string | null>(null);
  // Latest-wins token (engineRebuildToken idiom): only the newest read may
  // write state, so a slow response can never repaint a newer one. The tab
  // is keyed by its path and the shell remounts per workspace, so the pair
  // (workspaceId, collectionPath) is fixed for this component's lifetime —
  // the token guards out-of-order responses within it.
  const detailsRequest = useRequestSequence();
  // The default view's records, read alongside the schema. The first query takes it, and uses it
  // only when it asks for the same records under the same schema request, with no workspace
  // activity from when it was issued until it answered.
  const prefetched = useRef<{
    key: string;
    request: number;
    activity: number;
    result: Promise<CollectionQueryResult>;
  } | null>(null);
  const activitySeen = useRef(0);
  const [changeMarksRefresh, setChangeMarksRefresh] = useState(0);
  // A failed read also goes to a toast and a Notices row, once for each message, and the row goes when a read works.
  const clearNotice = useContext(ShellNoticeClear);
  const loadNotice = useRef({
    message: null as string | null,
    report: onError,
    clear: clearNotice,
    retry: () => {},
  });
  loadNotice.current.report = onError;
  loadNotice.current.clear = clearNotice;
  const refreshDetails = useCallback(async () => {
    const request = detailsRequest.next();
    const identity = `collection-read:${collectionPath}`;
    const failed = (message: string, fallback: string, error: unknown) => {
      setLoadError(message);
      if (loadNotice.current.message === message) return;
      loadNotice.current.message = message;
      // Notices drops the row its Try again runs from, so a retry that fails again reports again.
      loadNotice.current.report(
        fallback,
        error,
        () => {
          loadNotice.current.message = null;
          loadNotice.current.retry();
        },
        identity,
      );
    };
    try {
      const result = await bridge().getCollection({
        workspaceId,
        collectionPath,
      });
      if (!detailsRequest.isCurrent(request)) return;
      const readError = collectionReadError(result.reasons, `${collectionPath}/collection.yaml`);
      if (readError) {
        setDetails(null);
        failed(readError, readError, new Error(readError));
        return;
      }
      setDetails({ schema: result.schema, objectId: result.objectId });
      setLoadError(null);
      // A row an earlier mount of this tab filed goes too.
      loadNotice.current.message = null;
      loadNotice.current.clear?.(identity);
    } catch (error) {
      if (!detailsRequest.isCurrent(request)) return;
      const fallback = "dohc could not load this Collection.";
      failed(withErrorWords(fallback, error), fallback, error);
    }
  }, [workspaceId, collectionPath]);
  useEffect(() => {
    void refreshDetails();
    return () => {
      // A response landing after unmount must not write state.
      detailsRequest.next();
    };
  }, [refreshDetails]);

  // The store owns query state and guards its own async responses with a
  // request token; the desktop binds its executor to the query bridge call.
  const nextEditId = useRef(0);
  const discardListeners = useRef(new Set<(writeId: number) => void>());
  const subscribeToDiscardedWrites = useCallback((listener: (writeId: number) => void) => {
    discardListeners.current.add(listener);
    return () => {
      discardListeners.current.delete(listener);
    };
  }, []);
  const completedEdits = useRef(new Map<string, number>());
  const indexedEdits = useRef(new WeakMap<CollectionRecord, ReadonlyMap<string, number>>());
  const readFrom = useRef(new WeakMap<CollectionRecord, number>());
  const executor = useCallback(
    async (params: CollectionQueryParams) => {
      const taken = prefetched.current;
      prefetched.current = null;
      if (
        taken?.key === JSON.stringify(params) &&
        detailsRequest.isCurrent(taken.request) &&
        activitySeen.current === taken.activity
      ) {
        const early = await taken.result;
        if (activitySeen.current === taken.activity) return early;
      }
      // Only index commits confirmed before this query belong to its acknowledgement.
      const acknowledged = new Map(completedEdits.current);
      const landings = collectionFieldWriteLandings();
      const result = await bridge().queryCollectionRecords({ workspaceId, ...params });
      return {
        ...result,
        records: result.records.map((record) => {
          const indexed = { ...record };
          indexedEdits.current.set(indexed, acknowledged);
          readFrom.current.set(indexed, landings);
          return indexed;
        }),
      };
    },
    [workspaceId],
  );
  const cells = useMemo(
    () =>
      createCollectionCellStatuses(workspaceId, collectionPath, (record) =>
        readFrom.current.get(record),
      ),
    [workspaceId, collectionPath],
  );
  const acknowledgedWriteId = useCallback(
    (record: CollectionRecord, field: string) =>
      indexedEdits.current.get(record)?.get(JSON.stringify([record.id, record.path, field])) ?? 0,
    [],
  );
  const store = useMemo(
    () => createCollectionStore({ collectionPath, executor }),
    [collectionPath, executor],
  );
  useEffect(() => {
    const params = { collectionPath, resolveRelations: true };
    const result = executor(params);
    result.catch(() => undefined);
    prefetched.current = {
      key: JSON.stringify(params),
      request: detailsRequest.current(),
      activity: activitySeen.current,
      result,
    };
  }, [collectionPath, executor]);
  const refreshStore = useCallback(() => {
    invalidateRelationPeekCache(workspaceId, collectionPath);
    return store.refresh();
  }, [workspaceId, collectionPath, store]);
  const state = useCollectionStore(store);
  // The ⚡ on each field an automation sets: one read per Collection, again
  // only when main's automations change.
  const tableFieldMarks = useTableFieldMarks(useCollectionFieldMarks(collectionPath));
  const tableChangeMarks = useDocumentCollectionChangeMarks({
    workspaceId,
    collectionPath,
    records: state.records,
    enabled: Boolean(onOpenRecordHistory) && state.records.length > 0,
    refreshKey: changeMarksRefresh,
    receivedShare,
    onOpenRecordHistory,
    onOpenMomentDiff,
    onError,
  });

  // The people a person field can name: the ones main lists for this
  // Collection. A person cell then opens a picker and shows names. Without
  // the list, as on a received share, the cell keeps the typed id.
  const hasPersonField = details?.schema.fields.some((field) => field.type === "person") ?? false;
  const peopleRead = useWorkspaceQuery(useWorkspaceSession(), {
    key: JSON.stringify([workspaceId, collectionPath, hasPersonField]),
    manual: !hasPersonField,
    load: () => bridge().listAutomationPeople({ workspaceId, collectionPath }),
  });
  const people = useMemo(() => {
    const listed = peopleRead.value;
    if (listed?.status !== "listed" || listed.people.length === 0) return undefined;
    return listed.people.map((person) => ({ id: person.userId, name: person.name }));
  }, [peopleRead.value]);
  const personLabel = useMemo(() => {
    if (!people) return undefined;
    const names = new Map(people.map((person) => [person.id, person.name]));
    return (userId: string) => names.get(userId) ?? null;
  }, [people]);

  const views = details?.schema.views ?? [];
  const activeView: ViewDefinition | null =
    views.find((view) => view.name === activeViewName) ?? views[0] ?? null;

  // One query per (schema arrival, view change). The first takes the records
  // read alongside the schema when its view asks for the same ones.
  const activeViewKey = activeView
    ? JSON.stringify([activeView.name, activeView.kind, activeView.groupBy, activeView.sort])
    : "";
  const [search, setSearch] = useState("");
  const searchable = useMemo(
    () => (details ? filterFields(deriveColumns(details.schema, activeView?.visibleFields)) : []),
    [details, activeView],
  );
  const searchField = searchable.find((field) => field.type === "text")?.name;
  const tools = useColumnTools(
    JSON.stringify([workspaceId, collectionPath, details?.objectId, activeViewKey]),
    searchable,
    false,
  );
  const criteria = state.query.filter;
  const quickSearch = criteria?.field === searchField && criteria?.operator === "contains";
  function filter(next?: CollectionQueryParams["filter"]) {
    setSearch(
      next && next.field === searchField && next.operator === "contains" ? String(next.value) : "",
    );
    void store.setQuery({ filter: next });
  }
  useEffect(() => {
    if (criteria && !searchable.some((f) => f.name === criteria.field)) filter();
    else if (criteria && !quickSearch) setSearch("");
  }, [searchable, criteria]);
  const detailsLoaded = details !== null;
  const activeViewRef = useRef(activeView);
  activeViewRef.current = activeView;
  useEffect(() => {
    if (!detailsLoaded) return;
    const view = activeViewRef.current;
    setSearch("");
    void store.setQuery({
      filter: undefined,
      groupBy: view?.kind === "board" && view.groupBy ? view.groupBy : undefined,
      sort: view && view.sort.length > 0 ? view.sort : undefined,
      resolveRelations: true,
    });
  }, [store, detailsLoaded, activeViewKey]);

  // The ⚡ panel and the header's count read the Collection's automations.
  const automations = useCollectionAutomations(workspaceId, collectionPath, onError);
  const automationsState = useAutomationsPanelState({
    reload: automations.reload,
    asksToClose: true,
    suppressRightPanel,
    onOpenRightPanel,
    // The ⚡ panel takes the open record's place once what the record's body holds is saved.
    beforeShow: (show) => recordPanel.afterSettled(show),
  });
  const automationsOpen = automationsState.toggle.open;
  const [customizing, setCustomizing] = useState(false);
  const [movingInboxRecord, setMovingInboxRecord] = useState<{
    id: string;
    path: string;
    title: string;
  } | null>(null);
  const [inboxArchiving, setInboxArchiving] = useState(false);
  const [inboxDragOver, setInboxDragOver] = useState(false);
  const isInboxCollection = collectionPath === INBOX_COLLECTION_PATH;
  const [backTrail, setBackTrailState] = useState<CollectionRecordReturn[]>(() =>
    initialBackTrail ? [...initialBackTrail] : [],
  );
  const onBackTrailChangeRef = useRef(onBackTrailChange);
  onBackTrailChangeRef.current = onBackTrailChange;
  const setBackTrail = useCallback((next: CollectionRecordReturn[], recordId: string | null) => {
    setBackTrailState(next);
    onBackTrailChangeRef.current?.(next, recordId);
  }, []);
  // The open record's panel: which record it shows, by its id, where focus goes, and what the shell keeps with the tab.
  const recordPanel = useRecordPanel({
    initialOpenRecord,
    onOpenRecordChange,
    initialRecordPanelWidth,
    onRecordPanelWidthChange,
    suppressRightPanel,
    onOpenRightPanel,
    settle: settleRecordBody,
    onClose: () => setBackTrail([], null),
    // The ⚡ panel may hold a draft, so it is asked to close, and the record opens once it has.
    otherPanel: automationsState.toggle,
  });
  const openRecordId = recordPanel.openKey;
  // What takes the open record's body off the page waits until what the body holds is saved.
  const afterBodySaved = recordPanel.afterSettled;
  const afterBodySavedRef = useRef(afterBodySaved);
  afterBodySavedRef.current = afterBodySaved;
  useEffect(() => {
    if (!automationFocus) return;
    automationsState.focus(automationFocus);
    onAutomationFocused();
  }, [automationFocus?.seq]);
  const unread = state.collection === null;
  const panelReady = details !== null && !unread;
  const lastRecordFocusSeq = useRef(0);
  useEffect(() => {
    if (!panelReady || !recordFocus || recordFocus.seq === lastRecordFocusSeq.current) return;
    lastRecordFocusSeq.current = recordFocus.seq;
    const trail = recordFocus.returnTrail ? [...recordFocus.returnTrail] : [];
    const targetId = recordFocus.recordId;
    recordPanel.open(targetId, () => {
      setBackTrail(trail, targetId);
    });
    onRecordFocused?.(recordFocus.seq);
  }, [panelReady, recordFocus?.seq]);
  // With the panel closed, only a change to automations.yaml re-reads them;
  // with it open, any change here may be a run, so the last-run marks read
  // again too.
  const automationsOpenRef = useRef(automationsOpen);
  automationsOpenRef.current = automationsOpen;
  const automationsTouched = useRef(false);
  const reloadAutomations = automations.reload;

  // Invalidation: refresh when a settled batch touches this collection's
  // folder (or arrives without path detail), on the shell's trailing-edge
  // coalescing cadence. The store's token makes the refresh latest-wins.
  // Button fields: what each shows, and presses in flight from this window.
  // Their states follow the Collection's files, automations.yaml included.
  const buttons = useAutomationButtons({
    workspaceId,
    of: readOnly ? null : { collectionPath },
    onError,
    onNotice,
  });
  useEffect(() => {
    void buttons?.refresh();
  }, [buttons]);
  const refreshCoalescer = useMemo(
    () =>
      createActivityCoalescer(() => {
        void refreshStore();
        void refreshDetails();
        if (automationsOpenRef.current || automationsTouched.current) void reloadAutomations();
        automationsTouched.current = false;
        void buttons?.refresh();
      }),
    [refreshStore, refreshDetails, reloadAutomations, buttons],
  );
  // Stable while the store is, so the table keeps each cell's element.
  const renderButton = useCallback(
    (field: FieldDefinition, record: CollectionRecord) =>
      buttons === null ? null : (
        <RecordButton
          buttons={buttons}
          field={field.name}
          recordId={record.id}
          recordLabel={recordLabel(record)}
        />
      ),
    [buttons],
  );
  useEffect(() => {
    const prefix = `${collectionPath}/`;
    const automationsPath = `${prefix}${AUTOMATIONS_FILE}`;
    const unsubscribe = bridge().onWorkspaceActivity((event: WorkspaceActivityEvent) => {
      activitySeen.current += 1;
      // Another workspace's activity is never this collection's; a
      // scope-free event (logout, registry change) still refreshes.
      if (event.workspaceId !== undefined && event.workspaceId !== workspaceId) {
        return;
      }
      if (!activityAffectsFiles(event)) return;
      if (
        event.paths?.length &&
        !event.paths.some((path) => path === collectionPath || path.startsWith(prefix))
      ) {
        return;
      }
      if (!event.paths?.length || event.paths.includes(automationsPath)) {
        automationsTouched.current = true;
      }
      setChangeMarksRefresh((count) => count + 1);
      refreshCoalescer.schedule();
    });
    return () => {
      refreshCoalescer.cancel();
      unsubscribe();
    };
  }, [refreshCoalescer, workspaceId, collectionPath]);

  // Board and calendar place every record, so they cannot stop at the
  // engine's first page: once a page settles with a cursor, ask for the
  // next until the cursor runs out. One call per settled page — the effect
  // re-runs when the cursor changes, nothing fires after unmount, and the
  // store ignores overlapping loadMore calls. The drain stops at
  // DRAIN_RECORD_LIMIT so a huge collection does not issue every page; the
  // capped view says how many records it shows.
  const drainAllPages = activeView?.kind === "board" || activeView?.kind === "calendar";
  useEffect(() => {
    if (
      !drainAllPages ||
      state.status !== "ready" ||
      state.nextCursor === null ||
      state.records.length >= DRAIN_RECORD_LIMIT
    ) {
      return;
    }
    void store.loadMore();
  }, [drainAllPages, state.status, state.nextCursor, state.records.length, store]);
  const drainCapped =
    drainAllPages && state.nextCursor !== null && state.records.length >= DRAIN_RECORD_LIMIT;

  // The table pages on demand instead: TableView reports when the viewport
  // nears the end of the loaded rows.
  // A refresh can reject a near-end request while the same rows remain on
  // screen. Retry when that query settles, even without another scroll.
  const loadNextPage = useCallback(
    () => void store.loadMore(),
    [store, state.status, state.nextCursor],
  );

  // The last edit that landed, as the write that puts its field back, or takes it out of a record that had
  // none: Undo last edit, ⌘Z and Edit > Undo send it, and it changes nothing once the field holds another value.
  const [undo, setUndo] = useState<{
    change: CollectionCellChange;
    undoing: CollectionFieldUndo;
  } | null>(null);
  const undoRef = useRef(undo);
  undoRef.current = undo;

  // The global host finishes accepted edits after this page unmounts.
  const lineage = useCollectionWriteLineage(workspaceId);
  const enqueueCellChange = useCallback(
    // `settled`: the write landed, or is kept in the list of unsaved changes with its value. It runs once.
    (
      change: CollectionCellChange,
      createOption?: string,
      settled?: () => void,
      opensNewRecord = false,
      undoing?: CollectionFieldUndo,
    ) => {
      const editId = ++nextEditId.current;
      const key = JSON.stringify([change.recordId, change.recordPath, change.field]);
      // Undo waits for the newest edit to land, and then puts back that edit's field.
      setUndo(null);
      enqueueCollectionFieldWrite(
        workspaceId,
        collectionPath,
        change,
        createOption,
        lineage,
        (before) => {
          completedEdits.current.set(key, Math.max(completedEdits.current.get(key) ?? 0, editId));
          if (!undoing && !opensNewRecord && before !== undefined && editId === nextEditId.current)
            setUndo({
              change: {
                recordId: change.recordId,
                recordPath: change.recordPath,
                field: change.field,
                value: before.value ?? null,
                previousValues: [change.value],
              },
              undoing: before.value === undefined ? "remove-field" : "put-back",
            });
          settled?.();
        },
        () => {
          for (const listener of discardListeners.current) listener(editId);
        },
        settled,
        opensNewRecord,
        undoing,
      );
      return editId;
    },
    [workspaceId, collectionPath, lineage],
  );
  // File and version operations disable new edits until their paths settle.
  const writesPaused = useCollectionWritesPaused(workspaceId);
  const onCellChange = writesPaused ? undefined : enqueueCellChange;
  const undoLast = () => {
    const offer = undoRef.current;
    if (!offer) return;
    setUndo(null);
    enqueueCellChange(offer.change, undefined, undefined, false, offer.undoing);
  };
  const undoByKey = useRef((): boolean => false);
  const stopUndoKeys = useRef<(() => void) | null>(null);
  // The frame holds the record panel too, where an edit can leave focus.
  const setPageAnchor = useCallback((node: HTMLDivElement | null) => {
    stopUndoKeys.current?.();
    const frame = node?.closest("section");
    stopUndoKeys.current = frame
      ? onEditHistory(frame, (command) => command === "undo" && undoByKey.current())
      : null;
  }, []);
  const writeStatus = useCollectionWriteStatus(workspaceId, collectionPath);
  const writeError = writeStatus.error;
  // Settled writes can precede activity events; both share one refresh burst.
  const settledWrites = writeStatus.settled;
  const seenSettledWrites = useRef(settledWrites);
  useEffect(() => {
    if (settledWrites === seenSettledWrites.current) return;
    seenSettledWrites.current = settledWrites;
    refreshCoalescer.schedule();
  }, [settledWrites, refreshCoalescer]);

  // The page is open. A creation that answers after it closed changes nothing on screen.
  const pageOpen = useRef(true);
  useEffect(() => {
    pageOpen.current = true;
    return () => {
      pageOpen.current = false;
    };
  }, []);
  const tableSide = useRef<Parameters<NonNullable<TableNewRecord["bind"]>>[0] | null>(null);
  // The creations the table's new rows handed over that have not ended, and the records they made that no notice
  // has counted. Once the last creation ends the view reads its records, and `rowsDue` waits for that read.
  const rowsOut = useRef(0);
  const rowsMade = useRef<string[]>([]);
  const rowsDue = useRef(false);
  const [rowsRead, setRowsRead] = useState(0);
  // The records new rows made that no row on screen shows get one notice, so a burst of rows gets one. It waits
  // for the read that started after the last of them was written, which `rowsRead` counts.
  useEffect(() => {
    if (!rowsDue.current || state.status !== "ready" || rowsOut.current > 0) return;
    rowsDue.current = false;
    const side = tableSide.current;
    const unseen = rowsMade.current
      .splice(0)
      .filter((recordId) => side !== null && !side.shows(recordId)).length;
    if (unseen > 0)
      onNotice(
        unseen === 1
          ? "Created 1 record. It is not shown in this view."
          : `Created ${unseen} records. They are not shown in this view.`,
      );
  }, [rowsRead, state.status]);
  // The record made a moment ago from a board, a calendar, or New record beside one, which opens in the panel with its name ready to type.
  const [justMade, setJustMade] = useState<string | null>(null);
  const openMade = useRef<(recordId: string) => void>(() => undefined);
  const panelShows = recordPanel.openKeyRef;
  /**
   * Makes a record from a board or a calendar, with a value in one field
   * where the column or the day gives one. The record then opens in the
   * panel, in no file tab. A creation that answers after the page closed
   * still writes its value, and opens nothing.
   */
  const makeRecord = useCallback(
    (field?: string, value?: CollectionValue) => {
      // The record the panel shows as the person asks. One they open meanwhile keeps the panel, and its focus.
      const asked = panelShows.current;
      onNewRecord(
        collectionPath,
        (record) => {
          if (field !== undefined && value !== undefined && value !== null)
            enqueueCellChange(
              { recordId: record.recordId, recordPath: record.path, field, value },
              undefined,
              undefined,
              true,
            );
          const show = () => {
            if (pageOpen.current && panelShows.current === asked) openMade.current(record.recordId);
          };
          // The view reads its records first, so the panel finds the new one among them.
          if (pageOpen.current) void refreshStore().then(show, show);
        },
        { open: false },
      );
    },
    [onNewRecord, collectionPath, enqueueCellChange, refreshStore],
  );
  const newRecord = useCallback(
    () => (tableSide.current ? tableSide.current.start() : makeRecord()),
    [makeRecord],
  );
  // The lineage this page opened under. The shell opens a new page when the workspace changes versions or restores
  // earlier work, so a row typed here belongs to this one, whatever the workspace's lineage is by the time it is saved.
  const pageLineage = useState(() => currentCollectionWriteLineage(workspaceId))[0];
  const rowHost = useRef({
    onNewRecord,
    enqueueCellChange,
    onError,
    collectionName: collectionPath,
  });
  rowHost.current = {
    onNewRecord,
    enqueueCellChange,
    onError,
    collectionName: details?.schema.name ?? collectionPath.split("/").at(-1) ?? collectionPath,
  };
  /**
   * The table's new row. Saving it creates the record's file, named from
   * the row's title or name, then writes each typed value as an edit of a
   * cell does. The row is gone as soon as it is saved, so what becomes of
   * the creation shows elsewhere: a notice keeps what was typed for a record
   * that was not made, and the list of unsaved changes keeps a value whose
   * write failed. One object for the page's life, so the table builds
   * nothing again.
   */
  const tableNewRecord = useMemo((): TableNewRecord => {
    const text = (value: CollectionValue) =>
      Array.isArray(value) ? value.join(", ") : String(value);
    /**
     * Keeps what a row held and did not save where the person can copy it:
     * a notice of this workspace's shell while the window shows the
     * workspace, and once it shows another, the list of unsaved Collection
     * changes, which outlives the shell and keeps entries by workspace.
     */
    // `made`: the record's file exists and the record is not finished, which `reason` says. Nothing then says it was not created.
    const keep = (
      values: Readonly<Record<string, CollectionValue>>,
      typed: string,
      reason: string,
      retry: (() => void) | null,
      left?: { field: string; text: string },
      made = false,
    ) => {
      if (collectionChangeShell(workspaceId)) {
        const message = made
          ? `${reason} You typed: ${typed}`
          : `dohc did not create a record in ${rowHost.current.collectionName}. ${reason} You typed: ${typed}`;
        rowHost.current.onError(message, new TextNotSavedError(message, typed), retry);
        // The kept row holds everything typed: its values, and text an editor held that its field cannot take, under that field.
      } else
        retainUnsavedCollectionRecord(
          workspaceId,
          collectionPath,
          left ? { ...values, [left.field]: left.text } : values,
          made ? reason : `dohc did not create this record. ${reason}`,
        );
    };
    const save: TableNewRecord["save"] = (values, made) => {
      const now = rowHost.current;
      const entries = Object.entries(values).map(([field, value]) => ({ field, value }));
      const named = labelField(entries);
      const typed = entries.map((entry) => `${entry.field}: ${text(entry.value)}`).join(", ");
      // What a field write checks, checked before the file is made: a file made where its values would be refused
      // is a named record with empty fields. Nothing is made, and all the row held is kept once.
      const refusal =
        mayNotWrite.current() ??
        (collectionWritesPaused(workspaceId)
          ? "Editing was paused while dohc changed files in this workspace."
          : null) ??
        (pageLineage !== currentCollectionWriteLineage(workspaceId)
          ? "This workspace changed versions or restored earlier work."
          : null);
      if (refusal !== null) {
        if (typed !== "") keep(values, typed, refusal, null);
        return;
      }
      // The creation is out until the file is made or the creation fails. A resume that ends later is the same one.
      let out = true;
      rowsOut.current++;
      const ended = (recordId?: string) => {
        if (recordId !== undefined) rowsMade.current.push(recordId);
        if (out) rowsOut.current--;
        out = false;
        if (rowsOut.current > 0 || !pageOpen.current) return;
        // The view reads its records, and the table then says which of the records the rows made no row on screen shows.
        const read = () => {
          if (!pageOpen.current) return;
          rowsDue.current = true;
          setRowsRead((count) => count + 1);
        };
        void refreshStore().then(read, read);
      };
      now.onNewRecord(
        collectionPath,
        (record) => {
          made(record.recordId);
          // The file is made. Each typed value is written as an edit of a cell is, whether or not the page is still
          // open. A write that fails is in the list of unsaved changes, with its value and its Try again.
          // The creation ends once its values are written, or kept in that list: a read before then finds the record
          // without them, where its own name would not put it.
          let writes = entries.length;
          if (writes === 0) ended(record.recordId);
          for (const { field, value } of entries) {
            now.enqueueCellChange(
              { recordId: record.recordId, recordPath: record.path, field, value },
              undefined,
              () => {
                writes -= 1;
                if (writes === 0) ended(record.recordId);
              },
              true,
            );
          }
        },
        {
          ...(named === null ? {} : { title: text(values[named] ?? null) }),
          open: false,
          onFailure: (failure) => {
            ended();
            // A record with nothing typed in it has nothing to keep, so the shell reports it as it does any creation.
            if (typed === "") return false;
            // No row is left to say why, so what it held is kept with the failure. A file that exists and is not
            // finished keeps the shell's own resume, which writes these values when it finishes. Where nothing
            // was made, Try again makes the record again.
            keep(
              values,
              typed,
              failure.reason,
              failure.retry ?? (failure.partial ? null : () => void save(values, made)),
              undefined,
              failure.partial,
            );
            return true;
          },
        },
      );
    };
    return {
      bind: (side) => {
        tableSide.current = side;
        return () => {
          if (tableSide.current === side) tableSide.current = null;
        };
      },
      save,
      // What the row held and did not save goes to a notice, whose details hold all of it. Nothing is created.
      onUnsaved: (row) => {
        const typed = [
          ...Object.entries(row.values).map(([field, value]) => `${field}: ${text(value)}`),
          ...(row.text ? [`${row.text.field}: ${row.text.text}`] : []),
        ].join(", ");
        const field = Object.keys(row.values)[0] ?? "";
        if (row.why === "closed")
          return keep(
            row.values,
            typed,
            `Enter a value ${row.text?.field ?? "the field"} can take.`,
            null,
            row.text,
          );
        const why = mayNotWrite.current() ?? "The field changed, or this view no longer shows it.";
        const message = `dohc did not save what you typed in the ${field} field of the new record. ${why} You typed: ${typed}`;
        rowHost.current.onError(message, new TextNotSavedError(message, typed));
        return `The ${field} field changed, so its value left this row. A notice has what you typed.`;
      },
    };
  }, [collectionPath, store, workspaceId, pageLineage]);
  // Why the page may not write now, read when the new row is saved or gives a value back.
  const mayNotWrite = useRef<() => string | null>(() => null);
  // A board column's New: the record starts with the column's value, written
  // through the same queue as any edit once the record exists.
  const groupBy = activeView?.kind === "board" ? activeView.groupBy : undefined;
  const newRecordInGroup = useCallback(
    (value: CollectionValue) => makeRecord(groupBy ?? undefined, value),
    [makeRecord, groupBy],
  );
  // Stable, so opening or closing a record builds no column of the table again.
  const openInPanel = useRef(recordPanel.open);
  openInPanel.current = recordPanel.open;
  const openRecord = useCallback(
    (record: CollectionRecord) => openInPanel.current(record.id, () => setBackTrail([], record.id)),
    [setBackTrail],
  );
  openMade.current = (recordId) => {
    setJustMade(recordId);
    openInPanel.current(recordId, () => setBackTrail([], recordId));
  };

  const [sought, setSought] = useState<({ id: string } & FoundRecord) | null>(null);
  const heldRecord =
    openRecordId === null
      ? undefined
      : (state.records.find((record) => record.id === openRecordId) ??
        state.groups
          ?.flatMap((group) => group.records)
          .find((record) => record.id === openRecordId));
  const found = sought !== null && sought.id === openRecordId ? sought : null;
  // The record as last seen, which the panel shows while a refresh that left it out looks for it again.
  const lastRecord = useRef<CollectionRecord | null>(null);
  if (heldRecord ?? found?.record) lastRecord.current = heldRecord ?? found?.record ?? null;
  else if (lastRecord.current?.id !== openRecordId || found !== null) lastRecord.current = null;
  const shownRecord = lastRecord.current;
  useLayoutEffect(
    () => cells.read(shownRecord ? [...state.records, shownRecord] : state.records),
    [cells, state.records, shownRecord],
  );
  useSyncExternalStore(cells.subscribe, cells.version);
  const relationNavRef = useRef({ collectionPath, shownRecord, backTrail, onOpenRelatedRecord });
  relationNavRef.current = { collectionPath, shownRecord, backTrail, onOpenRelatedRecord };
  const openRelation = useCallback(
    (target: RelationChipTarget, sourceRecord?: CollectionRecord) => {
      const {
        collectionPath: currentPath,
        shownRecord: panelRecord,
        backTrail: currentTrail,
        onOpenRelatedRecord: openCross,
      } = relationNavRef.current;
      const origin = sourceRecord ?? panelRecord;
      const returnTo: CollectionRecordReturn | undefined = origin
        ? { collectionPath: currentPath, recordId: origin.id, label: recordLabel(origin) }
        : undefined;
      const nextTrail =
        sourceRecord && sourceRecord.id !== panelRecord?.id
          ? returnTo
            ? [returnTo]
            : []
          : returnTo
            ? [...currentTrail, returnTo]
            : currentTrail;
      if (target.collectionPath === currentPath) {
        openInPanel.current(target.recordId, (changed) => {
          if (changed) setBackTrail(nextTrail, target.recordId);
        });
        return;
      }
      if (!openCross) return;
      afterBodySavedRef.current(() => {
        openCross({
          collectionPath: target.collectionPath,
          recordId: target.recordId,
          ...(nextTrail.length > 0 ? { returnTrail: nextTrail } : {}),
        });
      });
    },
    [],
  );
  const sameCollectionPeekRef = useRef<SameCollectionPeekContext | null>(null);
  sameCollectionPeekRef.current = details
    ? {
        schema: details.schema,
        findLoaded: (id) =>
          state.records.find((entry) => entry.id === id) ??
          state.groups?.flatMap((group) => group.records).find((entry) => entry.id === id),
        personLabel,
      }
    : null;
  const renderRelationPeek = useCallback(
    (
      includeExcerpt: boolean,
      target: RelationChipTarget,
      renderChip: Parameters<RelationChipWrapper>[1],
    ) => (
      <RelationPeekCard
        workspaceId={workspaceId}
        target={target}
        getSameCollection={
          target.collectionPath === collectionPath ? () => sameCollectionPeekRef.current : undefined
        }
        includeExcerpt={includeExcerpt}
        renderChip={renderChip}
      />
    ),
    [workspaceId, collectionPath],
  );
  const wrapPanelRelationChip: RelationChipWrapper = useCallback(
    (target, renderChip) => renderRelationPeek(true, target, renderChip),
    [renderRelationPeek],
  );
  const wrapTableRelationChip: RelationChipWrapper = useCallback(
    (target, renderChip) => renderRelationPeek(false, target, renderChip),
    [renderRelationPeek],
  );
  useEffect(() => {
    if (justMade !== null && justMade === openRecordId && shownRecord !== null) setJustMade(null);
  }, [justMade, openRecordId, shownRecord]);
  const recordProblem =
    heldRecord === undefined && found !== null && found.record === null ? found.problem : undefined;
  const held = heldRecord !== undefined;
  // Where the open record was last found. It outlives the rows that hold the record, which a refresh drops.
  const foundAt = useRef<{ id: string; place: RecordPlace } | null>(null);
  useEffect(() => {
    // A closed record is looked for again when a person opens it again.
    if (openRecordId === null) return setSought(null);
    if (state.status !== "ready") return;
    // A record the view holds needs no search, and what an earlier search found is older than the view's.
    if (held) return setSought(null);
    // A search that ended without the record is not run again for it.
    if (
      sought !== null &&
      sought.id === openRecordId &&
      sought.record === null &&
      sought.problem !== RECORD_NOT_READ
    )
      return;
    let stale = false;
    findRecord(
      executor,
      collectionPath,
      openRecordId,
      foundAt.current?.id === openRecordId ? foundAt.current : null,
      () => stale,
    ).then(
      (result) => {
        if (stale || result === null) return;
        foundAt.current = result.record === null ? null : { id: openRecordId, place: result.place };
        setSought({ id: openRecordId, ...result });
      },
      () => {
        // A record the panel already shows keeps its last values: the next refresh looks again.
        if (!stale && lastRecord.current === null)
          setSought({ id: openRecordId, record: null, problem: RECORD_NOT_READ });
      },
    );
    return () => {
      stale = true;
    };
    // Each refresh of the view's records reads the record again, so a record outside them shows its changes.
  }, [openRecordId, held, state.status, state.records, state.groups, executor, collectionPath]);
  /** Reads the Collection's records again because a person asked, which looks again for a record an earlier search did not find. */
  const readAgain = useCallback(() => {
    setSought(null);
    void refreshStore();
  }, [refreshStore]);
  loadNotice.current.retry = () => {
    void refreshDetails();
    readAgain();
  };
  const recordDrafts = [
    ...new Map(
      [...state.records, ...(state.groups?.flatMap((group) => group.records) ?? [])]
        .filter(
          (record) =>
            record.creationDelivery === "pending" ||
            record.creationDelivery === "offline" ||
            record.creationDelivery === "refused",
        )
        .map((record) => [record.path, record]),
    ).values(),
  ];
  const draftActions = useRequestSequence([workspaceId, collectionPath, readOnly]);
  const draftAccess = useRef({ readOnly, accessEnded, writeRefusal });
  draftAccess.current = { readOnly, accessEnded, writeRefusal };
  const accessRefusal = () =>
    !draftAccess.current.readOnly && !draftAccess.current.accessEnded
      ? null
      : (draftAccess.current.writeRefusal ??
        (draftAccess.current.accessEnded
          ? "Your access to this share ended."
          : "Your access to this share changed. Ask for Edit access, then return to this window."));
  mayNotWrite.current = accessRefusal;
  // Each record as the page last had it, so text left in a cell whose record a refresh took still has its record's name and file.
  const knownRecords = useRef(new Map<string, CollectionRecord>());
  useEffect(() => {
    for (const record of [
      ...state.records,
      ...(state.groups?.flatMap((group) => group.records) ?? []),
    ])
      knownRecords.current.set(record.id, record);
  }, [state.records, state.groups]);
  const leftWith = useRef({ enqueueCellChange, onError });
  leftWith.current = { enqueueCellChange, onError };
  /**
   * Text still in an editor that went away with no press, as with its tab or its record. It is saved as a press
   * away saves it. What its field cannot take, or this page may not write, is reported with the text and never sent.
   */
  const saveLeftText = useCallback(
    (record: CollectionRecord, field: string, text: string, value: CollectionValue | undefined) => {
      const refusal =
        accessRefusal() ??
        (collectionWritesPaused(workspaceId)
          ? "Editing was paused while dohc changed files in this workspace. Type it again."
          : null) ??
        (value === undefined ? `Enter a value ${field} can take.` : null);
      if (refusal === null && value !== undefined) {
        leftWith.current.enqueueCellChange({
          recordId: record.id,
          recordPath: record.path,
          field,
          value,
        });
        return;
      }
      const said = `dohc did not save what you typed in the ${field} field of ${recordLabel(record)}. ${refusal}`;
      // The window shows another workspace by now, so this workspace's shell takes no notice. The list of unsaved
      // changes outlives it, and keeps the text for its own workspace.
      if (!collectionChangeShell(workspaceId)) {
        retainUnsavedFieldText(
          workspaceId,
          collectionPath,
          { recordId: record.id, recordPath: record.path, field },
          text,
          said,
        );
        return;
      }
      // The text comes last, so a long one is all a cut takes from the message. Copy details has all of it.
      const message = `${said} You typed: ${text}`;
      leftWith.current.onError(message, new TextNotSavedError(message, text));
    },
    [workspaceId, collectionPath],
  );
  const saveLeftCell = useCallback(
    (draft: TableAbandonedDraft) => {
      const record = knownRecords.current.get(draft.recordId);
      if (record) saveLeftText(record, draft.field, draft.text, draft.value);
    },
    [saveLeftText],
  );
  const retryDrafts = async () => {
    const message = accessRefusal();
    if (draftAccess.current.readOnly && message !== null) {
      onError(message, new Error(message));
      return;
    }
    const request = draftActions.next();
    try {
      await bridge().pushShareDirectWrites({ workspaceId });
      if (!draftActions.isCurrent(request)) return;
      await refreshStore();
    } catch (error) {
      if (draftActions.isCurrent(request))
        onError("dohc could not send the record drafts.", error, () => void retryDrafts());
    }
  };
  const discardDraft = async (record: CollectionRecord) => {
    const request = draftActions.next();
    try {
      const latest = await bridge().queryCollectionRecords({
        workspaceId,
        collectionPath,
        limit: 1000,
      });
      if (!draftActions.isCurrent(request)) return;
      const current = [
        ...latest.records,
        ...(latest.groups?.flatMap((group) => group.records) ?? []),
      ].find((row) => row.path === record.path);
      if (!current?.creationCanDiscard || current.id !== record.id) {
        await retryDrafts();
        return;
      }
      const draft = await bridge().readWorkspaceText({ workspaceId, relativePath: record.path });
      if (!draftActions.isCurrent(request)) return;
      if (draft.truncated) throw new Error("This record draft is too large to discard with Undo.");
      await bridge().deleteWorkspacePath({ workspaceId, relativePath: record.path });
      if (!draftActions.isCurrent(request)) return;
      await refreshStore();
      if (draftActions.isCurrent(request))
        onNotice("Record draft discarded on this device", () => {
          if (!draftActions.isCurrent(request)) return;
          void bridge()
            .createWorkspaceFile({
              workspaceId,
              relativePath: record.path,
              initialText: draft.text,
            })
            .then(() => {
              if (draftActions.isCurrent(request)) void refreshStore();
            })
            .catch((error) => {
              if (draftActions.isCurrent(request))
                onError("dohc could not restore this record draft.", error);
            });
        });
    } catch (error) {
      if (draftActions.isCurrent(request))
        onError(
          "dohc could not discard this record draft.",
          error,
          () => void discardDraft(record),
        );
    }
  };

  // Schema authoring: fields and views change by rewriting the schema
  // through the authored write path (collections/schemaWrite). Returns a
  // user-facing sentence on failure, null on success, so both dialogs
  // share one contract.
  // True, or the type of the new field the dialog opens on.
  const [fieldsOpen, setFieldsOpen] = useState<boolean | "date" | "text">(false);
  // The Fields dialog shows what each button does; the page follows the
  // store only while it is open, so a press re-renders just its button.
  const buttonStates = useButtonStates(fieldsOpen ? buttons : null);
  const [viewsOpen, setViewsOpen] = useState(false);
  const schemaDialog = useMemo(() => ({}), [fieldsOpen, viewsOpen, readOnly]);
  const currentSchemaDialog = useRef(schemaDialog);
  currentSchemaDialog.current = schemaDialog;
  const schemaWrites = useRequestSequence();
  useEffect(() => {
    if (!readOnly) return;
    setFieldsOpen(false);
    setViewsOpen(false);
  }, [readOnly]);
  const applySchemaChange = useCallback(
    async (mutate: (schema: CollectionSchema) => CollectionSchema): Promise<string | null> => {
      const request = schemaWrites.current();
      const dialog = currentSchemaDialog.current;
      const result = await rewriteCollectionSchema({
        workspaceId,
        collectionPath,
        mutate,
      });
      if (!schemaWrites.isCurrent(request)) return null;
      if (result.status === "written") {
        void refreshDetails();
        void refreshStore();
        return null;
      }
      let failure: string;
      if (result.status === "conflict") {
        // The conflict machinery holds the other write; re-read and retry.
        void refreshDetails();
        failure = "This Collection changed while you were editing. Try again.";
      } else {
        failure = result.detail
          ? `dohc could not update this Collection. ${result.detail}`
          : "dohc could not update this Collection.";
      }
      if (currentSchemaDialog.current !== dialog) onError(failure, new Error(failure));
      return failure;
    },
    [workspaceId, collectionPath, refreshDetails, store, onError, schemaWrites],
  );

  const changeOptionColor = useCallback(
    function change(field: string, option: string, color: OptionColor) {
      const dialog = currentSchemaDialog.current;
      void applySchemaChange((current) => setOptionColor(current, field, option, color)).then(
        (failure) => {
          // applySchemaChange reports a failure itself only when a dialog changed.
          if (failure !== null && currentSchemaDialog.current === dialog) {
            onError(failure, new Error(failure), () => change(field, option, color));
          }
        },
      );
    },
    [applySchemaChange, onError],
  );
  const changeGroupColor = useCallback(
    (option: string, color: OptionColor) => {
      if (groupBy) changeOptionColor(groupBy, option, color);
    },
    [changeOptionColor, groupBy],
  );

  const changeCollectionIcon = useCallback(
    function save(next: string | undefined) {
      const dialog = currentSchemaDialog.current;
      void applySchemaChange((current) => {
        const { icon: _previous, ...rest } = current;
        return next === undefined ? rest : { ...rest, icon: next };
      }).then((failure) => {
        if (failure !== null && currentSchemaDialog.current === dialog) {
          onError(failure, new Error(failure), () => save(next));
        }
      });
    },
    [applySchemaChange, onError],
  );

  // The tab strip's view changes: each is one schema rewrite, as the Views
  // dialog's are. Which view is open stays the shell's state, so the page
  // follows a new, renamed or deleted view there. A write that ends after
  // the page closed changes nothing: applySchemaChange answers null for it too.
  const openViewName = useRef(activeViewName);
  openViewName.current = activeViewName;
  // Current while the page is open: schemaWrites moves on only as the page closes.
  const pageWrites = schemaWrites.current();
  const createView = useCallback(
    async (view: NewCollectionView): Promise<string | null> => {
      const request = schemaWrites.current();
      const failure = await applySchemaChange((current) =>
        addViewPreservingTable(current, {
          name: view.name,
          kind: view.kind,
          groupBy: view.kind === "board" ? (view.groupBy ?? null) : null,
          sort: [],
          visibleFields: null,
          dateField: view.kind === "calendar" ? (view.dateField ?? null) : null,
        }),
      );
      if (failure === null && schemaWrites.isCurrent(request)) onActiveViewChange(view.name);
      return failure;
    },
    [applySchemaChange, onActiveViewChange, schemaWrites],
  );
  const renameOpenView = useCallback(
    async (from: string, to: string): Promise<string | null> => {
      const request = schemaWrites.current();
      const failure = await applySchemaChange((current) => renameView(current, from, to));
      if (failure === null && schemaWrites.isCurrent(request) && openViewName.current === from)
        onActiveViewChange(to);
      return failure;
    },
    [applySchemaChange, onActiveViewChange, schemaWrites],
  );
  const viewDeleted = useCallback(
    (view: ViewDefinition, index: number) => {
      if (openViewName.current === view.name) onActiveViewChange(null);
      onNotice(`Deleted the view ${view.name}`, function undo() {
        const dialog = currentSchemaDialog.current;
        void applySchemaChange((current) => insertViewAt(current, view, index)).then((failure) => {
          if (failure === null && pageOpen.current) onActiveViewChange(view.name);
          else if (failure !== null && currentSchemaDialog.current === dialog)
            onError(failure, new Error(failure), undo);
        });
      });
    },
    [applySchemaChange, onActiveViewChange, onError, onNotice],
  );
  const removeView = useCallback(
    function remove(name: string) {
      const dialog = currentSchemaDialog.current;
      const request = schemaWrites.current();
      let removed: [ViewDefinition, number] | null = null;
      void applySchemaChange((current) => {
        removed = viewPlace(current, name);
        return deleteView(current, name);
      }).then((failure) => {
        if (!schemaWrites.isCurrent(request)) return;
        if (failure === null) {
          if (removed) viewDeleted(...removed);
          // applySchemaChange reports a failure itself only when a dialog changed.
        } else if (currentSchemaDialog.current === dialog) {
          onError(failure, new Error(failure), () => remove(name));
        }
      });
    },
    [applySchemaChange, viewDeleted, onError, schemaWrites],
  );
  const duplicateView = useCallback(
    function duplicate(name: string) {
      const source = details?.schema.views.find((view) => view.name === name);
      if (!source) return;
      const taken = new Set(details?.schema.views.map((view) => view.name) ?? []);
      let copyName = `${source.name} copy`;
      let n = 2;
      while (taken.has(copyName)) {
        copyName = `${source.name} copy ${n}`;
        n += 1;
      }
      const dialog = currentSchemaDialog.current;
      const request = schemaWrites.current();
      void applySchemaChange((current) => addView(current, { ...source, name: copyName })).then(
        (failure) => {
          if (!schemaWrites.isCurrent(request)) return;
          if (failure === null) {
            onActiveViewChange(copyName);
          } else if (currentSchemaDialog.current === dialog) {
            onError(failure, new Error(failure), () => duplicate(name));
          }
        },
      );
    },
    [applySchemaChange, details, onActiveViewChange, onError, schemaWrites],
  );

  // A typed select value not in the options yet: the whole edit enters the
  // global queue synchronously — before any schema IPC — so navigation and
  // lineage gates see it. The queue writes the option to the schema first,
  // then the cell value; a preparation failure retains the edit for retry.
  const createOption = useCallback(
    (create: CollectionOptionCreate) => {
      return enqueueCellChange(
        {
          recordId: create.recordId,
          recordPath: create.recordPath,
          field: create.field,
          value: create.value,
          ...(create.previousValues ? { previousValues: create.previousValues } : {}),
        },
        create.option,
      );
    },
    [enqueueCellChange],
  );

  // Relation fields target other collections; the list loads when the
  // fields dialog opens. Best-effort: without it there is nothing to pick.
  const [relationTargets, setRelationTargets] = useState<string[]>([]);
  useEffect(() => {
    if (!fieldsOpen) return;
    let stale = false;
    void bridge()
      .listCollections({ workspaceId })
      .then((result) => {
        if (stale) return;
        setRelationTargets(result.collections.map((entry) => entry.path));
      })
      .catch(() => undefined);
    return () => {
      stale = true;
    };
  }, [fieldsOpen, workspaceId]);

  if (loadError !== null && details === null) {
    return (
      <div
        data-testid="collection-error"
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-4 text-center"
      >
        <span className="text-sm text-muted">{loadError}</span>
        <SecondaryButton
          type="button"
          onClick={() => {
            void refreshDetails();
            readAgain();
          }}
        >
          Try again
        </SecondaryButton>
      </div>
    );
  }

  // Only the first load shows a placeholder. A refresh keeps the current
  // data on screen: unmounting the views would close open cell editors and
  // flicker every view on every activity event.
  if (details === null) {
    return <PendingState layout="panel" label="Loading Collection…" />;
  }

  const schema = details.schema;
  const name = schema.name ?? collectionPath.split("/").at(-1) ?? collectionPath;

  const automationsPanel = automationsOpen ? (
    <AutomationsPanel
      readOnly={readOnly}
      workspaceId={workspaceId}
      collectionPath={collectionPath}
      automations={automations}
      fields={schema.fields}
      {...automationsState.panel}
      onOpenFile={onOpenFile}
      onOpenScheduleSettings={onOpenScheduleSettings}
      onOpenFields={() => setFieldsOpen(true)}
      onError={onError}
      onNotice={onNotice}
    />
  ) : null;

  const customizeDialog = customizing ? (
    <CollectionCustomizeDialog
      name={name}
      files={documentCollectionFiles(collectionPath, automationsFileMade(automations.file))}
      onOpenFile={onOpenFile}
      onClose={() => setCustomizing(false)}
    />
  ) : null;
  const fieldsDialog =
    fieldsOpen && !readOnly ? (
      <FieldsDialog
        schema={schema}
        relationTargets={relationTargets}
        apply={applySchemaChange}
        addType={typeof fieldsOpen === "string" ? fieldsOpen : undefined}
        buttonStates={buttonStates}
        onChooseButtonAutomation={(field) => {
          setFieldsOpen(false);
          automationsState.start(buttonAutomation(field, null, []));
        }}
        onClose={() => setFieldsOpen(false)}
      />
    ) : null;

  const kind = activeView?.kind ?? "table";
  const heldNote = kind === "table" ? undefined : cells.held();
  const boardReady = kind === "board" && activeView?.groupBy && state.groups !== null;
  // A calendar uses its date field, or the first one when that is gone, no longer a date, or was never named, so adding a date field shows it.
  const dateFields = schema.fields.filter((field) => field.type === "date");
  const calendarReady =
    kind === "calendar" &&
    (dateFields.find((field) => field.name === activeView?.dateField) ?? dateFields[0])?.name;

  const newRecordOnDay = (day: string) => makeRecord(calendarReady || undefined, day);
  const recordDay =
    calendarReady && shownRecord?.values.find((item) => item.field === calendarReady)?.value;
  const loaded = new Set(
    [...state.records, ...(state.groups?.flatMap((group) => group.records) ?? [])].map(
      (record) => record.path,
    ),
  ).size;
  const more = state.nextCursor !== null;
  const count = `${loaded}${more ? "+" : ""} ${loaded === 1 && !more ? "record" : "records"}`;
  const unreadBody = unread ? (
    <QueryBody
      query={{
        value: undefined,
        pending: state.status !== "error",
        error: state.status === "error" ? state.error : null,
        retry: readAgain,
      }}
      isEmpty={() => true}
      empty={null}
      retryTestId="collection-records-retry"
      retryWords={`dohc could not read this Collection's records. ${state.error ?? ""}`}
      pending={{
        label: "Loading records…",
        stalled: "dohc is still waiting for this Collection's records.",
      }}
    >
      {() => null}
    </QueryBody>
  ) : undefined;
  // Someone who cannot change the Collection switches views and saves none.
  const frameViews: CollectionFrameViews | undefined = readOnly
    ? undefined
    : {
        // A board groups by stored values, and a button stores none.
        groupFields: orderGroupFields(schema.fields).map((field) => ({
          id: field.name,
          name: field.name,
        })),
        dateFields: dateFields.map((field) => ({ id: field.name, name: field.name })),
        onAddDateField: () => setFieldsOpen("date"),
        create: createView,
        rename: renameOpenView,
        duplicate: duplicateView,
        remove: removeView,
      };

  const orderedRecords =
    boardReady && state.groups ? state.groups.flatMap((group) => group.records) : state.records;
  const activeSorts = state.query.sort ?? [];
  const activeQuery = {
    items: [
      ...(criteria && !quickSearch
        ? [
            {
              id: "filter",
              label: `${criteria.field} ${criteria.operator === "contains" ? "contains" : "is"} ${criteria.value === true ? "Yes" : criteria.value === false ? "No" : String(criteria.value)}`,
              onEdit: (opener: HTMLElement) => tools.open(criteria.field, opener),
              onRemove: () => filter(),
            },
          ]
        : []),
      ...activeSorts.map((clause) => ({
        id: `sort:${clause.field}`,
        label: `Sorted by ${clause.field}, ${clause.direction === "desc" ? "descending" : "ascending"}`,
        onRemove: () =>
          void store.setQuery({
            sort: activeSorts.filter((entry) => entry.field !== clause.field),
          }),
      })),
    ],
    onClearAll: () => {
      setSearch("");
      void store.setQuery({ sort: [], filter: undefined });
    },
  };

  // The open record, in the panel: its name as the table calls it, a row for each field of the Collection with
  // the table's own editors, and its page body. The ⚡ panel has the place while it is open.
  const recordPanelNode = (() => {
    if (openRecordId === null || automationsOpen || !panelReady) return null;
    const record = shownRecord;
    // The name opens for typing where it is a text field's value, which the page writes as the table's cell does:
    // the field that names the record, or with no name yet, the Collection's title or name field, so a new
    // record can be named. A record of a Collection with neither is named by its file, which no cell writes.
    const labelled = record === null ? null : labelField(record.values);
    const candidate =
      record === null
        ? undefined
        : labelled !== null
          ? schema.fields.find((field) => field.name === labelled && field.type === "text")
          : nameFieldOf(schema);
    const stored =
      candidate && record?.values.find((entry) => entry.field === candidate.name)?.value;
    // A value that is not text stays in its row, where its flag shows.
    const nameField =
      candidate && (typeof stored === "string" || stored === null || stored === undefined)
        ? candidate
        : undefined;
    const status = nameField && record ? cells.get(record.id, nameField.name) : undefined;
    const shown =
      !status || status.state === "held" || (status.state === "refused" && status.stored === true)
        ? stored
        : status.value;
    const shownText = typeof shown === "string" ? shown : "";
    const archiveInboxRecord = (target: CollectionRecord) => {
      if (inboxArchiving) return;
      setInboxArchiving(true);
      const label = recordLabel(target);
      void bridge()
        .inboxArchive({ workspaceId, item: target.path })
        .then((result) => {
          if (!pageOpen.current) return;
          void refreshStore();
          onNotice(
            `Archived "${label}"`,
            result.changed
              ? () => {
                  void bridge()
                    .inboxUndoArchive({
                      workspaceId,
                      item: target.path,
                      previousStatus: result.previousStatus,
                    })
                    .then(() => {
                      if (pageOpen.current) void refreshStore();
                    })
                    .catch((error) => {
                      onError("dohc could not undo archiving this Inbox item.", error);
                    });
                }
              : undefined,
          );
        })
        .catch((error) => {
          if (!pageOpen.current) return;
          onError("dohc could not archive this Inbox item.", error);
        })
        .finally(() => {
          if (pageOpen.current) setInboxArchiving(false);
        });
    };
    const inboxTriageEnabled =
      isInboxCollection && !readOnly && onQuickCapture !== undefined && record !== null;
    const commands: RecordPanelCommand[] = [
      ...(inboxTriageEnabled
        ? [
            {
              id: "inbox-move",
              label: "Move to folder…",
              icon: <FolderInput size={14} strokeWidth={1.9} aria-hidden />,
              disabled: writesPaused,
              onSelect: () =>
                afterBodySaved(() =>
                  setMovingInboxRecord({
                    id: record.id,
                    path: record.path,
                    title: recordLabel(record),
                  }),
                ),
            },
            {
              id: "inbox-archive",
              label: "Archive",
              icon: <Archive size={14} strokeWidth={1.9} aria-hidden />,
              disabled: writesPaused || inboxArchiving,
              onSelect: () => afterBodySaved(() => archiveInboxRecord(record)),
            },
          ]
        : []),
      ...(record !== null && onOpenRecordHistory
        ? [
            {
              id: "history",
              label: "History",
              icon: <History size={14} strokeWidth={1.9} aria-hidden />,
              onSelect: () =>
                onOpenRecordHistory({
                  collectionPath,
                  recordId: record.id,
                  recordName: recordLabel(record),
                }),
            },
          ]
        : []),
    ];
    const inboxTriageActions = inboxTriageEnabled ? (
      <div className="flex items-center gap-2" data-testid="inbox-triage-actions">
        <SecondaryButton
          type="button"
          disabled={writesPaused}
          className="inline-flex items-center gap-1.5"
          onClick={() =>
            afterBodySaved(() =>
              setMovingInboxRecord({
                id: record.id,
                path: record.path,
                title: recordLabel(record),
              }),
            )
          }
        >
          <FolderInput size={13} strokeWidth={1.9} aria-hidden />
          Move to folder…
        </SecondaryButton>
        <SecondaryButton
          type="button"
          disabled={writesPaused || inboxArchiving}
          className="inline-flex items-center gap-1.5"
          onClick={() => afterBodySaved(() => archiveInboxRecord(record))}
        >
          <Archive size={13} strokeWidth={1.9} aria-hidden />
          {inboxArchiving ? "Archiving…" : "Archive"}
        </SecondaryButton>
      </div>
    ) : undefined;
    const backTarget = backTrail.at(-1);
    const goBack = backTarget
      ? () => {
          const nextTrail = backTrail.slice(0, -1);
          if (backTarget.collectionPath === collectionPath) {
            openInPanel.current(backTarget.recordId, () =>
              setBackTrail(nextTrail, backTarget.recordId),
            );
          } else if (onOpenRelatedRecord) {
            afterBodySaved(() => {
              const accepted = onOpenRelatedRecord({
                collectionPath: backTarget.collectionPath,
                recordId: backTarget.recordId,
                ...(nextTrail.length > 0 ? { returnTrail: nextTrail } : {}),
              });
              if (accepted !== false) setBackTrail([], null);
            });
          }
        }
      : undefined;
    return (
      <RecordPanel
        key={openRecordId}
        panelRef={recordPanel.element}
        collectionName={name}
        onBack={goBack}
        backLabel={backTarget ? `Back to ${backTarget.label}` : undefined}
        name={record === null ? "" : recordLabel(record)}
        nameText={nameField ? shownText : undefined}
        nameField={nameField?.name}
        nameLabel={nameField?.name}
        nameNote={
          nameField ? (
            <CellStatusNote statuses={cells} recordId={openRecordId} field={nameField.name} />
          ) : undefined
        }
        canRename={nameField !== undefined && onCellChange !== undefined && !readOnly}
        startRenaming={justMade === openRecordId}
        onNameChange={
          nameField && record
            ? (value) => {
                enqueueCellChange({
                  recordId: record.id,
                  recordPath: record.path,
                  field: nameField.name,
                  value: value || null,
                });
              }
            : undefined
        }
        // A name the input still shows as it was is no change, as for a press away.
        onNameAbandoned={
          nameField && record
            ? (text) => {
                if (text !== shownText) saveLeftText(record, nameField.name, text, text || null);
              }
            : undefined
        }
        onOpenAsPage={
          record === null ? undefined : () => afterBodySaved(() => onOpenRecord(record.path))
        }
        {...recordPanel.navigation(orderedRecords, openRecord)}
        onAddField={readOnly ? undefined : () => setFieldsOpen(true)}
        commands={commands}
        loading={record === null && recordProblem === undefined}
        unavailable={recordProblem}
        width={recordPanel.width}
        onWidthChange={recordPanel.setWidth}
        onClose={() => recordPanel.close("opener")}
        properties={
          record === null ? undefined : (
            <RecordProperties
              schema={schema}
              record={record}
              visibleFields={null}
              omitFields={nameField ? [nameField.name] : undefined}
              onCellChange={readOnly ? undefined : enqueueCellChange}
              onDraftAbandoned={(draft) =>
                saveLeftText(record, draft.field, draft.text, draft.value)
              }
              editingDisabled={readOnly || writesPaused}
              cellStatuses={cells}
              acknowledgedWriteId={acknowledgedWriteId}
              subscribeToDiscardedWrites={subscribeToDiscardedWrites}
              onCreateOption={readOnly ? undefined : createOption}
              onOptionColorChange={readOnly ? undefined : changeOptionColor}
              people={people}
              personLabel={personLabel}
              onOpenLink={openCellLink}
              onOpenRelation={openRelation}
              wrapRelationChip={wrapPanelRelationChip}
              relationExecutor={executor}
              fieldMarks={tableFieldMarks}
              renderButton={readOnly ? undefined : renderButton}
            />
          )
        }
        body={record === null ? undefined : renderRecordBody?.(record.path)}
        actions={inboxTriageActions}
      />
    );
  })();

  const canUndo = undo !== null && !readOnly && !writesPaused;
  undoByKey.current = () => {
    if (!canUndo) return false;
    undoLast();
    return true;
  };

  return (
    <CollectionFrame
      name={name}
      icon={normalizeCollectionIcon(schema?.icon)}
      onSetIcon={readOnly ? undefined : changeCollectionIcon}
      // An editor, a picker and a menu each take their own Escape. The next one closes the open record.
      onKeyDown={recordPanel.onPageKeyDown}
      count={unread ? undefined : count}
      status={
        state.status === "error" && !unread ? (
          <>
            <span className="truncate text-[12px] text-danger">
              dohc could not read this Collection's records. {state.error}
            </span>
            <SecondaryButton size="compact" onClick={readAgain}>
              Try again
            </SecondaryButton>
          </>
        ) : writesPaused ? (
          <span data-testid="collection-writes-paused" className="truncate text-[12px] text-muted">
            {EDITS_PAUSED_MESSAGE}
          </span>
        ) : writeError || writeStatus.waiting ? (
          <>
            {writeStatus.waiting ? (
              <span
                data-testid="collection-write-waiting"
                className="truncate text-[12px] text-muted"
              >
                {writeStatus.waiting}
              </span>
            ) : null}
            {writeError ? (
              <span
                data-testid="collection-write-error"
                className="truncate text-[12px] text-danger"
              >
                {writeError}
              </span>
            ) : null}
          </>
        ) : heldNote?.state === "held" ? (
          <>
            <span className="truncate text-[12px] text-muted">{heldNote.reason}</span>
            <SecondaryButton size="compact" onClick={heldNote.dismiss}>
              Dismiss
            </SecondaryButton>
          </>
        ) : null
      }
      tabs={
        views.length > 0
          ? views.map((view) => ({ id: view.name, name: view.name, kind: view.kind, saved: true }))
          : [{ id: "", name: "Table", kind: "table" }]
      }
      activeTabId={activeView?.name ?? ""}
      onSelectTab={(id) => {
        if (id !== "") onActiveViewChange(id);
      }}
      views={frameViews}
      activeQuery={activeQuery}
      search={
        searchField && (!criteria || quickSearch)
          ? {
              label: `Search ${searchField}`,
              hint: `Search ${searchField} with matching capitalization`,
              value: search,
              onChange: setSearch,
              onSubmit: (text = search) =>
                filter(
                  text ? { field: searchField, operator: "contains", value: text } : undefined,
                ),
            }
          : undefined
      }
      actions={[
        ...tools.actions,
        ...(undo && !readOnly
          ? [
              {
                id: "undo",
                label: "Undo last edit",
                icon: <Undo2 size={14} strokeWidth={1.9} aria-hidden />,
                onClick: undoLast,
                disabled: writesPaused,
              },
            ]
          : []),
        ...(isInboxCollection && !readOnly && onQuickCapture
          ? [
              {
                id: "inbox-capture",
                label: "Capture",
                icon: <Plus size={14} strokeWidth={1.9} aria-hidden />,
                onClick: onQuickCapture,
                disabled: writesPaused,
              },
            ]
          : []),
      ]}
      automations={{
        open: automationsOpen,
        count: automationCount(automations.file),
        // The ⚡ panel out of sight shows again, with what it holds.
        onToggle: automationsState.toggle.onToggle,
      }}
      newRecord={readOnly || unread ? undefined : { onClick: newRecord, disabled: writesPaused }}
      menuLabel="Collection actions"
      menu={[
        {
          label: "View",
          commands: [
            !readOnly && {
              id: "fields",
              label: "Fields",
              icon: <LayoutList size={14} strokeWidth={1.9} aria-hidden />,
              testId: "collection-fields-button",
              onSelect: () => setFieldsOpen(true),
            },
            !readOnly && {
              id: "views",
              label: "Views",
              icon: <PanelsTopLeft size={14} strokeWidth={1.9} aria-hidden />,
              testId: "collection-views-button",
              onSelect: () => setViewsOpen(true),
            },
          ],
        },
        {
          label: "Collection",
          commands: [
            {
              id: "automations",
              label: "Automations",
              icon: <Zap size={14} strokeWidth={1.9} aria-hidden />,
              count: automationCount(automations.file),
              onSelect: automationsState.toggle.onToggle,
            },
            {
              id: "customize",
              label: "Customize…",
              icon: <SlidersHorizontal size={14} strokeWidth={1.9} aria-hidden />,
              onSelect: () => setCustomizing(true),
            },
          ],
        },
      ]}
      panel={recordPanelNode ?? automationsPanel}
      panelHidden={suppressRightPanel}
    >
      {drainCapped ? (
        <div
          data-testid="collection-drain-cap"
          className="shrink-0 border-b border-line px-3 py-1 text-[12px] text-muted"
        >
          This view shows only the first {state.records.length} records.
        </div>
      ) : null}
      {recordDrafts.length > 0 ? (
        <div
          className="shrink-0 border-b border-line px-3 py-2"
          data-testid="collection-record-drafts"
        >
          {recordDrafts.map((record) => (
            <div key={record.path} className="flex items-center gap-2 text-[12px] text-muted">
              <button
                type="button"
                className="truncate text-ink hover:underline"
                onClick={() => onOpenRecord(record.path)}
              >
                {recordLabel(record)}
              </button>
              <span>
                {accessEnded
                  ? "Access ended. This draft cannot be sent. It is kept on this computer."
                  : readOnly
                    ? "Your share access does not allow sending this draft. It is saved on this computer."
                    : record.creationDelivery === "offline"
                      ? "Saved on this computer while offline"
                      : record.creationDelivery === "pending"
                        ? "Saved on this computer, waiting to send"
                        : (record.creationRefusal ?? "The server did not accept this draft")}
              </span>
              {!readOnly ? (
                <SecondaryButton
                  onClick={() =>
                    record.creationDelivery === "refused"
                      ? onNewRecord(collectionPath)
                      : void retryDrafts()
                  }
                >
                  Try again
                </SecondaryButton>
              ) : null}
              {record.creationCanDiscard === true && !readOnly ? (
                <SecondaryButton onClick={() => void discardDraft(record)}>
                  Discard draft
                </SecondaryButton>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
      <div
        ref={setPageAnchor}
        className={`relative min-h-0 min-w-0 flex-1 overflow-auto transition-shadow ${
          inboxDragOver ? "ring-2 ring-inset ring-accent/60" : ""
        }`}
        onDragOver={
          isInboxCollection && !readOnly && onDropToInbox
            ? (event: DragEvent<HTMLDivElement>) => {
                if (!event.dataTransfer.types.includes("Files")) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = "copy";
                setInboxDragOver(true);
              }
            : undefined
        }
        onDragLeave={
          isInboxCollection && !readOnly && onDropToInbox
            ? () => setInboxDragOver(false)
            : undefined
        }
        onDrop={
          isInboxCollection && !readOnly && onDropToInbox
            ? (event: DragEvent<HTMLDivElement>) => {
                setInboxDragOver(false);
                const files = Array.from(event.dataTransfer.files);
                if (files.length === 0) return;
                event.preventDefault();
                onDropToInbox(files);
              }
            : undefined
        }
      >
        {unread && kind !== "table" ? (
          <div className="p-2">{unreadBody}</div>
        ) : boardReady ? (
          <BoardView
            schema={schema}
            cellStatuses={cells}
            groups={state.groups ?? []}
            groupBy={activeView?.groupBy ?? ""}
            visibleFields={activeView?.visibleFields ?? null}
            onCellChange={readOnly ? undefined : onCellChange}
            onOpenRecord={openRecord}
            openRecordId={openRecordId}
            onNewRecord={readOnly || writesPaused ? undefined : newRecordInGroup}
            onOptionColorChange={readOnly ? undefined : changeGroupColor}
            personLabel={personLabel}
          />
        ) : calendarReady ? (
          <CalendarView
            schema={schema}
            cellStatuses={cells}
            records={state.records}
            dateField={calendarReady}
            defaultDate={
              typeof recordDay === "string" ? (parseIsoDate(recordDay) ?? undefined) : undefined
            }
            visibleFields={activeView?.visibleFields ?? null}
            onCellChange={readOnly ? undefined : onCellChange}
            onOpenRecord={openRecord}
            openRecordId={openRecordId}
            onNewRecord={readOnly || writesPaused ? undefined : newRecordOnDay}
            recordsPending={
              state.status === "loading" || (state.nextCursor !== null && !drainCapped)
            }
          />
        ) : kind === "calendar" ? (
          <CalendarNeedsDateField
            onAddDateField={readOnly ? undefined : () => setFieldsOpen("date")}
          />
        ) : (
          <TableView
            schema={schema}
            records={state.records}
            layoutKey={JSON.stringify([
              workspaceId,
              "document",
              details.objectId || collectionPath,
              activeView?.name,
            ])}
            renderColumnMenu={tools.menu}
            sort={state.query.sort ?? []}
            visibleFields={activeView?.visibleFields ?? null}
            onSortChange={(sort) => void store.setQuery({ sort })}
            onCellChange={readOnly ? undefined : enqueueCellChange}
            onDraftAbandoned={saveLeftCell}
            editingDisabled={readOnly || writesPaused}
            cellStatuses={cells}
            changeMarks={tableChangeMarks}
            emptyText={
              unreadBody ??
              (criteria
                ? state.status === "loading"
                  ? "Looking for records…"
                  : quickSearch
                    ? "No matches. Check the capitalization or clear your search."
                    : "No matching records. Change or remove the filter."
                : undefined)
            }
            acknowledgedWriteId={acknowledgedWriteId}
            subscribeToDiscardedWrites={subscribeToDiscardedWrites}
            onCreateOption={readOnly ? undefined : createOption}
            onOptionColorChange={readOnly ? undefined : changeOptionColor}
            people={people}
            personLabel={personLabel}
            onOpenLink={openCellLink}
            onOpenRelation={openRelation}
            wrapRelationChip={wrapTableRelationChip}
            onOpenRecord={openRecord}
            openRecordId={openRecordId}
            onPinnedOrder={recordPanel.setPinnedOrder}
            relationExecutor={executor}
            fieldMarks={tableFieldMarks}
            renderButton={readOnly ? undefined : renderButton}
            onNearEnd={loadNextPage}
            newRecord={readOnly || unread ? undefined : tableNewRecord}
            onAddField={readOnly ? undefined : () => setFieldsOpen("text")}
            onAddRecord={readOnly || unread ? undefined : newRecord}
          />
        )}
      </div>
      {fieldsDialog}
      {customizeDialog}
      {movingInboxRecord && !readOnly ? (
        <MoveInboxDialog
          workspaceId={workspaceId}
          recordPath={movingInboxRecord.path}
          recordTitle={movingInboxRecord.title}
          onClose={() => setMovingInboxRecord(null)}
          onMoved={(moved, targetFolder) => {
            setMovingInboxRecord(null);
            recordPanel.close("opener");
            void refreshStore();
            const destination = targetFolder || "Workspace root";
            onNotice(`Moved to ${destination}`, () => {
              void bridge()
                .inboxUndoMove({
                  workspaceId,
                  fromPath: moved.fromPath,
                  toPath: moved.toPath,
                  ...(moved.operationId ? { operationId: moved.operationId } : {}),
                  attachments: moved.attachments,
                })
                .then(({ warnings }) => {
                  if (pageOpen.current) void refreshStore();
                  // The note is back, and these pages keep links History could not
                  // restore. Shown only while the window still shows this workspace.
                  const words = warnings.join(" ");
                  if (words)
                    collectionChangeShell(workspaceId)?.onError(words, new Error(words), null);
                })
                .catch((error) => {
                  onError("dohc could not undo this move.", error);
                });
            });
          }}
        />
      ) : null}
      {viewsOpen && !readOnly ? (
        <ViewsDialog
          schema={schema}
          apply={applySchemaChange}
          onClose={() => setViewsOpen(false)}
          // A write that ends after the page closed answers as a success, and changes nothing in the shell.
          onRenamed={(from, to) => {
            if (schemaWrites.isCurrent(pageWrites) && openViewName.current === from)
              onActiveViewChange(to);
          }}
          onDeleted={(view, index) => {
            if (schemaWrites.isCurrent(pageWrites)) viewDeleted(view, index);
          }}
        />
      ) : null}
      {tools.editor && (
        <QuickFilter
          key={tools.editor.target.id}
          {...tools.editor}
          documents
          filters={
            criteria &&
            (typeof criteria.value === "string" ||
              typeof criteria.value === "number" ||
              typeof criteria.value === "boolean")
              ? [{ fieldId: criteria.field, value: criteria.value, operator: criteria.operator }]
              : []
          }
          apply={({ fieldId, value }, operator) => filter({ field: fieldId, value, operator })}
        />
      )}
    </CollectionFrame>
  );
}
