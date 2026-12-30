import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  AppWindow,
  ChevronRight,
  History as HistoryIcon,
  Paperclip,
  Undo2,
  X,
  Zap,
} from "lucide-react";
import { useCollectionRequest } from "./useCollectionRequest";
import type { DatasetHistoryPage } from "@dohc/cli/dataset";
import type { DatasetOperation } from "@dohc/security-contract/dataset";
import {
  supportsInput,
  type TransactionalField,
  type TransactionalRow,
} from "./transactionalCollectionModel";
import { recordTitle } from "./transactionalVisualQueries";
import { formatDayClock } from "./time";
import {
  CollectionHistoryRevisionDetails,
  type HistoryRevisionControls,
} from "./CollectionHistoryRevisionDetails";
import { useNarrowPanelOverlay } from "./collections/useNarrowPanelOverlay";
import { IconButton, RetryRow, SecondaryButton } from "./ui/controls";
import { isComposingKey } from "./ui/keys";
import { PendingState } from "./ui/PendingState";
import type { TransactionalInvoke } from "./TransactionalCollectionPage";
import { RECORD_PANEL_DEFAULT_WIDTH } from "./workbench/workbenchState";

// A Collection's History, in the panel at the right of its page, beside the
// records it describes. The page decides when it has that place.

export interface CollectionHistoryPanelProps extends HistoryRevisionControls {
  workspaceId: string;
  datasetId: string;
  name: string;
  records?: HistoryRecords;
  /** The rules the Collection runs now. */
  rules?: HistoryRules;
  /** Rises with each open from the menu, a timeline row or an app. Each shows the newest page. */
  opened: number;
  /** The open moves focus into the panel. An app's open leaves focus where it is. */
  focus: boolean;
  onLoad(
    input: { workspaceId: string; datasetId: string; beforeRevision?: number; limit: number },
    signal: AbortSignal,
  ): Promise<DatasetHistoryPage>;
  onClose(): void;
  onUndo?(input: TransactionalInvoke): void;
  pendingUndo?: TransactionalInvoke | null;
  undoBusy?: boolean;
  /** Rises when the Collection changed. The page shown loads again. */
  refreshVersion?: number;
  onError(fallback: string, error: unknown, retry: (() => void) | null): void;
}
interface HistoryRules {
  revisionSha256: string;
  operations: readonly Pick<
    DatasetOperation,
    "name" | "kind" | "profile" | "tableId" | "operationId"
  >[];
}
type Edit = NonNullable<DatasetHistoryPage["entries"][number]["undo"]>;

export interface HistoryRecords {
  snapshotDigest?: string;
  tableId: string;
  fields: readonly TransactionalField[];
  rows: ReadonlyMap<string, TransactionalRow>;
}

