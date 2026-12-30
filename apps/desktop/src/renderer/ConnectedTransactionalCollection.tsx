import { CreationPartialError } from "@dohc/cli/creation";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { CanvasVisible } from "./ui/CanvasTopLayer";
import { useWindowShown } from "./ui/useWindowShown";
import { RecordButton } from "./collections/RecordButton";
import { useAutomationButtons, useButtonStates } from "./collections/useAutomationButtons";
import { buttonAutomation } from "./collections/automationDraft";
import { useDatasetAutomations } from "./collections/useDatasetAutomations";
import { hasKeptAutomationDraft, type AutomationFocus } from "./collections/AutomationsPanel";
import type { DatasetDescription } from "@dohc/security-contract/dataset";
import type {
  DatasetApproval,
  DatasetCopyStatus,
  DatasetMigrationPreparation,
  DatasetSchemaChange,
} from "@dohc/cli/dataset";
import { useCollectionTableViews } from "./useCollectionTableViews";
import { bridge } from "./bridge";
import { useWorkspaceQuery } from "./workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "./workspace/workspaceSession";
import { dirnameOf } from "./path";
import { hasKeptRecordDraft } from "./keptRecords";
import { useListReports } from "./accountNotices";
import {
  accountIsOpen,
  listAccount,
  readSettled,
  useListAccount,
  type ListShown,
} from "./listAccount";
import {
  TransactionalCollectionPage,
  type TransactionalCollectionPageProps,
  type TransactionalButtons,
  type TransactionalInvoke,
} from "./TransactionalCollectionPage";
import { transactionalDescription } from "./transactionalCollectionModel";
import { recordLabel } from "./transactionalVisualQueries";
import { CollectionActionDialog } from "./CollectionActionDialog";
import { CollectionPermissionsDialog } from "./CollectionPermissionsDialog";
import { CollectionRecoveryExportDialog } from "./CollectionRecoveryExportDialog";
import { CollectionPendingResponsesDialog } from "./CollectionPendingResponsesDialog";
import { EmptyState, SecondaryButton } from "./ui/controls";
import { Laptop, TriangleAlert } from "lucide-react";
import {
  HELD_COLLECTIONS_REFUSALS,
  KEEPABLE_COLLECTIONS_REFUSALS,
  LASTING_COLLECTIONS_REFUSALS,
  namingCollectionMove,
  readCollectionServerUnreachable,
  readCollectionsRefusal,
  USE_THIS_COMPUTER,
  waitedForCollectionMove,
  type CollectionsRefusalKind,
} from "../ipc/errorWords";
import { PendingState } from "./ui/PendingState";
import { CreateDatasetFormDialog } from "./CreateDatasetFormDialog";
import { DeleteCollectionRecordDialog } from "./DeleteCollectionRecordDialog";
import {
  CollectionMigrationReviewDialog,
  type CollectionMigrationReviewDialogProps,
} from "./CollectionMigrationReviewDialog";
import {
  approveCollectionChange,
  discardCollectionChange,
} from "./collections/collectionChangeFlow";
import type { MigrationDataPreviewProps } from "./CollectionMigrationDataPreview";
import { DatasetTransferDialog } from "./DatasetTransferDialog";
import type { OfflineCollectionWritesRead } from "../ipc/offlineCollectionWritesContract";
import { checkCollectionChanges } from "./offlineCollectionReplay";
import type { CanvasContext } from "./canvas/types";
import { CanvasRecord } from "./canvas/CanvasRecord";
import { makerOf, ownWrites } from "./canvas/ownWrites";
import { useSeenFields, useSeenWidget } from "./canvas/seen";
import { canRemoveField, useFieldRemovalBlocker } from "./fieldRemoval";
import { addCalendarDate, readableCalendarDate } from "./collections/calendarDate";
import { finishDate, retiredDate, useCalendarDate } from "./collections/calendarDateChoice";
import { listDefaults } from "./collections/datasetDefinitionFromDrafts";
import { changeEmptyField } from "./collections/changeEmptyField";
import { hasPendingEditorDrafts } from "./pendingEditorDrafts";
import { retainedOrphanedDraftPaths } from "./orphanedDrafts";
import { collectionFieldDelivery } from "./collections/recordFieldWrites";
import { tableDelivery } from "./transactionalWriteQueue";
import { pastedRecords, type CsvInvokeMany, type CsvTable } from "./datasetCsv";
import { CollectionHistoryPanel } from "./CollectionHistoryPanel";
import { useCollectionHistoryUndo } from "./useCollectionHistoryUndo";
import { CollectionFieldsDialog } from "./CollectionFieldsDialog";
import { CollectionArchiveDialog } from "./CollectionArchiveDialog";
import { CollectionDeleteDialog } from "./CollectionDeleteDialog";
import {
  CollectionCustomizeDialog,
  automationsFile,
} from "./collections/CollectionCustomizeDialog";
import { display, parsePage, type TransactionalRow } from "./transactionalCollectionModel";
import { CollectionApprovedBy, ConfirmApprovalNotice } from "./collections/CollectionApproval";
import { WorkReferences } from "./workbench/workReferences";

