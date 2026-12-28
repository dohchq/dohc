import {
  COLLECTION_SCHEMA_REASON_CODES,
  type CollectionGetResult as CollectionGetResultContract,
  type CollectionListResult as CollectionListResultContract,
  type CollectionQueryCursor,
  type CollectionQueryFilter,
  type CollectionQueryResult as CollectionQueryResultContract,
  type CollectionQuerySort,
  type CollectionRecord,
  type CollectionSchema as CollectionSchemaContract,
  type CollectionSummary as CollectionSummaryContract,
  type CollectionValue,
  FIELD_VALUE_REASON_CODES,
  type FieldDefinition,
  OPTION_COLORS,
  type ViewDefinition,
} from "@dohc/workspace-contracts/collection";
import { MAX_SCHEMA_COLLECTION_ITEMS } from "@dohc/workspace-contracts/collection-values";
import { documentSearchTooLong } from "@dohc/workspace-contracts/document-views";
import { z } from "zod";
import { OPAQUE_ID, PATH_STRING, WORKSPACE_ID, WorkspaceIdPayload } from "./fields";

// ---- Collections ----
//
// list/get/query delegate to the engine's collection index through the
// workspace-engine client. Results are the engine's contract shapes from
// @dohc/workspace-contracts/collection, revalidated at this boundary like
// every other result. Values are JSON-shaped plus bigint, which Electron's
// structured clone carries across IPC intact.

// The engine rejects values deeper than MAX_COLLECTION_FIELD_VALUE_DEPTH (24,
// crates/dohc-engine-domain); 32 adds transport headroom and matches
// SDK_PARAMS_MAX_DEPTH and PRESENCE_STATE_MAX_DEPTH.
export const COLLECTION_VALUE_MAX_DEPTH = 32;

// Zod's recursive z.lazy union does not bound depth, so an iterative pre-check
// (mirroring sdkParamsIssue and presenceStateWithinCap) rejects a
// thousands-deep payload before the recursive parse can overflow the stack.
// A cycle keeps incrementing depth on every revisit, so the cap terminates it.
function collectionValueWithinDepth(root: unknown): boolean {
  const stack: { value: unknown; depth: number }[] = [{ value: root, depth: 0 }];
  while (stack.length > 0) {
    const { value, depth } = stack.pop()!;
    if (depth > COLLECTION_VALUE_MAX_DEPTH) return false;
    if (typeof value !== "object" || value === null) continue;
    const children = Array.isArray(value) ? value : Object.values(value as Record<string, unknown>);
    for (const child of children) {
      stack.push({ value: child, depth: depth + 1 });
    }
  }
  return true;
}

const CollectionValueNodeSchema: z.ZodType<CollectionValue> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number(),
    z.bigint(),
    z.string().max(100_000),
    z.array(CollectionValueNodeSchema).max(1_000),
    z.record(z.string().max(500), CollectionValueNodeSchema),
  ]),
);

const CollectionValueSchema: z.ZodType<CollectionValue> = z
  .unknown()
  .superRefine((value, ctx) => {
    if (collectionValueWithinDepth(value)) return;
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `collection value nesting exceeds ${COLLECTION_VALUE_MAX_DEPTH} levels`,
    });
  })
  .pipe(CollectionValueNodeSchema);

const CollectionSchemaReason = z.object({
  code: z.enum(COLLECTION_SCHEMA_REASON_CODES),
  path: z.string().max(4096),
});

// Shared by the summary and the details result: z.ZodType-annotated schemas
// have no .extend, so the shape is the reusable piece.
const collectionSummaryShape = {
  path: PATH_STRING,
  objectId: z.string().min(1).max(256),
  status: z.enum(["valid", "degraded"]),
  reasons: z.array(CollectionSchemaReason).max(MAX_SCHEMA_COLLECTION_ITEMS),
  omittedReasons: z.number().int().nonnegative().optional(),
} as const;

export const CollectionSummarySchema: z.ZodType<CollectionSummaryContract> =
  z.object(collectionSummaryShape);

const COLLECTION_NAME = z.string().min(1).max(200);

const ScalarFieldDefinitionSchema = z.object({
  name: COLLECTION_NAME,
  type: z.enum(["text", "number", "checkbox", "date", "person", "url", "button"]),
});
const SelectFieldDefinitionSchema = z.object({
  name: COLLECTION_NAME,
  type: z.enum(["select", "multi-select"]),
  options: z.array(z.string().max(500)).max(MAX_SCHEMA_COLLECTION_ITEMS),
  colors: z.record(z.string().max(500), z.enum(OPTION_COLORS)).optional(),
});
const RelationFieldDefinitionSchema = z.object({
  name: COLLECTION_NAME,
  type: z.literal("relation"),
  collection: PATH_STRING,
  many: z.boolean(),
});
export const CollectionFieldDefinitionSchema: z.ZodType<FieldDefinition> = z.union([
  SelectFieldDefinitionSchema,
  RelationFieldDefinitionSchema,
  ScalarFieldDefinitionSchema,
]);

const CollectionQuerySortSchema: z.ZodType<CollectionQuerySort> = z.object({
  field: COLLECTION_NAME,
  direction: z.enum(["asc", "desc"]),
});

const CollectionViewDefinitionSchema: z.ZodType<ViewDefinition> = z.object({
  name: COLLECTION_NAME,
  kind: z.enum(["table", "board", "calendar"]),
  groupBy: COLLECTION_NAME.nullable(),
  sort: z.array(CollectionQuerySortSchema).max(20),
  visibleFields: z.array(COLLECTION_NAME).max(MAX_SCHEMA_COLLECTION_ITEMS).nullable(),
  dateField: COLLECTION_NAME.nullable(),
});

