import { parseAppBackendJson, type AppBackendJson } from "@dohc/security-contract/app-backend";
import type { DatasetColumnField } from "@dohc/security-contract/dataset";
import { z } from "zod";
import { Sha256Hex } from "./contracts/fields";

export const MAX_OFFLINE_WRITES_PER_TABLE = 200;
export const MAX_OFFLINE_WRITES_BYTES = 512 * 1024;
/** The most a kept change can still grow the file to, as when it takes its request. The limit above is for new ones. */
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

/** A change as the older file kept it: no order of its own. */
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

const originalEditKey = z.string().uuid().optional();
export const PersistedOfflineWriteSchema = PersistedOfflineWriteV1Schema.extend({
  /** Rises with each change the person made, so a restart keeps their order. */
  order: z.number().int().positive(),
  undoOf: originalEditKey,
  undoRevisionSha256: Sha256Hex.optional(),
  sentRequest: PersistedSentRequestSchema.extend({ undoOf: originalEditKey }).optional(),
})
  .refine(({ key, sentRequest }) => !sentRequest || sentRequest.idempotencyKey === key, {
    message: "A change's request must carry its key.",
  })
  .refine(
    ({ undo, kind, record, key, undoOf, undoRevisionSha256, sentRequest }) => {
      // Older Undo entries have neither field. Keep them recognizable, even if already sent.
      if (undoOf === undefined)
        return undoRevisionSha256 === undefined && sentRequest?.undoOf === undefined;
      return (
        undo &&
        kind === "edit" &&
        record !== null &&
        undoOf !== key &&
        undoRevisionSha256 !== undefined &&
        (!sentRequest ||
          (sentRequest.undoOf === undoOf && sentRequest.revisionSha256 === undoRevisionSha256))
      );
    },
    { message: "Undo and its request must identify the same original edit and revision." },
  );

export type PersistedOfflineWrite = z.infer<typeof PersistedOfflineWriteSchema>;

/** A change as main keeps it, with the server's epoch when main first heard of it, or null when it knew none. */
export const KeptOfflineWriteSchema = PersistedOfflineWriteSchema.safeExtend({
  hostEpoch: z.string().nullable(),
});

export type KeptOfflineWrite = z.infer<typeof KeptOfflineWriteSchema>;

/** The most changes a window asks main to forget, or says it is done with, at once. */
export const MAX_LET_GO_AT_ONCE = 5000;
export const LetGoOfListChanges = z
  .object({ keys: z.array(z.string().uuid()).min(1).max(MAX_LET_GO_AT_ONCE) })
  .strict();

/** What changed since the window last told main. */
export const OfflineCollectionWritesDelta = z
  .object({
    put: z.array(PersistedOfflineWriteSchema).max(MAX_OFFLINE_WRITES_PER_TABLE),
    remove: z.array(z.string().uuid()).max(MAX_LET_GO_AT_ONCE),
  })
  .strict();

export type OfflineCollectionWritesChange = z.infer<typeof OfflineCollectionWritesDelta>;

/** `notKept`: changes that don't fit, with why. `gone`: changes a window settled or discarded, which nothing may send again. */
export const OfflineCollectionWritesSaveResult = z
  .object({
    notKept: z.array(z.object({ key: z.string().uuid(), reason: z.string() }).strict()),
    gone: z.array(z.string().uuid()),
  })
  .strict();

export type OfflineCollectionWritesSaved = z.infer<typeof OfflineCollectionWritesSaveResult>;

/**
 * The saved changes, or, for a question about `verifyKeys`, whether the server answered it just now, which
 * of those changes were made under another server epoch than the one it has, or under an unknown one, and
 * which are `gone`: settled or discarded in another window.
 */
export const OfflineCollectionWritesReadResult = z
  .object({
    writes: z.array(KeptOfflineWriteSchema),
    serverOnline: z.boolean(),
    otherEpoch: z.array(z.string().uuid()),
    gone: z.array(z.string().uuid()),
    /** Read with nobody signed in: what the page sends to discard one of these changes. */
    copyToken: z.string().optional(),
    /** The account whose file that was, which alone may let go of a change in it once someone signs in. */
    copyOf: z.string().optional(),
  })
  .strict();

export type OfflineCollectionWritesRead = z.infer<typeof OfflineCollectionWritesReadResult>;