export interface ConnectedTransactionalCollectionProps {
  /** An Admin also changes the Collection's rules. A member uses its records. */
  role?: "owner" | "admin" | "member";
  workspaceId: string;
  datasetPath: string;
  expectedDatasetId?: string;
  directFieldChanges?: boolean;
  placementView?: TransactionalCollectionPageProps["placementView"];
  canvasRecord?: TransactionalCollectionPageProps["canvasRecord"];
  tableId: string;
  onError(
    fallback: string,
    error: unknown,
    retry?: (() => void) | null,
    identity?: string,
    quiet?: boolean,
    onDismiss?: () => void,
  ): void;
  /** Keeps Collections that no computer keeps yet on this one, then runs `then`. */
  onKeepCollections?(then: () => void): void;
  /** Removes the row in Notices a report with this identity left. */
  onSettled?(identity: string): void;
  onFormCreated(appRoot: string, title: string): void;
  /** Opens a workspace file in a tab, such as automations.yaml or an operation source. */
  onOpenFile(path: string): void;
  /** Opens the setting where the owner chooses which computer runs schedules. */
  onOpenScheduleSettings(): void;
  onLifecycleChanged?(): void;
  /** The table's name, once the page reads it. The tab shows it even when no list names the Collection, as when it is archived. */
  onTitle?(title: string): void;
  /** A success notice; the ⚡ panel's can carry an Undo. */
  onNotice?: CanvasContext["notice"];
  /** Only open History for the requested dataset. Its path may have been reused. */
  historyFocus?: { datasetId: string; onHandled(): void };
  /** Asks the page to open its ⚡ panel on one automation, as a notice's Open does. */
  automationFocus?: AutomationFocus | null;
  /** The page took the ask; the asker clears it. */
  onAutomationFocused?(): void;
}
// How often an open page that shows this computer's copy of a Collection on a
// server reads it again.
const COPY_READ_MS = 10_000;
export function ConnectedTransactionalCollection(props: ConnectedTransactionalCollectionProps) {
  return (
    <ScopedCollection
      key={`${props.workspaceId}:${props.datasetPath}:${props.expectedDatasetId ?? ""}:${props.tableId}`}
      {...props}
    />
  );
}
function ScopedCollection(props: ConnectedTransactionalCollectionProps) {
  const {
    workspaceId,
    datasetPath,
    tableId,
    onKeepCollections,
    onFormCreated,
    onLifecycleChanged,
    onTitle,
    onOpenFile,
    onOpenScheduleSettings,
    automationFocus,
    onAutomationFocused,
    role = "owner",
  } = props;
  // The page is one account's from when it opens until it closes, and so is all it reports.
  const { account, expired, changing } = useListAccount();
  const {
    onError: reportError,
    onSettled,
    onNotice: notify,
  } = useListReports(workspaceId, account, props);
  const onNotice = props.onNotice && notify;
  const owner = role === "owner",
    governs = role !== "member",
    reviewer = owner ? "owner" : governs ? "admin" : "former-admin";
  const workReferences = useContext(WorkReferences);
  const [dataset, setDataset] = useState<DatasetDescription | null>(null);
  const datasetId = dataset?.datasetId ?? "";
  const title = dataset?.tables.find((table) => table.tableId === tableId)?.name;
  useEffect(() => {
    if (title !== undefined) onTitle?.(title);
  }, [title, onTitle]);
  // A request that only waited for this Collection's move, which stopped,
  // files a quiet row, and the row names the Collection.
  const described = useRef(dataset);
  described.current = dataset;
  const onError = useCallback(
    (...report: Parameters<ConnectedTransactionalCollectionProps["onError"]>) => {
      const [fallback, error, retry = null, ...rest] = report;
      reportError(
        fallback,
        described.current && waitedForCollectionMove(error)
          ? namingCollectionMove(error, described.current.name)
          : error,
        retry,
        ...rest,
      );
    },
    [reportError],
  );
  // One row in Notices for this page's failed reads of the Collection; a read that succeeds removes it.
  const openIdentity = `collection-open:${datasetPath}`;
  const openFailure = props.canvasRecord
    ? "Could not open this record."
    : props.placementView
      ? "Could not open this list."
      : "dohc could not open this Collection.";
  const addressInput = <T extends { datasetId: string }>(input: T) => {
    const { datasetId: expectedDatasetId, ...fields } = input;
    return { ...fields, datasetPath, expectedDatasetId };
  };
  const describedId = useRef(props.expectedDatasetId);
  const [copy, setCopy] = useState<DatasetCopyStatus | undefined>();
  const [loading, setLoading] = useState(true);
  // Why this computer cannot use the workspace's Collections; the page says so in place.
  const [refusal, setRefusal] = useState<{ kind: CollectionsRefusalKind; words: string } | null>(
    null,
  );
  // Why the page shows no records: its server is out of reach and this computer has no saved copy.
  const [unreachable, setUnreachable] = useState<string | null>(null);
  const [creatingForm, setCreatingForm] = useState(false);
  const [reviewingSchema, setReviewingSchema] = useState(false);
  const [historyRestore, setHistoryRestore] = useState<DatasetMigrationPreparation | undefined>();
  const columns = useMemo(() => dataset && transactionalDescription(dataset), [dataset]);
  const [transferringCsv, setTransferringCsv] = useState<
    boolean | { source: CsvTable; rules: string }
  >(false);
  const pasteRows = useCallback(
    (text: string, labels: string[]) => {
      try {
        setTransferringCsv({ source: pastedRecords(text, labels), rules: JSON.stringify(columns) });
      } catch (error) {
        return error instanceof Error ? error.message : "Check the pasted cells.";
      }
    },
    [columns],
  );
  // History in the side panel, while open: whether its last open took focus, and a count of opens, each of which shows its newest page.
  const [history, setHistory] = useState<{ focus: boolean; opened: number } | null>(null);
  const historyOpens = useRef(0);
  const [viewingPending, setViewingPending] = useState(false);
  // True, or the type of the new field the dialog opens on.
  const [editingFields, setEditingFields] = useState<boolean | "date">(false);
  const session = useWorkspaceSession();
  const [removingFrom, setRemovingFrom] = useState<DatasetDescription | null>(null);
  const [refreshingFields, setRefreshingFields] = useState(false);
  // A failed field change that Try again prepares once the page read the Collection again.
  const [fieldRetry, setFieldRetry] = useState<{ change: DatasetSchemaChange } | null>(null);
  const [customizing, setCustomizing] = useState(false);
  const widget = useSeenWidget();
  const [customAction, setCustomAction] = useState<string | null>(null);
  const [managingAccess, setManagingAccess] = useState(false);
  const [exportingRecovery, setExportingRecovery] = useState(false);
  const [archiving, setArchiving] = useState(false),
    [restoring, setRestoring] = useState(false);
  const [deletingCollection, setDeletingCollection] = useState(false),
    [deleted, setDeleted] = useState(false);
  const restoreLock = useRef(false);
  const [recordsVersion, setRecordsVersion] = useState(0);
  // The last read found the Collection on a server. Someone else's always is.
  const [heldOnServer, setHeldOnServer] = useState(false);
  const onServer = !owner || heldOnServer || copy !== undefined;
  // What a change goes with. Nothing here keeps one to a Collection this page knows only from this computer.
  const madeBy = { account, ...(!onServer && { onlyHere: true as const }) };
  // Rises when automations changed records; the table reads them again in place.
  const [recordsChanged, setRecordsChanged] = useState(0);
  // Rises with each change this page makes, which History beside the table shows.
  const [writes, setWrites] = useState(0);
  const [deletion, setDeletion] = useState<TransactionalRow | null>(null);
  const deleteResult = useRef<((confirmed: boolean) => void) | null>(null);
  const request = useRef(0);
  // Rises each time a quiet read shows its answer.
  const quietShown = useRef(0);
  const signedOutCopy = copy?.signedOut === true;
  const shows = useRef<ListShown>(null);
  shows.current = !dataset
    ? null
    : signedOutCopy
      ? "signed-out"
      : onServer || copy
        ? "server"
        : "here";
  /** Reads once the account of a list on a server is settled, and again if it changed meanwhile. */
  const whenSettled = useCallback(
    <T extends object>(read: () => Promise<T>, signal?: AbortSignal) =>
      readSettled(read, () => shows.current, { signal, shared: !owner }),
    [owner],
  );
  // The page, not a dialog in it, decides whether an approval that finished still refreshes it and opens the builder.
  const pageOpen = useRef(true);
  useEffect(() => {
    pageOpen.current = true;
    return () => {
      pageOpen.current = false;
    };
  }, []);
  const describeCollection = useCallback(
    () =>
      bridge().dataset({
        workspaceId,
        datasetPath,
        expectedDatasetId: describedId.current,
        action: "describe",
        ...(owner ? { includeArchived: true } : {}),
      }),
    [workspaceId, datasetPath, owner],
  );
  // Says whether this read showed the Collection, failed, or gave way to a newer read.
  const refresh = useCallback(async (): Promise<"read" | "failed" | "superseded"> => {
    const sequence = ++request.current,
      shown = quietShown.current;
    setLoading(true);
    try {
      const result = await whenSettled(async () => {
        if (sequence !== request.current) throw Error("A newer read replaced this one.");
        return describeCollection();
      });
      if (sequence !== request.current) return "superseded";
      if (result.kind !== "description") throw Error("dohc could not read this Collection.");
      describedId.current = result.dataset.datasetId;
      onSettled?.(openIdentity);
      setRefusal(null);
      setUnreachable(null);
      // A quiet read that started after this one and already showed its answer is the newer one.
      if (shown === quietShown.current) {
        setDataset(result.dataset);
        setCopy(result.copy);
        setHeldOnServer(result.place?.kind === "server");
      }
      setRecordsVersion((value) => value + 1);
      return "read";
    } catch (error) {
      if (sequence !== request.current) return "superseded";
      const refused = readCollectionsRefusal(error);
      // A quiet read that started after this one showed the Collection meanwhile;
      // a refusal still wins, as access may have ended after that read's check.
      if (!refused && shown !== quietShown.current) return "superseded";
      setRecordsVersion((value) => value + 1);
      const away = refused ? null : readCollectionServerUnreachable(error);
      setRefusal(refused);
      setUnreachable(away);
      if (refused || away) setDataset(null);
      else
        onError(
          openFailure,
          error,
          () => {
            void refresh();
          },
          openIdentity,
        );
      return "failed";
    } finally {
      if (sequence === request.current) setLoading(false);
    }
  }, [describeCollection, whenSettled, onError, onSettled, openIdentity, openFailure]);
  useEffect(() => {
    void refresh();
    return () => {
      request.current++;
      deleteResult.current?.(false);
      deleteResult.current = null;
    };
  }, [refresh]);
  // The Collection may have changed somewhere else, as through the CLI, which tells this page nothing.
  const retryFieldChange = useCallback(
    async (change: DatasetSchemaChange) => {
      // A newer read, as after a change to the rules, replaces this one, so read again until one shows the Collection.
      let read;
      do read = await refresh();
      while (read === "superseded" && pageOpen.current);
      if (read !== "read" || !pageOpen.current) return;
      setFieldRetry({ change });
      setEditingFields((open) => open || true);
    },
    [refresh],
  );
  const loadMigrationPreview: MigrationDataPreviewProps["onLoad"] = async (input, signal) => {
    signal.throwIfAborted();
    const result = await bridge().dataset({ ...input, action: "migrationPreviewPage" });
    signal.throwIfAborted();
    if (result.kind !== "migration-preview-page")
      throw Error("dohc could not read the data preview. Prepare this review again.");
    const { kind: _, ...page } = result;
    return page;
  };
  const invoke = async (
    input: TransactionalInvoke,
    signal: AbortSignal,
    cancellableAction = false,
  ) => {
    const sequence = request.current;
    signal.throwIfAborted();
    const invocationId = cancellableAction ? crypto.randomUUID() : undefined;
    const cancel = () => {
      if (invocationId)
        void bridge()
          .dataset({ action: "cancelInvoke", workspaceId: input.workspaceId, invocationId })
          .catch(() => {});
    };
    if (invocationId) signal.addEventListener("abort", cancel, { once: true });
    // Only what the Collection still lists as a read is one. A change or an action tried again
    // after someone removed it, or made the action only read, goes for its account as before.
    const changes =
      input.undoOf !== undefined ||
      (cancellableAction && input.revisionSha256 !== dataset?.revisionSha256) ||
      !dataset?.operations.some((item) => item.operationId === input.operationId && item.readOnly);
    let result;
    let asked: number | undefined;
    try {
      const api = changes ? ownWrites(makerOf(input, widget), bridge()) : bridge();
      const send = () => {
        asked = performance.now();
        return api.dataset({
          ...addressInput(input),
          action: "invoke",
          ...(invocationId ? { invocationId } : {}),
          ...(changes && madeBy),
        });
      };
      result = changes ? await send() : await whenSettled(send, signal);
    } finally {
      signal.removeEventListener("abort", cancel);
    }
    if (!cancellableAction) signal.throwIfAborted();
    if (result.kind === "refused")
      throw Object.assign(new Error(result.message), {
        code: "operation_refused",
        refusal: { code: result.code, message: result.message },
        nothingSent: result.nothingSent,
      });
    if (result.kind !== "invoked") throw Error("dohc could not confirm the Collection action.");
    // A change's answer says nothing of the copy, which stays as the last read found it.
    if (result.copy && sequence === request.current && !signal.aborted) setCopy(result.copy);
    if (changes) setWrites((value) => value + 1);
    return { ...result, asked };
  };
  /** When a Collection taken for one on this computer turns down a file or an import, the page reads again where it is. */
  const orReadAgain = <Result,>(sent: Promise<Result>): Promise<Result> =>
    sent.catch((error: unknown) => {
      if (!onServer) readQuietly(false);
      throw error;
    });
  const invokeMany: CsvInvokeMany = async (input, signal) => {
    signal.throwIfAborted();
    const result = await orReadAgain(
      ownWrites(widget, bridge()).dataset({
        ...addressInput(input),
        action: "invokeMany",
        ...madeBy,
      }),
    );
    signal.throwIfAborted();
    if (result.kind !== "invoked-many") throw Error("dohc could not confirm the save.");
    if (result.rows.some((row) => row.kind === "saved")) setWrites((value) => value + 1);
    return result.rows;
  };
  const invokeAction = (input: TransactionalInvoke, signal: AbortSignal) =>
    invoke(input, signal, true);
  const historyUndo = useCollectionHistoryUndo({
    workspaceId,
    datasetId,
    revision: dataset?.revision,
    revisionSha256: dataset?.revisionSha256,
    invoke,
    onError,
    onRefused: () => setRecordsVersion((value) => value + 1),
    onChanged: () => {
      setRecordsVersion((value) => value + 1);
      onNotice?.("Reversed the edit");
    },
  });
  useFieldRemovalBlocker(() =>
    Boolean(
      historyUndo.busy || historyUndo.pending || transferringCsv || creatingForm || customAction,
    ),
  );
  const clean = () =>
    canRemoveField(session) &&
    !hasPendingEditorDrafts() &&
    !tableDelivery(workspaceId) &&
    !collectionFieldDelivery(workspaceId) &&
    !retainedOrphanedDraftPaths(workspaceId).length &&
    !hasKeptRecordDraft(workspaceId) &&
    !hasKeptAutomationDraft(workspaceId);
  const directNotice = props.directFieldChanges && owner && !copy && onNotice;
  const calendar = useCalendarDate(session, datasetId);
  const date =
    calendar && "fieldId" in calendar && calendar.tableId === tableId ? calendar : undefined;
  const view = props.placementView?.value;
  const target = useRef(view);
  target.current = view;
  function addDate() {
    if (
      !dataset ||
      !directNotice ||
      view?.kind !== "calendar" ||
      view.dateField ||
      !table ||
      table.fields.some(
        (f) =>
          f.type === "date" || f.name.toLowerCase() === listDefaults.calendar.field.toLowerCase(),
      )
    ) {
      setEditingFields("date");
      return;
    }
    const token = request.current;
    void addCalendarDate({
      api: ownWrites(widget, bridge()),
      session,
      workspaceId,
      dataset,
      tableId,
      datasetPath,
      notice: directNotice,
      report: onError,
      clean,
      current: () =>
        pageOpen.current &&
        token === request.current &&
        target.current?.viewId === view.viewId &&
        target.current.kind === "calendar" &&
        !target.current.dateField &&
        !listAccount().changing,
      openDialog: () => setEditingFields("date"),
    });
  }
  // Button fields: what each shows, and presses in flight from this window.
  // A table with none asks main nothing.
  const table = dataset?.tables.find((candidate) => candidate.tableId === tableId);
  useSeenFields(table, dataset?.revisionSha256);
  useLayoutEffect(() => {
    if (!date || !dataset || dataset.revision <= date.revision) return;
    finishDate(session, datasetId, date, readableCalendarDate(dataset, date));
  }, [date, dataset, session, datasetId]);
  const buttonFields = useMemo(
    () => table?.fields.flatMap((field) => (field.type === "button" ? [field.name] : [])) ?? [],
    [table],
  );
  const buttons = useAutomationButtons({
    workspaceId,
    of: table && buttonFields.length > 0 ? { datasetId, table: table.name } : null,
    onError,
    onNotice: (message) => onNotice?.(message),
  });
  useEffect(() => {
    void buttons?.refresh();
  }, [buttons, dataset]);
  // A run or its Undo changes records without touching a file, whether a press, a record change, or a schedule
  // started it, so the table reads them again when runs end.
  useEffect(
    () =>
      bridge().onAutomationRunsChanged((event) => {
        if (event.workspaceId === workspaceId) setRecordsChanged((value) => value + 1);
      }),
    [workspaceId],
  );
  // An app, the CLI, an agent, or another page wrote to its records, so the table and History read them again.
  useEffect(
    () =>
      bridge().onCollectionRecordsChanged((event) => {
        if (event.workspaceId === workspaceId && event.datasetId === describedId.current) {
          if (date && date.hash === described.current?.revisionSha256)
            finishDate(session, event.datasetId, date);
          setRecordsChanged((value) => value + 1);
        }
      }),
    [workspaceId, session, date],
  );
  // A change to this Collection's fields applied, as from a chat's change card, so the page reads it again.
  useEffect(
    () =>
      bridge().onCollectionRulesChanged((event) => {
        if (event.workspaceId === workspaceId && event.datasetId === describedId.current)
          void refresh();
      }),
    [workspaceId, refresh],
  );
  // Reads the Collection again without the loading line, and says nothing when
  // the read fails. A read the page started meanwhile wins.
  const quietRecords = useRef(false);
  const quiet = useWorkspaceQuery(session, {
    key: `${datasetPath}\0${owner ? "owner" : "reader"}`,
    manual: true,
    load: async () => ({
      sequence: request.current,
      result: await whenSettled(describeCollection),
    }),
  });
  useEffect(() => {
    const answer = quiet.value;
    if (!answer || answer.sequence !== request.current || answer.result.kind !== "description")
      return;
    quietShown.current++;
    describedId.current = answer.result.dataset.datasetId;
    onSettled?.(openIdentity);
    setRefusal(null);
    setUnreachable(null);
    setDataset(answer.result.dataset);
    setCopy(answer.result.copy);
    setHeldOnServer(answer.result.place?.kind === "server");
    if (quietRecords.current) {
      quietRecords.current = false;
      setRecordsChanged((value) => value + 1);
    }
  }, [quiet.value]);
  // One quiet read at a time, so a slow one is not replaced before it answers;
  // whatever asked during it gets one read after it.
  const retryQuietly = quiet.retry,
    quietBusy = useRef(false),
    quietAgain = useRef(false);
  // Whether anyone can see the page: its window, and its canvas in it.
  const canvasShown = useContext(CanvasVisible),
    shown = useWindowShown() && canvasShown,
    inView = useRef(shown),
    missedChange = useRef(false),
    copyAway = useRef(false);
  copyAway.current = copy?.offline === true;
  const readQuietly = useCallback(
    function read(records: boolean) {
      if (records) quietRecords.current = true;
      if (quietBusy.current) {
        quietAgain.current = true;
        return;
      }
      quietBusy.current = true;
      void retryQuietly().finally(() => {
        quietBusy.current = false;
        if (!quietAgain.current) return;
        quietAgain.current = false;
        read(false);
      });
    },
    [retryQuietly],
  );
  const approvalIdentity = `collection-approval:${datasetPath}`;
  const approval = useWorkspaceQuery(session, {
    key: `${datasetPath}\0${datasetId}`,
    manual: true,
    load: async (): Promise<DatasetApproval | null> => {
      if (!governs || !datasetId) return null;
      const result = await bridge()
        .dataset({ workspaceId, datasetPath, expectedDatasetId: datasetId, action: "approval" })
        .catch(() => null);
      return result?.kind === "approval" ? result : null;
    },
  });
  const rereadApproval = approval.retry;
  useEffect(() => {
    void rereadApproval();
  }, [dataset, rereadApproval]);
  const approvalRead = approval.value;
  const offlineWritesIdentity = `collection-offline-read:${datasetPath}:${tableId}`;
  // This computer keeps the owner's changes to a Collection on a server until the server confirms them.
  const keepsChanges = owner && onServer && !!datasetId;
  const offlineWrites = useWorkspaceQuery(session, {
    key: `${datasetId}\0${tableId}\0${keepsChanges ? "owner" : "none"}\0${signedOutCopy}`,
    load: async (signal): Promise<OfflineCollectionWritesRead | null> => {
      const read = bridge().readOfflineCollectionWrites;
      if (!keepsChanges || !read) return null;
      return whenSettled(() => read({ workspaceId, datasetId, tableId, account }), signal);
    },
  });
  const retryOfflineWrites = offlineWrites.retry;
  useEffect(() => {
    if (offlineWrites.error) {
      onError(
        "dohc could not read the changes to this Collection it kept on this computer.",
        offlineWrites.error,
        () => {
          void retryOfflineWrites();
        },
        offlineWritesIdentity,
      );
    } else if (offlineWrites.value !== undefined) {
      onSettled?.(offlineWritesIdentity);
    }
  }, [
    offlineWrites.error,
    offlineWrites.value,
    onError,
    onSettled,
    offlineWritesIdentity,
    retryOfflineWrites,
  ]);
  // A signed-out copy is nobody's, so discarding one of its changes goes by the copy it was read with.
  // Once someone signs in, main takes it only as a change of the account whose file that was.
  const { copyToken, copyOf = account } = offlineWrites.value ?? {};
  const saveChanges = useMemo((): TransactionalCollectionPageProps["onSaveChanges"] => {
    const save = bridge().saveOfflineCollectionWrites;
    return keepsChanges && save
      ? (change) => save({ workspaceId, datasetId, tableId, account: copyOf, copyToken, change })
      : undefined;
  }, [keepsChanges, datasetId, workspaceId, tableId, copyOf, copyToken]);
  // Without a kept copy, main can't ask the server, so a change that may have run waits for the person.
  const checkChanges = useMemo(
    (): TransactionalCollectionPageProps["onCheckChanges"] =>
      keepsChanges
        ? (keys) => checkCollectionChanges({ workspaceId, datasetId, tableId, account }, keys)
        : undefined,
    [keepsChanges, datasetId, workspaceId, tableId, account],
  );
  useEffect(() => {
    if (approvalRead && !approvalRead.needsOwnerConfirmation) onSettled?.(approvalIdentity);
  }, [approvalRead, approvalIdentity, onSettled]);
  const shownApproval =
    approvalRead && approvalRead.revisionSha256 === dataset?.revisionSha256 ? approvalRead : null;
  const refreshedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!approvalRead || !dataset || approvalRead.revisionSha256 === dataset.revisionSha256) return;
    if (refreshedFor.current === approvalRead.revisionSha256) return;
    refreshedFor.current = approvalRead.revisionSha256;
    void refresh();
  }, [approvalRead, dataset, refresh]);
  const toConfirm = owner && shownApproval?.needsOwnerConfirmation ? shownApproval : null;
  const [confirming, setConfirming] = useState(false);
  const confirmApproval = async (confirmed: DatasetApproval) => {
    setConfirming(true);
    try {
      const result = await bridge().dataset({
        workspaceId,
        datasetPath,
        expectedDatasetId: datasetId,
        action: "confirmApproval",
        revisionSha256: confirmed.revisionSha256,
      });
      if (result.kind !== "approval") throw Error("dohc could not confirm this approval.");
      onSettled?.(approvalIdentity);
      await approval.retry();
    } catch (error) {
      if (!pageOpen.current) return;
      onError(
        "dohc could not confirm this approval.",
        error,
        () => {
          void refresh();
        },
        approvalIdentity,
      );
    } finally {
      setConfirming(false);
    }
  };
  // This computer's copy came up to date from the server, as with another
  // computer's change or the server coming back: the page and its records show it.
  useEffect(
    () =>
      bridge().onCollectionCopyChanged((event) => {
        if (event.workspaceId !== workspaceId || event.datasetId !== describedId.current) return;
        // A page no one sees reads when it shows again. Its reads would keep
        // the copy asking. Changes made offline wait for the server to return,
        // so a page that shows it away still reads.
        if (inView.current || copyAway.current) readQuietly(true);
        else missedChange.current = true;
      }),
    [workspaceId, readQuietly],
  );
  // While its session is out or a sign-in goes on, a Collection on a server stays as it is, and then reads once,
  // in place. A signed-out copy belongs to the account signed in last, so it goes as soon as anyone signs in.
  const wasWaiting = useRef(false);
  useLayoutEffect(() => {
    if (changing && shows.current !== "here") setTransferringCsv(false);
    if (changing && shows.current === "signed-out") {
      setDataset(null);
      setCopy(undefined);
      setLoading(true);
    }
    const waited = wasWaiting.current;
    wasWaiting.current = changing || expired;
    if (changing || !waited || shows.current === "here") return;
    if (shows.current === null) void refresh();
    else if (!expired) readQuietly(true);
  }, [changing, expired, refresh, readQuietly]);
  // Each read brings this computer's copy up to date from the server
  // afterwards, so an open page that shows a copy reads again now and then.
  const showsCopy = owner && copy !== undefined;
  const mayTransfer = owner && !!dataset && !copy?.offline && !dataset.archived;
  // The dialog gives each row a retry key. If its rules change, never
  // remount the clipboard as a new import with fresh keys.
  const pasteChanged =
    typeof transferringCsv === "object" && transferringCsv.rules !== JSON.stringify(columns);
  useEffect(() => {
    if (!mayTransfer || pasteChanged) setTransferringCsv(false);
    if (mayTransfer && pasteChanged)
      onNotice?.("The Collection changed. Check which records were added before pasting again.");
  }, [mayTransfer, pasteChanged, onNotice]);
  // The action's window goes with the page, and forgets a run that may have happened. So it doesn't come back by itself.
  const actionLost = customAction !== null && (!dataset || !!dataset.archived);
  useEffect(() => {
    if (!actionLost) return;
    setCustomAction(null);
    onNotice?.(
      "This Collection closed while an action was open. If you ran the action, check the records before running it again.",
    );
  }, [actionLost, onNotice]);
  useEffect(() => {
    if (!showsCopy || !shown) return;
    const timer = setInterval(() => readQuietly(false), COPY_READ_MS);
    return () => clearInterval(timer);
  }, [showsCopy, shown, readQuietly]);
  useEffect(() => {
    const was = inView.current;
    inView.current = shown;
    if (!shown || was) return;
    const missed = missedChange.current;
    missedChange.current = false;
    if (missed || showsCopy) readQuietly(missed);
  }, [shown, showsCopy, readQuietly]);
  const buttonColumns = useMemo(
    (): TransactionalButtons | undefined =>
      buttons === null || buttonFields.length === 0
        ? undefined
        : {
            fields: buttonFields,
            // A dataset record's id goes to main as JSON, since the table's key can be a number.
            render: (field, row) => (
              <RecordButton
                buttons={buttons}
                field={field}
                recordId={JSON.stringify(row.id)}
                recordLabel={`record ${String(row.id)}`}
              />
            ),
          },
    [buttons, buttonFields],
  );
  const buttonStates = useButtonStates(editingFields ? buttons : null);
  // Choose what a button does: the ⚡ builder opens on an automation that
  // the button starts, which runs the table's action of the same name on
  // the pressed record when there is exactly one. The approval that adds a button
  // can refresh the rules and open a new Fields dialog first, so the page
  // closes whichever is open.
  const chooseButton = (field: string) => {
    if (!table || !dataset || !pageOpen.current) return;
    setEditingFields(false);
    // Labels need not be unique, so only one action of that name fills the step in.
    const named = dataset.operations.filter(
      (operation) =>
        operation.tableId === table.tableId &&
        operation.kind === "action" &&
        !operation.readOnly &&
        operation.label === field,
    );
    const action = named.length === 1 ? named[0] : undefined;
    automations.start(
      buttonAutomation(
        field,
        table.name,
        action === undefined
          ? []
          : [
              {
                kind: "invoke",
                collection: null,
                operation: action.name,
                input: [{ key: "id", value: { kind: "formula", expression: "record.id" } }],
              },
            ],
      ),
    );
  };
  const automations = useDatasetAutomations({
    workspaceId,
    datasetId,
    tableId,
    dataset,
    onError,
    onRecordsChanged: () => setRecordsVersion((value) => value + 1),
    onNotice: (message, undo) => onNotice?.(message, undo),
    onOpenFile,
    onOpenScheduleSettings,
    onOpenFields: governs
      ? () => {
          setHistory(null);
          setEditingFields(true);
        }
      : undefined,
  });
  const newRecordDraftOpen = useRef(false);
  // History and the ⚡ panel share the side panel. Automations closes before History opens, and keeps its place
  // if the person keeps a draft there. A new-record draft holds the panel ahead of History, so History does not
  // open while a new-record draft is active.
  const openHistory = (focus: boolean) => {
    if (newRecordDraftOpen.current) return;
    automations.toggle.close(() => {
      if (newRecordDraftOpen.current) return;
      setHistory({ focus, opened: ++historyOpens.current });
    });
  };
  useLayoutEffect(() => {
    if (automations.toggle.open) setHistory(null);
  }, [automations.toggle.open]);
  useEffect(() => {
    const focus = props.historyFocus;
    if (!focus || !datasetId) return;
    focus.onHandled();
    if (owner && !dataset?.archived && !copy?.offline && focus.datasetId === datasetId)
      openHistory(true);
  }, [props.historyFocus, datasetId]);
  // A notice's ask opens the ⚡ panel on its automation, unless a new-record draft holds the panel, as for History.
  useEffect(() => {
    if (!automationFocus) return;
    onAutomationFocused?.();
    if (!newRecordDraftOpen.current) automations.focus(automationFocus);
  }, [automationFocus?.seq]);
  // The view source controls are the owner's. Anyone else changes the layout on their own computer.
  const views = useCollectionTableViews({
    enabled: owner && !props.placementView && !props.canvasRecord,
    workspaceId,
    dataset,
    tableId,
    onError,
    onNotice,
  });
  async function exportRecovery(signal: AbortSignal) {
    signal.throwIfAborted();
    const result = await bridge().dataset({
      action: "export",
      workspaceId,
      datasetPath,
      expectedDatasetId: datasetId,
    });
    signal.throwIfAborted();
    if (result.kind !== "exported") throw Error("dohc could not save this recovery file.");
    return result.savedPath;
  }
  // A change is approved even if its review closed or the page read the
  // Collection again meanwhile, as it does when the change applies, so what
  // follows it still happens, but only while this page is open.
  const approveChange =
    (failure?: string, then?: () => void): CollectionMigrationReviewDialogProps["onApprove"] =>
    async (input, signal) => {
      signal.throwIfAborted();
      await approveCollectionChange(ownWrites(widget, bridge()), input, failure);
      if (!pageOpen.current) throw new DOMException("The Collection closed.", "AbortError");
      then?.();
      await refresh();
    };
  const discardChange: CollectionMigrationReviewDialogProps["onDiscard"] = (input, signal) =>
    discardCollectionChange(bridge(), input, signal);
  // A cancelled view no longer has a usable signal. Release its host preview independently.
  function abandonReview(preparationId: string) {
    void discardCollectionChange(bridge(), { workspaceId, preparationId }).catch(() => {});
  }
  function requireCleanRecovery(review: DatasetMigrationPreparation) {
    if (!review.candidate.restoredField || clean()) return;
    abandonReview(review.preparationId);
    throw Error("Finish saving or discard your drafts, then review the field in History again.");
  }
  if (deleted)
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted">
        Collection deleted
      </div>
    );
  // The same place as the tab's fallback lines, which these take over.
  if ((!dataset || !columns) && refusal && !loading) {
    const held = HELD_COLLECTIONS_REFUSALS.includes(refusal.kind);
    return (
      <EmptyState
        data-testid="collection-refusal"
        icon={held ? Laptop : TriangleAlert}
        tone={held ? "warning" : "danger"}
        title={refusal.words}
      >
        <div className="flex flex-wrap justify-center gap-2">
          {KEEPABLE_COLLECTIONS_REFUSALS.includes(refusal.kind) && onKeepCollections && (
            <SecondaryButton
              onClick={() =>
                onKeepCollections(() => {
                  void refresh();
                })
              }
            >
              {USE_THIS_COMPUTER}
            </SecondaryButton>
          )}
          {!LASTING_COLLECTIONS_REFUSALS.includes(refusal.kind) && (
            <SecondaryButton
              onClick={() => {
                void refresh();
              }}
            >
              Try again
            </SecondaryButton>
          )}
        </div>
      </EmptyState>
    );
  }
  if (!dataset || !columns)
    return loading ? (
      <PendingState
        layout="panel"
        label={
          props.canvasRecord
            ? "Opening record…"
            : props.placementView
              ? "Opening list…"
              : "Opening Collection…"
        }
      />
    ) : (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6">
        <span className="text-sm text-muted">{unreachable ?? openFailure}</span>
        <SecondaryButton
          onClick={() => {
            void refresh();
          }}
        >
          Try again
        </SecondaryButton>
      </div>
    );
  async function restore() {
    if (restoreLock.current || !owner || copy?.offline) return;
    restoreLock.current = true;
    setRestoring(true);
    // The restore's own change starts a newer read before the restore answers, so only
    // a closed page drops its answer.
    try {
      const result = await bridge().dataset({
        workspaceId,
        datasetPath,
        expectedDatasetId: datasetId,
        action: "restore",
      });
      if (!pageOpen.current) return;
      if (result.kind !== "lifecycle-updated" || result.archived)
        throw Error("dohc could not confirm the restore. Refresh the Collection.");
      setRestoring(false);
      onLifecycleChanged?.();
      await refresh();
    } catch (error) {
      if (pageOpen.current)
        onError("dohc could not restore this Collection.", error, () => {
          void restore();
        });
    } finally {
      restoreLock.current = false;
      setRestoring(false);
    }
  }
  // On a canvas, a Collection is a list.
  const noun = props.placementView ? "list" : "Collection";
  if (dataset.archived && props.canvasRecord)
    return (
      <CanvasRecord
        target={props.canvasRecord}
        list={title ?? dataset.name}
        refresh={() => void refresh()}
      >
        <p role="status">The source list is archived. Open it to restore it.</p>
      </CanvasRecord>
    );
  if (dataset.archived)
    return (
      <>
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6">
          <h2 className="m-0 text-sm font-semibold text-ink">
            The {noun} {dataset.name} is archived
          </h2>
          <p className="m-0 text-sm text-muted">
            Records and files are saved. Restore the {noun} to use them.
          </p>
          {copy?.offline && (
            <p role="status" className="m-0 text-[12px] text-muted">
              Offline copy.{" "}
              {copy.host && !copy.signedOut
                ? `Restoring needs ${copy.host}.`
                : `Connect to restore this ${noun}.`}
            </p>
          )}
          {owner && (
            <SecondaryButton disabled={restoring || copy?.offline} onClick={() => void restore()}>
              {restoring ? "Restoring…" : `Restore ${noun}`}
            </SecondaryButton>
          )}
          <SecondaryButton disabled={loading || restoring} onClick={() => void refresh()}>
            Refresh
          </SecondaryButton>
          {owner && !copy?.offline && (
            <SecondaryButton
              disabled={loading || restoring}
              onClick={() => setDeletingCollection(true)}
            >
              Delete permanently…
            </SecondaryButton>
          )}
        </div>
        {deletingCollection && owner && !copy?.offline && (
          <CollectionDeleteDialog
            workspaceId={workspaceId}
            datasetId={datasetId}
            name={dataset.name}
            folder={dirnameOf(datasetPath)}
            onClose={() => setDeletingCollection(false)}
            onError={onError}
            onExport={exportRecovery}
            onSaved={(path) => onNotice?.(`Saved recovery file: ${path}`)}
            onDeleted={() => {
              request.current++;
              setDeletingCollection(false);
              setDeleted(true);
              onLifecycleChanged?.();
              onNotice?.("Collection deleted");
            }}
            onLoad={async (input, signal) => {
              signal.throwIfAborted();
              const result = await bridge().dataset({
                ...addressInput(input),
                action: "deletePreview",
              });
              signal.throwIfAborted();
              if (result.kind !== "delete-preview")
                throw Error("dohc could not read the deletion preview.");
              return result;
            }}
            onDelete={async (input, signal) => {
              signal.throwIfAborted();
              const result = await bridge().dataset({ ...addressInput(input), action: "delete" });
              signal.throwIfAborted();
              if (result.kind !== "deleted")
                throw Error("dohc could not confirm deletion. Refresh the Collection.");
              return result;
            }}
          />
        )}
      </>
    );
  // History at the right of the view, beside the records it describes.
  async function loadRevision(revisionSha256: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const result = await bridge().dataset({
      action: "historyRevision",
      workspaceId,
      datasetPath,
      expectedDatasetId: datasetId,
      revisionSha256,
    });
    signal.throwIfAborted();
    if (result.kind !== "history-revision")
      throw Error("The saved Collection rules are unavailable.");
    return result;
  }
  const renderPanel: TransactionalCollectionPageProps["panel"] = (records) =>
    history && owner && !copy?.offline ? (
      <CollectionHistoryPanel
        workspaceId={workspaceId}
        datasetId={datasetId}
        name={dataset.name}
        rules={dataset}
        records={records}
        opened={history.opened}
        focus={history.focus}
        onError={onError}
        onOpenSource={(path) => {
          setHistory(null);
          onOpenFile(path);
        }}
        onEditFields={() => {
          setHistory(null);
          setEditingFields(true);
        }}
        onReviewSource={() => {
          setHistory(null);
          setHistoryRestore(undefined);
          setReviewingSchema(true);
        }}
        onLoadRevision={loadRevision}
        onRestoreRevision={async (targetRevisionSha256, changedRevisionSha256, signal) => {
          signal.throwIfAborted();
          const sequence = request.current;
          const result = await bridge().dataset({
            action: "prepareHistoryRestore",
            reviewRemovedField: true,
            workspaceId,
            datasetPath,
            expectedDatasetId: datasetId,
            revision: dataset.revision,
            revisionSha256: dataset.revisionSha256,
            targetRevisionSha256,
            changedRevisionSha256,
          });
          // The host can finish preparing after History closes or the list refreshes.
          if (signal.aborted || sequence !== request.current) {
            if (result.kind === "migration-prepared") abandonReview(result.preparationId);
            return;
          }
          if (result.kind !== "migration-prepared")
            throw Error("dohc could not prepare this reversal. Refresh History.");
          requireCleanRecovery(result);
          setHistoryRestore(result);
          setHistory(null);
          setReviewingSchema(true);
        }}
        onUndo={(input) => {
          void historyUndo.run(input);
        }}
        pendingUndo={historyUndo.pending}
        undoBusy={historyUndo.busy}
        refreshVersion={recordsVersion + recordsChanged + writes}
        onClose={() => setHistory(null)}
        onLoad={async (input, signal) => {
          signal.throwIfAborted();
          const result = await bridge().dataset({ ...addressInput(input), action: "history" });
          signal.throwIfAborted();
          if (result.kind !== "history")
            throw Error("dohc could not read this Collection's history.");
          const { kind: _, place: _place, ...page } = result;
          return page;
        }}
      />
    ) : (
      automations.panel
    );
  // The page docks the ⚡ panel at the right of its view. Open source opens the file that describes the Collection.
  return (
    <>
      <div className="flex h-full min-h-0 min-w-0 flex-1">
        <TransactionalCollectionPage
          recordsVersion={recordsVersion}
          recordsChanged={recordsChanged}
          historyVersion={recordsVersion + recordsChanged + writes}
          workspaceId={workspaceId}
          owner={owner}
          dataset={columns}
          tableId={tableId}
          datasetPath={datasetPath}
          onOpenRelatedTable={
            workReferences
              ? (target) => workReferences.openTarget({ to: "data", ...target })
              : undefined
          }
          onError={onError}
          onSettled={onSettled}
          buttons={buttonColumns}
          automations={automations.toggle}
          history={
            owner && !copy?.offline
              ? {
                  open: history !== null,
                  onOpen: () => openHistory(true),
                  close: (then) => {
                    setHistory(null);
                    then();
                  },
                }
              : undefined
          }
          panel={renderPanel}
          onNewRecordDraftOpenChange={(open) => {
            newRecordDraftOpen.current = open;
          }}
          fieldMarks={automations.fieldMarks}
          onNotice={(message) => onNotice?.(message)}
          activeView={views?.active ?? null}
          placementView={props.placementView}
          canvasRecord={props.canvasRecord}
          icon={views?.icon}
          onSetIcon={views?.setIcon}
          views={views ?? undefined}
          onOpenSource={() => onOpenFile(datasetPath)}
          copy={copy}
          offlineWrites={offlineWrites.value ?? undefined}
          onServer={onServer}
          onSaveChanges={saveChanges}
          onCheckChanges={checkChanges}
          rulesStatus={
            shownApproval?.approvedBy?.role === "admin" ? (
              <CollectionApprovedBy approvedBy={shownApproval.approvedBy} />
            ) : undefined
          }
          rulesNotice={
            toConfirm ? (
              <ConfirmApprovalNotice
                approval={toConfirm}
                confirming={confirming}
                onConfirm={() => void confirmApproval(toConfirm)}
              />
            ) : undefined
          }
          onRefresh={() => {
            void refresh();
          }}
          onArchive={owner && !copy?.offline ? () => setArchiving(true) : undefined}
          onCreateForm={owner && !copy?.offline ? () => setCreatingForm(true) : undefined}
          onTransferCsv={mayTransfer ? () => setTransferringCsv(true) : undefined}
          onPasteRows={mayTransfer ? pasteRows : undefined}
          onPendingResponses={owner && !copy?.offline ? () => setViewingPending(true) : undefined}
          onReviewSchema={
            governs && !copy?.offline && !refreshingFields
              ? () => setEditingFields(true)
              : undefined
          }
          onAddDateField={governs && !copy?.offline && !refreshingFields ? addDate : undefined}
          addingDateField={
            retiredDate(session, dataset.revisionSha256) ||
            (!!calendar && ("adding" in calendar || calendar.revision > dataset.revision))
          }
          automaticDate={date}
          onCustomize={automations.collectionPath !== null ? () => setCustomizing(true) : undefined}
          onManageAccess={owner && !copy?.offline ? () => setManagingAccess(true) : undefined}
          onExportRecovery={owner && !copy?.offline ? () => setExportingRecovery(true) : undefined}
          onCustomAction={setCustomAction}
          confirmDelete={(row) =>
            new Promise((resolve) => {
              deleteResult.current?.(false);
              deleteResult.current = resolve;
              setDeletion(row);
            })
          }
          uploadFile={async ({ file, ...input }, signal) => {
            signal.throwIfAborted();
            const bytes = new Uint8Array(await file.arrayBuffer());
            signal.throwIfAborted();
            const result = await orReadAgain(
              bridge().dataset({
                ...addressInput(input),
                action: "upload",
                name: file.name,
                contentType: file.type,
                bytes,
                ...madeBy,
              }),
            );
            signal.throwIfAborted();
            if (result.kind !== "uploaded") throw Error("dohc could not confirm the file upload.");
            return result.file;
          }}
          readFile={async (input, signal) => {
            signal.throwIfAborted();
            const result = await whenSettled(
              () => bridge().dataset({ ...addressInput(input), action: "file" }),
              signal,
            );
            signal.throwIfAborted();
            if (result.kind !== "file") throw Error("dohc could not read the file.");
            return result;
          }}
          resolveRelation={async (input, signal) => {
            signal.throwIfAborted();
            const relation = columns.tables
              .flatMap((table) => table.fields)
              .find((field) => field.fieldId === input.fieldId)?.relation;
            if (!relation || relation.datasetId !== datasetId)
              throw Error("This related Collection is unavailable.");
            const target = dataset.tables.find((table) => table.tableId === relation.tableId);
            const read = dataset.operations.find(
              (operation) =>
                operation.tableId === relation.tableId &&
                operation.kind === "read" &&
                operation.readOnly &&
                operation.fieldIds.includes(relation.fieldId),
            );
            if (!target || !read)
              throw Error("This related Collection has no permitted read action.");
            const response = await whenSettled(
              () =>
                bridge().dataset({
                  action: "invoke",
                  workspaceId,
                  datasetPath,
                  expectedDatasetId: datasetId,
                  revision: dataset.revision,
                  revisionSha256: dataset.revisionSha256,
                  operationId: read.operationId,
                  input: { limit: input.limit, ...(input.search ? { search: input.search } : {}) },
                  idempotencyKey: crypto.randomUUID(),
                }),
              signal,
            );
            signal.throwIfAborted();
            if (response.kind !== "invoked") throw Error("dohc could not read related records.");
            const page = parsePage(response.result, read.fieldIds, input.limit);
            const label = target.fields.find(
              (field) =>
                read.fieldIds.includes(field.fieldId) &&
                field.fieldId !== relation.fieldId &&
                field.type === "text",
            );
            const isPrimaryKey = relation.fieldId === target.primaryKeyFieldId;
            return {
              options: page.rows.map((row) => {
                const value = row.values[relation.fieldId];
                if (
                  !(
                    typeof value === "string" ||
                    (typeof value === "number" &&
                      Number.isFinite(value) &&
                      (!isPrimaryKey || Number.isSafeInteger(value)))
                  )
                )
                  throw Error("The related Collection returned an invalid identity.");
                return {
                  value,
                  label: display(label ? row.values[label.fieldId] : value) || String(value),
                };
              }),
              hasMore: page.nextCursor !== null,
              revision: response.revision,
            };
          }}
          invoke={invoke}
        />
      </div>
      {views?.dialog}
      {viewingPending && owner && !copy?.offline && (
        <CollectionPendingResponsesDialog
          workspaceId={workspaceId}
          datasetId={datasetId}
          name={dataset.name}
          onError={onError}
          onClose={() => setViewingPending(false)}
          onLoad={async (input, signal) => {
            signal.throwIfAborted();
            const result = await bridge().dataset({
              ...addressInput(input),
              action: "pendingAttempts",
            });
            signal.throwIfAborted();
            if (result.kind !== "pending-attempts")
              throw Error("dohc could not read pending responses.");
            const { kind: _, ...page } = result;
            return page;
          }}
          onReconcile={async (input, signal) => {
            signal.throwIfAborted();
            const result = await bridge().dataset({
              ...addressInput(input),
              action: "reconcileAttempt",
            });
            signal.throwIfAborted();
            if (result.kind !== "attempt-reconciled")
              throw Error("dohc could not confirm the cleared retry. Refresh pending responses.");
            onNotice?.("Cleared the saved response's retry");
            return result;
          }}
          onCancel={async (input, signal) => {
            signal.throwIfAborted();
            const result = await bridge().dataset({
              ...addressInput(input),
              action: "cancelAttempt",
            });
            signal.throwIfAborted();
            if (result.kind !== "attempt-cancelled")
              throw Error("dohc could not confirm cancellation. Refresh pending responses.");
            onNotice?.("Cancelled the pending response");
            return result;
          }}
        />
      )}
      {archiving && (
        <CollectionArchiveDialog
          canvas={!!props.placementView}
          datasetPath={datasetPath}
          workspaceId={workspaceId}
          datasetId={datasetId}
          name={dataset.name}
          onError={onError}
          onClose={() => setArchiving(false)}
          onChanged={() => {
            onLifecycleChanged?.();
            void refresh();
          }}
        />
      )}
      {mayTransfer && transferringCsv && !pasteChanged && (
        <DatasetTransferDialog
          canvas={!!props.placementView}
          initialSource={
            transferringCsv === true
              ? undefined
              : {
                  clipboard: true,
                  name: "Clipboard",
                  table: transferringCsv.source,
                  notice:
                    "Each row adds a new record. Existing records stay as they are. The retry report saves the mapped values in this workspace until all rows succeed.",
                }
          }
          workspaceId={workspaceId}
          dataset={columns}
          tableId={tableId}
          invoke={invoke}
          invokeMany={invokeMany}
          onError={onError}
          onClose={() => setTransferringCsv(false)}
          onImported={() => setRecordsVersion((value) => value + 1)}
          onSave={async (file, signal) => {
            signal.throwIfAborted();
            const sequence = request.current;
            const dot = file.name.lastIndexOf(".");
            const relativePath = `${file.name.slice(0, dot)}-${crypto.randomUUID()}${file.name.slice(dot)}`;
            const result = await bridge().createWorkspaceFile({
              workspaceId,
              relativePath,
              initialText: file.content,
            });
            signal.throwIfAborted();
            if (sequence !== request.current)
              throw Error("The workspace changed while saving this file.");
            return result;
          }}
          onDiscard={async (path, signal) => {
            signal.throwIfAborted();
            await bridge().deleteWorkspacePath({ workspaceId, relativePath: path });
          }}
        />
      )}
      {managingAccess && (
        <CollectionPermissionsDialog
          datasetPath={datasetPath}
          workspaceId={workspaceId}
          dataset={dataset}
          onClose={() => setManagingAccess(false)}
          onError={onError}
          onSettled={onSettled}
        />
      )}
      {exportingRecovery && owner && !copy?.offline && (
        <CollectionRecoveryExportDialog
          collectionName={dataset.name}
          onClose={() => setExportingRecovery(false)}
          onError={onError}
          onSaved={(path) => onNotice?.(`Saved recovery file: ${path}`)}
          onExport={exportRecovery}
        />
      )}
      {customAction && (
        <CollectionActionDialog
          workspaceId={workspaceId}
          dataset={dataset}
          operationId={customAction}
          invoke={invokeAction}
          onClose={() => setCustomAction(null)}
          onSettled={() => setRecordsVersion((value) => value + 1)}
        />
      )}
      {customizing && automations.collectionPath !== null && (
        <CollectionCustomizeDialog
          name={table?.name ?? dataset.name}
          files={[automationsFile(automations.collectionPath, automations.fileMade)]}
          onOpenFile={onOpenFile}
          onClose={() => setCustomizing(false)}
        />
      )}
      {editingFields && !refreshingFields && (
        <CollectionFieldsDialog
          canvas={!!props.placementView}
          workspaceId={workspaceId}
          dataset={removingFrom ?? dataset}
          tableId={tableId}
          onError={onError}
          onNotice={(message) => onNotice?.(message)}
          onRemoveUnused={
            directNotice
              ? async (prepared, name) => {
                  // Main can announce a revision change before the approval reply.
                  // Keep this dialog busy on its original revision until it answers.
                  setRemovingFrom(dataset);
                  try {
                    const result = await changeEmptyField(ownWrites(widget, bridge()), {
                      workspaceId,
                      datasetPath,
                      prepared,
                      name,
                      clean,
                      notice: directNotice,
                      report: onError,
                    });
                    if (result === "done" && pageOpen.current) setEditingFields(false);
                    return result;
                  } finally {
                    if (pageOpen.current) setRemovingFrom(null);
                  }
                }
              : undefined
          }
          addType={editingFields === "date" ? "date" : undefined}
          reviewer={reviewer}
          buttonStates={buttonStates}
          onChooseButton={table ? chooseButton : undefined}
          onLoadPreview={loadMigrationPreview}
          retry={fieldRetry}
          onRetryHandled={() => setFieldRetry(null)}
          onRetry={(change) => {
            void retryFieldChange(change);
          }}
          onClose={() => {
            setEditingFields(false);
            setFieldRetry(null);
          }}
          onReviewSource={() => {
            setEditingFields(false);
            setFieldRetry(null);
            setReviewingSchema(true);
          }}
          onPrepare={async (change, signal, checkUnused) => {
            signal.throwIfAborted();
            const result = await bridge().dataset({
              action: "prepareSchemaChange",
              ...(checkUnused && directNotice && clean() ? { checkUnused: true as const } : {}),
              workspaceId,
              datasetPath,
              expectedDatasetId: datasetId,
              revision: dataset.revision,
              revisionSha256: dataset.revisionSha256,
              change,
            });
            if (signal.aborted) {
              if (result.kind === "migration-prepared") abandonReview(result.preparationId);
              signal.throwIfAborted();
            }
            if (result.kind !== "migration-prepared")
              throw Error("dohc could not prepare this field change.");
            return result;
          }}
          onApprove={async (input, signal) => {
            let refreshing = false;
            try {
              await approveChange(undefined, () => {
                refreshing = true;
                setRefreshingFields(true);
                setEditingFields(false);
                setFieldRetry(null);
              })(input, signal);
            } finally {
              if (refreshing && pageOpen.current) setRefreshingFields(false);
            }
          }}
          onDiscard={discardChange}
        />
      )}
      {reviewingSchema && (
        <CollectionMigrationReviewDialog
          canvas={!!props.placementView}
          initialPreparation={historyRestore}
          reviewer={reviewer}
          workspaceId={workspaceId}
          datasetId={datasetId}
          datasetPath={datasetPath}
          onError={onError}
          onLoadPreview={loadMigrationPreview}
          onClose={() => {
            setReviewingSchema(false);
            setHistoryRestore(undefined);
          }}
          onPrepare={async (input, signal) => {
            signal.throwIfAborted();
            const result = await bridge().dataset({
              ...addressInput(input),
              datasetPath: input.datasetPath,
              action: "prepareMigration",
            });
            signal.throwIfAborted();
            if (result.kind !== "migration-prepared")
              throw Error("dohc could not prepare this change.");
            return result;
          }}
          onApprove={async (input, signal) => {
            if (historyRestore?.preparationId === input.preparationId)
              requireCleanRecovery(historyRestore);
            await approveChange()(input, signal);
          }}
          onDiscard={discardChange}
        />
      )}
      {deletion && (
        <DeleteCollectionRecordDialog
          collectionName={table?.name ?? dataset.name}
          recordId={deletion.id}
          recordLabel={recordLabel(
            deletion,
            columns.tables.find((entry) => entry.tableId === tableId)?.fields ?? [],
          )}
          onCancel={() => {
            deleteResult.current?.(false);
            deleteResult.current = null;
            setDeletion(null);
          }}
          onConfirm={() => {
            deleteResult.current?.(true);
            deleteResult.current = null;
            setDeletion(null);
          }}
        />
      )}
      {creatingForm && (
        <CreateDatasetFormDialog
          workspaceId={workspaceId}
          dataset={dataset}
          tableId={tableId}
          onClose={() => setCreatingForm(false)}
          onError={onError}
          onLoadPreview={loadMigrationPreview}
          onLoadSource={async (signal) => {
            const sequence = request.current;
            const result = await loadRevision(dataset.revisionSha256, signal);
            if (sequence !== request.current)
              throw Error("The Collection changed. Review its current rules again.");
            return {
              path: result.revision.definition.operationsPath,
              source: result.operationSource,
              sha256: result.revision.operationsSha256,
            };
          }}
          onPrepareChoices={async (input, signal) => {
            signal.throwIfAborted();
            const sequence = request.current;
            const result = await bridge().dataset({
              ...input,
              action: "prepareRelationChoices",
              workspaceId,
              datasetPath,
              expectedDatasetId: datasetId,
              revision: dataset.revision,
              revisionSha256: dataset.revisionSha256,
              tableId,
            });
            signal.throwIfAborted();
            if (sequence !== request.current)
              throw Error("The Collection changed. Prepare the choices again.");
            if (result.kind !== "migration-prepared")
              throw Error("dohc could not prepare these choices.");
            return result;
          }}
          onApproveChoices={approveChange(
            "dohc could not confirm these choices. Refresh the Collection.",
            () => setCreatingForm(false),
          )}
          onDiscardChoices={discardChange}
          onCreate={async (input, signal) => {
            signal.throwIfAborted();
            const sequence = request.current;
            // A refresh may replace this dialog, but the host can still write
            // files. Report the outcome without acting on the replacement.
            let result;
            try {
              result = await bridge().dataset({
                ...addressInput(input),
                action: "createForm",
                workspaceId,
              });
              if (result.kind === "partial") throw new CreationPartialError(result);
              if (result.kind !== "form-created")
                throw Error("dohc could not confirm the form files.");
            } catch (error) {
              if (!signal.aborted) throw error;
              if (pageOpen.current) onError("dohc could not create this form.", error, null);
              return;
            }
            if (!pageOpen.current || !accountIsOpen(account)) return;
            if (!signal.aborted) setCreatingForm(false);
            if (onNotice && (signal.aborted || sequence !== request.current)) {
              onNotice(
                `Created the form in ${result.appRoot}. Review the current Collection rules before sharing it.`,
              );
              return;
            }
            onFormCreated(result.appRoot, input.title);
          }}
        />
      )}
    </>
  );
}
