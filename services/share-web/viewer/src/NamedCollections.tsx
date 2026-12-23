import { parseTypedNumber, typedNumberText } from "@dohc/workspace-contracts/typed-number";
import { LiveAuthorityUnavailableError } from "@dohc/ydoc-projection/named-live-browser-transport";
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { fetchShareWeb } from "./apiVersion";
import { Icon } from "./icons";
import { namedRequest } from "./namedRecipient";
import "./namedCollections.css";

export type CollectionTarget = { grantId: string } | { workspaceId: string };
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
  tables: DescribedTable[];
};
type Row = { id: string; version: number; values: Record<string, unknown> };
type Answer = {
  saved?: { id?: string | number; version?: number; priorValue?: unknown };
  refused?: { code: string; message: string };
  rulesChanged?: true;
};
type Saved = { rowId: string; field: Field; version: number; undo?: { value: unknown } };
type DraftValue = string | boolean | string[] | Array<string | number>;
type Editing = {
  rowId: string;
  fieldId: string;
  version: number;
  draft: DraftValue;
  saving?: boolean;
  notice?: "uncertain" | "stale" | "gone" | string;
  attempt?: { value: unknown };
};
type DeleteAttempt = {
  datasetId: string;
  tableId: string;
  recordId: string;
  expectedVersion: number;
  revision: number;
  revisionSha256: string;
  idempotencyKey: string;
};
type Deleting = {
  rowId: string;
  version: number;
  saving?: boolean;
  uncertain?: boolean;
  notice?: string;
  attempt?: DeleteAttempt;
};
type CreateAttempt = {
  serialized: string;
  args: {
    datasetId: string;
    tableId: string;
    values: Record<string, unknown>;
    revision: number;
    revisionSha256: string;
    idempotencyKey: string;
  };
};
type Creating = {
  drafts: Record<string, DraftValue>;
  saving?: boolean;
  uncertain?: boolean;
  notice?: string;
  attempt?: CreateAttempt;
};

const EDITORS = new Set([
  "text",
  "url",
  "number",
  "checkbox",
  "date",
  "select",
  "multi-select",
  "relation",
  "attachment",
]);
const NOTICES: Record<string, string> = {
  uncertain: "dohc could not confirm the save. Try again to send the same change.",
  stale: "This row changed since it loaded.",
  gone: "This row is gone. Copy your value to keep it.",
};
const REFUSALS: Record<string, string> = { stale_record: "stale", not_found: "gone" };

export function targetKey(target: CollectionTarget): string {
  return "grantId" in target ? `g:${target.grantId}` : `w:${target.workspaceId}`;
}

/** Runs when the server refuses a request, since the refusal does not say why. */
type OnRefused = (() => void) | undefined;
/** The statuses `namedRequest` reads as a refusal. */
const refused = (response: Response) => [401, 403, 404].includes(response.status);