function EditDetails({
  undo,
  snapshotDigest,
  rules,
  records,
  disabled,
  onUndo,
}: Pick<CollectionHistoryPanelProps, "records" | "rules"> & {
  undo: Edit;
  snapshotDigest?: string;
  disabled: boolean;
  onUndo(): void;
}) {
  const recordId = JSON.stringify(undo.recordId);
  const row = records?.rows.get(recordId);
  const matches =
    snapshotDigest &&
    snapshotDigest === records?.snapshotDigest &&
    row?.id === undo.recordId &&
    records &&
    rules?.revisionSha256 === undo.revisionSha256 &&
    rules.operations.some(
      (op) =>
        op.kind === "edit" && op.operationId === undo.operationId && op.tableId === records.tableId,
    );
  // A newer version rules out Undo, but can't tell us the title or values this edit saved.
  const newer = matches && row.version > undo.expectedVersion;
  const compare =
    matches &&
    undo.eventDigest &&
    row.version === undo.expectedVersion &&
    undo.fields.every(
      ({ fieldId }) =>
        row.values[fieldId] !== undefined &&
        records.fields.some((field) => field.fieldId === fieldId && supportsInput(field)),
    );
  const title = compare && recordTitle(row, records.fields);
  const values = (
    <table className="w-full table-fixed text-left [overflow-wrap:anywhere]">
      {!compare && (
        <caption className="pb-2 text-left text-muted">
          Record ID <code className="whitespace-pre-wrap">{recordId}</code>
        </caption>
      )}
      {title && (
        <caption className="pb-2 text-left text-[13px] font-medium">
          <span className="line-clamp-2" title={title}>
            {title}
          </span>
        </caption>
      )}
      <thead className="text-muted">
        <tr>
          <th scope="col" className="pb-1 font-normal">
            Field
          </th>
          <th scope="col" className="pb-1 font-normal">
            {compare ? "Before" : "Previous values"}
          </th>
          {compare && (
            <th scope="col" className="pb-1 font-normal">
              After
            </th>
          )}
        </tr>
      </thead>
      <tbody>
        {undo.fields.map((field) => (
          <tr key={field.fieldId} className="align-top text-[13px]">
            <th scope="row" className="pr-2 font-normal">
              {field.name}
            </th>
            <td className="whitespace-pre-wrap pr-2">{JSON.stringify(field.value)}</td>
            {compare && (
              <td className="whitespace-pre-wrap font-medium">
                {JSON.stringify(row.values[field.fieldId])}
              </td>
            )}
          </tr>
        ))}
      </tbody>
    </table>
  );
  return (
    <div className="my-3 flex flex-col gap-3 rounded-lg border border-line bg-bg p-3 text-[12px]">
      {values}
      <div className="flex flex-wrap items-center gap-3 border-t border-line pt-3">
        <span className="min-w-32 flex-1 text-muted">
          {newer
            ? "A newer version for this record ID blocks Undo."
            : !undo.eventDigest
              ? "The record changed or its history could not be verified. Undo is unavailable."
              : "A newer edit to this record will block Undo."}
        </span>
        <SecondaryButton
          className="flex items-center gap-1.5"
          disabled={disabled || newer || !undo.eventDigest}
          onClick={onUndo}
        >
          <Undo2 size={14} strokeWidth={1.9} aria-hidden />
          Undo edit
        </SecondaryButton>
      </div>
    </div>
  );
}

const GENERATED_OPERATION = /^(?:records\.(?:create|edit|delete)|owner_[0-9a-f]{32})$/;

/** `rules` are the ones the entry was saved under. Custom rules can reuse a generated name. */
function changeName(entry: DatasetHistoryPage["entries"][number], rules?: HistoryRules | null) {
  if (rules?.revisionSha256 !== entry.approvedRevisionHash) return entry.operation;
  const op = rules.operations.find((item) => item.name === entry.operation);
  if (!op || op.profile === "bulk") return entry.operation;
  // Adding a field creates owner operations without widening the shared ones.
  if (op.name !== `records.${op.kind}` && op.name !== `owner_${op.operationId.replaceAll("-", "")}`)
    return entry.operation;
  if (op.kind === "create") return "Added a record";
  if (op.kind === "delete") return "Deleted a record";
  if (op.kind === "edit")
    return entry.undo?.fields.length === 1
      ? `Edited ${entry.undo.fields[0]!.name}`
      : "Edited a record";
  return entry.operation;
}

