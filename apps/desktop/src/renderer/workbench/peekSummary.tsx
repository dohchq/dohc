import { useRef } from "react";
import type { CollectionSchema, CollectionValue, FieldDefinition } from "@dohc/workspace-contracts";
import { groupedNumber, shortDate } from "@dohc/collection-views/values";
import { TriangleAlert } from "lucide-react";
import { isTransientPeekReadError } from "../../ipc/errorWords";
import { displayFrontmatterValue, parseFrontmatter } from "../markdown/frontmatter";
import { stripMarkdown } from "../markdown/stripMarkdown";
import { basenameOf, dirnameOf, sharedNameFolders } from "../path";
import {
  display,
  isGeneratedRecordIdField,
  type TransactionalField,
  type TransactionalRow,
} from "../transactionalCollectionModel";
import { recordName } from "../transactionalVisualQueries";
import { SecondaryButton } from "../ui/controls";
import { ObjectGlyph } from "../ui/KindGlyph";
import { usePeekCardInteractive } from "../ui/PeekCard";

const MAX_EXCERPT_CHARS = 160;
const MAX_FIELD_VALUE_CHARS = 60;
const MAX_SUMMARY_FIELDS = 3;
export const MAX_PEEK_COLLECTIONS = 3;

export interface PeekFieldRow {
  label: string;
  value: string;
}

const truncate = (text: string, limit: number) =>
  text.length <= limit ? text : `${text.slice(0, limit - 1).trimEnd()}…`;

export const collectionDisplayName = (
  schema: Pick<CollectionSchema, "name"> | null | undefined,
  collectionPath: string,
) => schema?.name?.trim() || basenameOf(collectionPath) || collectionPath;

export function frontmatterTitle(meta: Record<string, unknown>, fallback: string): string {
  for (const key of ["title", "Title", "name", "Name"]) {
    const value = displayFrontmatterValue(meta[key]).trim();
    if (value) return value;
  }
  return fallback;
}

export function extractMarkdownPeek(rawText: string, fallbackName: string) {
  const { meta, body } = parseFrontmatter(rawText);
  const title = frontmatterTitle(meta, fallbackName);
  const lines = stripMarkdown(body)
    .text.split(/\r?\n/u)
    .map((line) => line.replace(/\s+/gu, " ").trim())
    .filter(Boolean);
  if (lines[0]?.toLowerCase() === title.toLowerCase()) lines.shift();
  return { title, excerpt: truncate(lines.join(" "), MAX_EXCERPT_CHARS), meta };
}

function formatSummaryValue(
  field: FieldDefinition,
  value: CollectionValue,
  personLabel?: (userId: string) => string | null,
): string | null {
  if (value === null || field.type === "button" || field.type === "relation") return null;
  if (field.type === "person") {
    const name = typeof value === "string" && value.trim() ? personLabel?.(value) : null;
    return name ? truncate(name, MAX_FIELD_VALUE_CHARS) : null;
  }
  if (field.type === "checkbox") return value === true ? "Yes" : null;
  if (field.type === "date")
    return typeof value === "string" && value.trim() ? shortDate(value.trim()) : null;
  if (field.type === "number")
    return typeof value === "number" || typeof value === "bigint" ? groupedNumber(value) : null;
  if (field.type === "multi-select") {
    const items = Array.isArray(value)
      ? value
          .filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
          .slice(0, 3)
      : [];
    return items.length > 0 ? truncate(items.join(", "), MAX_FIELD_VALUE_CHARS) : null;
  }
  const text = typeof value === "string" ? value.trim() : "";
  return text ? truncate(text, MAX_FIELD_VALUE_CHARS) : null;
}

export function summarizeRecordFields(
  schema: CollectionSchema,
  values: ReadonlyMap<string, CollectionValue>,
  personLabel?: (userId: string) => string | null,
): PeekFieldRow[] {
  const rows: PeekFieldRow[] = [];
  for (const field of schema.fields) {
    if (rows.length >= MAX_SUMMARY_FIELDS) break;
    const lowered = field.name.toLowerCase();
    if (lowered === "title" || lowered === "name") continue;
    const raw = values.get(field.name);
    if (raw === undefined) continue;
    const formatted = formatSummaryValue(field, raw, personLabel);
    if (formatted !== null) rows.push({ label: field.name, value: formatted });
  }
  return rows;
}

export function frontmatterValueMap(
  meta: Record<string, unknown>,
): ReadonlyMap<string, CollectionValue> {
  const map = new Map<string, CollectionValue>();
  for (const [key, value] of Object.entries(meta)) {
    if (
      value === null ||
      Array.isArray(value) ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean" ||
      typeof value === "bigint"
    ) {
      map.set(key, value as CollectionValue);
    }
  }
  return map;
}

