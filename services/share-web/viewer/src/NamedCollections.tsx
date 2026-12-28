import { collectionWords } from "@dohc/interface-words/collections";
import {
  readDeleteAnswer,
  supportsDeleteHistory,
} from "@dohc/workspace-contracts/collection-delete";
import { sharingWords } from "@dohc/interface-words/sharing";
import { parseTypedNumber, typedNumberText } from "@dohc/workspace-contracts/typed-number";
import {
  useLayoutEffect,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { flushSync } from "react-dom";
import { fetchShareWeb } from "./apiVersion";
import { ConfirmDialog } from "./ConfirmDialog";
import { call, savedCreate, type CollectionTarget, type OnRefused } from "./collectionCall";
import { CopyWork } from "./CopyWork";
import {
  compatible,
  keepsCreate,
  validDescription,
  canEdit,
  sameRules,
  difference,
  EDITORS,
  type Observation,
} from "./collectionContext";
import { Icon } from "./icons";
import {
  ACCOUNT_UNCHECKED,
  KeptChange,
  STOP_CHECKING,
  useKeptLists,
  useListChanges,
} from "./KeptListChanges";
import {
  ListChanges,
  sameRecord,
  type CreateRequest,
  type ListAnswer,
  type ListChange,
  type Settled,
} from "./listChanges";
import "./namedCollections.css";

export type Collection = { datasetId: string; name: string };
/** One table of a Collection and the search, filters and sort a widget saved with it. */
export type CollectionWidget = {
  tableId: string;
  view?: {
    kind: "table" | "board" | "calendar";
    search?: string;
    filters?: readonly { fieldId: string; value: unknown }[];
    sort?: { fieldId: string; direction: "asc" | "desc" } | null;
  };
};
type RelationMeta = { many: boolean };
type RelationOption = { value: string | number; label: string };
type Field = {
  fieldId: string;
  name: string;
  type: string;
  options?: string[];
  relation?: RelationMeta;
  editable: boolean;
  reversible: boolean;
};
type CreateField = {
  fieldId: string;
  name: string;
  type: string;
  required?: boolean;
  default?: unknown;
  options?: string[];
  relation?: RelationMeta;
};
type DescribedTable = {
  canRead?: boolean;
  tableId: string;
  name: string;
  primaryFieldId?: string | null;
  fields: Field[];
  createFields?: CreateField[];
  canCreate?: boolean;
  canDelete?: boolean;
};
type Described = {
  revision: number;
  revisionSha256: string;
  /** Another one after the list is restored. A server from before histories names none. */
  history?: string;
  tables: DescribedTable[];
};
type Row = { id: string | number; version: number; values: Record<string, unknown> };
type Context = { rules: Described; tableId: string; session: object | undefined };
function sameCreateContext(
  active: Context | null,
  rules: Described,
  tableId: string,
  session: object | undefined,
) {
  return (
    active !== null &&
    active.session === session &&
    active.tableId === tableId &&
    active.rules.history === rules.history &&
    keepsCreate(active.rules, tableId, { description: rules })
  );
}
type Saved = {
  context: Context;
  rowId: string | number;
  field: Field;
  version: number;
  undo?: { value: unknown };
};
type DraftValue = string | boolean | string[] | Array<string | number>;
type DraftCopy = { text: string; reason: "denied" | "rules" };
type Editing = {
  id: object;
  /** A fast restore can reopen the editor without ever rendering the temporary copy. */
  restored?: boolean;
  /** Keep labels from the moment of selection, even if a later page omits them. */
  draftText?: string;
  relationLabels?: Readonly<Record<string, string>>;
  context: Context;
  field: Field;
  undo?: boolean;
  copy?: DraftCopy;
  /** The row as last read, so the editor stays when a reload no longer lists it. */
  row: Row;
  rowId: string | number;
  fieldId: string;
  version: number;
  draft: DraftValue;
  saving?: boolean;
  notice?: keyof typeof NOTICES | string;
  attempt?: { value: unknown };
  /** The history of the list that `version` belongs to. */
  history: string | undefined;
  /** The unsent change this editor opened, which stays kept until another replaces it. */
  from?: ListChange;
  /** The row must be read before this is sent, as `from` may have saved, until `fresh`. */
  checkFirst?: boolean;
  fresh?: boolean;
  /** What the row held when it was read again. */
  now?: string;
};
type DeleteAttempt = {
  history: string;
  datasetId: string;
  tableId: string;
  recordId: string | number;
  expectedVersion: number;
  revision: number;
  revisionSha256: string;
  idempotencyKey: string;
};
type Deleting = {
  context: Context;
  rowId: string | number;
  version: number;
  saving?: boolean;
  uncertain?: boolean;
  dispatched?: boolean;
  notice?: string;
  attempt?: DeleteAttempt;
};
type Creating = {
  receipt?: "asking" | "checking" | "saved";
  original?: {
    account?: string | null;
    tableId: string;
    fields: CreateField[];
    writeOnly: boolean;
  };
  id: object;
  copy?: DraftCopy;
  drafts: Record<string, DraftValue>;
  createLabels?: ListChange["createLabels"];
  createFiles?: ListChange["createFiles"];
  /** The history of the list the form opened under, or last asked about. */
  history: string | undefined;
  /** The unsent record this form opened, which stays kept until another replaces it. */
  from?: ListChange;
  /** `from` moved on, so its record may be in the list already. */
  checkFirst?: boolean;
  /** The form already said the list was restored, so the next press adds the record. */
  told?: boolean;
  saving?: boolean;
  uncertain?: boolean;
  notice?: string;
  attempt?: CreateRequest;
};

/** Invalidation has to take effect before React renders or another answer can arrive. */
function useCurrent<T>(initial: T) {
  const [value, render] = useState(initial);
  const current = useRef(initial);
  const set = (next: T | ((before: T) => T)) => {
    current.current =
      typeof next === "function" ? (next as (before: T) => T)(current.current) : next;
    render(current.current);
  };
  return [value, set, current] as const;
}

function changed(edit: Editing) {
  return !draftsEqual(
    edit.from
      ? (edit.from.drafts as DraftValue)
      : toDraft(edit.field, edit.row.values[edit.fieldId]),
    edit.draft,
  );
}

const NOTICES: Record<string, string> = {
  uncertain: "dohc could not confirm the save. Try again to send the same change.",
  stale: "This row changed since it loaded.",
  gone: "This row is gone. Copy your value to keep it.",
  restored: collectionWords.saveRestoredBody,
  unchecked: collectionWords.saveUncheckedBody,
  check: collectionWords.mayHaveSaved,
};
/** What only reading the row again settles. */
const LOAD_ROW = new Set(["stale", "restored", "unchecked", "check"]);
const MOVED =
  "This record was sent or discarded elsewhere on this page, so nothing was sent from here.";
const BUSY = "This row has another change that isn't confirmed. Settle that one first.";
const named = (history: string | undefined) => (history === undefined ? {} : { history });
const REFUSALS: Record<string, string> = { stale_record: "stale", not_found: "gone" };

export function targetKey(target: CollectionTarget): string {
  return "grantId" in target ? `g:${target.grantId}` : `w:${target.workspaceId}`;
}

/** The statuses `namedRequest` reads as a refusal. */
const refused = (response: Response) => [401, 403, 404].includes(response.status);

async function uploadAttachment(
  target: CollectionTarget,
  meta: {
    datasetId: string;
    tableId: string;
    fieldId: string;
    revision: number;
    revisionSha256: string;
    idempotencyKey: string;
  },
  file: File,
  signal: AbortSignal,
  onRefused: OnRefused,
): Promise<
  { fileId: string } | { rulesChanged: true } | { refused: { code: string; message: string } }
> {
  const response = await fetchShareWeb("/api/named/collection-attachment/upload", {
    method: "POST",
    credentials: "same-origin",
    signal,
    headers: {
      "x-dohc-collection-target": JSON.stringify(target),
      "x-dohc-app-meta": encodeURIComponent(
        JSON.stringify({
          ...meta,
          name: file.name || "attachment",
          contentType: file.type || "application/octet-stream",
          byteLength: file.size,
        }),
      ),
      "content-type": "application/octet-stream",
    },
    body: file,
  });
  const body = (await response.json().catch(() => null)) as {
    ok?: unknown;
    result?: {
      file?: { fileId?: unknown; name?: unknown };
      rulesChanged?: unknown;
      refused?: { code?: unknown; message?: unknown };
    };
    code?: unknown;
    message?: unknown;
  } | null;
  if (response.ok && body?.ok === true && body.result) {
    if (body.result.rulesChanged === true) return { rulesChanged: true };
    if (typeof body.result.file?.fileId === "string") return { fileId: body.result.file.fileId };
    if (
      body.result.refused &&
      typeof body.result.refused.code === "string" &&
      typeof body.result.refused.message === "string"
    ) {
      return {
        refused: { code: body.result.refused.code, message: body.result.refused.message },
      };
    }
  }
  if (body && typeof body.code === "string" && typeof body.message === "string") {
    return { refused: { code: body.code, message: body.message } };
  }
  if (refused(response)) onRefused?.();
  throw Error("Upload failed");
}

async function downloadAttachment(
  target: CollectionTarget,
  args: {
    datasetId: string;
    tableId: string;
    recordId: string | number;
    fieldId: string;
    fileId: string;
  },
  filename: string,
  signal: AbortSignal,
  onRefused: OnRefused,
): Promise<void> {
  const response = await fetchShareWeb("/api/named/collection-attachment/read", {
    method: "POST",
    credentials: "same-origin",
    signal,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...target, ...args }),
  });
  if (refused(response)) onRefused?.();
  if (!response.ok) throw Error("Download failed");
  const blob = await response.blob();
  signal.throwIfAborted();
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    // Delay revocation slightly so Safari/Firefox can start reading the blob URL.
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

function shown(
  value: unknown,
  field?: Pick<Field, "fieldId" | "type" | "relation">,
  files?: Readonly<Record<string, string>>,
  relations?: Readonly<Record<string, Readonly<Record<string, string>>>>,
): string {
  if (value === null || value === undefined) return "";
  if (field?.type === "attachment" && typeof value === "string") {
    return files?.[value] ?? value;
  }
  if (field?.type === "relation") {
    const labels = relations?.[field.fieldId];
    if (Array.isArray(value)) {
      return value.map((item) => labels?.[JSON.stringify(item)] ?? String(item)).join(", ");
    }
    return labels?.[JSON.stringify(value)] ?? String(value);
  }
  if (typeof value === "boolean") return value ? "Yes" : "No";
  return Array.isArray(value) ? value.join(", ") : String(value);
}

/** A refreshed row may use a different name. Keep each selected name until deselection. */
function selectedNames(
  field: Pick<Field, "type" | "fieldId">,
  draft: DraftValue,
  relations: Record<string, Record<string, string>>,
  previous?: Editing["relationLabels"],
  picked?: RelationOption,
) {
  if (field.type !== "relation" || !Array.isArray(draft)) return undefined;
  const names: Record<string, string> = {};
  for (const id of draft) {
    const key = JSON.stringify(id);
    const name =
      picked?.value === id ? picked.label : (previous?.[key] ?? relations[field.fieldId]?.[key]);
    if (name !== undefined) names[key] = name;
  }
  return names;
}

function toDraft(field: Pick<Field, "type" | "relation">, value: unknown): DraftValue {
  if (field.type === "checkbox") return value === true;
  if (field.type === "multi-select") {
    return Array.isArray(value)
      ? value.filter((item): item is string => typeof item === "string")
      : [];
  }
  if (field.type === "relation") {
    if (field.relation?.many) {
      return Array.isArray(value)
        ? value.filter(
            (item): item is string | number => typeof item === "string" || typeof item === "number",
          )
        : [];
    }
    return typeof value === "string" || typeof value === "number" ? [value] : [];
  }
  if (field.type === "number" && typeof value === "number") return typedNumberText(value);
  return shown(value);
}

function fromDraft(field: Pick<Field, "type" | "relation">, draft: DraftValue): unknown {
  if (field.type === "checkbox") return draft === true;
  if (field.type === "multi-select") return Array.isArray(draft) ? [...draft] : [];
  if (field.type === "relation") {
    const chosen = Array.isArray(draft) ? draft : [];
    return field.relation?.many ? chosen : (chosen[0] ?? null);
  }
  if (typeof draft !== "string") return null;
  if (draft.trim() === "") return null;
  if (field.type === "number") return parseTypedNumber(draft) ?? Number.NaN;
  return field.type === "url" ? draft.trim() : draft;
}