async function call(
  target: CollectionTarget,
  operation: string,
  args: object,
  signal: AbortSignal,
  onRefused: OnRefused,
) {
  const value = (await namedRequest("/api/named/collections", signal, {
    ...target,
    operation,
    args,
  }).catch((cause: unknown) => {
    if (cause instanceof LiveAuthorityUnavailableError) onRefused?.();
    throw cause;
  })) as { ok?: unknown; result?: unknown } | null;
  if (value?.ok !== true || !value.result || typeof value.result !== "object")
    throw Error("Unavailable");
  return value.result as Record<string, unknown>;
}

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
  onChange(next: Array<string | number>): void;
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
  const reportLabels = useRef(onOptionLabels);
  reportLabels.current = onOptionLabels;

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
        if (Object.keys(labels).length > 0) reportLabels.current?.(labels);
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
  const toggle = (value: string | number) => {
    const key = JSON.stringify(value);
    if (many) {
      onChange(
        encoded.has(key)
          ? selected.filter((item) => JSON.stringify(item) !== key)
          : [...selected, value],
      );
    } else {
      onChange(encoded.has(key) ? [] : [value]);
    }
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
                  onChange={() => toggle(option.value)}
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
  collection: Collection;
  /** Opens only this table, as the widget saved it. */
  widget?: CollectionWidget;
  onDirty(dirty: boolean): void;
  onRefused?: OnRefused;
}) {
  const { target, collection, widget } = props;
  const savedView = JSON.stringify([
    widget?.view?.search || undefined,
    widget?.view?.filters?.length ? widget.view.filters : undefined,
    widget?.view?.sort ?? undefined,
  ]);
  const key = targetKey(target);
  const [described, setDescribed] = useState<Described | null>(null),
    [tableId, setTableId] = useState<string | null>(null),
    [rows, setRows] = useState<Row[] | null>(null),
    [files, setFiles] = useState<Record<string, string>>({}),
    [relations, setRelations] = useState<Record<string, Record<string, string>>>({}),
    [next, setNext] = useState<unknown>(null),
    [state, setState] = useState<"loading" | "slow" | "failed" | "no-table" | "no-read" | "ready">(
      "loading",
    ),
    // The saved search, filters and sort could not run, so every record shows.
    [unfiltered, setUnfiltered] = useState(false),
    [editing, setEditing] = useState<Editing | null>(null),
    [creating, setCreating] = useState<Creating | null>(null),
    [deleting, setDeleting] = useState<Deleting | null>(null),
    [tableNotice, setTableNotice] = useState<string | null>(null),
    [uploadingField, setUploadingField] = useState<string | null>(null),
    [uploadError, setUploadError] = useState<Record<string, string>>({}),
    [downloadingCell, setDownloadingCell] = useState<string | null>(null),
    [saved, setSaved] = useState<Saved | null>(null);
  const reads = useRef<AbortController | null>(null),
    writes = useRef<AbortController | null>(null),
    uploads = useRef<AbortController | null>(null),
    downloads = useRef<AbortController | null>(null),
    cells = useRef(new Map<string, HTMLButtonElement>()),
    refocus = useRef<string | null>(null);
  const table = described?.tables.find((table) => table.tableId === tableId);
  const supportedCreateFields = (table?.createFields ?? []).filter((field) =>
    EDITORS.has(field.type),
  );
  const hasUnsupportedRequiredCreate = (table?.createFields ?? []).some(
    (field) => field.required && !EDITORS.has(field.type),
  );

  const load = async (after?: unknown, chosen = tableId) => {
    reads.current?.abort();
    const controller = (reads.current = new AbortController()),
      slow = setTimeout(() => setState((state) => (state === "loading" ? "slow" : state)), 150);
    if (!after) setState("loading");
    try {
      const rules = (await call(
        target,
        "collection",
        { datasetId: collection.datasetId },
        controller.signal,
        props.onRefused,
      )) as unknown as Described;
      const picked = widget
        ? rules.tables.find((table) => table.tableId === widget.tableId)
        : (rules.tables.find((table) => table.tableId === chosen) ?? rules.tables[0]);
      if (!picked) {
        if (!widget) throw Error("Unavailable");
        return setState("no-table");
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
          props.onRefused,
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
      if (queried && (!page || page.reason === "unsupported-query")) {
        if (after) throw Error("Unavailable");
        queried = false;
        page = await records({});
      }
      if (controller.signal.aborted || !page) return;
      setUnfiltered(!queried && Object.keys(query).length > 0);
      setDescribed(rules);
      setTableId(picked.tableId);
      if (page.status !== "ready") return setState("no-read");
      setRows((current) => [...(after ? (current ?? []) : []), ...(page.rows as Row[])]);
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
    } catch {
      if (!controller.signal.aborted) setState("failed");
    } finally {
      clearTimeout(slow);
    }
  };

  const cancelUploads = () => {
    uploads.current?.abort();
    uploads.current = null;
    setUploadingField(null);
    setUploadError({});
  };

  useEffect(() => {
    writes.current?.abort();
    uploads.current?.abort();
    uploads.current = null;
    downloads.current?.abort();
    downloads.current = null;
    setEditing(null);
    setCreating(null);
    setDeleting(null);
    setTableNotice(null);
    setUploadingField(null);
    setUploadError({});
    setDownloadingCell(null);
    setSaved(null);
    void load();
    return () => {
      reads.current?.abort();
      writes.current?.abort();
      uploads.current?.abort();
      downloads.current?.abort();
    };
  }, [key, collection.datasetId, widget?.tableId, savedView]);

  const editField = table?.fields.find((field) => field.fieldId === editing?.fieldId),
    editRow = rows?.find((row) => row.id === editing?.rowId);
  const editDirty =
    !!editing &&
    !!editField &&
    !!editRow &&
    (editing.saving === true ||
      editing.notice !== undefined ||
      !draftsEqual(toDraft(editField, editRow.values[editField.fieldId]), editing.draft));
  const createDirty = creating !== null;
  const deleteDirty =
    deleting?.saving === true ||
    (deleting?.uncertain === true && !!rows?.some((row) => row.id === deleting.rowId));
  const dirty = editDirty || createDirty || deleteDirty || uploadingField !== null;

  useEffect(() => {
    props.onDirty(dirty);
    return () => props.onDirty(false);
  }, [dirty]);
  useEffect(() => {
    if (editing || !refocus.current) return;
    cells.current.get(refocus.current)?.focus();
    refocus.current = null;
  }, [editing]);

  const close = () => {
    cancelUploads();
    if (editing) refocus.current = `${editing.rowId}:${editing.fieldId}`;
    setEditing(null);
  };

  const save = async (edit: Editing, field: Field, value = fromDraft(field, edit.draft)) => {
    if (!described || !table) return;
    if (field.type === "number" && typeof value === "number" && !Number.isFinite(value))
      return setEditing({ ...edit, notice: "Enter a number" });
    const attempt =
      edit.attempt && JSON.stringify(edit.attempt.value) === JSON.stringify(value)
        ? edit.attempt
        : {
            datasetId: collection.datasetId,
            tableId: table.tableId,
            recordId: edit.rowId,
            fieldId: field.fieldId,
            value,
            expectedVersion: edit.version,
            revision: described.revision,
            revisionSha256: described.revisionSha256,
            idempotencyKey: crypto.randomUUID(),
          };
    writes.current?.abort();
    const controller = (writes.current = new AbortController());
    const sending: Editing = { ...edit, saving: true, attempt };
    setTableNotice(null);
    setEditing(sending);
    let answer: Answer;
    try {
      answer = (await call(
        target,
        "collectionEdit",
        attempt,
        controller.signal,
        props.onRefused,
      )) as Answer;
    } catch {
      if (controller.signal.aborted) return;
      return setEditing({ ...sending, saving: false, notice: "uncertain" });
    }
    if (controller.signal.aborted) return;
    if (answer.saved && typeof answer.saved.version === "number") {
      const { version, priorValue } = answer.saved;
      setRows(
        (current) =>
          current?.map((each) =>
            each.id === edit.rowId && version >= each.version
              ? { ...each, version, values: { ...each.values, [field.fieldId]: attempt.value } }
              : each,
          ) ?? null,
      );
      setSaved({
        rowId: edit.rowId,
        field,
        version,
        ...(field.reversible && answer.saved.priorValue !== undefined
          ? { undo: { value: priorValue ?? null } }
          : {}),
      });
      refocus.current = `${edit.rowId}:${field.fieldId}`;
      setEditing(null);
      return;
    }
    if (answer.rulesChanged) {
      setEditing({
        ...sending,
        saving: false,
        attempt: undefined,
        notice: "The Collection's rules changed. Check the value and save again.",
      });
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
    if (!table) return;
    writes.current?.abort();
    const controller = (writes.current = new AbortController());
    const update = (change: Partial<Editing>) =>
      setEditing((open) =>
        open?.rowId === edit.rowId && open.fieldId === edit.fieldId ? { ...open, ...change } : open,
      );
    try {
      const page = await call(
        target,
        "collectionRecords",
        {
          datasetId: collection.datasetId,
          tableId: table.tableId,
          recordId: edit.rowId,
        },
        controller.signal,
        props.onRefused,
      );
      if (controller.signal.aborted) return;
      const current = (page.rows as Row[] | undefined)?.[0];
      if (!current) return update({ notice: "gone" });
      setRows((list) => list?.map((row) => (row.id === current.id ? current : row)) ?? null);
      update({ version: current.version, attempt: undefined, notice: undefined });
    } catch {
      if (!controller.signal.aborted) {
        update({ notice: "dohc could not load the current row. Try again." });
      }
    }
  };

  const submitCreate = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!described || !table || !creating || creating.saving) return;
    const wasUncertain = creating.uncertain === true;
    let attempt: CreateAttempt;
    if (wasUncertain && creating.attempt) {
      attempt = creating.attempt;
    } else {
      const values: Record<string, unknown> = {};
      for (const field of supportedCreateFields) {
        const value = fromDraft(field, creating.drafts[field.fieldId] ?? "");
        if (field.type === "number" && typeof value === "number" && !Number.isFinite(value)) {
          return setCreating({ ...creating, notice: `Enter a number for ${field.name}` });
        }
        if (
          field.required &&
          (value === null || value === "" || (Array.isArray(value) && value.length === 0))
        ) {
          return setCreating({ ...creating, notice: `${field.name} is required.` });
        }
        values[field.fieldId] = value;
      }
      const serialized = JSON.stringify(values);
      attempt =
        creating.attempt && creating.attempt.serialized === serialized
          ? creating.attempt
          : {
              serialized,
              args: {
                datasetId: collection.datasetId,
                tableId: table.tableId,
                values,
                revision: described.revision,
                revisionSha256: described.revisionSha256,
                idempotencyKey: crypto.randomUUID(),
              },
            };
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
    let answer: Answer;
    try {
      answer = (await call(
        target,
        "collectionCreate",
        attempt.args,
        controller.signal,
        props.onRefused,
      )) as Answer;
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
    if (answer.rulesChanged) {
      if (wasUncertain) {
        setCreating(null);
        setTableNotice(
          "The Collection's rules changed while retrying an unconfirmed save. Check the table before adding the record again.",
        );
      } else {
        setCreating({
          ...sending,
          saving: false,
          uncertain: false,
          attempt: undefined,
          notice: "The Collection's rules changed. Check the values and save again.",
        });
      }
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
    if (!described || !table || item.saving) return;
    const wasUncertain = item.uncertain === true;
    const attempt: DeleteAttempt = item.attempt ?? {
      datasetId: collection.datasetId,
      tableId: table.tableId,
      recordId: item.rowId,
      expectedVersion: item.version,
      revision: described.revision,
      revisionSha256: described.revisionSha256,
      idempotencyKey: crypto.randomUUID(),
    };
    writes.current?.abort();
    const controller = (writes.current = new AbortController());
    const sending: Deleting = { ...item, saving: true, notice: undefined, attempt };
    setTableNotice(null);
    setDeleting(sending);
    let answer: Answer;
    try {
      answer = (await call(
        target,
        "collectionDelete",
        attempt,
        controller.signal,
        props.onRefused,
      )) as Answer;
    } catch {
      if (controller.signal.aborted) return;
      return setDeleting({
        ...sending,
        saving: false,
        uncertain: true,
        notice: "dohc could not confirm the delete. Try again.",
      });
    }
    if (controller.signal.aborted) return;
    if (answer.saved) {
      setRows((current) => current?.filter((row) => row.id !== item.rowId) ?? null);
      setDeleting(null);
      setSaved(null);
      return;
    }
    if (answer.rulesChanged) {
      setDeleting(null);
      setTableNotice(
        wasUncertain
          ? "The Collection's rules changed while retrying an unconfirmed delete. Check the table before trying again."
          : "The Collection's rules changed. Check the refreshed table before deleting.",
      );
      return void load();
    }
    const refused = answer.refused;
    if (refused?.code === "stale_record" || refused?.code === "not_found") {
      setDeleting(null);
      setTableNotice(
        refused.code === "stale_record"
          ? "This row changed since it loaded. Review the refreshed row and choose Delete again."
          : "This row is already gone.",
      );
      return void load();
    }
    setDeleting({
      ...sending,
      saving: false,
      uncertain: false,
      attempt: undefined,
      notice: refused?.message ?? "dohc could not delete this row.",
    });
  };

  if (state === "loading" || state === "slow")
    return (
      <section className="content named-collection">
        {state === "slow" && <p role="status">Loading records…</p>}
      </section>
    );
  if (state === "failed")
    return (
      <section className="content named-collection">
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
        <p>This table can&apos;t open in a browser. Open it in the dohc app.</p>
      </section>
    );

  const renderFieldInput = (
    field: Pick<Field, "fieldId" | "name" | "type" | "options" | "relation">,
    draft: DraftValue,
    label: string,
    onChange: (next: DraftValue) => void,
    options?: { autoFocus?: boolean; disabled?: boolean },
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
      const currentFileId = typeof draft === "string" && draft !== "" ? draft : null;
      const busy = Boolean(options?.disabled) || uploadingField !== null;
      const fieldError = uploadError[field.fieldId];
      return (
        <div className="named-attachment-input">
          <input
            type="file"
            aria-label={label}
            disabled={busy}
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (!file || uploadingField !== null) return;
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
                  if (controller.signal.aborted || uploads.current !== controller) return;
                  if ("fileId" in res) {
                    setFiles((current) => ({
                      ...current,
                      [res.fileId]: file.name || "attachment",
                    }));
                    onChange(res.fileId);
                  } else if ("rulesChanged" in res) {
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
                  if (!controller.signal.aborted && uploads.current === controller) {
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
            }}
          />
          {uploadingField === field.fieldId && <span role="status">Uploading…</span>}
          {currentFileId && (
            <span className="named-attachment-current">
              <span>{files[currentFileId] ?? "Attached file"}</span>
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
          onChange={(next) => onChange(next)}
          onOptionLabels={(incoming) =>
            setRelations((current) => ({
              ...current,
              [field.fieldId]: { ...current[field.fieldId], ...incoming },
            }))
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

  const editor = (field: Field, row: Row, edit: Editing) => {
    const set = (draft: DraftValue) =>
      setEditing((current) =>
        current && !current.saving && current.rowId === row.id && current.fieldId === field.fieldId
          ? { ...current, draft, notice: undefined }
          : current,
      );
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
      if (!edit.saving)
        void save(edit, field, edit.notice === "uncertain" ? edit.attempt?.value : undefined);
    };
    const primaryField = table!.fields[0];
    const label = `${field.name}, ${shown(row.values[primaryField?.fieldId ?? ""], primaryField, files, relations) || "this row"}`;
    const notice = edit.notice && (NOTICES[edit.notice] ?? edit.notice);
    return (
      <form className="named-cell-editor" onSubmit={submit} onKeyDown={keys}>
        {renderFieldInput(field, edit.draft, label, set, {
          autoFocus: true,
          disabled: edit.saving,
        })}
        <button
          type="submit"
          className="handoff-button primary"
          disabled={edit.saving || uploadingField !== null}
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
            {edit.notice === "stale" && (
              <button type="button" className="named-link" onClick={() => void reloadRow(edit)}>
                Load current row
              </button>
            )}
          </p>
        )}
      </form>
    );
  };

  return (
    <section className="content named-collection" aria-label={collection.name}>
      <div className="named-collection-header">
        <h2>{collection.name}</h2>
        {!widget && described && described.tables.length > 1 && (
          <select
            aria-label="Table"
            value={tableId ?? ""}
            disabled={dirty}
            onChange={(event) => {
              cancelUploads();
              setSaved(null);
              setEditing(null);
              setCreating(null);
              setDeleting(null);
              void load(undefined, event.target.value);
            }}
          >
            {described.tables.map((entry) => (
              <option key={entry.tableId} value={entry.tableId}>
                {entry.name}
              </option>
            ))}
          </select>
        )}
        {table?.canCreate && !creating && (
          <button
            type="button"
            className="handoff-button primary"
            disabled={dirty || hasUnsupportedRequiredCreate}
            onClick={() => {
              cancelUploads();
              setSaved(null);
              setTableNotice(null);
              setEditing(null);
              setDeleting(null);
              setCreating({ drafts: initialCreateDrafts(supportedCreateFields) });
            }}
          >
            New record
          </button>
        )}
        <button
          className="handoff-button secondary"
          disabled={dirty}
          onClick={() => {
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
      {tableNotice && <p role="alert">{tableNotice}</p>}
      {creating && table && (
        <form
          className="named-create-form"
          aria-label={`New ${table.name} record`}
          onSubmit={(event) => void submitCreate(event)}
        >
          {supportedCreateFields.map((field, index) => (
            <div key={field.fieldId} className="named-create-field">
              <label>{field.name}</label>
              {renderFieldInput(
                field,
                creating.drafts[field.fieldId] ?? "",
                field.name,
                (next) =>
                  setCreating((current) =>
                    current && !current.saving && !current.uncertain
                      ? {
                          ...current,
                          notice: undefined,
                          drafts: { ...current.drafts, [field.fieldId]: next },
                        }
                      : current,
                  ),
                { autoFocus: index === 0, disabled: creating.saving || creating.uncertain },
              )}
            </div>
          ))}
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
              onClick={() => {
                cancelUploads();
                setCreating(null);
              }}
            >
              Cancel
            </button>
          </div>
          {creating.notice && <p role="alert">{creating.notice}</p>}
        </form>
      )}
      {saved && (
        <p role="status" className="named-collection-saved">
          Saved
          {saved.undo && (
            <button
              className="named-link"
              onClick={() => {
                const { rowId, field, version, undo } = saved;
                setSaved(null);
                void save(
                  { rowId, fieldId: field.fieldId, version, draft: toDraft(field, undo!.value) },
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
        <p>No records yet</p>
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
                {table.canDelete && <th scope="col">Actions</th>}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id}>
                  {table.fields.map((field) => {
                    const at = `${row.id}:${field.fieldId}`,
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
                        {editing?.rowId === row.id && editing.fieldId === field.fieldId ? (
                          editor(field, row, editing)
                        ) : field.editable && EDITORS.has(field.type) ? (
                          <div className={attachmentFileId ? "named-attachment-cell" : undefined}>
                            <button
                              ref={(cell) =>
                                void (cell ? cells.current.set(at, cell) : cells.current.delete(at))
                              }
                              className="named-cell"
                              aria-label={`Edit ${field.name}: ${text || "empty"}`}
                              disabled={dirty}
                              onClick={() => {
                                cancelUploads();
                                setSaved(null);
                                setTableNotice(null);
                                setDeleting(null);
                                setEditing({
                                  rowId: row.id,
                                  fieldId: field.fieldId,
                                  version: row.version,
                                  draft: toDraft(field, rawValue),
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
                  {table.canDelete && (
                    <td>
                      {deleting?.rowId === row.id ? (
                        <div className="named-delete-confirm">
                          <p>Delete this record? This cannot be undone.</p>
                          <button
                            type="button"
                            className="handoff-button danger"
                            disabled={deleting.saving}
                            onClick={() => void confirmDelete(deleting)}
                          >
                            {deleting.saving ? "Deleting…" : "Confirm delete"}
                          </button>
                          <button
                            type="button"
                            className="handoff-button secondary"
                            disabled={deleting.saving}
                            onClick={() => setDeleting(null)}
                          >
                            Cancel
                          </button>
                          {deleting.notice && <p role="alert">{deleting.notice}</p>}
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="named-link"
                          disabled={dirty}
                          onClick={() => {
                            setSaved(null);
                            setTableNotice(null);
                            setEditing(null);
                            setDeleting({ rowId: row.id, version: row.version });
                          }}
                        >
                          Delete
                        </button>
                      )}
                    </td>
                  )}
                </tr>
              ))}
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
