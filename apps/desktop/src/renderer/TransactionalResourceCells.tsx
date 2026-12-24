import { useAbandonedPick } from "@dohc/collection-views/table";
import { HOVER_INTENT_MS } from "./reducedMotion";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link2, Paperclip, Pencil } from "lucide-react";
import type { AppBackendJson } from "@dohc/security-contract/app-backend";
import { isTransientPeekReadError } from "../ipc/errorWords";
import {
  CollectionAttachmentCell,
  CollectionAttachmentInput,
  CollectionRelationInput,
} from "./CollectionResourceInputs";
import { IconButton, PrimaryButton, SecondaryButton } from "./ui/controls";
import { isComposingKey } from "./ui/keys";
import { PeekCard } from "./ui/PeekCard";
import {
  display,
  type TransactionalField,
  type TransactionalRow,
} from "./transactionalCollectionModel";
import type {
  CollectionResourceError,
  CollectionResourceScope,
  CollectionResources,
} from "./transactionalCollectionResources";
import {
  PeekLoading,
  PeekReadError,
  PeekRecordContent,
  PeekUnavailable,
  summarizeTransactionalRecord,
  type PeekFieldRow,
} from "./workbench/peekSummary";
import { useReopenKey } from "./documentVersionKey";

export interface TransactionalRelationPeekTarget {
  workspaceId: string;
  tableName: string;
  readOperationId: string;
  isPrimaryKey?: boolean;
  visibleFields: readonly TransactionalField[];
  findLoaded?: (value: string | number) => TransactionalRow | undefined;
  loadRow: (value: string | number, signal: AbortSignal) => Promise<TransactionalRow | null>;
  onOpen?: (value: string | number) => void;
}

const RELATION_CHIP_CLASS =
  "inline-flex h-5 max-w-full min-w-0 shrink-0 items-center gap-1 rounded border border-line bg-panel-2 px-1.5 text-[12px] text-ink";

function relationValues(
  value: AppBackendJson | undefined,
  isPrimaryKey = false,
): Array<string | number> {
  if (value === undefined || value === null) return [];
  return (Array.isArray(value) ? value : [value]).filter(
    (entry): entry is string | number =>
      (typeof entry === "string" && entry !== "") ||
      (typeof entry === "number" &&
        Number.isFinite(entry) &&
        (!isPrimaryKey || Number.isSafeInteger(entry))),
  );
}

type TransactionalPeekState =
  | { status: "loading" | "unavailable" | "error" }
  | { status: "record"; name: string; fields: PeekFieldRow[] };

function TransactionalRelationPeekBody({
  target,
  value,
}: {
  target: TransactionalRelationPeekTarget;
  value: string | number;
}) {
  const loaded = target.findLoaded?.(value);
  const reopenKey = useReopenKey(target.workspaceId);
  const [retryTick, setRetryTick] = useState(0);
  const [state, setState] = useState<TransactionalPeekState>({ status: "loading" });
  const [retrying, setRetrying] = useState(false);
  const targetRef = useRef(target);
  targetRef.current = target;
  const encoded = JSON.stringify(value);
  const scopeKey = JSON.stringify([target.workspaceId, target.readOperationId, encoded, reopenKey]);
  const lastScopeRef = useRef(scopeKey);

  useEffect(() => {
    if (loaded) return;
    const scopeChanged = lastScopeRef.current !== scopeKey;
    lastScopeRef.current = scopeKey;
    const abort = new AbortController();
    setRetrying(true);
    setState((current) =>
      !scopeChanged && current.status === "error" ? current : { status: "loading" },
    );
    void targetRef.current
      .loadRow(value, abort.signal)
      .then((row) => {
        if (abort.signal.aborted) return;
        setState(
          row
            ? {
                status: "record",
                ...summarizeTransactionalRecord(targetRef.current.visibleFields, row),
              }
            : { status: "unavailable" },
        );
      })
      .catch((error: unknown) => {
        if (!abort.signal.aborted)
          setState({ status: isTransientPeekReadError(error) ? "error" : "unavailable" });
      })
      .finally(() => {
        if (!abort.signal.aborted) setRetrying(false);
      });
    return () => abort.abort();
  }, [loaded, scopeKey, retryTick, value]);

  if (loaded) {
    return (
      <PeekRecordContent
        {...summarizeTransactionalRecord(target.visibleFields, loaded)}
        collectionName={target.tableName}
      />
    );
  }
  if (state.status === "loading") return <PeekLoading />;
  if (state.status === "error")
    return <PeekReadError retrying={retrying} onRetry={() => setRetryTick((n) => n + 1)} />;
  if (state.status !== "record")
    return <PeekUnavailable message="This record is not available in this workspace." />;
  return (
    <PeekRecordContent name={state.name} collectionName={target.tableName} fields={state.fields} />
  );
}

