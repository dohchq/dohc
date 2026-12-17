import { parseAppBackendJson, type AppBackendJson } from "@dohc/security-contract/app-backend";
import type { DatasetColumnField } from "@dohc/security-contract/dataset";
import { z } from "zod";

export const MAX_OFFLINE_WRITES_PER_TABLE = 200;
export const MAX_OFFLINE_WRITES_BYTES = 512 * 1024;

const AppBackendJsonSchema: z.ZodType<AppBackendJson> = z.unknown().transform((value, ctx) => {
  try {
    return parseAppBackendJson(value);
  } catch (error) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: error instanceof Error ? error.message : "Invalid JSON value.",
    });
    return z.NEVER;
  }
});

const OfflineFieldSchema: z.ZodType<Omit<DatasetColumnField, "sqlColumn">> = z
  .object({
    fieldId: z.string().min(1).max(200),
    name: z.string().min(1).max(200),
    type: z.enum([
      "text",
      "number",
      "checkbox",
      "date",
      "select",
      "multi-select",
      "url",
      "relation",
      "attachment",
      "vector",
    ]),
    required: z.boolean(),
    unique: z.boolean(),
    generated: z.literal("record-id").optional(),
    default: AppBackendJsonSchema.optional(),
    options: z.array(z.string()).optional(),
    relation: z
      .object({
        datasetId: z.string().min(1).max(200),
        tableId: z.string().min(1).max(200),
        fieldId: z.string().min(1).max(200),
        many: z.boolean(),
      })
      .strict()
      .optional(),
    dimensions: z.number().int().positive().optional(),
  })
  .strict();

const PersistedSentRequestSchema = z
  .object({
    workspaceId: z.string().min(1).max(200),
    datasetId: z.string().min(1).max(200),
    revision: z.number().int().nonnegative(),
    revisionSha256: z.string().min(1).max(200),
    operationId: z.string().min(1).max(200),
    input: AppBackendJsonSchema,
    idempotencyKey: z.string().uuid(),
  })
  .strict();

export const PersistedOfflineWriteSchema = z
  .object({
    key: z.string().uuid(),
    kind: z.enum(["edit", "create", "delete"]),
    record: z
      .object({
        id: z.union([z.string(), z.number()]),
        key: z.string(),
      })
      .strict()
      .nullable(),
    name: z.string().max(1050).optional(),
    operationId: z.string().min(1).max(200),
    values: z.record(
      z.string().min(1).max(200),
      z
        .object({
          value: AppBackendJsonSchema,
          under: OfflineFieldSchema,
        })
        .strict(),
    ),
    baseVersion: z.number().int().nonnegative(),
    sent: z.number().int().nonnegative().optional(),
    uncertain: z.literal(true).optional(),
    sentRequest: PersistedSentRequestSchema.optional(),
    label: z.string().min(1).max(200),
    undo: z.boolean(),
  })
  .strict();

export type PersistedOfflineWrite = z.infer<typeof PersistedOfflineWriteSchema>;

export const OfflineCollectionWritesReadResult = z
  .object({
    writes: z.array(PersistedOfflineWriteSchema).max(MAX_OFFLINE_WRITES_PER_TABLE),
    hostEpochMismatch: z.boolean(),
    serverOnline: z.boolean(),
  })
  .strict();

export type OfflineCollectionWritesRead = z.infer<typeof OfflineCollectionWritesReadResult>;
