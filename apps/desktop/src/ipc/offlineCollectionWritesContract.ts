import { parseAppBackendJson, type AppBackendJson } from "@dohc/security-contract/app-backend";
import type { DatasetColumnField } from "@dohc/security-contract/dataset";
import { z } from "zod";

export const MAX_OFFLINE_WRITES_PER_TABLE = 200;
export const MAX_OFFLINE_WRITES_BYTES = 512 * 1024;
/** The most main reads back. A kept change can still take its request, and changes from the older file can still move in, past the limit for new ones. */
export const MAX_OFFLINE_WRITES_FILE_BYTES = 4 * 1024 * 1024;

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

/** A change as the older file kept it: no number of its own. */
export const PersistedOfflineWriteV1Schema = z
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

const NumberedWriteSchema = PersistedOfflineWriteV1Schema.extend({
  /** Rises with each change the person made, so a restart keeps their order. */
  id: z.number().int().positive(),
});
const sameKey = (write: { key: string; sentRequest?: { idempotencyKey: string } | undefined }) =>
  !write.sentRequest || write.sentRequest.idempotencyKey === write.key;

export const PersistedOfflineWriteSchema = NumberedWriteSchema.refine(sameKey, {
  message: "A change's request must carry its key.",
});

export type PersistedOfflineWrite = z.infer<typeof PersistedOfflineWriteSchema>;

/** A change as main keeps it, with the server's epoch when main first heard of it, or null when it knew none. */
export const KeptOfflineWriteSchema = NumberedWriteSchema.extend({
  hostEpoch: z.string().nullable(),
}).refine(sameKey, { message: "A change's request must carry its key." });

export type KeptOfflineWrite = z.infer<typeof KeptOfflineWriteSchema>;

/** What changed since main last answered. `kept`: main already has the change, so one it no longer finds was settled elsewhere. */
export const OfflineCollectionWritesDelta = z
  .object({
    put: z
      .array(z.object({ write: PersistedOfflineWriteSchema, kept: z.boolean() }).strict())
      .max(MAX_OFFLINE_WRITES_PER_TABLE),
    remove: z.array(z.string().uuid()).max(5000),
  })
  .strict();

export type OfflineCollectionWritesChange = z.infer<typeof OfflineCollectionWritesDelta>;

/** `notKept`: changes that don't fit, with why. `gone`: kept changes that another window settled or discarded. */
export const OfflineCollectionWritesSaveResult = z
  .object({
    notKept: z.array(z.object({ key: z.string().uuid(), reason: z.string() }).strict()),
    gone: z.array(z.string().uuid()),
  })
  .strict();

export type OfflineCollectionWritesSaved = z.infer<typeof OfflineCollectionWritesSaveResult>;

export const OfflineCollectionWritesReadResult = z
  .object({
    writes: z.array(PersistedOfflineWriteSchema).max(MAX_OFFLINE_WRITES_PER_TABLE),
    hostEpochMismatch: z.boolean(),
    serverOnline: z.boolean(),
  })
  .strict();

export type OfflineCollectionWritesRead = z.infer<typeof OfflineCollectionWritesReadResult>;