export const CollectionSchemaSchema: z.ZodType<CollectionSchemaContract> = z.object({
  name: z.string().max(500).nullable(),
  description: z.string().max(5_000).nullable(),
  icon: z.string().max(500).optional(),
  fields: z.array(CollectionFieldDefinitionSchema).max(MAX_SCHEMA_COLLECTION_ITEMS),
  views: z.array(CollectionViewDefinitionSchema).max(MAX_SCHEMA_COLLECTION_ITEMS),
});

const CollectionFieldValueReason = z.object({
  code: z.enum(FIELD_VALUE_REASON_CODES),
  path: z.string().max(4096),
});

const CollectionIndexedValueValidation = z.union([
  z.object({ status: z.literal("valid") }),
  z.object({ status: z.literal("flagged"), reason: CollectionFieldValueReason }),
  z.object({ status: z.literal("untyped") }),
]);

const CollectionResolvedRelation = z.object({
  recordId: OPAQUE_ID,
  label: z.string().max(2_000),
});

const CollectionIndexedValueSchema = z.object({
  field: COLLECTION_NAME,
  value: CollectionValueSchema,
  validation: CollectionIndexedValueValidation,
  // The shared schema limit bounds both: a record carries at most one value
  // per schema field, and a relation resolves at most one label per target.
  resolvedRelations: z.array(CollectionResolvedRelation).max(MAX_SCHEMA_COLLECTION_ITEMS),
});

export const CollectionRecordSchema: z.ZodType<CollectionRecord> = z.object({
  id: OPAQUE_ID,
  path: PATH_STRING,
  conflicted: z.boolean(),
  values: z.array(CollectionIndexedValueSchema).max(MAX_SCHEMA_COLLECTION_ITEMS),
  creationDelivery: z.enum(["pending", "offline", "accepted", "refused"]).optional(),
  creationRefusal: z.string().optional(),
  creationCanDiscard: z.boolean().optional(),
});

const CollectionRecordGroupSchema = z.object({
  value: CollectionValueSchema,
  records: z.array(CollectionRecordSchema),
});

const CollectionQueryCursorSchema: z.ZodType<CollectionQueryCursor> = z.object({
  sortValues: z.array(z.object({ present: z.boolean(), value: CollectionValueSchema })).max(20),
  recordPath: PATH_STRING,
  recordId: OPAQUE_ID,
});

const CollectionQueryFilterSchema: z.ZodType<CollectionQueryFilter> = z.object({
  field: COLLECTION_NAME,
  operator: z.enum(["equals", "contains"]),
  value: CollectionValueSchema,
});

export const ListCollectionsPayload = WorkspaceIdPayload;
export type ListCollectionsPayload = z.infer<typeof ListCollectionsPayload>;

// `unclaimedDatasetFolders`: folders whose dataset.json names no Collection on this computer, as a deleted one leaves.
export type ListCollectionsResult = CollectionListResultContract & {
  unclaimedDatasetFolders: string[];
};
export const ListCollectionsResult: z.ZodType<ListCollectionsResult> = z.object({
  collections: z.array(CollectionSummarySchema).max(10_000),
  unclaimedDatasetFolders: z.array(z.string().max(4096)).max(10_000),
});

export const GetCollectionPayload = z.object({
  workspaceId: WORKSPACE_ID,
  collectionPath: PATH_STRING,
});
export type GetCollectionPayload = z.infer<typeof GetCollectionPayload>;

export const GetCollectionResult: z.ZodType<CollectionGetResultContract> = z.object({
  ...collectionSummaryShape,
  schema: CollectionSchemaSchema,
  recordCount: z.number().int().nonnegative(),
});
export type GetCollectionResult = CollectionGetResultContract;

export const QueryCollectionRecordsPayload = z.object({
  workspaceId: WORKSPACE_ID,
  collectionPath: PATH_STRING,
  filter: CollectionQueryFilterSchema.optional(),
  sort: z.array(CollectionQuerySortSchema).max(20).optional(),
  groupBy: COLLECTION_NAME.optional(),
  search: z
    .string()
    .superRefine((search, context) => {
      const tooLong = documentSearchTooLong(search);
      if (tooLong) context.addIssue({ code: "custom", message: tooLong });
    })
    .optional(),
  resolveRelations: z.boolean().optional(),
  limit: z.number().int().min(1).max(1_000).optional(),
  cursor: CollectionQueryCursorSchema.optional(),
});
export type QueryCollectionRecordsPayload = z.infer<typeof QueryCollectionRecordsPayload>;

export const QueryCollectionRecordsResult: z.ZodType<CollectionQueryResultContract> = z.object({
  collection: CollectionSummarySchema,
  records: z.array(CollectionRecordSchema),
  groups: z.array(CollectionRecordGroupSchema).nullable(),
  nextCursor: CollectionQueryCursorSchema.nullable(),
});
export type QueryCollectionRecordsResult = CollectionQueryResultContract;

export const CreateCollectionRecordPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    collectionPath: PATH_STRING,
    name: z.string().min(1).max(200),
    recordId: z
      .string()
      .regex(/^rec_[a-z2-7]{26}$/)
      .optional(),
  })
  .strict();
export type CreateCollectionRecordPayload = z.infer<typeof CreateCollectionRecordPayload>;

export const CollectionRulesChangedEvent = z.strictObject({
  workspaceId: WORKSPACE_ID,
  datasetId: z.uuid(),
});
export type CollectionRulesChangedEvent = z.infer<typeof CollectionRulesChangedEvent>;

export const CollectionRecordsChangedEvent = CollectionRulesChangedEvent;

// No Collection: the saved Collections list changed.
export const CollectionCopyChangedEvent = z.strictObject({
  workspaceId: WORKSPACE_ID,
  datasetId: z.uuid().optional(),
});