export function PeekLoading() {
  return <span className="dohc-reveal-if-slow text-subtle">Loading…</span>;
}

export function PeekUnavailable({ message }: { message: string }) {
  return (
    <>
      <span className="font-medium text-muted">Unavailable</span>
      <span className="text-muted">{message}</span>
    </>
  );
}

export function PeekReadError(props: {
  message?: string;
  retrying?: boolean;
  onRetry: () => void;
}) {
  usePeekCardInteractive(true);
  const retrying = props.retrying === true;
  return (
    <span className="flex flex-col items-start gap-2" data-testid="peek-read-error">
      <span className="inline-flex items-start gap-1.5 text-[12px] leading-4 text-muted">
        <TriangleAlert size={12} aria-hidden className="mt-0.5 shrink-0 text-danger" />
        <span>{props.message ?? "dohc could not load this preview."}</span>
      </span>
      <SecondaryButton
        size="row"
        aria-disabled={retrying || undefined}
        onClick={() => {
          if (!retrying) props.onRetry();
        }}
      >
        {retrying ? "Trying again…" : "Try again"}
      </SecondaryButton>
    </span>
  );
}

export function useTransientPeekError(
  key: string,
  query: { error: unknown; pending: boolean; value: unknown },
): boolean {
  const ref = useRef({ key, active: false });
  if (ref.current.key !== key) ref.current = { key, active: false };
  if (query.error) ref.current.active = isTransientPeekReadError(query.error);
  else if (!query.pending) ref.current.active = false;
  return ref.current.active;
}

export function summarizeTransactionalRecord(
  visibleFields: readonly TransactionalField[],
  row: TransactionalRow,
): { name: string; fields: PeekFieldRow[] } {
  const nonGenerated = visibleFields.filter((field) => !isGeneratedRecordIdField(field));
  const summaryFields = nonGenerated.length > 0 ? nonGenerated : visibleFields;
  const nameFieldId = summaryFields.find(
    (f) =>
      f.type === "text" &&
      typeof row.values[f.fieldId] === "string" &&
      String(row.values[f.fieldId]).trim() !== "",
  )?.fieldId;
  const rows: PeekFieldRow[] = [];
  for (const field of summaryFields) {
    if (rows.length >= MAX_SUMMARY_FIELDS) break;
    if (field.fieldId === nameFieldId || field.type === "attachment" || field.type === "relation")
      continue;
    const raw = row.values[field.fieldId];
    if (raw === undefined || raw === null) continue;
    const formatted =
      formatSummaryValue(
        { name: field.name, type: field.type } as FieldDefinition,
        raw as CollectionValue,
      ) ??
      (typeof raw === "object" && !Array.isArray(raw)
        ? truncate(display(raw).trim(), MAX_FIELD_VALUE_CHARS)
        : null);
    if (formatted) rows.push({ label: field.name, value: formatted });
  }
  return { name: recordName(row, summaryFields), fields: rows };
}

export function formatDeclaredCollections(declared?: {
  datasetPaths: readonly string[];
  collectionPaths: readonly string[];
}): string[] {
  if (!declared) return [];
  const rawPaths = new Set<string>([
    ...declared.datasetPaths.map((path) => dirnameOf(path) || "Workspace"),
    ...declared.collectionPaths.filter(Boolean),
  ]);
  const items = [...rawPaths]
    .sort()
    .map((path) => ({ path, name: path === "Workspace" ? path : basenameOf(path) || path }));
  const shared = sharedNameFolders(items);
  return items.map((item) => {
    const folder = shared.get(item.path);
    return folder ? `${item.name} (${folder})` : item.name;
  });
}

export function PeekRecordContent(props: {
  name: string;
  collectionName: string;
  fields?: readonly PeekFieldRow[];
  excerpt?: string;
  hint?: string;
}) {
  return (
    <>
      <span className="font-medium text-ink">{props.name}</span>
      <span className="inline-flex items-center gap-1 text-muted">
        <ObjectGlyph kind="collection" size={12} className="text-subtle" />
        <span className="truncate">{props.collectionName}</span>
      </span>
      {props.fields && props.fields.length > 0 ? (
        <span className="mt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5 text-[12px]">
          {props.fields.map((row) => (
            <span key={row.label} className="contents">
              <span className="truncate text-subtle">{row.label}</span>
              <span className="truncate text-ink">{row.value}</span>
            </span>
          ))}
        </span>
      ) : null}
      {props.excerpt ? <span className="mt-1 line-clamp-2 text-muted">{props.excerpt}</span> : null}
      {props.hint ? <span className="text-subtle">{props.hint}</span> : null}
    </>
  );
}