function draftsEqual(a: DraftValue, b: DraftValue): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function initialCreateDrafts(fields: readonly CreateField[]): Record<string, DraftValue> {
  const drafts: Record<string, DraftValue> = {};
  for (const field of fields) {
    drafts[field.fieldId] = toDraft(field, field.default ?? null);
  }
  return drafts;
}

function RelationPicker(props: {
  target: CollectionTarget;
  datasetId: string;
  tableId: string;
  field: Pick<Field, "fieldId" | "name" | "relation">;
  label: string;
  selected: Array<string | number>;
  disabled?: boolean;
  onChange(next: Array<string | number>, picked?: RelationOption): void;
  onOptionLabels?(labels: Record<string, string>): void;
  onRefused: OnRefused;
}) {
  const { target, datasetId, tableId, field, label, selected, disabled, onChange, onOptionLabels } =
    props;
  const many = field.relation?.many === true;
  const scopeKey = `${targetKey(target)}\0${datasetId}\0${tableId}\0${field.fieldId}`;
  const [options, setOptions] = useState<RelationOption[]>([]);
  const [search, setSearch] = useState("");
  const [searchSupported, setSearchSupported] = useState(true);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [failed, setFailed] = useState(false);
  const [nextCursor, setNextCursor] = useState<unknown>(null);
  const reads = useRef<AbortController | null>(null);

  useEffect(() => {
    setSearch("");
    setSearchSupported(true);
    setOptions([]);
    setNextCursor(null);
  }, [scopeKey]);

  const loadOptions = async (term: string, after?: unknown) => {
    reads.current?.abort();
    const controller = (reads.current = new AbortController());
    if (after) setLoadingMore(true);
    else setLoading(true);
    setFailed(false);
    try {
      const page = await call(
        target,
        "collectionRelationOptions",
        {
          datasetId,
          tableId,
          fieldId: field.fieldId,
          ...(term ? { search: term } : {}),
          ...(after ? { after } : {}),
        },
        controller.signal,
        props.onRefused,
      );
      if (controller.signal.aborted) return;
      if (page.searchUnsupported === true) {
        setSearchSupported(false);
        setNextCursor(null);
        if (term) {
          setSearch("");
          return;
        }
        setOptions([]);
      } else {
        const incoming = (page.options as RelationOption[] | undefined) ?? [];
        const labels: Record<string, string> = {};
        for (const opt of incoming) labels[JSON.stringify(opt.value)] = opt.label;
        if (Object.keys(labels).length > 0) onOptionLabels?.(labels);
        setOptions((current) => {
          if (!after) return incoming;
          const seen = new Set(current.map((opt) => JSON.stringify(opt.value)));
          const merged = [...current];
          for (const opt of incoming) {
            const key = JSON.stringify(opt.value);
            if (!seen.has(key)) {
              seen.add(key);
              merged.push(opt);
            }
          }
          return merged;
        });
        setNextCursor(page.nextCursor ?? null);
      }
      setLoading(false);
      setLoadingMore(false);
    } catch {
      if (!controller.signal.aborted) {
        setFailed(true);
        setLoading(false);
        setLoadingMore(false);
      }
    }
  };

  useEffect(() => {
    if (!search) {
      void loadOptions("");
      return () => reads.current?.abort();
    }
    const timer = setTimeout(() => void loadOptions(search), 150);
    return () => {
      clearTimeout(timer);
      reads.current?.abort();
    };
  }, [scopeKey, search]);

  const encoded = new Set(selected.map((item) => JSON.stringify(item)));
  const toggle = (option: RelationOption) => {
    const key = JSON.stringify(option.value);
    if (encoded.has(key))
      return onChange(many ? selected.filter((item) => JSON.stringify(item) !== key) : []);
    // This option can predate the table's latest read. Its label belongs to the draft.
    onChange(many ? [...selected, option.value] : [option.value], option);
  };

  return (
    <div className="named-relation-picker" aria-label={label}>
      {searchSupported && (
        <input
          type="search"
          aria-label={`Search ${field.name}`}
          placeholder={`Search ${field.name}…`}
          disabled={disabled}
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.preventDefault();
          }}
        />
      )}
      {!many && selected.length > 0 && (
        <button
          type="button"
          className="named-link"
          disabled={disabled}
          onClick={() => onChange([])}
        >
          Clear
        </button>
      )}
      {loading ? (
        <p role="status">Loading options…</p>
      ) : failed ? (
        <p role="alert">
          dohc could not load options.{" "}
          <button type="button" className="named-link" onClick={() => void loadOptions(search)}>
            Try again
          </button>
        </p>
      ) : !options.length ? (
        <p>No matching records</p>
      ) : (
        <div className="named-option-list">
          {options.map((option) => {
            const key = JSON.stringify(option.value);
            return (
              <label key={key} className="named-option-item">
                <input
                  type={many ? "checkbox" : "radio"}
                  name={many ? undefined : `rel-${field.fieldId}`}
                  checked={encoded.has(key)}
                  disabled={disabled}
                  onChange={() => toggle(option)}
                />
                <span>{option.label}</span>
              </label>
            );
          })}
          {nextCursor !== null && (
            <button
              type="button"
              className="named-link"
              disabled={disabled || loadingMore}
              onClick={() => void loadOptions(search, nextCursor)}
            >
              {loadingMore ? "Loading…" : "Load more"}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** The Collections an invitation or workspace reaches, as a group of the page's list. */
export function CollectionList(props: {
  target: CollectionTarget;
  selected: string | null;
  disabled: boolean;
  onOpen(collection: Collection): void;
  onRefused?: OnRefused;
}) {
  const [collections, setCollections] = useState<Collection[] | null>(null),
    [failed, setFailed] = useState(false),
    [attempt, setAttempt] = useState(0);
  const key = targetKey(props.target);
  useEffect(() => {
    const controller = new AbortController();
    setCollections(null);
    setFailed(false);
    void (async () => {
      const all: Collection[] = [];
      for (let cursor: unknown; ;) {
        const page = await call(
          props.target,
          "collections",
          cursor ? { cursor } : {},
          controller.signal,
          props.onRefused,
        );
        if (controller.signal.aborted) return;
        all.push(...(page.collections as Collection[]));
        if (!(cursor = page.nextCursor)) return setCollections(all);
      }
    })().catch(() => !controller.signal.aborted && setFailed(true));
    return () => controller.abort();
  }, [key, attempt]);
  if (failed)
    return (
      <p role="alert">
        dohc could not load Collections.{" "}
        <button className="named-link" onClick={() => setAttempt((n) => n + 1)}>
          Try again
        </button>
      </p>
    );
  if (!collections?.length) return null;
  return (
    <>
      <p className="section-label">Collections</p>
      {collections.map((collection) => (
        <button
          className="handoff-button secondary named-file"
          key={collection.datasetId}
          disabled={props.disabled}
          aria-current={props.selected === collection.datasetId ? "page" : undefined}
          onClick={() => props.onOpen(collection)}
        >
          <Icon name="grid" size={15} />
          <span>{collection.name}</span>
        </button>
      ))}
    </>
  );
}

/** One Collection's records: read 50 at a time, edit fields, and add/delete records where allowed. */
export function CollectionTable(props: {
  target: CollectionTarget;
  grantAccount?: string;
  onGrantSession?: ListChanges["onUser"];
  signedOut?: boolean;
  collection: Collection;
  /** Opens only this table, as the widget saved it. */
  widget?: CollectionWidget;
  /** Whether this has typing, a delete or an upload that leaving would lose. A kept change isn't one. */
  onDirty(dirty: boolean): void;
  onRefused?: OnRefused;
  /** False while this is only a closed preview, whose changes then show beside it. */
  onScreen?: boolean;
}) {
  const { target, collection, widget, onScreen = true } = props;
  const keptLists = useKeptLists();
  // Standalone invitations have no workspace store. Use an isolated account check there.
  const [invitation] = useState(() => (props.grantAccount ? new ListChanges() : null));
  const identity = keptLists?.lists ?? invitation;
  const identityState = useListChanges(identity);
  useLayoutEffect(() => {
    if (!invitation || !props.grantAccount) return;
    if (!props.signedOut)
      invitation.setAccount(props.grantAccount, document.visibilityState === "hidden");
  }, [invitation, props.grantAccount, props.signedOut]);
  useLayoutEffect(() => {
    // The parent owns sign-in recovery. Its suspended table must not start
    // another account check on focus or apply one from before suspension.
    if (!invitation || props.signedOut) return;
    const back = () => invitation.back();
    const hide = () => invitation.hide();
    const change = () => (document.visibilityState === "hidden" ? hide() : back());
    window.addEventListener("focus", back);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", back);
    document.addEventListener("visibilitychange", change);
    return () => {
      window.removeEventListener("focus", back);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", back);
      document.removeEventListener("visibilitychange", change);
      invitation.hide();
    };
  }, [invitation, props.signedOut]);
  useLayoutEffect(() => {
    if (!invitation) return;
    invitation.onUser = props.signedOut ? null : (props.onGrantSession ?? null);
    return () => {
      invitation.onUser = null;
    };
  }, [invitation, props.signedOut, props.onGrantSession]);
  // Only the account's own home keeps a change. Access to a received list can end while one waits.
  const kept = "workspaceId" in target ? keptLists : null,
    lists = kept?.lists ?? null;
  const snapshot = useListChanges(lists),
    hidden = snapshot?.hidden === true;
  const savedView = JSON.stringify([
    widget?.view?.search || undefined,
    widget?.view?.filters?.length ? widget.view.filters : undefined,
    widget?.view?.sort ?? undefined,
  ]);
  const key = targetKey(target);
  const [described, setDescribed] = useState<Described | null>(null),
    [tableId, setTableId] = useState<string | null>(null),
    [rows, setRows, latestRows] = useCurrent<Row[] | null>(null),
    [files, setFiles, latestFiles] = useCurrent<Record<string, string>>({}),
    [relations, setRelations, latestRelations] = useCurrent<Record<string, Record<string, string>>>(
      {},
    ),
    [next, setNext] = useState<unknown>(null),
    [state, setState] = useState<"loading" | "slow" | "failed" | "no-table" | "no-read" | "ready">(
      "loading",
    ),
    // The saved search, filters and sort could not run, so every record shows.
    [unfiltered, setUnfiltered] = useState(false),
    [editing, setEditing, openEdit] = useCurrent<Editing | null>(null),
    [creating, setCreating, openCreate] = useCurrent<Creating | null>(null),
    [addContext, setAddContext, adding] = useCurrent<Context | null>(null),
    [deleting, setDeleting, question] = useCurrent<Deleting | null>(null),
    [deleteNotice, setDeleteNotice] = useState<string | null>(null),
    [tableNotice, setTableNotice] = useState<string | null>(null),
    [uploadingField, setUploadingField] = useState<string | null>(null),
    [uploadError, setUploadError] = useState<Record<string, string>>({}),
    [downloadingCell, setDownloadingCell] = useState<string | null>(null),
    [saved, setSaved, lastSave] = useCurrent<Saved | null>(null);
  const [context, setContext, usable] = useCurrent<Context | null>(null);
  // Delete support can change without invalidating an editor on the same page.
  const [deleteRules, setDeleteRules, allowedDelete] = useCurrent<Described | null>(null);
  const current = (stamp: Context | null): stamp is Context =>
    !!stamp && usable.current === stamp && stamp.session === lists?.session;
  const readingRow = useRef<AbortController | null>(null);
  const observations = useRef(new Map<AbortController, Observation[]>());
  const own = useRef<Observation | null>(null);
  const reads = useRef<AbortController | null>(null),
    writes = useRef<AbortController | null>(null),
    uploads = useRef<AbortController | null>(null),
    downloads = useRef<AbortController | null>(null),
    cells = useRef(new Map<string, HTMLButtonElement>()),
    refocus = useRef<string | null>(null),
    reading = useRef<AbortController | null>(null),
    // The table the read on its way is for, which the page shows only once it answers.
    choosing = useRef<string | null>(null),
    // The changes this list itself submitted, whose answer it brings back to the person.
    submitted = useRef(new Set<string>()),
    mounted = useRef(true);
  const table = described?.tables.find((table) => table.tableId === tableId);
  const supportedCreateFields = (table?.createFields ?? []).filter((field) =>
    EDITORS.has(field.type),
  );
  const hasUnsupportedRequiredCreate = (table?.createFields ?? []).some(
    (field) => field.required && !EDITORS.has(field.type),
  );

  // The unsent changes to this table, each on its record or above the table.
  const changes = (snapshot?.changes ?? []).filter(
    ({ accountId, workspaceId, request }) =>
      accountId === lists?.account &&
      "workspaceId" in target &&
      workspaceId === target.workspaceId &&
      request.datasetId === collection.datasetId &&
      request.tableId === tableId,
  );
  const changeOf = (recordId: string | number) =>
    changes.find((change) => sameRecord(change, { ...change.request, recordId }));

  function copyText(edit: Editing) {
    return (
      edit.copy?.text ??
      edit.draftText ??
      shown(
        edit.draft,
        edit.field,
        latestFiles.current,
        edit.relationLabels ? { [edit.fieldId]: edit.relationLabels } : latestRelations.current,
      )
    );
  }

  // Keep what was typed and selected for Copy. Parsing belongs only to the outgoing request.
  function createText(form: Creating, fields: readonly CreateField[]) {
    const names = { ...latestRelations.current, ...form.createLabels };
    const fileNames = { ...latestFiles.current, ...form.createFiles };
    return fields
      .map((field) => [field.name, shown(form.drafts[field.fieldId], field, fileNames, names)])
      .filter(([, value]) => value)
      .map(([name, value]) => `${name}: ${value}`)
      .join("\n");
  }

  const matchesKept = (form: Creating) =>
    form.from &&
    JSON.stringify(form.from.drafts) === JSON.stringify(form.drafts) &&
    form.from.text === createText(form, supportedCreateFields);

  // Keep Create independent of the read context. A sibling can revoke one without the other.
  function observeCreate(event: Observation) {
    const active = adding.current;
    if (!active || keepsCreate(active.rules, active.tableId, event)) return;
    setAddContext(null);
    const form = openCreate.current;
    if (!form || form.copy !== undefined || form.receipt || (form.original && form.attempt)) return;
    cancelUploads();
    const fields = (
      active.rules.tables.find((t) => t.tableId === active.tableId)?.createFields ?? []
    ).filter((field) => EDITORS.has(field.type));
    const copy = createText(form, fields);
    if (
      form.from
        ? lists?.get(form.from.id)?.request === form.from.request && copy === form.from.text
        : JSON.stringify(form.drafts) === JSON.stringify(initialCreateDrafts(fields))
    )
      return setCreating(null);
    setCreating(
      copy
        ? {
            ...form,
            copy: { text: copy, reason: "deniedRead" in event ? "denied" : "rules" },
            saving: false,
          }
        : null,
    );
  }

  function retireDelete(reason: "rules" | "history" | "row" | "denied") {
    const item = question.current;
    if (!item) return;
    setDeleting(null);
    const notices = [];
    if (item.dispatched || item.uncertain) notices.push(collectionWords.notConfirmed);
    if (reason === "history") notices.push(collectionWords.historyChanged);
    if (reason === "row")
      notices.push(
        "This row changed since it loaded. Review the refreshed row and choose Delete again.",
      );
    if (notices.length) setDeleteNotice(notices.join(" "));
  }

  function invalidate(reason: "rules" | "history" | "denied", keepRow = false) {
    retireDelete(reason);
    setDeleteRules(null);
    setContext(null);
    setSaved(null);
    refocus.current = null;
    setRows(null);
    setNext(null);
    if (!keepRow) readingRow.current?.abort();
    const edit = openEdit.current;
    if (!edit || edit.copy !== undefined) return;
    cancelUploads();
    if (edit.undo || (!changed(edit) && !edit.from && !edit.attempt && !edit.saving))
      return setEditing(null);
    if (reason !== "history") {
      const text = copyText(edit);
      setEditing(
        changed(edit) || !edit.from
          ? { ...edit, copy: { text, reason }, saving: false, attempt: undefined }
          : null,
      );
    } else
      setEditing({
        ...edit,
        saving: false,
        fresh: false,
        now: undefined,
        checkFirst: true,
        attempt: undefined,
        restored: true,
        notice: "restored",
      });
  }

  function observeDeleteSupport(event: Observation) {
    if (!("description" in event) || supportsDeleteHistory(event.description)) return;
    const active = usable.current;
    if (active) retireDelete(difference(active.rules, active.tableId, event) ?? "rules");
    setDeleteRules(null);
  }
  function receive(event: Observation) {
    observeDeleteSupport(event);
    observeCreate(event);
    for (const events of observations.current.values()) events.push(event);
    const active = usable.current;
    if (active && !compatible(active.rules, active.tableId, event)) {
      const denied = "deniedRead" in event || ("rejected" in event && event.unreadableTable);
      invalidate(denied ? "denied" : (difference(active.rules, active.tableId, event) ?? "rules"));
      if ("rejected" in event && event.unreadableTable) {
        setState("no-read");
        return;
      }
      setState("failed");
      if (!("deniedRead" in event) && !reading.current)
        void load(undefined, active.tableId, false, false);
    }
  }
  function publish(event: Observation, source?: AbortController) {
    observeDeleteSupport(event);
    if (lists || "deniedRead" in event) observeCreate(event);
    for (const [controller, events] of observations.current)
      if (controller !== source) events.push(event);
    if (lists && "workspaceId" in target) {
      own.current = event;
      try {
        lists.observe(target.workspaceId, collection.datasetId, event);
      } finally {
        own.current = null;
      }
    }
  }
  function rejected(rules: Described, reason: "rules" | "history", source?: AbortController) {
    publish({ rejected: rules, reason }, source);
    if (
      usable.current?.rules === rules ||
      (usable.current &&
        !compatible(usable.current.rules, usable.current.tableId, { rejected: rules, reason }))
    ) {
      invalidate(reason);
      setState("failed");
    }
  }

  // Even a crossed answer can revoke a sibling's actions for the same stamp.
  // Only the caller knows whether the answer can still update its own view.
  function observeRecords(
    page: Record<string, unknown>,
    rules: Described,
    tableId: string,
    source: AbortController,
  ) {
    if (page.reason === "no-read") {
      publish({ rejected: rules, reason: "rules", unreadableTable: tableId }, source);
      return "no-read";
    }
    if (page.status === "ready") {
      // A sibling can have a third history. Rejecting just this read's
      // description would leave that sibling's actions armed.
      publish({ recordsHistory: page.history }, source);
      if (page.history !== rules.history) {
        rejected(rules, "history", source);
        return "history";
      }
    }
  }

  function readDenied(controller: AbortController) {
    const protecting = identity?.protectsDelete(collection.datasetId);
    publish({ deniedRead: true }, controller);
    invalidate("denied");
    setState("failed");
    if (protecting && identity && identity !== lists) {
      identity.refused();
      if (invitation) return;
    }
    props.onRefused?.();
  }

  /** A quiet read leaves compatible controls alone. Only a complete coherent page grants new ones. */
  const load = async (
    after?: unknown,
    chosen = tableId,
    quiet = false,
    restart = true,
    recovery?: AbortController,
  ): Promise<Context | null> => {
    if (!recovery) readingRow.current?.abort();
    const session = lists?.session;
    let quietCreate =
      quiet && adding.current?.tableId === chosen && adding.current?.session === session
        ? adding.current
        : null;
    // Detaching a file input doesn't stop a request already sending its file.
    const stopCreateUpload = () => {
      if (openCreate.current) cancelUploads();
      quietCreate = null;
    };
    reads.current?.abort();
    choosing.current = chosen;
    const controller = (reads.current = reading.current = new AbortController()),
      slow = setTimeout(() => setState((state) => (state === "loading" ? "slow" : state)), 150);
    const observationsDuringRead: Observation[] = [];
    observations.current.set(controller, observationsDuringRead);
    // Recovery can be superseded by the description itself. The table still needs
    // to finish its own read, even when the old editor can no longer use the row.
    const pending = () => !controller.signal.aborted && session === lists?.session;
    if (!after && !quiet) setState("loading");
    try {
      const rules = (await call(
        target,
        "collection",
        { datasetId: collection.datasetId },
        controller.signal,
        () => pending() && readDenied(controller),
      )) as unknown as Described;
      if (!pending()) return null;
      if (!validDescription(rules, collection.datasetId)) {
        stopCreateUpload();
        throw Error("Unavailable");
      }
      const picked = widget
        ? rules.tables.find((table) => table.tableId === widget.tableId)
        : (rules.tables.find((table) => table.tableId === chosen) ?? rules.tables[0]);
      const crossed = () =>
        observationsDuringRead.some(
          (event) => !picked || !compatible(rules, picked.tableId, event),
        );
      const interrupted = () => {
        if (restart && !recovery) return load(undefined, chosen, false, false);
        setState("failed");
        return null;
      };
      // A crossed answer cannot install a page, but it can still revoke actions
      // elsewhere. Neither description is known to be the newer one.
      publish({ description: rules }, controller);
      const prior = usable.current;
      const matches =
        prior &&
        current(prior) &&
        prior.tableId === picked?.tableId &&
        compatible(prior.rules, prior.tableId, { description: rules });
      if (
        (prior && !matches) ||
        !picked ||
        !sameCreateContext(adding.current, rules, picked.tableId, session)
      )
        stopCreateUpload();
      if (!matches) {
        if (prior)
          invalidate(
            picked?.tableId !== prior.tableId ||
              !sameRules(rules, prior.rules) ||
              rules.history === prior.rules.history
              ? "rules"
              : "history",
            !!recovery,
          );
        if (
          openEdit.current &&
          (picked?.tableId !== openEdit.current.context.tableId ||
            !canEdit(rules, {
              ...openEdit.current.context.rules,
              tableId: openEdit.current.context.tableId,
              fieldId: openEdit.current.fieldId,
            }))
        )
          invalidate("rules");
        if (after) after = undefined;
        // A write-only table has no read context. Preserve its file input
        // while the unchanged description waits for the records response.
        const keepCreate = quietCreate && quietCreate === adding.current;
        setState((state) => (keepCreate && state === "no-read" ? state : "loading"));
      }
      if (crossed()) return interrupted();
      if (!picked) {
        setState(widget ? "no-table" : "failed");
        return null;
      }
      const records = (query: object) =>
        call(
          target,
          "collectionRecords",
          {
            datasetId: collection.datasetId,
            tableId: picked.tableId,
            ...query,
            ...(after ? { after } : {}),
          },
          controller.signal,
          () => pending() && readDenied(controller),
        );
      const [search, filters, sort] = JSON.parse(savedView) as unknown[];
      const query = {
        ...(search ? { search } : {}),
        ...(filters ? { filters } : {}),
        ...(sort ? { sort } : {}),
      };
      // A later page continues the read that gave its cursor, so it asks the same question.
      let queried = Object.keys(query).length > 0 && !(after && unfiltered);
      // A filter on a field that has since gone is refused outright. Any other failure keeps the saved view.
      let page = await records(queried ? query : {}).catch((error: unknown) => {
        if (queried && !after && error instanceof Error && error.cause === 400) return null;
        throw error;
      });
      if (!pending()) return null;
      if (queried && (!page || page.reason === "unsupported-query")) {
        if (crossed()) return interrupted();
        if (after) throw Error("Unavailable");
        queried = false;
        page = await records({});
      }
      if (!pending() || !page) return null;
      const refusal = observeRecords(page, rules, picked.tableId, controller);
      if (refusal === "history") stopCreateUpload();
      if (crossed()) return interrupted();
      if (refusal === "history") throw Error("Unavailable");
      setUnfiltered(!queried && Object.keys(query).length > 0);
      setDescribed(rules);
      setTableId(picked.tableId);
      setAddContext((active) => {
        if (
          !picked.canCreate ||
          observationsDuringRead.some((event) => !keepsCreate(rules, picked.tableId, event))
        )
          return null;
        // An unchanged background read must not detach a picker or upload
        // already open in the next form.
        if (sameCreateContext(active, rules, picked.tableId, session)) return active;
        return { rules, tableId: picked.tableId, session };
      });
      if (refusal === "no-read" || page.status !== "ready") {
        if (openCreate.current?.original && !openCreate.current.original.writeOnly)
          stopCreateUpload();
        invalidate("denied");
        setState("no-read");
        return null;
      }
      const nextContext = matches ? prior : { rules, tableId: picked.tableId, session };
      setContext(nextContext);
      if (
        !after &&
        !observationsDuringRead.some(
          (event) => "description" in event && !supportsDeleteHistory(event.description),
        )
      )
        setDeleteRules(picked.canDelete && supportsDeleteHistory(rules) ? rules : null);
      const edit = openEdit.current;
      if (edit && edit.context !== nextContext && edit.copy === undefined) {
        setEditing({
          ...edit,
          context: nextContext,
          fresh: false,
          attempt: undefined,
          now: undefined,
          restored: true,
          notice: "restored",
          checkFirst: true,
        });
      }
      const incoming = page.rows as Row[];
      const pendingDelete = question.current;
      if (pendingDelete) {
        const row = incoming.find((row) => row.id === pendingDelete.rowId);
        if (
          row
            ? row.version !== pendingDelete.version
            : !after && !pendingDelete.uncertain && !pendingDelete.dispatched
        )
          retireDelete("row");
      }
      setRows((current) => [...(after ? (current ?? []) : []), ...incoming]);
      const incomingFiles = (page.files as Record<string, string> | undefined) ?? {};
      setFiles((current) => (after ? { ...current, ...incomingFiles } : incomingFiles));
      const incomingRelations =
        (page.relations as Record<string, Record<string, string>> | undefined) ?? {};
      setRelations((current) => {
        if (!after) return incomingRelations;
        const merged: Record<string, Record<string, string>> = { ...current };
        for (const [fid, map] of Object.entries(incomingRelations)) {
          merged[fid] = { ...merged[fid], ...map };
        }
        return merged;
      });
      setNext(page.nextCursor ?? null);
      setState("ready");
      return nextContext;
    } catch {
      if (pending()) {
        // A transient failure does not revoke a write-only form. A denial
        // clears its context, and a restore or rules change invalidates it.
        const keepCreate = quietCreate && quietCreate === adding.current;
        setState((state) =>
          quiet && ((usable.current && state === "ready") || (keepCreate && state === "no-read"))
            ? state
            : "failed",
        );
      }
      return null;
    } finally {
      observations.current.delete(controller);
      clearTimeout(slow);
      if (reading.current === controller) reading.current = null;
    }
  };

  // A phone can return a File before the page is visible or its account is known.
  // Only this editor can use the selection, once, after the account check.
  const pendingPick = useRef<(() => void) | null>(null);
  const cancelUploads = () => {
    pendingPick.current = null;
    uploads.current?.abort();
    uploads.current = null;
    setUploadingField(null);
    setUploadError({});
  };

  const clearTable = () => {
    cancelUploads();
    setEditing(null);
    setCreating(null);
    setDeleting(null);
    setDeleteNotice(null);
    setTableNotice(null);
    setSaved(null);
  };

  useLayoutEffect(() => {
    writes.current?.abort();
    downloads.current?.abort();
    downloads.current = null;
    clearTable();
    setDownloadingCell(null);
    setAddContext(null);
    setDeleteRules(null);
    setContext(null);
    setRows(null);
    setNext(null);
    setDescribed(null);
    setTableId(null);
    setFiles({});
    setRelations({});
    void load(undefined, null);
    return () => {
      usable.current = null;
      readingRow.current?.abort();
      reads.current?.abort();
      writes.current?.abort();
      uploads.current?.abort();
      downloads.current?.abort();
    };
  }, [key, collection.datasetId, widget?.tableId, savedView, lists, lists?.session]);

  const editField = table?.fields.find((field) => field.fieldId === editing?.fieldId);
  const editDirty =
    !!editing &&
    (editing.saving === true || changed(editing) || (!editing.from && !!editing.notice));
  const createDirty =
    creating !== null &&
    creating.receipt !== "saved" &&
    (creating.copy !== undefined ||
      !creating.from ||
      creating.saving === true ||
      !matchesKept(creating));
  const deleteDirty = deleting?.saving === true || deleting?.uncertain === true;
  const pendingDelete = !!(deleting || deleteNotice);
  // Finishing a delete cannot release the rows during an outstanding account check.
  const [checkingDelete, setCheckingDelete] = useState(false);
  useLayoutEffect(() => {
    if (!identityState?.hidden) setCheckingDelete(pendingDelete);
  }, [pendingDelete, identityState?.hidden]);
  const privateDelete = pendingDelete || (identityState?.hidden && checkingDelete);
  // The invitation can outlive this sign-in. Keep a draft and its receipt private
  // while the page checks who came back, including after a failed refresh.
  const privateCreate = !!creating?.original;
  useLayoutEffect(() => {
    if (privateCreate) return identity?.protectCopy();
  }, [identity, privateCreate]);
  const grantSession = useRef(identity?.session);
  useLayoutEffect(() => {
    if (!lists && grantSession.current !== identity?.session) {
      grantSession.current = identity?.session;
      // The invitation page keeps the original account during its discard
      // question. Only it can release the draft or resume the pending picker.
      const original = openCreate.current?.original;
      if (
        original &&
        ((identity?.differentAccount && !props.onGrantSession) ||
          (identity?.account && original.account !== identity.account))
      ) {
        writes.current?.abort();
        cancelUploads();
        setCreating(null);
      }
      retireDelete("rules");
    }
  }, [identity?.session, lists]);
  useLayoutEffect(() => {
    if (privateDelete) return identity?.protectCopy(collection.datasetId);
  }, [identity, privateDelete, collection.datasetId]);
  const dirty = editDirty || createDirty || deleteDirty || uploadingField !== null;
  const draftCopy = creating?.copy ?? editing?.copy;
  const copyValue =
    draftCopy?.text ??
    (editing && state !== "ready" && changed(editing) ? copyText(editing) : undefined);
  // A restored row can turn a copy back into an editor while the account check is pending.
  // Keep the same protection and recovery control for the lifetime of that draft.
  const [copiedEdit, setCopiedEdit] = useState<object | null>(null);
  const editCopy = copyValue !== undefined ? editing?.id : undefined;
  useLayoutEffect(() => {
    if (editCopy) setCopiedEdit(editCopy);
  }, [editCopy]);
  const protectDraft = copyValue !== undefined || editing?.restored || copiedEdit === editing?.id;
  useLayoutEffect(() => {
    if (protectDraft) return lists?.protectCopy();
  }, [lists, protectDraft]);
  useLayoutEffect(() => {
    if (
      !pendingPick.current ||
      identity?.snapshot().hidden ||
      identity?.snapshot().paused ||
      props.signedOut
    )
      return;
    const resume = pendingPick.current;
    pendingPick.current = null;
    resume();
  }, [identity, identityState, editing, props.signedOut]);

  useEffect(() => {
    props.onDirty(dirty);
    return () => props.onDirty(false);
  }, [dirty]);
  useEffect(() => {
    if (editing || !refocus.current) return;
    const cell = cells.current.get(refocus.current);
    // The cell comes back once its change is saved. Whoever moved on by then keeps their place.
    if (!cell && lists) return;
    if (!lists || document.activeElement === document.body) cell?.focus();
    refocus.current = null;
  }, [editing, snapshot, saved]);

  const editingCell = (rowId: string | number, fieldId: string) =>
    editing?.rowId === rowId &&
    editing.fieldId === fieldId &&
    editing.copy === undefined &&
    current(editing.context);
  const inline = (change: ListChange) => {
    if (change.kind === "create") return true;
    const { request } = change;
    if (!context || !canEdit(context.rules, request)) return false;
    if (editingCell(request.recordId, request.fieldId)) return request === editing?.from?.request;
    return rows?.some((row) => row.id === request.recordId);
  };
  const here = changes.filter(inline);
  const token = useRef({}),
    shownIds =
      onScreen && (state === "ready" || state === "no-read") ? here.map((change) => change.id) : [];
  useEffect(() => lists?.show(token.current, shownIds), [lists, shownIds.join()]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      lists?.show(token.current, null);
    };
  }, [lists]);

  const source = creating?.from;
  const currentSource = source && lists?.get(source.id);
  const checkedSource =
    currentSource && currentSource.request === source?.request && currentSource.state === "saved"
      ? currentSource
      : undefined;
  const checkingSource = !!source && snapshot?.checking.has(source.id);
  const lockedSource = checkingSource || !!checkedSource;
  // Some invitations allow adding without seeing the table's records.
  const canUseTable = state === "ready" || (state === "no-read" && creating?.original?.writeOnly);
  const changedFields =
    !!creating?.original &&
    (creating.original.tableId !== tableId ||
      !table?.canCreate ||
      hasUnsupportedRequiredCreate ||
      JSON.stringify(creating.original.fields) !== JSON.stringify(table.createFields ?? []));

  const canReopenCreate = (change: ListChange) =>
    addContext &&
    sameRules(addContext.rules, change.request) &&
    (!change.createFields || change.createFields === JSON.stringify(table?.createFields ?? []));
  /** Opens the form or editor an unsent change came from, with what it held. The change stays kept. */
  const reopen = (change: ListChange, loadRow = false) => {
    if (lists?.get(change.id)?.request !== change.request || !inline(change)) return;
    if (change.kind === "create") {
      if (
        change.state === "saved" ||
        lists.snapshot().checking.has(change.id) ||
        !canReopenCreate(change) ||
        adding.current !== addContext
      )
        return;
      clearTable();
      return setCreating({
        id: {},
        drafts: change.drafts as Creating["drafts"],
        createLabels: change.createLabels,
        createFiles: change.createFiles,
        history: change.request.history,
        from: change,
      });
    }
    const { recordId, fieldId, expectedVersion, history } = change.request;
    const row = rows?.find((row) => row.id === recordId);
    if (!current(context) || !row) return;
    clearTable();
    const code = change.why?.kind === "refused" ? change.why.code : "";
    const edit: Editing = {
      id: {},
      context,
      field: table!.fields.find((f) => f.fieldId === fieldId)!,
      row,
      rowId: recordId,
      fieldId,
      version: expectedVersion,
      draft: change.drafts as DraftValue,
      draftText: change.text,
      relationLabels: change.relationLabels,
      history,
      from: change,
      checkFirst: change.state === "check",
      notice: change.state === "refused" ? REFUSALS[code] : undefined,
    };
    setEditing(edit);
    if (loadRow) void reloadRow(edit);
  };

  function applySavedValue(
    recordId: string | number,
    fieldId: string,
    value: unknown,
    version: number,
    labels: Editing["relationLabels"],
  ) {
    const row = latestRows.current?.find((each) => each.id === recordId && version >= each.version);
    if (!row) return;
    // A page read can omit names for IDs that weren't on the page before this save.
    if (labels)
      setRelations((current) => ({
        ...current,
        [fieldId]: { ...labels, ...current[fieldId] },
      }));
    setRows(
      (current) =>
        current?.map((each) =>
          each === row ? { ...each, version, values: { ...each.values, [fieldId]: value } } : each,
        ) ?? null,
    );
  }

  const settled = ({ change, answer }: Settled) => {
    const { request } = change;
    if (
      request.datasetId !== collection.datasetId ||
      !("workspaceId" in target) ||
      change.workspaceId !== target.workspaceId ||
      lists?.account !== change.accountId
    )
      return;
    // Another table of the list, or one just picked, reads afresh when it's opened. Null is the first read.
    const at = reading.current ? choosing.current : tableId,
      mine = submitted.current.delete(change.id);
    if (at !== null && at !== request.tableId) return;
    const quiet = () => void load(undefined, at, true),
      busy = editing !== null || creating !== null || deleting !== null;
    // A returning widget's first page can predate this save. Read it again
    // without applying the answer to a table that hasn't loaded yet.
    if (answer.saved && reading.current) return quiet();
    if (
      change.kind === "edit" &&
      (!current(context) ||
        !canEdit(context.rules, change.request) ||
        request.history !== context.rules.history)
    )
      return;
    if (answer.refused) {
      const refused = lists?.get(change.id);
      if (mine && !busy && table && !reading.current && refused?.state === "refused")
        reopen(refused);
      return;
    }
    if (!answer.saved || change.kind === "create") return quiet();
    const { fieldId, recordId, value } = change.request,
      { version, priorValue } = answer.saved;
    if (!current(context) || typeof version !== "number") return quiet();
    const field = table?.fields.find((field) => field.fieldId === fieldId);
    // The kept change goes next, so its row already shows the value then.
    flushSync(() => {
      applySavedValue(recordId, fieldId, value, version, change.relationLabels);
      if (mine && field)
        setSaved({
          context,
          rowId: recordId,
          field,
          version,
          ...(field.reversible && priorValue !== undefined && !busy
            ? { undo: { value: priorValue ?? null } }
            : {}),
        });
    });
  };

  const close = () => {
    if (openEdit.current?.id !== editing?.id) return;
    if (readingRow.current && !usable.current) setState("failed");
    readingRow.current?.abort();
    cancelUploads();
    if (editing && current(editing.context))
      refocus.current = `${JSON.stringify(editing.rowId)}:${editing.fieldId}`;
    setEditing(null);
  };

  const editRequest = (edit: Editing, field: Field, value: unknown) => ({
    datasetId: collection.datasetId,
    tableId: edit.context.tableId,
    recordId: edit.rowId,
    fieldId: field.fieldId,
    value,
    expectedVersion: edit.version,
    revision: edit.context.rules.revision,
    revisionSha256: edit.context.rules.revisionSha256,
    ...named(edit.history),
    idempotencyKey: crypto.randomUUID(),
  });

  /** Why the row must be read again before this editor's value goes anywhere, or null. */
  const loadFirst = (edit: Editing) => {
    if (edit.history !== described!.history) return "restored";
    if (edit.fresh) return null;
    if (edit.checkFirst) return "check";
    return edit.from && described!.history === undefined ? "unchecked" : null;
  };

  const submitEdit = async (edit: Editing, field: Field) => {
    if (
      !described ||
      !table ||
      edit.saving ||
      (edit.from && lists?.get(edit.from.id)?.state === "saving") ||
      !current(edit.context) ||
      openEdit.current !== edit ||
      edit.copy !== undefined
    )
      return;
    const first = loadFirst(edit);
    if (first) return setEditing({ ...edit, notice: first });
    if (edit.notice === "uncertain") return save(edit, field, edit.attempt?.value);
    const value = fromDraft(field, edit.draft);
    if (typeof value === "number" && !Number.isFinite(value))
      return setEditing({ ...edit, notice: "Enter a number" });
    if (!lists || !("workspaceId" in target)) return save(edit, field, value);
    setTableNotice(null);
    const sending = { ...edit, saving: true, notice: undefined };
    setEditing(sending);
    const wanted = () => current(edit.context) && mounted.current && openEdit.current === sending;
    const result = await lists.submit(
      {
        kind: "edit",
        accountId: lists.account ?? "",
        workspaceId: target.workspaceId,
        list: collection.name,
        field: field.name,
        text:
          field.type === "relation" || field.type === "attachment"
            ? copyText(edit)
            : shown(value, field, files, relations),
        drafts: edit.draft,
        relationLabels: edit.relationLabels,
        request: editRequest(edit, field, value),
      },
      edit.from,
      wanted,
    );
    if (!wanted()) return;
    if (typeof result === "object") {
      submitted.current.add(result.sent);
      refocus.current = `${JSON.stringify(edit.rowId)}:${field.fieldId}`;
    }
    setEditing((open) => {
      if (open !== sending) return open;
      if (typeof result === "object") return null;
      const stopped = { ...open, saving: false };
      if (result === "moved")
        return { ...stopped, from: undefined, checkFirst: true, fresh: false, notice: "check" };
      return { ...stopped, notice: result === "busy" ? BUSY : ACCOUNT_UNCHECKED };
    });
  };

  const save = async (edit: Editing, field: Field, value: unknown) => {
    if (
      !described ||
      !table ||
      !current(edit.context) ||
      edit.history !== edit.context.rules.history
    )
      return;
    const attempt =
      edit.attempt && JSON.stringify(edit.attempt.value) === JSON.stringify(value)
        ? edit.attempt
        : editRequest(edit, field, value);
    writes.current?.abort();
    const controller = (writes.current = new AbortController());
    const sending: Editing = { ...edit, saving: true, attempt };
    const pending = () =>
      !controller.signal.aborted && current(edit.context) && openEdit.current === sending;
    setTableNotice(null);
    setEditing(sending);
    if (lists && "workspaceId" in target) {
      const ready = await lists.ready();
      if (!pending()) return;
      if (
        !ready ||
        lists.snapshot().changes.some(
          (change) =>
            change.workspaceId === target.workspaceId &&
            sameRecord(change, {
              datasetId: collection.datasetId,
              tableId: edit.context.tableId,
              recordId: edit.rowId,
            }),
        )
      )
        return setEditing({ ...edit, notice: ready ? BUSY : ACCOUNT_UNCHECKED });
    }
    let answer: ListAnswer;
    try {
      answer = (await call(
        target,
        "collectionEdit",
        attempt,
        controller.signal,
        props.onRefused,
      )) as ListAnswer;
    } catch {
      if (!pending()) return;
      return setEditing({ ...sending, saving: false, notice: "uncertain" });
    }
    if (!pending()) return;
    if (answer.saved && typeof answer.saved.version === "number") {
      const { version, priorValue } = answer.saved;
      applySavedValue(edit.rowId, field.fieldId, attempt.value, version, edit.relationLabels);
      setSaved({
        context: edit.context,
        rowId: edit.rowId,
        field,
        version,
        ...(field.reversible && answer.saved.priorValue !== undefined
          ? { undo: { value: priorValue ?? null } }
          : {}),
      });
      refocus.current = `${JSON.stringify(edit.rowId)}:${field.fieldId}`;
      setEditing(null);
      return;
    }
    if (answer.rulesChanged || answer.historyChanged) {
      rejected(edit.context.rules, answer.rulesChanged ? "rules" : "history");
      return void load();
    }
    const refused = answer.refused;
    setEditing({
      ...sending,
      saving: false,
      notice: (refused && REFUSALS[refused.code]) ?? refused?.message ?? "uncertain",
    });
  };

  const reloadRow = async (edit: Editing) => {
    if (!current(edit.context) || edit.saving || openEdit.current?.id !== edit.id) return;
    reads.current?.abort();
    readingRow.current?.abort();
    const controller = (readingRow.current = new AbortController());
    const events: Observation[] = [];
    observations.current.set(controller, events);
    const pending = () =>
      !controller.signal.aborted &&
      openEdit.current?.id === edit.id &&
      lists?.session === edit.context.session &&
      !openEdit.current?.saving;
    const update = (change: Partial<Editing>) => {
      if (pending()) setEditing((open) => (open ? { ...open, ...change } : null));
    };
    const { tableId } = edit.context;
    try {
      const rules = (await call(
        target,
        "collection",
        { datasetId: collection.datasetId },
        controller.signal,
        () => pending() && readDenied(controller),
      )) as unknown as Described;
      if (!validDescription(rules, collection.datasetId)) throw Error("Unavailable");
      const crossed = () => events.some((event) => !compatible(rules, tableId, event));
      if (!pending()) return;
      publish({ description: rules }, controller);
      if (crossed()) {
        if (!compatible(edit.context.rules, tableId, { description: rules })) {
          invalidate(difference(edit.context.rules, tableId, { description: rules }) ?? "rules");
          setState("failed");
        }
        return;
      }
      if (
        !canEdit(rules, { ...edit.context.rules, tableId, fieldId: edit.fieldId }) ||
        !compatible({ ...edit.context.rules, history: rules.history }, tableId, {
          description: rules,
        })
      ) {
        invalidate("rules");
        return void load();
      }
      const restored = rules.history !== edit.context.rules.history;
      if (restored) {
        invalidate("history", true);
        // A superseded Undo has no draft to recover. Finish refreshing the table.
        if (!openEdit.current) return void load(undefined, tableId);
        setState("loading");
      }
      const page = await call(
        target,
        "collectionRecords",
        {
          datasetId: collection.datasetId,
          tableId,
          recordId: edit.rowId,
        },
        controller.signal,
        () => pending() && readDenied(controller),
      );
      if (!pending()) return;
      const refusal = observeRecords(page, rules, tableId, controller);
      if (crossed()) throw Error("Unavailable");
      if (refusal === "no-read") {
        invalidate("denied");
        setState("no-read");
        return;
      }
      if (refusal === "history") {
        setState("failed");
        return;
      }
      if (page.status !== "ready") throw Error("Unavailable");
      const active = restored
        ? await load(undefined, tableId, true, false, controller)
        : edit.context;
      if (
        !pending() ||
        !current(active) ||
        crossed() ||
        active.tableId !== tableId ||
        !compatible(rules, tableId, { description: active.rules })
      )
        return;
      const read = page.rows as Row[];
      const single = read[0];
      if (!single || single.id !== edit.rowId || read.length !== 1) {
        if (edit.field.type === "attachment") cancelUploads();
        return update({ notice: "gone", checkFirst: true, fresh: false });
      }
      // The full recovery page can already have a newer value than the single-row
      // response. Show and submit one version, including its display labels.
      const visible = latestRows.current?.find((each) => each.id === single.id);
      const row =
        visible &&
        (visible.version > single.version || (restored && visible.version === single.version))
          ? visible
          : single;
      if (edit.field.type === "attachment" && row.version !== edit.version) cancelUploads();
      setRows(
        (list) =>
          list?.map((each) => (each.id === row.id && each.version <= row.version ? row : each)) ??
          null,
      );
      update({
        context: active,
        row,
        version: row.version,
        history: rules.history,
        fresh: true,
        now: shown(
          row.values[edit.fieldId],
          edit.field,
          row === visible
            ? latestFiles.current
            : { ...latestFiles.current, ...(page.files as typeof files) },
          row === visible
            ? latestRelations.current
            : { ...latestRelations.current, ...(page.relations as typeof relations) },
        ),
        attempt: undefined,
        notice: undefined,
      });
    } catch {
      if (pending()) {
        if (!usable.current) setState("failed");
        update({
          notice: "dohc could not load the current row. Try again.",
          fresh: false,
          checkFirst: true,
        });
      }
    } finally {
      observations.current.delete(controller);
      if (readingRow.current === controller) readingRow.current = null;
    }
  };

  /** What the form gives each field, or null once it says what's missing. */
  const createValues = (form: Creating) => {
    const values: Record<string, unknown> = {};
    for (const field of supportedCreateFields) {
      const value = fromDraft(field, form.drafts[field.fieldId] ?? "");
      if (field.type === "number" && typeof value === "number" && !Number.isFinite(value)) {
        setCreating({ ...form, notice: `Enter a number for ${field.name}` });
        return null;
      }
      if (
        field.required &&
        (value === null || value === "" || (Array.isArray(value) && value.length === 0))
      ) {
        setCreating({ ...form, notice: `${field.name} is required.` });
        return null;
      }
      values[field.fieldId] = value;
    }
    return values;
  };
  const createRequest = (values: Record<string, unknown>) => ({
    datasetId: collection.datasetId,
    tableId: table!.tableId,
    values,
    revision: described!.revision,
    revisionSha256: described!.revisionSha256,
    ...named(described!.history),
    idempotencyKey: crypto.randomUUID(),
  });

  /**
   * Adds the form's record to a list in the account's own home. It asks first when the list was, or may have been,
   * restored since the form opened. `agreed` names what a yes covered: that history, and the change it replaces.
   */
  const addKept = async (agreed?: string): Promise<void> => {
    if (
      !kept ||
      !("workspaceId" in target) ||
      !described ||
      !table ||
      !creating ||
      creating.saving ||
      lockedSource ||
      creating.copy !== undefined ||
      openCreate.current !== creating ||
      !addContext ||
      adding.current !== addContext ||
      addContext.session !== lists?.session
    )
      return;
    const form = creating,
      values = createValues(form);
    if (!values) return;
    const now = described.history,
      asking = JSON.stringify([now ?? null, form.from?.request.idempotencyKey ?? null]);
    const doubt = form.checkFirst
      ? collectionWords.mayBeInList
      : form.history !== now
        ? collectionWords.addRestoredBody
        : form.from && now === undefined
          ? collectionWords.addUncheckedBody
          : null;
    if (doubt && agreed !== asking) {
      const yes = await kept.ask({
        title: collectionWords.addRestoredTitle,
        body: [doubt],
        keep: "Cancel",
        discard: collectionWords.create,
      });
      // Restored once more while it asked, it asks again.
      if (yes && mounted.current && openCreate.current === form)
        await latest.current.addKept(asking);
      return;
    }
    setTableNotice(null);
    const sending = { ...form, saving: true, notice: undefined };
    setCreating(sending);
    const result = await kept.lists.submit(
      {
        kind: "create",
        accountId: kept.lists.account ?? "",
        workspaceId: target.workspaceId,
        list: collection.name,
        text: createText(form, supportedCreateFields),
        drafts: form.drafts,
        createLabels: form.createLabels,
        createFiles: form.createFiles,
        createFields: JSON.stringify(table.createFields ?? []),
        request: createRequest(values),
      },
      form.from,
      () =>
        mounted.current &&
        openCreate.current === sending &&
        adding.current?.session === kept.lists.session &&
        adding.current.rules.history === now,
    );
    if (openCreate.current !== sending) return;
    if (typeof result === "object") {
      submitted.current.add(result.sent);
      return setCreating(null);
    }
    setCreating({
      ...form,
      saving: false,
      ...(result === "moved"
        ? { from: undefined, checkFirst: true, notice: MOVED }
        : { notice: ACCOUNT_UNCHECKED }),
    });
  };

  // The change an open editor or form came from can go elsewhere on the page. Only typing added since stays.
  useEffect(() => {
    const gone = (from?: ListChange) => from !== undefined && lists?.get(from.id) !== from;
    if (
      editing &&
      !editing.saving &&
      editing.from &&
      gone(editing.from) &&
      openEdit.current === editing
    ) {
      const source = lists?.get(editing.from.id);
      if (source?.request === editing.from.request) {
        setEditing({ ...editing, from: source });
        return;
      }
      if (draftsEqual(editing.from!.drafts as DraftValue, editing.draft)) close();
      else
        setEditing({
          ...editing,
          from: undefined,
          checkFirst: true,
          fresh: false,
          notice: "check",
        });
    }
    if (
      creating &&
      openCreate.current === creating &&
      creating.copy === undefined &&
      !creating.saving &&
      !checkedSource &&
      gone(creating.from)
    ) {
      if (matchesKept(creating)) {
        cancelUploads();
        setCreating(null);
      } else setCreating({ ...creating, from: undefined, checkFirst: true, notice: MOVED });
    }
  }, [lists, snapshot, editing, creating]);

  const latest = useRef({ settled, addKept, receive });
  latest.current = { settled, addKept, receive };
  useLayoutEffect(() => {
    if (!lists || !("workspaceId" in target)) return;
    const session = lists.session;
    return lists.onObservation((workspaceId, datasetId, event) => {
      if (
        workspaceId === target.workspaceId &&
        datasetId === collection.datasetId &&
        session === lists.session &&
        event !== own.current
      )
        latest.current.receive(event);
    });
  }, [lists, lists?.session, key, collection.datasetId]);
  useEffect(() => lists?.onSettled((each) => latest.current.settled(each)), [lists]);

  async function discardCreate(form: Creating) {
    if (openCreate.current !== form || !form.attempt || form.receipt !== "asking") return;
    writes.current?.abort();
    const controller = (writes.current = new AbortController());
    setCreating({ ...form, receipt: "checking" });
    const saved = await savedCreate(target, form.attempt, controller.signal);
    if (controller.signal.aborted || openCreate.current?.id !== form.id) return;
    setCreating(saved ? { ...form, receipt: "saved", notice: undefined } : null);
    if (saved) void load(undefined, tableId, true);
  }
  function cancelCreate(form: Creating) {
    if (openCreate.current !== form) return;
    cancelUploads();
    setCreating(form.attempt ? { ...form, receipt: "asking" } : null);
  }
  const submitCreate = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (lockedSource || creating?.receipt || changedFields || openCreate.current !== creating)
      return;
    if (kept) return addKept();
    if (
      !canUseTable ||
      identity?.snapshot().hidden ||
      identity?.snapshot().paused ||
      props.signedOut
    )
      return;
    if (!described || !table || !creating || creating.saving) return;
    const wasUncertain = creating.uncertain === true;
    let attempt: CreateRequest;
    if (wasUncertain && creating.attempt) {
      attempt = creating.attempt;
    } else {
      const values = createValues(creating);
      if (!values) return;
      if (creating.history !== described.history && !creating.told)
        return setCreating({
          ...creating,
          history: described.history,
          attempt: undefined,
          notice: collectionWords.addRestoredBody,
        });
      attempt = createRequest(values);
    }
    writes.current?.abort();
    const controller = (writes.current = new AbortController());
    const sending: Creating = {
      ...creating,
      saving: true,
      notice: undefined,
      attempt,
    };
    setTableNotice(null);
    setCreating(sending);
    let answer: ListAnswer;
    try {
      answer = (await call(
        target,
        "collectionCreate",
        attempt,
        controller.signal,
        props.onRefused,
      )) as ListAnswer;
    } catch {
      if (controller.signal.aborted) return;
      return setCreating({
        ...sending,
        saving: false,
        uncertain: true,
        notice: NOTICES.uncertain,
      });
    }
    if (controller.signal.aborted) return;
    if (answer.saved) {
      setCreating(null);
      setSaved(null);
      return void load();
    }
    if (wasUncertain) {
      setCreating({ ...sending, receipt: "checking" });
      const saved = await savedCreate(target, attempt, controller.signal);
      if (controller.signal.aborted || openCreate.current?.id !== sending.id) return;
      if (saved) {
        setCreating({ ...sending, saving: false, receipt: "saved" });
        return void load(undefined, tableId, true);
      }
      if (saved === null)
        return setCreating({ ...sending, saving: false, notice: NOTICES.uncertain });
      if (answer.rulesChanged || answer.historyChanged) {
        rejected(described, answer.rulesChanged ? "rules" : "history");
        setCreating({
          ...sending,
          saving: false,
          uncertain: false,
          told: true,
          notice: answer.rulesChanged
            ? "The Collection's rules changed while retrying an unconfirmed save. Check the table before adding the record again."
            : `${collectionWords.historyChanged} ${collectionWords.mayBeInList}`,
        });
        // No new attempt until a successful read verifies the table and all its fields.
        return void load();
      }
    }
    if (answer.rulesChanged || answer.historyChanged) {
      rejected(described, answer.rulesChanged ? "rules" : "history");
      setCreating({
        ...sending,
        saving: false,
        uncertain: false,
        attempt: undefined,
        told: answer.historyChanged,
        notice: answer.historyChanged
          ? collectionWords.addRestoredBody
          : "The Collection's rules changed. Check the values and save again.",
      });
      return void load();
    }
    if (wasUncertain) {
      setCreating({
        ...sending,
        saving: false,
        uncertain: true,
        notice: `${answer.refused?.message ?? "dohc could not save this record."} Try again to resend the same attempt, or cancel and refresh the table.`,
      });
      return;
    }
    setCreating({
      ...sending,
      saving: false,
      uncertain: false,
      attempt: undefined,
      notice: answer.refused?.message ?? "dohc could not save this record.",
    });
  };

  const confirmDelete = async (item: Deleting) => {
    const { tableId } = item.context;
    const rules = allowedDelete.current;
    if (
      !supportsDeleteHistory(rules) ||
      !table?.canDelete ||
      item.saving ||
      !current(item.context) ||
      question.current !== item
    )
      return;
    const retry = item.uncertain === true;
    const attempt: DeleteAttempt = item.attempt ?? {
      datasetId: collection.datasetId,
      tableId,
      recordId: item.rowId,
      expectedVersion: item.version,
      revision: rules.revision,
      revisionSha256: rules.revisionSha256,
      history: rules.history,
      idempotencyKey: crypto.randomUUID(),
    };
    const compatibleRow = () => {
      const row = latestRows.current?.find((row) => row.id === item.rowId);
      return row ? row.version === item.version : retry;
    };
    if (!compatibleRow()) return retireDelete("row");
    writes.current?.abort();
    const controller = (writes.current = new AbortController());
    const sending: Deleting = { ...item, saving: true, notice: undefined, attempt };
    setTableNotice(null);
    setDeleting(sending);
    const pending = () =>
      !controller.signal.aborted && current(item.context) && question.current === sending;
    const failed = () =>
      setDeleting({ ...item, notice: retry ? collectionWords.notConfirmed : ACCOUNT_UNCHECKED });
    if (identity) {
      const ready = retry ? (await identity.check()) === "same" : await identity.ready();
      if (!pending()) return;
      if (!ready) return failed();
    }
    if (retry) {
      const checked = await load(undefined, tableId, true, false);
      if (!pending()) return;
      if (!checked || checked !== item.context) return failed();
    }
    if (identity && !(await identity.ready())) {
      if (pending()) failed();
      return;
    }
    if (!pending()) return;
    if (!compatibleRow()) return retireDelete("row");
    if (
      "workspaceId" in target &&
      lists
        ?.snapshot()
        .changes.some(
          (change) => change.workspaceId === target.workspaceId && sameRecord(change, attempt),
        )
    )
      return setDeleting({ ...item, notice: retry ? collectionWords.notConfirmed : BUSY });
    sending.dispatched = true;
    let answer;
    try {
      answer = readDeleteAnswer(
        await call(target, "collectionDelete", attempt, controller.signal, () => {
          if (!pending()) return;
          identity?.refused();
          if (!lists && !invitation) props.onRefused?.();
        }),
      );
    } catch {
      answer = null;
    }
    if (!pending()) return;
    if (!answer) {
      setDeleting({
        ...sending,
        saving: false,
        dispatched: false,
        uncertain: true,
        notice: "dohc could not confirm the delete. Try again.",
      });
      return;
    }
    if (answer.kind === "saved") {
      if (!compatibleRow()) return retireDelete("row");
      reads.current?.abort();
      reading.current = null;
      setRows((current) => current?.filter((row) => row.id !== item.rowId) ?? null);
      setDeleting(null);
      setSaved(null);
      return;
    }
    if (answer.kind === "historyChanged" || answer.kind === "rulesChanged") {
      const reason = answer.kind === "historyChanged" ? "history" : "rules";
      if (!retry && reason === "rules") sending.dispatched = false;
      rejected(rules, reason);
      if (reason === "rules" && !retry)
        setDeleteNotice(
          "The Collection's rules changed. Check the refreshed table before deleting.",
        );
      return void load();
    }
    if (retry) {
      retireDelete("rules");
      return void load();
    }
    if (answer.code === "stale_record" || answer.code === "not_found") {
      setDeleting(null);
      setDeleteNotice(
        answer.code === "stale_record"
          ? "This row changed since it loaded. Review the refreshed row and choose Delete again."
          : "This row is already gone.",
      );
      return void load();
    }
    setDeleting({ ...item, notice: answer.message });
  };

  const selector = !widget && described && described.tables.length > 1 && (
    <select
      aria-label="Table"
      value={tableId ?? ""}
      disabled={dirty}
      onChange={(event) => {
        writes.current?.abort();
        clearTable();
        void load(undefined, event.target.value);
      }}
    >
      {described.tables.map((entry) => (
        <option key={entry.tableId} value={entry.tableId}>
          {entry.name}
        </option>
      ))}
    </select>
  );
  const copy =
    hidden && protectDraft && snapshot?.checkFailed && lists && !lists.count ? (
      <div className="named-kept">
        <p role="alert">dohc could not check your account. Try again.</p>
        <button className="named-link" type="button" onClick={() => void lists.check()}>
          Try again
        </button>
      </div>
    ) : !hidden && copyValue !== undefined ? (
      <div className="named-kept">
        <p role="alert">
          {draftCopy?.reason === "rules"
            ? collectionWords.rulesReplaced
            : collectionWords.notConfirmed}
        </p>
        <p className="named-kept-value">{copyValue}</p>
        <CopyWork
          text={copyValue}
          label="Copy unsent change"
          failure="dohc could not copy this change. Select its text to copy it."
        />
        <button
          type="button"
          className="named-link"
          onClick={
            creating
              ? () => {
                  if (openCreate.current === creating) setCreating(null);
                }
              : close
          }
        >
          Cancel
        </button>
      </div>
    ) : null;
  const canDelete = table?.canDelete && context && deleteRules;
  const hideDelete = identityState?.hidden || identityState?.paused || props.signedOut;
  function confirmation(item: Deleting, blocked = false) {
    if (hideDelete) return null;
    return (
      <div className="named-delete-confirm">
        <p>Delete this record? This cannot be undone.</p>
        <button
          type="button"
          className="handoff-button danger"
          disabled={item.saving || blocked}
          onClick={() => void confirmDelete(item)}
        >
          {item.saving ? "Deleting…" : "Confirm delete"}
        </button>
        <button
          type="button"
          className="handoff-button secondary"
          disabled={item.saving}
          onClick={() => {
            if (question.current === item) setDeleting(null);
          }}
        >
          Cancel
        </button>
        {item.notice && <p role="alert">{item.notice}</p>}
      </div>
    );
  }
  const deleteStatus = hideDelete ? (
    (privateDelete || privateCreate) &&
    identityState?.checkFailed &&
    identity &&
    !identity.count && (
      <div className="named-kept">
        <p role="alert">dohc could not check your account. Try again.</p>
        <button className="named-link" type="button" onClick={() => void identity.check()}>
          Try again
        </button>
      </div>
    )
  ) : (
    <>
      {deleteNotice && <p role="alert">{deleteNotice}</p>}
      {deleting?.uncertain && confirmation(deleting, !canDelete)}
    </>
  );
  // Keep a restored file picker above the table. Moving it into or out of a cell
  // during a background refresh would disconnect the phone's open picker.
  const separatePicker = protectDraft && editField?.type === "attachment";
  const hideTable = hideDelete && (privateDelete || identity?.protectsDelete(collection.datasetId));
  if (hideTable && !(hidden && separatePicker && state === "ready")) return deleteStatus;
  const concealCreate = privateCreate && hideDelete;
  // The phone picker returns to the original input. Keep only that part
  // of the form mounted while the account is being checked.
  if (
    concealCreate &&
    (creating?.receipt ||
      creating?.copy ||
      changedFields ||
      !canUseTable ||
      !supportedCreateFields.some((field) => field.type === "attachment"))
  )
    return deleteStatus;
  if (creating?.receipt === "saved" || creating?.receipt === "checking")
    return (
      <section className="content named-collection">
        <p role="status">
          {creating.receipt === "checking"
            ? sharingWords.checkingRecord
            : sharingWords.recordAlreadySaved}
        </p>
        {creating.receipt === "saved" && (
          <button
            type="button"
            className="handoff-button primary"
            onClick={() => setCreating(null)}
          >
            {sharingWords.acknowledgeRecord}
          </button>
        )}
      </section>
    );

  if (creating?.receipt === "asking")
    return (
      <ConfirmDialog
        words={STOP_CHECKING}
        cancel={() => setCreating({ ...creating, receipt: undefined })}
        confirm={() => void discardCreate(creating)}
      />
    );
  if (
    creating?.original &&
    (changedFields ||
      state === "no-table" ||
      state === "failed" ||
      (state === "no-read" && !canUseTable))
  ) {
    const text = createText(
      creating,
      creating.original.fields.filter((field) => EDITORS.has(field.type)),
    );
    return (
      <section className="content named-collection">
        <p role="alert">{creating.notice ?? collectionWords.rulesReplaced}</p>
        <pre>{text}</pre>
        <CopyWork
          text={text}
          label="Copy unsent change"
          failure="dohc could not copy this change. Select its text to copy it."
        />
        <button
          type="button"
          className="handoff-button secondary"
          onClick={() => cancelCreate(creating)}
        >
          Cancel
        </button>
      </section>
    );
  }
  if (state === "loading" || state === "slow")
    return (
      <section className="content named-collection">
        {readingRow.current && selector}
        {copy}
        {deleteStatus}
        {state === "slow" && <p role="status">Loading records…</p>}
      </section>
    );
  if (state === "failed")
    return (
      <section className="content named-collection">
        {copy}
        {deleteStatus}
        <p role="alert">
          dohc could not load {collection.name}.{" "}
          <button className="named-link" onClick={() => void load()}>
            Try again
          </button>
        </p>
      </section>
    );

  if (state === "no-table")
    return (
      <section className="content named-collection">
        {copy}
        {deleteStatus}
        <p>This table can&apos;t open in a browser. Open it in the dohc app.</p>
      </section>
    );

  const renderFieldInput = (
    field: Pick<Field, "fieldId" | "name" | "type" | "options" | "relation">,
    draft: DraftValue,
    label: string,
    onChange: (next: DraftValue, picked?: RelationOption) => void,
    options?: { autoFocus?: boolean; disabled?: boolean; picker?: Editing },
  ) => {
    if (field.type === "checkbox") {
      return (
        <input
          type="checkbox"
          aria-label={label}
          autoFocus={options?.autoFocus}
          disabled={options?.disabled}
          checked={draft === true}
          onChange={(event) => onChange(event.target.checked)}
        />
      );
    }
    if (field.type === "select") {
      return (
        <select
          aria-label={label}
          autoFocus={options?.autoFocus}
          disabled={options?.disabled}
          value={String(draft)}
          onChange={(event) => onChange(event.target.value)}
        >
          <option value="" />
          {field.options?.map((option) => (
            <option key={option}>{option}</option>
          ))}
        </select>
      );
    }
    if (field.type === "multi-select") {
      const selected = new Set(Array.isArray(draft) ? (draft as string[]) : []);
      return (
        <div className="named-option-list" role="group" aria-label={label}>
          {(field.options ?? []).map((option) => (
            <label key={option} className="named-option-item">
              <input
                type="checkbox"
                checked={selected.has(option)}
                disabled={options?.disabled}
                onChange={(event) => {
                  const next = new Set(selected);
                  if (event.target.checked) next.add(option);
                  else next.delete(option);
                  onChange([...next]);
                }}
              />
              <span>{option}</span>
            </label>
          ))}
        </div>
      );
    }
    if (field.type === "attachment" && table && described) {
      const picker = options?.picker;
      const createPicker = !picker && privateCreate ? creating : null;
      const concealed = (picker && hidden) || (createPicker && concealCreate);
      const currentFileId = typeof draft === "string" && draft !== "" ? draft : null;
      const busy =
        Boolean(options?.disabled) || uploadingField !== null || picker?.notice === "gone";
      const fieldError = uploadError[field.fieldId];
      return (
        <div className="named-attachment-input">
          <input
            // A restore can reuse a version. Disconnect the old phone picker before it returns.
            key={picker && JSON.stringify([picker.context.rules.history, picker.version])}
            type="file"
            aria-label={concealed ? undefined : label}
            disabled={busy}
            onChange={(event) => {
              const input = event.currentTarget;
              const file = event.target.files?.[0];
              event.target.value = "";
              if (!file || busy) return;
              const stillOpen = () => {
                if (createPicker) {
                  const form = openCreate.current;
                  return (
                    input.isConnected &&
                    mounted.current &&
                    form?.id === createPicker.id &&
                    !form.saving &&
                    !form.uncertain &&
                    !form.receipt &&
                    !form.copy &&
                    !identity?.differentAccount &&
                    adding.current === addContext
                  );
                }
                if (!picker) return true;
                // A background page can omit or advance the row. Only loading the
                // row into this editor changes the version its draft belongs to.
                const open = openEdit.current;
                return (
                  input.isConnected &&
                  mounted.current &&
                  open?.id === picker.id &&
                  open.context === picker.context &&
                  current(open.context) &&
                  !open.saving &&
                  open.notice !== "gone" &&
                  open.copy === undefined &&
                  open.fieldId === field.fieldId &&
                  open.rowId === picker.rowId &&
                  open.version === picker.version &&
                  open.from?.request === picker.from?.request &&
                  (!open.from || lists?.get(open.from.id)?.request === open.from.request)
                );
              };
              const upload = () => {
                if (!stillOpen()) return;
                uploads.current?.abort();
                const controller = (uploads.current = new AbortController());
                setUploadingField(field.fieldId);
                setUploadError((current) => {
                  const next = { ...current };
                  delete next[field.fieldId];
                  return next;
                });
                void uploadAttachment(
                  target,
                  {
                    datasetId: collection.datasetId,
                    tableId: table.tableId,
                    fieldId: field.fieldId,
                    revision: described.revision,
                    revisionSha256: described.revisionSha256,
                    idempotencyKey: crypto.randomUUID(),
                  },
                  file,
                  controller.signal,
                  props.onRefused,
                )
                  .then((res) => {
                    if (controller.signal.aborted || uploads.current !== controller || !stillOpen())
                      return;
                    if ("fileId" in res) {
                      setFiles((current) => ({
                        ...current,
                        [res.fileId]: file.name || "attachment",
                      }));
                      onChange(res.fileId);
                    } else if ("rulesChanged" in res) {
                      rejected(described, "rules");
                      setUploadError((current) => ({
                        ...current,
                        [field.fieldId]: "The Collection's rules changed. Try uploading again.",
                      }));
                      void load();
                    } else {
                      setUploadError((current) => ({
                        ...current,
                        [field.fieldId]: res.refused.message,
                      }));
                    }
                  })
                  .catch(() => {
                    if (
                      !controller.signal.aborted &&
                      uploads.current === controller &&
                      stillOpen()
                    ) {
                      setUploadError((current) => ({
                        ...current,
                        [field.fieldId]: `dohc could not upload ${file.name || "that file"}. Try again.`,
                      }));
                    }
                  })
                  .finally(() => {
                    if (uploads.current === controller) {
                      uploads.current = null;
                      setUploadingField(null);
                    }
                  });
              };
              if (
                (picker || createPicker) &&
                (identity?.snapshot().hidden || identity?.snapshot().paused || props.signedOut)
              )
                pendingPick.current = upload;
              else upload();
            }}
          />
          {!concealed && (
            <>
              {uploadingField === field.fieldId && <span role="status">Uploading…</span>}
              {currentFileId && (
                <span className="named-attachment-current">
                  {/* A refreshed page only names attachments already saved to its rows. */}
                  <span>{picker?.draftText ?? files[currentFileId] ?? "Attached file"}</span>
                  <button
                    type="button"
                    className="named-link"
                    disabled={busy}
                    onClick={() => onChange("")}
                  >
                    Remove
                  </button>
                </span>
              )}
              {fieldError && <p role="alert">{fieldError}</p>}
            </>
          )}
        </div>
      );
    }
    if (field.type === "relation" && table) {
      return (
        <RelationPicker
          target={target}
          onRefused={props.onRefused}
          datasetId={collection.datasetId}
          tableId={table.tableId}
          field={field}
          label={label}
          disabled={options?.disabled}
          selected={Array.isArray(draft) ? (draft as Array<string | number>) : []}
          onChange={onChange}
          onOptionLabels={
            editing
              ? (incoming) => {
                  // A row can arrive with selected IDs that only the picker names.
                  // Fill gaps on the original edit, leaving captured names and the table alone.
                  setEditing((current) => {
                    if (
                      !current ||
                      current.id !== editing.id ||
                      current.saving ||
                      current.copy !== undefined
                    )
                      return current;
                    const names = selectedNames(
                      field,
                      current.draft,
                      { [field.fieldId]: incoming },
                      current.relationLabels,
                    );
                    if (
                      !names ||
                      !Object.keys(names).some((key) => current.relationLabels?.[key] === undefined)
                    )
                      return current;
                    return {
                      ...current,
                      relationLabels: names,
                      draftText: shown(current.draft, field, latestFiles.current, {
                        [field.fieldId]: names,
                      }),
                    };
                  });
                }
              : undefined
          }
        />
      );
    }
    if (field.type === "text") {
      return (
        <textarea
          aria-label={label}
          autoFocus={options?.autoFocus}
          disabled={options?.disabled}
          rows={2}
          value={String(draft)}
          onChange={(event) => onChange(event.target.value)}
        />
      );
    }
    return (
      <input
        aria-label={label}
        autoFocus={options?.autoFocus}
        disabled={options?.disabled}
        // Text, not a number input, which empties "1,234" and hides what was typed from the parser.
        type={field.type === "number" ? "text" : field.type}
        value={String(draft)}
        onChange={(event) => onChange(event.target.value)}
      />
    );
  };

  // Out of sight, not gone. A phone's file picker hides the page too, and its file comes back to this same form.
  const away = (from?: ListChange) => (hidden && from ? { display: "none" } : undefined);
  const editor = (field: Field, row: Row, edit: Editing) => {
    const concealed = hidden && protectDraft;
    if (concealed && field.type !== "attachment") return null;
    const set = (draft: DraftValue, picked?: RelationOption) =>
      setEditing((current) => {
        if (!current || current.id !== edit.id || current.saving || current.copy !== undefined)
          return current;
        const relationLabels = selectedNames(
          field,
          draft,
          latestRelations.current,
          current.relationLabels,
          picked,
        );
        return {
          ...current,
          draft,
          undo: false,
          relationLabels,
          draftText: shown(
            draft,
            field,
            latestFiles.current,
            relationLabels ? { [field.fieldId]: relationLabels } : latestRelations.current,
          ),
          notice: undefined,
        };
      });
    const keys = (event: KeyboardEvent<HTMLFormElement>) => {
      if (event.key === "Escape") {
        event.preventDefault();
        if (!edit.saving) close();
      } else if (
        event.key === "Enter" &&
        (event.target instanceof HTMLSelectElement ||
          (event.target instanceof HTMLTextAreaElement &&
            !event.shiftKey &&
            !event.nativeEvent.isComposing) ||
          (event.target instanceof HTMLInputElement && event.target.type === "checkbox"))
      ) {
        event.currentTarget.requestSubmit();
        event.preventDefault();
      }
    };
    const submit = (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (concealed) return;
      void submitEdit(edit, field);
    };
    const primaryField =
      table!.fields.find((column) => column.fieldId === table!.primaryFieldId) ?? table!.fields[0];
    const label = `${field.name}, ${shown(row.values[primaryField?.fieldId ?? ""], primaryField, files, relations) || "this row"}`;
    const notice = edit.notice && (NOTICES[edit.notice] ?? edit.notice);
    return (
      <form
        key={separatePicker ? "restored-picker" : undefined}
        className="named-cell-editor"
        onSubmit={submit}
        onKeyDown={concealed ? undefined : keys}
        style={concealed ? { display: "none" } : away(edit.from)}
      >
        {separatePicker && !concealed && <strong>{label}</strong>}
        {renderFieldInput(field, edit.draft, label, set, {
          autoFocus: true,
          disabled: edit.saving,
          picker: protectDraft ? edit : undefined,
        })}
        {!concealed && (
          <>
            <button
              type="submit"
              className="handoff-button primary"
              disabled={edit.saving || edit.from?.state === "saving" || uploadingField !== null}
            >
              {edit.saving ? "Saving…" : edit.notice === "uncertain" ? "Try again" : "Save"}
            </button>
            <button
              type="button"
              className="handoff-button secondary"
              disabled={edit.saving}
              onClick={close}
            >
              Cancel
            </button>
            {notice && (
              <p role="alert">
                {notice}
                {LOAD_ROW.has(edit.notice!) && (
                  <button type="button" className="named-link" onClick={() => void reloadRow(edit)}>
                    Load current row
                  </button>
                )}
              </p>
            )}
            {edit.now !== undefined && (
              <p className="named-collection-note">
                {sharingWords.valueNow(edit.now || collectionWords.emptyValue)}
              </p>
            )}
            {kept && edit.from && !edit.saving && (
              <KeptChange
                change={edit.from}
                kept={kept}
                open
                said={notice !== undefined || edit.fresh}
                onDiscard={close}
              />
            )}
          </>
        )}
      </form>
    );
  };
  // A reload can leave the row being edited out. What was typed stays.
  const outsideEditor =
    editing &&
    editing.copy === undefined &&
    current(editing.context) &&
    editField &&
    (separatePicker || !rows?.some((row) => row.id === editing.rowId)) &&
    editor(editField, editing.row, editing);
  // A sibling's Delete hides the records, but the phone still needs the same concealed input.
  if (hideTable)
    return (
      <section className="content named-collection">
        {deleteStatus}
        {outsideEditor}
      </section>
    );
  const createForm = creating && creating.copy === undefined && table && (
    <form
      key="create"
      className="named-create-form"
      aria-label={concealCreate ? undefined : `New ${table.name} record`}
      onSubmit={(event) => void submitCreate(event)}
      style={concealCreate ? { display: "none" } : away(creating.from)}
    >
      {supportedCreateFields
        .filter((field) => !concealCreate || field.type === "attachment")
        .map((field, index) => (
          <div key={field.fieldId} className="named-create-field">
            <label>{!concealCreate && field.name}</label>
            {renderFieldInput(
              field,
              creating.drafts[field.fieldId] ?? "",
              field.name,
              (next, picked) =>
                setCreating((current) => {
                  if (
                    !current ||
                    current.id !== creating.id ||
                    current.copy !== undefined ||
                    current.saving ||
                    lockedSource ||
                    current.uncertain
                  )
                    return current;
                  const names = selectedNames(
                    field,
                    next,
                    latestRelations.current,
                    current.createLabels?.[field.fieldId],
                    picked,
                  );
                  return {
                    ...current,
                    notice: undefined,
                    drafts: { ...current.drafts, [field.fieldId]: next },
                    createFiles:
                      field.type === "attachment" &&
                      typeof next === "string" &&
                      latestFiles.current[next]
                        ? { ...current.createFiles, [next]: latestFiles.current[next]! }
                        : current.createFiles,
                    createLabels: names
                      ? { ...current.createLabels, [field.fieldId]: names }
                      : current.createLabels,
                  };
                }),
              {
                autoFocus: index === 0,
                disabled: lockedSource || creating.saving || creating.uncertain,
              },
            )}
          </div>
        ))}
      {!concealCreate && !lockedSource && (
        <div className="named-create-actions">
          <button
            type="submit"
            className="handoff-button primary"
            disabled={creating.saving || uploadingField !== null}
          >
            {creating.saving ? "Saving…" : creating.uncertain ? "Try again" : "Save record"}
          </button>
          <button
            type="button"
            className="handoff-button secondary"
            disabled={creating.saving}
            onClick={() => cancelCreate(creating)}
          >
            Cancel
          </button>
        </div>
      )}
      {!concealCreate && !lockedSource && creating.notice && <p role="alert">{creating.notice}</p>}
      {kept && creating.from && !creating.saving && (
        <KeptChange
          change={checkedSource ?? creating.from}
          kept={kept}
          open
          said={creating.notice !== undefined}
          onDiscard={() => {
            if (openCreate.current !== creating) return;
            cancelUploads();
            setCreating(null);
          }}
        />
      )}
    </form>
  );
  if (concealCreate)
    return (
      <section className="content named-collection">
        {deleteStatus}
        {createForm}
      </section>
    );
  /** An unsent change on its record or above the table, with what opens its editor or form again. */
  const keptChange = (change: ListChange) => {
    const checks = change.state === "check",
      edits = change.kind === "edit";
    return (
      <KeptChange
        key={change.id}
        change={change}
        kept={kept!}
        enter={
          edits || canReopenCreate(change)
            ? {
                label: !checks ? "Edit" : edits ? "Load current row" : collectionWords.addAgain,
                run: () => reopen(change, checks && edits),
                disabled: dirty,
              }
            : undefined
        }
      />
    );
  };

  return (
    <section className="content named-collection" aria-label={collection.name}>
      <div className="named-collection-header">
        <h2>{collection.name}</h2>
        {selector}
        {addContext && table && !creating && (
          <button
            type="button"
            className="handoff-button primary"
            disabled={dirty || hasUnsupportedRequiredCreate}
            onClick={() => {
              if (adding.current !== addContext || addContext.session !== lists?.session) return;
              clearTable();
              setCreating({
                id: {},
                original: kept
                  ? undefined
                  : {
                      tableId: table.tableId,
                      fields: table.createFields ?? [],
                      account: identity?.account,
                      writeOnly: state === "no-read",
                    },
                drafts: initialCreateDrafts(supportedCreateFields),
                history: described?.history,
              });
            }}
          >
            New record
          </button>
        )}
        <button
          className="handoff-button secondary"
          disabled={dirty}
          onClick={() => {
            setDeleteNotice(null);
            setTableNotice(null);
            void load();
          }}
        >
          <Icon name="refresh" size={15} />
          Refresh
        </button>
      </div>
      {widget?.view && widget.view.kind !== "table" && (
        <p className="named-collection-note">
          Saved as a {widget.view.kind}. A browser shows it as a table.
        </p>
      )}
      {unfiltered && (
        <p className="named-collection-note" role="status">
          This widget&apos;s saved filters and sort aren&apos;t applied here.
        </p>
      )}
      {table?.canCreate && hasUnsupportedRequiredCreate && !creating && (
        <p className="named-collection-note">
          Adding records in the browser isn&apos;t available yet because this table requires a field
          type that needs the desktop or phone app.
        </p>
      )}
      {copy}
      {deleteStatus}
      {table?.canDelete &&
        (!supportsDeleteHistory(described) || (state === "ready" && !deleteRules)) && (
          <p role="status">{collectionWords.deleteServerUpdate}</p>
        )}
      {tableNotice && <p role="alert">{tableNotice}</p>}
      {!hidden &&
        changes
          .filter(
            (change) =>
              change.kind === "create" &&
              (creating?.copy !== undefined || change.id !== creating?.from?.id),
          )
          .map(keptChange)}
      {createForm}
      {outsideEditor}
      {saved && (
        <p role="status" className="named-collection-saved">
          Saved
          {saved.undo && !editing && !creating && !deleting && !changeOf(saved.rowId) && (
            <button
              className="named-link"
              onClick={() => {
                if (
                  !current(saved.context) ||
                  lastSave.current !== saved ||
                  openEdit.current ||
                  question.current ||
                  changeOf(saved.rowId)
                )
                  return;
                const { rowId, field, version, undo } = saved,
                  row = rows?.find((row) => row.id === rowId);
                if (!row) {
                  setTableNotice(
                    "Load the record to undo this change. It may have moved or been deleted.",
                  );
                  return;
                }
                setSaved(null);
                const draft = toDraft(field, undo!.value);
                void save(
                  {
                    id: {},
                    context: saved.context,
                    field,
                    undo: true,
                    row,
                    rowId,
                    fieldId: field.fieldId,
                    version,
                    draft,
                    relationLabels: selectedNames(field, draft, latestRelations.current),
                    history: saved.context.rules.history,
                  },
                  field,
                  undo!.value,
                );
              }}
            >
              Undo
            </button>
          )}
        </p>
      )}
      {state === "no-read" || !table ? (
        <p>The owner has not shared this table's records with you.</p>
      ) : !rows?.length ? (
        <p>
          {!unfiltered && (widget?.view?.search || widget?.view?.filters?.length)
            ? "No matching records."
            : "No records yet"}
        </p>
      ) : (
        <div className="named-collection-scroll">
          <table>
            <thead>
              <tr>
                {table.fields.map((field) => (
                  <th key={field.fieldId} scope="col">
                    {field.name}
                  </th>
                ))}
                {canDelete && <th scope="col">Actions</th>}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const change = changeOf(row.id);
                return (
                  <tr key={JSON.stringify(row.id)}>
                    {table.fields.map((field) => {
                      const at = `${JSON.stringify(row.id)}:${field.fieldId}`,
                        rawValue = row.values[field.fieldId],
                        attachmentFileId =
                          field.type === "attachment" && typeof rawValue === "string"
                            ? rawValue
                            : null,
                        text = shown(rawValue, field, files, relations);
                      const triggerDownload = () => {
                        if (!attachmentFileId || downloadingCell !== null) return;
                        downloads.current?.abort();
                        const controller = (downloads.current = new AbortController());
                        setTableNotice(null);
                        setDownloadingCell(at);
                        const filename = files[attachmentFileId] ?? "attachment";
                        void downloadAttachment(
                          target,
                          {
                            datasetId: collection.datasetId,
                            tableId: table.tableId,
                            recordId: row.id,
                            fieldId: field.fieldId,
                            fileId: attachmentFileId,
                          },
                          filename,
                          controller.signal,
                          props.onRefused,
                        )
                          .catch(() => {
                            if (!controller.signal.aborted && downloads.current === controller) {
                              setTableNotice(`dohc could not download ${filename}. Try again.`);
                            }
                          })
                          .finally(() => {
                            if (downloads.current === controller) {
                              downloads.current = null;
                              setDownloadingCell(null);
                            }
                          });
                      };
                      return (
                        <td key={field.fieldId}>
                          {editing && editingCell(row.id, field.fieldId) ? (
                            separatePicker ? (
                              text
                            ) : (
                              editor(field, row, editing)
                            )
                          ) : !hidden &&
                            change?.kind === "edit" &&
                            inline(change) &&
                            change.request.fieldId === field.fieldId ? (
                            keptChange(change)
                          ) : field.editable && EDITORS.has(field.type) ? (
                            <div className={attachmentFileId ? "named-attachment-cell" : undefined}>
                              <button
                                ref={(cell) =>
                                  void (cell
                                    ? cells.current.set(at, cell)
                                    : cells.current.delete(at))
                                }
                                className="named-cell"
                                aria-label={`Edit ${field.name}: ${text || "empty"}`}
                                disabled={dirty || change !== undefined}
                                onClick={() => {
                                  if (!current(context)) return;
                                  clearTable();
                                  const draft = toDraft(field, rawValue);
                                  setEditing({
                                    id: {},
                                    context,
                                    field,
                                    row,
                                    history: described?.history,
                                    rowId: row.id,
                                    fieldId: field.fieldId,
                                    version: row.version,
                                    draft,
                                    relationLabels: selectedNames(
                                      field,
                                      draft,
                                      latestRelations.current,
                                    ),
                                  });
                                }}
                              >
                                {text}
                              </button>
                              {attachmentFileId && (
                                <button
                                  type="button"
                                  className="named-link"
                                  disabled={dirty || downloadingCell !== null}
                                  onClick={triggerDownload}
                                >
                                  {downloadingCell === at ? "Downloading…" : "Download"}
                                </button>
                              )}
                            </div>
                          ) : attachmentFileId ? (
                            <div className="named-attachment-cell">
                              <span>{text}</span>
                              <button
                                type="button"
                                className="named-link"
                                disabled={dirty || downloadingCell !== null}
                                onClick={triggerDownload}
                              >
                                {downloadingCell === at ? "Downloading…" : "Download"}
                              </button>
                            </div>
                          ) : (
                            text
                          )}
                        </td>
                      );
                    })}
                    {canDelete && (
                      <td>
                        {deleting?.rowId === row.id
                          ? !deleting.uncertain && confirmation(deleting, change !== undefined)
                          : Number.isSafeInteger(row.version) &&
                            row.version > 0 &&
                            (typeof row.id === "string"
                              ? row.id.length > 0 && row.id.length <= 1024
                              : Number.isSafeInteger(row.id)) && (
                              <button
                                type="button"
                                className="named-link"
                                disabled={dirty || change !== undefined || hideDelete}
                                onClick={() => {
                                  if (
                                    !current(context) ||
                                    !allowedDelete.current ||
                                    !latestRows.current?.includes(row) ||
                                    identity?.snapshot().hidden
                                  )
                                    return;
                                  clearTable();
                                  setDeleting({ context, rowId: row.id, version: row.version });
                                }}
                              >
                                Delete
                              </button>
                            )}
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
          {next !== null && (
            <button
              className="handoff-button secondary"
              disabled={dirty}
              onClick={() => void load(next)}
            >
              Load more
            </button>
          )}
        </div>
      )}
    </section>
  );
}