// A Data Collection's file and relation cells. The shared table knows neither
// kind of value, so the page draws them and their editor here, with the
// inputs that upload a file or search the related table.

function relationDisplay(
  value: AppBackendJson | undefined,
  labels: ReadonlyMap<string, string> | undefined,
): string {
  if (!labels || value === undefined || value === null) return display(value);
  if (Array.isArray(value))
    return value.map((entry) => labels.get(JSON.stringify(entry)) ?? display(entry)).join(", ");
  return labels.get(JSON.stringify(value)) ?? display(value);
}

/** A file or relation cell: its value, a download where the file can be read, and a way in where it can change. */
export function ResourceCell(props: {
  scope: CollectionResourceScope;
  field: TransactionalField;
  value: AppBackendJson | undefined;
  relationLabels?: ReadonlyMap<string, string>;
  relationPeek?: TransactionalRelationPeekTarget;
  /** The value is a change the host has not confirmed, so a file has nothing to download yet. */
  unconfirmed: boolean;
  editable: boolean;
  offline: boolean;
  /** The control that edits the value is a Tab stop and its row's open target, as in a record's panel. In the table the grid is the stop. */
  tabStop?: boolean;
  /** Reads the file's bytes through the table's read action. Absent, the file can't be downloaded here. */
  download?: NonNullable<CollectionResources["readFile"]>;
  onError: CollectionResourceError;
}) {
  const { field, value, editable } = props;
  const stop = props.tabStop ? undefined : -1,
    target = props.tabStop ? " dohc-row-open-target" : "";
  if (field.type !== "attachment") {
    const entries =
      props.relationPeek && !props.unconfirmed
        ? relationValues(value, props.relationPeek.isPrimaryKey)
        : [];
    if (props.relationPeek && entries.length > 0) {
      const peek = props.relationPeek;
      const open = peek.onOpen;
      return (
        <span className="group/relation flex w-full min-w-0 items-center gap-1 text-[13px]">
          <span
            className={`flex min-w-0 items-center gap-1 ${props.tabStop ? "flex-wrap py-1" : "overflow-hidden"}`}
          >
            {entries.map((entry, index) => {
              const encoded = JSON.stringify(entry);
              const label = props.relationLabels?.get(encoded) ?? display(entry);
              return (
                <span
                  key={`${encoded}:${index}`}
                  data-row-above={props.tabStop ? "" : undefined}
                  className="inline-flex max-w-full min-w-0 shrink-0"
                >
                  <PeekCard
                    hoverDelayMs={HOVER_INTENT_MS}
                    cardTestId="relation-peek-card"
                    content={() => <TransactionalRelationPeekBody target={peek} value={entry} />}
                  >
                    {({ descriptionId }) => (
                      <span
                        role={open ? "link" : undefined}
                        tabIndex={props.tabStop ? 0 : -1}
                        aria-label={open ? `Open ${label}` : undefined}
                        aria-describedby={descriptionId}
                        onKeyDown={
                          open && props.tabStop
                            ? (event) => {
                                if (event.key !== "Enter") return;
                                event.preventDefault();
                                event.stopPropagation();
                                open(entry);
                              }
                            : undefined
                        }
                        onClick={
                          open
                            ? (event) => {
                                event.stopPropagation();
                                open(entry);
                              }
                            : undefined
                        }
                        className={
                          open
                            ? `${RELATION_CHIP_CLASS} cursor-pointer transition-colors duration-75 hover:bg-hover`
                            : RELATION_CHIP_CLASS
                        }
                      >
                        <Link2
                          size={12}
                          strokeWidth={1.9}
                          aria-hidden
                          className="shrink-0 text-subtle"
                        />
                        <span className="truncate">{label}</span>
                      </span>
                    )}
                  </PeekCard>
                </span>
              );
            })}
          </span>
          {editable ? (
            <IconButton
              tabIndex={stop}
              className={`ml-auto shrink-0 opacity-0 transition-opacity duration-75 group-hover/relation:opacity-100 focus-visible:opacity-100${target}`}
              data-edit-cell=""
              aria-label={`Edit ${field.name}`}
              title={`Edit ${field.name}`}
            >
              <Pencil size={12} strokeWidth={1.9} aria-hidden />
            </IconButton>
          ) : null}
        </span>
      );
    }
    const shown = relationDisplay(value, props.relationLabels);
    const text = <span className="truncate">{shown}</span>;
    // A button, so assistive technology hears that the cell opens. In the table the grid is the Tab stop.
    return editable ? (
      <button
        type="button"
        tabIndex={stop}
        data-cell-value=""
        aria-label={shown === "" ? `Edit ${field.name}` : undefined}
        className={`flex min-h-5 w-full min-w-0 items-center text-left text-[13px]${target}`}
      >
        {text}
      </button>
    ) : (
      <span className="flex min-w-0 text-[13px]">{text}</span>
    );
  }
  const fileId = typeof value === "string" && value !== "" ? value : null;
  return (
    <span className="flex w-full min-w-0 items-center gap-1">
      {fileId === null ? null : props.unconfirmed ? (
        <span className="truncate text-[13px] text-muted">File chosen</span>
      ) : props.offline ? (
        <span className="truncate text-[13px] text-muted">File available when online</span>
      ) : // The press downloads the file. It neither selects nor edits the cell.
      props.download ? (
        <span className="flex min-w-0" onClick={(event) => event.stopPropagation()}>
          <CollectionAttachmentCell
            key={fileId}
            compact
            scope={props.scope}
            fieldName={field.name}
            fileId={fileId}
            disabled={false}
            read={props.download}
            onError={props.onError}
          />
        </span>
      ) : (
        <span className="truncate text-[13px]">Attached file</span>
      )}
      {editable ? (
        <IconButton
          tabIndex={stop}
          className={`ml-auto shrink-0${target}`}
          data-edit-cell=""
          aria-label={fileId === null ? `Add ${field.name}` : `Change ${field.name}`}
          title={fileId === null ? "Add file" : "Change file"}
        >
          <Paperclip size={14} strokeWidth={1.9} aria-hidden />
        </IconButton>
      ) : null}
    </span>
  );
}

