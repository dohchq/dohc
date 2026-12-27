import { IDENTITY_HUES } from "./agentHues";

export const COLLECTION_SCHEMA_FILENAME = "collection.yaml";
export const RECORD_ID_FRONTMATTER_KEY = "id";

/** The non-root folder of a Document Collection placed by its schema file. */
export function documentCollectionFolder(path: string): string | null {
  const suffix = "/" + COLLECTION_SCHEMA_FILENAME;
  return path.endsWith(suffix) ? path.slice(0, -suffix.length) || null : null;
}

export const COLLECTION_FIELD_TYPES = [
  "text",
  "number",
  "checkbox",
  "date",
  "select",
  "multi-select",
  "person",
  "relation",
  "url",
  "button",
] as const;
export type CollectionFieldType = (typeof COLLECTION_FIELD_TYPES)[number];

interface ScalarFieldDefinition {
  name: string;
  type: "text" | "number" | "checkbox" | "date" | "person" | "url";
}

/** The colors an option can take. Each names one of the app's identity hues. */
export const OPTION_COLORS = ["gray", ...IDENTITY_HUES] as const;
export type OptionColor = (typeof OPTION_COLORS)[number];

interface SelectFieldDefinition {
  name: string;
  type: "select" | "multi-select";
  options: string[];
  colors?: Record<string, OptionColor>;
}

export interface RelationFieldDefinition {
  name: string;
  type: "relation";
  collection: string;
  many: boolean;
}

/** Shows a button on each record. It stores no value. */
interface ButtonFieldDefinition {
  name: string;
  type: "button";
}

/** The color chosen for an option, if any. Own keys only, so an option named "constructor" has none. */
export function chosenOptionColor(
  colors: Readonly<Record<string, OptionColor>> | undefined,
  option: string,
): OptionColor | undefined {
  return colors !== undefined && Object.hasOwn(colors, option) ? colors[option] : undefined;
}

export type FieldDefinition =
  | ScalarFieldDefinition
  | SelectFieldDefinition
  | RelationFieldDefinition
  | ButtonFieldDefinition;

export type ViewKind = "table" | "board" | "calendar";
type ViewSortDirection = "asc" | "desc";

export interface ViewSort {
  field: string;
  direction: ViewSortDirection;
}

export interface ViewDefinition {
  name: string;
  kind: ViewKind;
  groupBy: string | null;
  sort: ViewSort[];
  visibleFields: string[] | null;
  dateField: string | null;
}

export const COLLECTION_ICON_MAX_LENGTH = 64;

export function normalizeCollectionIcon(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= COLLECTION_ICON_MAX_LENGTH ? trimmed : undefined;
}

export interface CollectionSchema {
  name: string | null;
  description: string | null;
  icon?: string;
  fields: FieldDefinition[];
  views: ViewDefinition[];
}

export const COLLECTION_SCHEMA_REASON_CODES = [
  "invalid-yaml",
  "root-not-mapping",
  "unsupported-version",
  "invalid-version",
  "root-collection-unsupported",
  "unknown-property",
  "expected-text",
  "expected-mapping",
  "expected-sequence",
  "expected-boolean",
  "missing-property",
  "unknown-field-type",
  "unknown-view-kind",
  "invalid-sort-direction",
  "empty-value",
  "duplicate-value",
  "field-name-collision",
  "reserved-field-name",
  "invalid-relation-target",
  "unknown-field-reference",
  "schema-collection-limit-exceeded",
  "record-too-large-for-adoption",
  "unsupported-field-reference",
  "unknown-option-color",
  "unknown-option-reference",
] as const;

type CollectionSchemaReasonCode = (typeof COLLECTION_SCHEMA_REASON_CODES)[number];

export interface CollectionSchemaReason {
  code: CollectionSchemaReasonCode;
  path: string;
}

export function collectionVersionError(
  reasons: readonly CollectionSchemaReason[],
  file = COLLECTION_SCHEMA_FILENAME,
  reader: "dohc" | "sync service" = "dohc",
): string | null {
  if (reasons.some((reason) => reason.code === "unsupported-version")) {
    return `${file} uses a newer version. Update ${reader === "sync service" ? "the sync service" : "dohc"} to read this file.`;
  }
  if (reasons.some((reason) => reason.code === "invalid-version")) {
    return `${file} has an invalid version. Set version to 1.`;
  }
  return null;
}

/** Why a page cannot show the Collection that `file` describes, or null when it can. */
export function collectionReadError(
  reasons: readonly CollectionSchemaReason[],
  file = COLLECTION_SCHEMA_FILENAME,
): string | null {
  const versionError = collectionVersionError(reasons, file);
  if (versionError) return versionError;
  if (reasons.some((reason) => reason.code === "invalid-yaml"))
    return `${file} is not valid YAML, so dohc cannot read this Collection's fields. Fix the file, then choose Try again.`;
  if (reasons.some((reason) => reason.code === "root-not-mapping"))
    return `${file} does not list this Collection's fields as name: value lines. Fix the file, then choose Try again.`;
  return null;
}

export interface CollectionSchemaParseResult {
  status: "valid" | "degraded";
  schema: CollectionSchema;
  reasons: CollectionSchemaReason[];
}