export function CollectionHistoryPanel(props: CollectionHistoryPanelProps) {
  return <History key={`${props.workspaceId}:${props.datasetId}`} {...props} />;
}
function History(props: CollectionHistoryPanelProps) {
  const [page, setPage] = useState<DatasetHistoryPage | null>(null),
    [busy, setBusy] = useState(false),
    [failed, setFailed] = useState<{ before?: number } | null>(null),
    // Rules older entries were saved under, by hash, or null once a read failed. Saved rules never change.
    [savedRules, setSavedRules] = useState<ReadonlyMap<string, HistoryRules | null>>(new Map());
  const { alive, active: request } = useCollectionRequest();
  // The page asked for last, so a change while it loads reloads that page.
  const wanted = useRef<number | undefined>(undefined),
    reads = useRef({ stop: new AbortController(), hashes: new Set<string>() }),
    panel = useRef<HTMLElement | null>(null),
    openedShown = useRef<number | null>(null);
  const over = useNarrowPanelOverlay(panel, RECORD_PANEL_DEFAULT_WIDTH);
  useLayoutEffect(() => {
    const { stop } = (reads.current = { stop: new AbortController(), hashes: new Set() });
    return () => stop.abort();
  }, []);
  const rulesFor = (hash: string) =>
    props.rules?.revisionSha256 === hash ? props.rules : savedRules.get(hash);
  // A title waits for its rules, so an operation's own name does not flash first.
  function title(entry: DatasetHistoryPage["entries"][number]) {
    const rules = rulesFor(entry.approvedRevisionHash);
    if (rules === undefined && props.onLoadRevision && GENERATED_OPERATION.test(entry.operation))
      return "\u00a0";
    return changeName(entry, rules);
  }
  // The page shows before these reads finish. An entry whose rules can't be read keeps its operation's
  // own name, and the next page load asks again.
  useEffect(() => {
    const read = props.onLoadRevision,
      { stop, hashes } = reads.current;
    if (!read) return;
    for (const entry of page?.entries ?? []) {
      const hash = entry.approvedRevisionHash;
      if (!GENERATED_OPERATION.test(entry.operation) || rulesFor(hash) || hashes.has(hash))
        continue;
      hashes.add(hash);
      void read(hash, stop.signal)
        .then(
          ({ revision }) =>
            revision.revisionSha256 === hash
              ? { revisionSha256: hash, operations: revision.definition.operations }
              : null,
          () => null,
        )
        .then((rules) => {
          hashes.delete(hash);
          if (!stop.signal.aborted) setSavedRules((current) => new Map(current).set(hash, rules));
        });
    }
  }, [page, props.rules?.revisionSha256]);
  async function load(beforeRevision?: number) {
    if (!alive.current) return;
    wanted.current = beforeRevision;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    try {
      const result = await props.onLoad(
        { workspaceId: props.workspaceId, datasetId: props.datasetId, beforeRevision, limit: 50 },
        controller.signal,
      );
      if (!controller.signal.aborted) {
        setPage(result);
        setFailed(null);
      }
    } catch {
      if (!controller.signal.aborted) setFailed({ before: beforeRevision });
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  // An open shows the newest page. A change to the Collection keeps the page asked for.
  useEffect(() => {
    const fresh = openedShown.current !== props.opened;
    openedShown.current = props.opened;
    void load(fresh ? undefined : wanted.current);
  }, [props.opened, props.refreshVersion]);
  useLayoutEffect(() => {
    if (props.focus) panel.current?.focus({ preventScroll: true });
  }, [props.opened]);
  // A control that turns off or goes away while it works, as Refresh does,
  // would drop focus to the page, where Escape no longer reaches the panel.
  const focusInside = panel.current?.contains(document.activeElement) ?? false;
  useLayoutEffect(() => {
    const active = document.activeElement;
    if (focusInside && (active === document.body || active?.matches(":disabled")))
      panel.current?.focus({ preventScroll: true });
  });
  // Focus in the panel goes back to the page's table as the panel closes, or
  // to the page's menu where the view has no table to focus, as on a board or
  // an empty table.
  function close() {
    if (panel.current?.contains(document.activeElement)) {
      const page = panel.current.closest("section");
      (
        page?.querySelector<HTMLElement>('[role="grid"][tabindex]') ??
        page?.querySelector<HTMLElement>('button[aria-label="Manage Collection"]')
      )?.focus({ preventScroll: true });
    }
    props.onClose();
  }
  useEffect(
    () =>
      window.dohcDesktop?.onHistoryNamesChanged?.((event) => {
        if (event.workspaceId === props.workspaceId) void load(wanted.current);
      }),
    [props.workspaceId],
  );
  return (
    <aside
      ref={panel}
      aria-label={`History of ${props.name}`}
      data-testid="collection-history-panel"
      tabIndex={-1}
      data-focus-surface="panel"
      style={{ width: RECORD_PANEL_DEFAULT_WIDTH }}
      // Beside the view where both fit. Over it, from the right, where they do not.
      className={`flex max-w-full shrink-0 flex-col border-l border-line bg-panel text-ink ${over ? "dohc-popover absolute inset-y-0 right-0 z-20" : "relative"}`}
      onKeyDown={(event) => {
        // One Escape closes the panel, and goes no further.
        if (event.key !== "Escape" || event.defaultPrevented || isComposingKey(event)) return;
        event.preventDefault();
        event.stopPropagation();
        close();
      }}
    >
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-line px-2">
        <h2 className="m-0 flex min-w-0 flex-1 items-center gap-2 px-1 text-sm font-semibold">
          <HistoryIcon size={14} strokeWidth={1.9} aria-hidden className="shrink-0" />
          <span className="truncate" title={`History of ${props.name}`}>
            History of {props.name}
          </span>
        </h2>
        <IconButton aria-label="Close history" title="Close history" onClick={close}>
          <X size={14} aria-hidden />
        </IconButton>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
        <div className="flex items-center justify-between text-[12px] text-muted">
          <span>Saved changes</span>
          <span>Newest first</span>
        </div>
        <p className="m-0 text-[12px] text-muted">Reads and refused requests do not appear here.</p>
        {props.pendingUndo && (
          <div className="flex items-center gap-2 text-[12px] text-muted">
            <span>{props.undoBusy ? "Reversing edit…" : "Undo not confirmed"}</span>
            {!props.undoBusy && (
              <SecondaryButton onClick={() => props.onUndo?.(props.pendingUndo!)}>
                Try again
              </SecondaryButton>
            )}
          </div>
        )}
        {/* Lines stand in only for a page not yet shown; a refresh keeps its page and says so. */}
        {busy &&
          (page ? (
            <p role="status" className="m-0 text-[12px] text-muted">
              Loading history…
            </p>
          ) : (
            <PendingState label="Loading history…" />
          ))}
        {failed && !busy && (
          <RetryRow testId="collection-history-failed" onRetry={() => void load(failed.before)}>
            dohc could not load Collection history.
          </RetryRow>
        )}
        {page && !page.entries.length && (
          <p className="m-0 text-[13px] text-muted">
            No saved actions on this page. Refresh to check for changes.
          </p>
        )}
        <div>
          {page?.entries.map((entry) => (
            <details key={entry.revision} className="group/entry border-b border-line py-3">
              <summary className="grid cursor-pointer list-none grid-cols-[auto_minmax(0,1fr)] items-start gap-x-2 gap-y-1 rounded-md text-[13px] [&::-webkit-details-marker]:hidden">
                <ChevronRight
                  size={14}
                  strokeWidth={1.9}
                  aria-hidden
                  className="mt-0.5 text-muted group-open/entry:rotate-90"
                />
                <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
                  <span className="font-medium [overflow-wrap:anywhere]">{title(entry)}</span>
                  {entry.recordedAtMs !== null && (
                    <time
                      className="ml-auto text-[12px] tabular-nums text-muted"
                      title={new Date(entry.recordedAtMs).toLocaleString()}
                      dateTime={new Date(entry.recordedAtMs).toISOString()}
                    >
                      {formatDayClock(entry.recordedAtMs)}
                    </time>
                  )}
                </span>
                <span className="col-start-2 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                  {entry.by && <Author by={entry.by} />}
                  {entry.automation && (
                    <span
                      className="flex min-w-0 items-center gap-1 text-[12px] text-muted"
                      title="Automation"
                    >
                      <Zap size={12} strokeWidth={1.9} aria-hidden />
                      <span className="truncate">
                        {entry.automation.name ??
                          entry.automation.automationId.slice(
                            entry.automation.automationId.lastIndexOf("#") + 1,
                          )}
                      </span>
                    </span>
                  )}
                  {entry.attachmentCount > 0 && (
                    <span
                      className="flex items-center gap-1 tabular-nums text-[12px] text-muted"
                      title="Attached files"
                    >
                      <Paperclip size={12} strokeWidth={1.9} aria-hidden />
                      {entry.attachmentCount}
                    </span>
                  )}
                  <span className="ml-auto text-[12px] tabular-nums text-subtle" title="Revision">
                    #{entry.revision}
                  </span>
                </span>
              </summary>
              {entry.schema && (
                <CollectionHistoryRevisionDetails
                  beforeHash={entry.schema.previousRevisionHash}
                  afterHash={entry.schema.revisionHash}
                  onEditFields={props.onEditFields}
                  onLoadRevision={props.onLoadRevision}
                  onRestoreRevision={props.onRestoreRevision}
                  onReviewSource={props.onReviewSource}
                  onOpenSource={props.onOpenSource}
                  onError={props.onError}
                />
              )}
              {entry.undo && props.onUndo && (
                <EditDetails
                  undo={entry.undo}
                  snapshotDigest={page.snapshotDigest}
                  rules={props.rules}
                  records={props.records}
                  disabled={busy || props.undoBusy || props.pendingUndo != null}
                  onUndo={() => {
                    const reverse = entry.undo!;
                    if (!reverse.eventDigest) return;
                    props.onUndo?.({
                      workspaceId: props.workspaceId,
                      datasetId: props.datasetId,
                      revision: reverse.revision,
                      revisionSha256: reverse.revisionSha256,
                      operationId: reverse.operationId,
                      historyUndo: { revision: entry.revision, digest: reverse.eventDigest },
                      idempotencyKey: crypto.randomUUID(),
                      input: {
                        id: reverse.recordId,
                        expectedVersion: reverse.expectedVersion,
                        values: Object.fromEntries(
                          reverse.fields.map((field) => [field.fieldId, field.value]),
                        ),
                      },
                    });
                  }}
                />
              )}
              <details className="mt-3">
                <summary className="cursor-pointer text-[12px] text-muted">
                  Technical details
                </summary>
                <dl className="mb-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-[12px]">
                  {changeName(entry, rulesFor(entry.approvedRevisionHash)) !== entry.operation && (
                    <>
                      <dt className="text-muted">Operation</dt>
                      <dd className="m-0 break-all font-mono">{entry.operation}</dd>
                    </>
                  )}
                  {entry.undo && (
                    <>
                      <dt className="text-muted">Record ID</dt>
                      <dd className="m-0 break-all font-mono">
                        {JSON.stringify(entry.undo.recordId)}
                      </dd>
                    </>
                  )}
                  <dt className="text-muted">Approved rules</dt>
                  <dd className="m-0 break-all font-mono">{entry.approvedRevisionHash}</dd>
                  <dt className="text-muted">Change size</dt>
                  <dd className="m-0">{entry.changesetBytes.toLocaleString()} bytes</dd>
                  <dt className="text-muted">Attached files</dt>
                  <dd className="m-0">{entry.attachmentCount}</dd>
                </dl>
              </details>
            </details>
          ))}
        </div>
      </div>
      <div className="flex shrink-0 justify-end gap-2 border-t border-line p-3">
        <SecondaryButton disabled={busy} onClick={() => void load()}>
          Refresh
        </SecondaryButton>
        <SecondaryButton
          disabled={busy || !page?.nextBeforeRevision}
          onClick={() => {
            if (page?.nextBeforeRevision) void load(page.nextBeforeRevision);
          }}
        >
          Older actions
        </SecondaryButton>
      </div>
    </aside>
  );
}

function Author({ by }: { by: NonNullable<DatasetHistoryPage["entries"][number]["by"]> }) {
  return (
    <span className="flex min-w-0 items-center gap-1 text-[12px] text-muted">
      <span className={by.kind === "agent" ? "truncate text-agent" : "truncate"}>{by.name}</span>
      {by.person && <span className="truncate">for {by.person}</span>}
      {by.app && (
        <span className="flex min-w-0 items-center gap-1" title="App">
          <AppWindow size={12} strokeWidth={1.9} aria-hidden className="shrink-0" />
          <span className="sr-only">through app </span>
          <span className="truncate">{by.app}</span>
        </span>
      )}
    </span>
  );
}