/**
 * The editor of a file or relation cell, in the table's overlay. An upload
 * and a search both take time and can fail, so the value saves on Save, not
 * on a press away. Escape and Cancel leave the record as it was.
 */
export function ResourceCellEditor(props: {
  scope: CollectionResourceScope;
  field: TransactionalField;
  initial: AppBackendJson;
  /** The stored value the person has last seen in the cell. `onSave` gets it as it was when the editor opened. */
  seen: AppBackendJson;
  relationLabels?: ReadonlyMap<string, string>;
  upload?: CollectionResources["uploadFile"];
  resolve?: CollectionResources["resolveRelation"];
  onError: CollectionResourceError;
  /** dohc did not save the value it opens on, so Save sends it as it stands. */
  refused?: boolean;
  onSave(value: AppBackendJson, openedOn: AppBackendJson): void;
  onClose(): void;
  /** The editor went with its page, holding a value neither saved nor cancelled. */
  onAbandon(value: AppBackendJson, openedOn: AppBackendJson): void;
  /** A file started or stopped uploading, for a host that holds what would go without it. */
  onBusy?(busy: boolean): void;
}) {
  const { field } = props;
  // Compared with what it opened on, so a value an app wrote meanwhile leaves it untouched and Save writes nothing.
  const [opened] = useState(props.initial);
  const [openedOn] = useState(props.seen);
  const [value, setValue] = useState(opened);
  const [uploading, setUploading] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    root.current?.querySelector<HTMLElement>("input, button")?.focus();
  }, []);
  const changed = JSON.stringify(value) !== JSON.stringify(opened);
  const close = useAbandonedPick(
    changed ? () => props.onAbandon(value, openedOn) : null,
    props.onClose,
  );
  const input = {
    scope: props.scope,
    field,
    value,
    disabled: false,
    onChange: setValue,
    onError: props.onError,
  };
  return (
    <div
      ref={root}
      className="flex flex-col gap-2 p-2"
      onKeyDown={(event) => {
        if (event.defaultPrevented || isComposingKey(event) || event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        close();
      }}
    >
      {field.type === "attachment" && props.upload ? (
        <CollectionAttachmentInput
          {...input}
          upload={props.upload}
          onBusy={(busy) => {
            setUploading(busy);
            props.onBusy?.(busy);
          }}
        />
      ) : props.resolve ? (
        <CollectionRelationInput
          {...input}
          resolve={props.resolve}
          initialLabels={props.relationLabels}
        />
      ) : null}
      <div className="flex justify-end gap-2">
        <SecondaryButton size="compact" onClick={() => close()}>
          Cancel
        </SecondaryButton>
        {/* The table keeps this editor open, and comes back to Save, while it holds a value it has not saved. */}
        <PrimaryButton
          size="compact"
          data-unsaved={changed || undefined}
          disabled={uploading}
          onClick={() => {
            if (changed || props.refused) props.onSave(value, openedOn);
            close();
          }}
        >
          Save
        </PrimaryButton>
      </div>
    </div>
  );
}