export const FIELD_VALUE_REASON_CODES = [
  "expected-text",
  "expected-number",
  "number-not-finite",
  "unsupported-tag",
  "value-depth-exceeded",
  "expected-boolean",
  "expected-sequence",
  "invalid-date",
  "unknown-option",
  "duplicate-value",
  "empty-person-id",
  "invalid-record-id",
  "invalid-url",
  "expected-empty",
] as const;

export type FieldValueReasonCode = (typeof FIELD_VALUE_REASON_CODES)[number];

interface FieldValueReason {
  code: FieldValueReasonCode;
  path: string;
}

export type FieldValueValidation =
  | { status: "valid" }
  | { status: "flagged"; reason: FieldValueReason };

export type CollectionValue =
  | null
  | boolean
  | number
  | bigint
  | string
  | CollectionValue[]
  | { [key: string]: CollectionValue };

type CollectionStatus = CollectionSchemaParseResult["status"];

export interface CollectionSummary {
  path: string;
  /** The object id of its collection.yaml. It names the Collection wherever the Collection moves. */
  objectId: string;
  status: CollectionStatus;
  reasons: CollectionSchemaReason[];
  /**
   * How many degradation reasons a byte-bounded `collections.list` page
   * dropped from `reasons`. Absent when the list is complete; the full list
   * stays readable through `collections.get`.
   */
  omittedReasons?: number;
}

export interface CollectionGetResult extends CollectionSummary {
  schema: CollectionSchema;
  recordCount: number;
}

type CollectionIndexedValueValidation = FieldValueValidation | { status: "untyped" };

interface CollectionResolvedRelation {
  recordId: string;
  label: string;
}

export interface CollectionIndexedValue {
  field: string;
  value: CollectionValue;
  validation: CollectionIndexedValueValidation;
  resolvedRelations: CollectionResolvedRelation[];
}

export interface CollectionRecord {
  id: string;
  path: string;
  conflicted: boolean;
  values: CollectionIndexedValue[];
  /** Present for a received share's locally created record. Acceptance is a relay receipt. */
  creationDelivery?: "pending" | "offline" | "accepted" | "refused";
  creationRefusal?: string;
  creationCanDiscard?: boolean;
}

export interface CollectionRecordGroup {
  value: CollectionValue;
  records: CollectionRecord[];
}

type CollectionFilterOperator = "equals" | "contains";

export interface CollectionQueryFilter {
  field: string;
  operator: CollectionFilterOperator;
  value: CollectionValue;
}

export type CollectionQuerySort = ViewSort;

interface OptionalCollectionValue {
  present: boolean;
  value: CollectionValue;
}

export interface CollectionQueryCursor {
  sortValues: OptionalCollectionValue[];
  recordPath: string;
  recordId: string;
}

export interface CollectionListResult {
  collections: CollectionSummary[];
}

export interface CollectionGetParams {
  collectionPath: string;
}

export interface CollectionQueryParams {
  collectionPath: string;
  filter?: CollectionQueryFilter;
  sort?: CollectionQuerySort[];
  groupBy?: string;
  /** Words to find, ignoring case, in record names and text, url and select fields. */
  search?: string;
  resolveRelations?: boolean;
  limit?: number;
  cursor?: CollectionQueryCursor;
}

export interface CollectionQueryResult {
  collection: CollectionSummary;
  records: CollectionRecord[];
  groups: CollectionRecordGroup[] | null;
  nextCursor: CollectionQueryCursor | null;
}

export interface CollectionGetRecordParams {
  collectionPath: string;
  recordId: string;
  historyLimit: number;
  beforeHistoryId?: number;
}

type CollectionChangeActorKind = "human" | "agent" | "automation";

/**
 * The automation run a write came from: the claim it ran for, and the
 * automation's name when it ran. The claim names a run only on the computer
 * that ran it; the name stays readable after the automation changes or goes.
 */
export type AutomationRunAttribution = {
  claimId: string;
  automationName: string;
};

/** Owner-only live provenance. The public principal is distinct from a direct write's private principal. */
interface CollectionLiveLinkAuthor {
  kind: "link";
  grantId: string;
  grantGeneration: number;
  publicPrincipalId: string;
}

interface CollectionFieldHistoryEntry {
  historyId: number;
  field: string;
  previous: OptionalCollectionValue;
  next: OptionalCollectionValue;
  authorOriginId: string | null;
  /** Declared actor kind, `null` for an unattributed write. */
  actorKind: CollectionChangeActorKind | null;
  /** The principal the actor acted for, `null` when undeclared. */
  onBehalfOf: string | null;
  /** Automation-chain depth, `null` for an unattributed write. */
  depth: number | null;
  recordedAtMs: number;
  /** The run an automation's write came from, `null` for any other write and for one recorded without its run. */
  automationRun: AutomationRunAttribution | null;
  /** Owner-only attribution from an accepted live Edit link frame. */
  linkAuthor: CollectionLiveLinkAuthor | null;
}

export interface CollectionGetRecordResult {
  collection: CollectionSummary;
  record: CollectionRecord;
  history: CollectionFieldHistoryEntry[];
  /**
   * Exclusive continuation cursor: pass as `beforeHistoryId` to read the next
   * newest-first history page. `null` when this page reached the oldest entry.
   */
  nextBeforeHistoryId: number | null;
}
