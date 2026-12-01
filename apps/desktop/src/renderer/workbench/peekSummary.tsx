import type { CollectionSchema, CollectionValue, FieldDefinition } from "@dohc/workspace-contracts";
import { groupedNumber, shortDate } from "@dohc/collection-views/values";
import { displayFrontmatterValue, parseFrontmatter } from "../markdown/frontmatter";
import { stripMarkdown } from "../markdown/stripMarkdown";
import { basenameOf } from "../path";
import { ObjectGlyph } from "../ui/KindGlyph";

const MAX_EXCERPT_CHARS = 160;
const MAX_FIELD_VALUE_CHARS = 60;
const MAX_SUMMARY_FIELDS = 3;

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
  const title = displayFrontmatterValue(meta.title ?? meta.Title).trim() || fallbackName;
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
