import type { CapabilityId } from "@dohc/workspace-contracts/capabilities";
import { AUTOMATION_COMPUTER_LABEL_MAX_CHARS, isNoticeLine } from "@dohc/workspace-contracts/relay";
import { PublicationAgent } from "./appPublication";
import { z } from "zod";
import { CreationPartial } from "./creation";
import {
  APP_BACKEND_BULK_LIMITS,
  DATASET_BATCH_ROWS,
  APP_BACKEND_INPUT_BYTES,
  APP_BACKEND_UPLOAD_BYTES,
  AppBackendLimitError,
  appBackendLimit,
  parseAppBackendFile,
  parseAppBackendJson,
  type AppBackendJson,
} from "@dohc/security-contract/app-backend";
import {
  DATASET_MAX_FIELDS,
  DATASET_MAX_TABLES,
  parseDatasetDefinition,
  parseDatasetRevision,
  parseDatasetDescription,
  parseDatasetBindingReference,
  parseDatasetPath,
} from "@dohc/security-contract/dataset";

const identity = z.string().uuid();
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const workspace = { workspaceId: z.string().min(1).max(128) };
const datasetPath = z
  .string()
  .min(1)
  .max(1024)
  .describe(
    "Caller-relative dataset.json path, for example equipment/dataset.json. Old paths break after a move; update the reference.",
  )
  .superRefine((value, context) => {
    try {
      parseDatasetPath(value);
    } catch {
      context.addIssue({
        code: "custom",
        message: value.startsWith("../")
          ? "This Collection sits outside the MCP folder. Run the MCP server from the workspace root or a folder containing the Collection."
          : 'Use the caller-relative dataset.json path. For example, "equipment/dataset.json" (not a folder path or UUID). Run list to find Collection paths.',
      });
    }
  });
// Result addresses can name a sibling of the caller folder. They grant no access.
const resultDatasetPath = z
  .string()
  .min(1)
  .max(4096)
  .superRefine((value, context) => {
    try {
      parseDatasetPath(value.replace(/^(?:\.\.\/)+/, ""));
    } catch {
      context.addIssue({ code: "custom", message: "Use a caller-relative dataset.json path." });
    }
  });
const selection = {
  ...workspace,
  datasetPath,
  expectedDatasetId: identity
    .describe(
      "The datasetId returned by describe. Refuse the request if the path now names another Collection.",
    )
    .optional(),
};
const revisionFields = { revision: z.number().int().positive(), revisionSha256: sha256 };
const pinned = { ...selection, ...revisionFields };
const file = z.unknown().transform((value, context) => {
  try {
    return parseAppBackendFile(value);
  } catch {
    context.addIssue({ code: "custom", message: "Invalid Collection file." });
    return z.NEVER;
  }
});
/** The CLI and MCP carry a Collection file as base64 in JSON, so they keep a lower limit than the hops that stream it. */
export const DATASET_CLI_FILE_BYTES = 20 * 1024 * 1024;
export const DATASET_CLI_BASE64_CHARS = Math.ceil(DATASET_CLI_FILE_BYTES / 3) * 4;
const cliFileLimit = (byteLength: number, partial = false) =>
  appBackendLimit("Collection file", DATASET_CLI_FILE_BYTES, byteLength, "bytes", partial);
const BASE64_DIGITS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
// The max length also tells MCP clients the limit in the tool schema.
const fileBytes = z
  .string()
  .max(DATASET_CLI_BASE64_CHARS, {
    abort: true,
    error: (issue) => cliFileLimit(Math.floor(((issue.input as string).length * 3) / 4), true),
  })
  .superRefine((value, context) => {
    const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
    const last = value ? BASE64_DIGITS.indexOf(value[value.length - padding - 1]!) : 0;
    if (
      value.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(value) ||
      last < 0 ||
      (padding === 2 && (last & 15) !== 0) ||
      (padding === 1 && (last & 3) !== 0)
    )
      context.addIssue({ code: "custom", message: "Invalid Collection file base64." });
    else if ((value.length / 4) * 3 - padding > DATASET_CLI_FILE_BYTES)
      context.addIssue({ code: "custom", message: cliFileLimit((value.length / 4) * 3 - padding) });
  });
const retryKey = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);
const inputJson = (profile?: "bulk") =>
  z.unknown().transform((value, context) => {
    try {
      return parseAppBackendJson(
        value,
        profile === "bulk" ? APP_BACKEND_BULK_LIMITS.inputBytes : APP_BACKEND_INPUT_BYTES,
        profile,
      );
    } catch (error) {
      context.addIssue({
        code: "custom",
        message: error instanceof Error ? error.message : "Invalid Collection input.",
      });
      return z.NEVER;
    }
  });
const json = inputJson();
const definition = z.unknown().transform((value, context) => {
  try {
    if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      (value as Record<string, unknown>).formatVersion === 2
    ) {
      const row = value as Record<string, unknown>;
      const missing = ["schemaPath", "operationsPath"].filter((key) => !Object.hasOwn(row, key));
      if (missing.length > 0) {
        context.addIssue({
          code: "custom",
          message: `missing required field(s): ${missing.join(", ")}. For formatVersion 2 in dataset create, provide explicit schemaPath and operationsPath (for example expenses/schema.sql and expenses/operations.js).`,
        });
        return z.NEVER;
      }
      return parseDatasetDefinition(
        Object.hasOwn(row, "datasetId")
          ? row
          : { ...row, datasetId: globalThis.crypto.randomUUID() },
      );
    }
    return parseDatasetDefinition(value);
  } catch (error) {
    context.addIssue({
      code: "custom",
      message: error instanceof Error ? error.message : "Invalid Collection definition.",
    });
    return z.NEVER;
  }
});
const revision = z.unknown().transform((value, context) => {
  try {
    // Validate immutable source metadata with caller-relative addresses.
    const row = z
      .object({
        definition: z.object({ schemaPath: z.string(), operationsPath: z.string() }).passthrough(),
      })
      .passthrough()
      .parse(value);
    const { schemaPath, operationsPath } = row.definition;
    const parsed = parseDatasetRevision({
      ...row,
      definition: {
        ...row.definition,
        schemaPath: schemaPath.replace(/^(?:\.\.\/)+/, ""),
        operationsPath: operationsPath.replace(/^(?:\.\.\/)+/, ""),
      },
    });
    return { ...parsed, definition: { ...parsed.definition, schemaPath, operationsPath } };
  } catch {
    context.addIssue({ code: "custom", message: "Invalid Collection revision." });
    return z.NEVER;
  }
});
export const DatasetCursor = z
  .object({
    ...workspace,
    datasetId: identity,
    hostEpoch: z.string().min(1).max(256),
    approvedRevisionHash: sha256,
    revision: z.number().int().nonnegative(),
    digest: sha256,
  })
  .strict();
const DatasetRecoveryPreparation = z
  .object({ transferId: identity, manifestSha256: sha256, sourceCursor: DatasetCursor, revision })
  .strict();
const DatasetDataGrant = z
  .object({
    revision: z.number().int().positive(),
    revisionSha256: sha256,
    operationIds: z.array(identity).min(1).max(128),
    discover: z.boolean(),
  })
  .strict();
export const DatasetPermissionsPage = z
  .object({
    /** The approved rules that grants name, with the actions they may hold. */
    rules: z
      .object({
        revision: z.number().int().positive(),
        revisionSha256: sha256,
        actions: z
          .array(
            z
              .object({
                operationId: identity,
                name: z.string().min(1).max(128),
                readOnly: z.boolean(),
              })
              .strict(),
          )
          .max(128),
      })
      .strict()
      .optional(),
    permissions: z
      .array(
        z.discriminatedUnion("kind", [
          z
            .object({
              kind: z.literal("data"),
              principal: z.string().min(1).max(256),
              current: z.boolean(),
              metadata: DatasetDataGrant,
            })
            .strict(),
          z
            .object({
              kind: z.literal("app"),
              principal: z.string().min(1).max(256),
              current: z.boolean(),
              metadata: z.unknown().transform((value) => parseDatasetBindingReference(value)),
            })
            .strict(),
        ]),
      )
      .max(100),
    nextCursor: z.string().min(1).max(1024).nullable(),
  })
  .strict();
export type DatasetPermissionsPage = z.infer<typeof DatasetPermissionsPage>;
const host = z.string().min(1).max(260);
/** Where a Collection is. `here`: only on this computer. `server`: on the server at `host`. */
export const DatasetPlace = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("here") }).strict(),
  z.object({ kind: z.literal("server"), host }).strict(),
]);
export type DatasetPlace = z.infer<typeof DatasetPlace>;
const columnTypes = [
  "text",
  "number",
  "checkbox",
  "date",
  "select",
  "multi-select",
  "url",
  "attachment",
] as const;

export const DatasetSchemaChange = z.discriminatedUnion("kind", [
  z
    .object({ kind: z.literal("renameCollection"), name: z.string().trim().min(1).max(128) })
    .strict(),
  z
    .object({
      kind: z.literal("renameTable"),
      tableId: identity,
      name: z.string().trim().min(1).max(128),
    })
    .strict(),
  z
    .object({
      kind: z.literal("renameField"),
      tableId: identity,
      fieldId: identity,
      name: z.string().trim().min(1).max(128),
    })
    .strict(),
  z
    .object({
      kind: z.literal("changeField"),
      tableId: identity,
      fieldId: identity,
      type: z.enum([...columnTypes, "relation"]),
      required: z.boolean(),
      options: z.array(z.string().trim().min(1).max(200)).min(1).max(100).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("removeField"),
      tableId: identity,
      fieldId: identity,
    })
    .strict(),
  // A button runs an automation on a record. It stores nothing, so adding one changes no SQL.
  z
    .object({
      kind: z.literal("addButton"),
      tableId: identity,
      name: z.string().trim().min(1).max(128),
    })
    .strict(),
  z
    .object({
      kind: z.literal("addField"),
      tableId: identity,
      field: z
        .object({
          name: z.string().trim().min(1).max(128),
          type: z.enum(columnTypes),
          required: z.boolean(),
          unique: z.boolean(),
          default: json.optional(),
          options: z.array(z.string().min(1).max(200)).min(1).max(100).optional(),
        })
        .strict(),
    })
    .strict(),
]);
export type DatasetSchemaChange = z.infer<typeof DatasetSchemaChange>;
const migrationValue = z.union([
  z.null(),
  z.number(),
  z.string(),
  z.object({ type: z.literal("integer"), value: z.string().min(1).max(128) }).strict(),
  z.object({ type: z.literal("blob"), base64: z.string().max(1024 * 1024) }).strict(),
]);
const migrationValues = z.record(z.string().max(256), migrationValue);
const migrationRowChange = z
  .object({
    table: z.string().min(1).max(128),
    kind: z.enum(["insert", "update", "delete"]),
    key: migrationValues,
    before: migrationValues.nullable(),
    after: migrationValues.nullable(),
  })
  .strict();
export const DatasetMigrationPreviewPage = z
  .object({
    changes: z.array(migrationRowChange).max(100),
    nextCursor: z.string().min(1).max(1024).nullable(),
  })
  .strict();
const valueCounts = z.record(z.string().max(256), z.number().int().nonnegative());
const migrationPreview = z
  .object({
    tables: z
      .array(
        z
          .object({
            table: z.string().min(1).max(128),
            beforeRows: z.number().int().nonnegative(),
            afterRows: z.number().int().nonnegative(),
            changedRows: z.number().int().nonnegative(),
            deletedRows: z.number().int().nonnegative(),
            beforeValues: valueCounts,
            afterValues: valueCounts,
            clearedValues: valueCounts,
            replacedValues: valueCounts.optional(),
          })
          .strict(),
      )
      .max(128),
    firstPage: DatasetMigrationPreviewPage,
  })
  .strict();
export const DatasetMigrationCandidate = z
  .object({
    candidateId: identity,
    expected: DatasetCursor,
    approvedRevisionHash: sha256,
    checkpointSha256: sha256,
    changeSha256: sha256,
    expiresAtMs: z.number().int().positive(),
    preview: migrationPreview,
    /** The saved field whose values return to surviving records in this review. */
    restoredField: identity.optional(),
    /** Set when approving restores the records saved at this journal revision, undoing the latest rules change. */
    restore: z.object({ revision: z.number().int().nonnegative() }).strict().optional(),
  })
  .strict();
export type DatasetMigrationPreviewPage = z.infer<typeof DatasetMigrationPreviewPage>;
export type DatasetMigrationCandidate = z.infer<typeof DatasetMigrationCandidate>;
export const DatasetLifecycleState = z
  .object({
    archived: z.boolean(),
    generation: z.number().int().nonnegative(),
    reason: z.string().max(1024).optional(),
  })
  .strict();
export const DatasetLifecyclePage = z
  .object({
    archived: z.boolean(),
    generation: z.number().int().nonnegative(),
    reason: z.string().max(1024),
    apps: z
      .array(
        z
          .object({
            appId: z.string().min(1).max(256),
            binding: z.unknown().transform((value) => parseDatasetBindingReference(value)),
          })
          .strict(),
      )
      .max(100),
    nextCursor: z.string().min(1).max(256).nullable(),
  })
  .strict();
export const DatasetDeletePreview = DatasetLifecyclePage.extend({
  cursor: DatasetCursor,
  reviewToken: sha256,
  name: z.string().min(1).max(128),
  irreversible: z.literal(true),
}).strict();
export type DatasetDeletePreview = z.infer<typeof DatasetDeletePreview>;
export const DatasetTracePage = z
  .object({
    entries: z
      .array(
        z
          .object({
            atMs: z.number().int().nonnegative(),
            operation: z.string().min(1).max(128),
            durationMs: z.number().int().nonnegative(),
            statementCount: z.number().int().nonnegative(),
            rowsRead: z.number().int().nonnegative(),
            changesetBytes: z.number().int().nonnegative(),
            callerKind: z.string().min(1).max(64),
            revision: z.number().int().nonnegative().nullable(),
            status: z.enum(["ok", "refused", "error"]),
            refusalCode: z.string().max(128).nullable(),
            diagnostic: z.string().max(300).optional(),
          })
          .strict(),
      )
      .max(200),
    limit: z.number().int().min(1).max(200),
  })
  .strict();
export const DatasetDeleted = z.object({ deleted: z.literal(true), datasetId: identity }).strict();
export type DatasetDeleted = z.infer<typeof DatasetDeleted>;
export type DatasetLifecyclePage = z.infer<typeof DatasetLifecyclePage>;
export type DatasetLifecycleState = z.infer<typeof DatasetLifecycleState>;
export const DatasetPendingAttemptsPage = z
  .object({
    datasetId: identity,
    entries: z
      .array(
        z
          .object({
            reference: sha256,
            operation: z.string().min(1).max(200),
            recordedAtMs: z.number().int().min(0).max(8_640_000_000_000_000).nullable(),
            revision: z.number().int().positive().nullable(),
            outcome: z.enum(["committed", "unconfirmed"]),
            attachmentCount: z.number().int().nonnegative(),
          })
          .strict(),
      )
      .max(100),
    nextAfter: z.number().int().positive().nullable(),
  })
  .strict();
export type DatasetPendingAttemptsPage = z.infer<typeof DatasetPendingAttemptsPage>;
const DATASET_ACTION_HINTS: Partial<Record<string, string>> = {
  prepare:
    "Use descriptorPath (not datasetPath) for prepare, and find workspaceId in .dohc/manifest.json at the workspace root.",
  approve:
    "Pass preparationId and revisionSha256 (from prepare's revision.revisionSha256), without datasetPath.",
  approveMigration:
    "Pass preparationId, revisionSha256 (from revision.revisionSha256), and approvalDigest from the migration preparation, without datasetPath.",
  prepareSchemaChange:
    "Read revision, revisionSha256, and tableId from describe first. Supported change.kind values: renameCollection, renameTable, renameField, changeField, removeField, addButton, addField.",
  prepareRelationChoices:
    "Read revision, revisionSha256, tableId, fieldId, and labelFieldId from describe first.",
  createForm:
    "Read revision, revisionSha256, tableId, createOperationId, and fieldIds from describe first.",
  create:
    "Pass workspaceId and definition (formatVersion: 1, datasetId, name, schemaPath, operationsPath, tables, operations).",
  describe:
    'Pass workspaceId and datasetPath (for example "equipment/dataset.json"). Find workspaceId in .dohc/manifest.json at the workspace root.',
  list: "Pass workspaceId (from .dohc/manifest.json at the workspace root).",
};

function datasetAction<Shape extends z.ZodRawShape>(shape: Shape) {
  const names = Object.keys(shape);
  const action = (shape.action as { value?: string } | undefined)?.value ?? "";
  const hint = DATASET_ACTION_HINTS[action];
  return z.strictObject(shape, {
    error: (issue) => {
      if (issue.code !== "unrecognized_keys") return undefined;
      const unknown = issue.keys.map((key) => JSON.stringify(key)).join(", ");
      const base = `Unrecognized key${issue.keys.length === 1 ? "" : "s"} ${unknown} for action "${action}". Allowed fields: ${names.join(", ")}.`;
      return hint ? `${base} ${hint}` : base;
    },
  });
}

const DATASET_RULE_OPTIONS = {
  describe: datasetAction({
    ...selection,
    action: z.literal("describe"),
    includeArchived: z.boolean().optional(),
  }),
  invoke: datasetAction({
    ...selection,
    action: z.literal("invoke"),
    operationId: identity,
    ...revisionFields,
    input: inputJson("bulk").describe(
      "For a generated edit operation, pass { id, expectedVersion, values }. Use the row's id and version from the latest read and key values by field ID.",
    ),
    idempotencyKey: retryKey,
    invocationId: identity
      .describe(
        "A fresh id for this running request. cancelInvoke requests cancellation; retry with the same input and idempotencyKey.",
      )
      .optional(),
  }),
  invokeMany: datasetAction({
    ...selection,
    action: z.literal("invokeMany"),
    operationId: identity,
    ...revisionFields,
    rows: z
      .array(z.object({ input: inputJson("bulk"), idempotencyKey: retryKey }).strict())
      .min(1)
      .max(DATASET_BATCH_ROWS)
      .describe(
        "One entry per record. Each input is what invoke takes, and each idempotencyKey is new for that change.",
      ),
  }),
  prepareSchemaChange: datasetAction({
    ...pinned,
    action: z.literal("prepareSchemaChange"),
    change: DatasetSchemaChange,
  }),
  approveMigration: datasetAction({
    ...workspace,
    action: z.literal("approveMigration"),
    agentLabel: z.string().min(1).max(160).optional(),
    preparationId: identity,
    revisionSha256: sha256,
    approvalDigest: sha256,
    changeSha256: sha256
      .describe(
        "The changeSha256 of the change you were asked to apply. The host refuses the approval if the prepared change differs.",
      )
      .optional(),
  }),
} as const;
const uploadFields = {
  ...pinned,
  action: z.literal("upload"),
  fieldId: identity,
  idempotencyKey: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/),
  name: z.string().min(1).max(255),
  contentType: z.string().min(1).max(128),
};
const uploadRequest = datasetAction({ ...uploadFields, bytesBase64: fileBytes });
export const DatasetUploadMetadata = uploadRequest.omit({ bytesBase64: true });
const historyRestoreRequest = datasetAction({
  ...pinned,
  action: z.literal("prepareHistoryRestore"),
  targetRevisionSha256: sha256,
  changedRevisionSha256: sha256,
});
/** How long one `watch` request waits before it answers that nothing changed. */
export const DATASET_WATCH_MAX_TIMEOUT_MS = 25_000;
// Only the CLI and MCP wait this way. A window hears about changes as they are saved.
const watchRequest = datasetAction({
  ...selection,
  action: z.literal("watch"),
  afterRevision: z
    .number()
    .int()
    .nonnegative()
    .describe("Answer with changes after this one. Left out, wait for the next change.")
    .optional(),
  timeoutMs: z.number().int().min(0).max(DATASET_WATCH_MAX_TIMEOUT_MS).optional(),
});
const DATASET_REQUEST_OPTIONS = [
  datasetAction({
    ...workspace,
    action: z.literal("prepareRecovery"),
    sourcePath: z.string().min(1).max(4096).optional(),
  }),
  datasetAction({
    ...workspace,
    action: z.literal("claimRecovery"),
    transferId: identity,
    manifestSha256: sha256,
    sourceCursor: DatasetCursor,
    oldHostStopped: z.literal(true),
  }),
  datasetAction({ ...workspace, action: z.literal("discardRecovery"), transferId: identity }),
  datasetAction({
    ...selection,
    action: z.literal("history"),
    beforeRevision: z.number().int().positive().optional(),
    limit: z.number().int().min(1).max(100).optional(),
    // Adds each change's `tableIds`, for a Collection kept on this computer.
    tables: z.boolean().optional(),
  }),
  watchRequest,
  datasetAction({
    ...workspace,
    action: z.literal("list"),
    after: identity.optional(),
    limit: z.number().int().min(1).max(100).optional(),
    includeArchived: z.boolean().optional(),
  }),
  DATASET_RULE_OPTIONS.describe,
  datasetAction({ ...selection, action: z.literal("types") }),
  datasetAction({
    ...selection,
    action: z.literal("sql"),
    sql: z.string().min(1).max(262_144),
    params: z
      .array(z.union([z.string(), z.number().finite(), z.null()]))
      .max(128)
      .optional(),
    explain: z.boolean().optional(),
    limit: z.number().int().min(1).max(1000).optional(),
  }),
  datasetAction({
    ...selection,
    action: z.literal("trace"),
    limit: z.number().int().min(1).max(200).optional(),
  }),
  datasetAction({
    ...selection,
    action: z.literal("lifecycle"),
    after: z.string().min(1).max(256).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),
  datasetAction({
    ...selection,
    action: z.literal("deletePreview"),
    after: z.string().min(1).max(256).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),
  datasetAction({
    ...selection,
    action: z.literal("delete"),
    expected: DatasetCursor,
    reviewToken: sha256,
    acknowledge: z.literal(true),
  }),
  datasetAction({ ...selection, action: z.literal("archive") }),
  datasetAction({ ...selection, action: z.literal("restore") }),
  datasetAction({
    ...selection,
    action: z.literal("pendingAttempts"),
    after: z.number().int().nonnegative().optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),
  datasetAction({
    ...selection,
    action: z.literal("reconcileAttempt"),
    reference: sha256,
    acknowledge: z.literal(true),
  }),
  datasetAction({
    ...selection,
    action: z.literal("cancelAttempt"),
    reference: sha256,
    acknowledge: z.literal(true),
  }),
  datasetAction({
    ...selection,
    action: z.literal("permissions"),
    after: z.string().min(1).max(1024).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),
  datasetAction({
    ...selection,
    action: z.literal("setGrant"),
    grantId: z.string().min(1).max(256),
    grant: DatasetDataGrant,
  }),
  datasetAction({
    ...selection,
    action: z.literal("removeGrant"),
    principalKey: z.string().min(1).max(256),
  }),
  datasetAction({ ...selection, action: z.literal("approval") }),
  datasetAction({
    ...selection,
    action: z.literal("export"),
    savePath: z.string().min(1).max(4096).optional(),
    overwrite: z.boolean().optional(),
  }),
  uploadRequest,
  datasetAction({
    ...pinned,
    action: z.literal("file"),
    fileId: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/),
    read: z.object({ operationId: identity, fieldId: identity, input: json }).strict().optional(),
  }),
  datasetAction({
    ...selection,
    action: z.literal("createForm"),
    ...revisionFields,
    tableId: identity,
    createOperationId: identity,
    appRoot: z.string().min(1).max(900),
    title: z.string().min(1).max(200).optional(),
    fieldIds: z.array(identity).min(1).max(DATASET_MAX_FIELDS),
    relationChoices: z
      .array(
        z.object({ fieldId: identity, operationId: identity, labelFieldId: identity }).strict(),
      )
      .max(DATASET_MAX_FIELDS)
      .optional(),
  }),
  datasetAction({
    ...pinned,
    action: z.literal("prepareRelationChoices"),
    tableId: identity,
    fieldId: identity,
    labelFieldId: identity,
  }),
  datasetAction({ ...workspace, action: z.literal("create"), definition }),
  datasetAction({
    ...workspace,
    action: z.literal("prepare"),
    descriptorPath: z.string().min(1).max(1024),
  }),
  datasetAction({
    ...workspace,
    action: z.literal("approve"),
    agentLabel: z.string().min(1).max(160).optional(),
    preparationId: identity,
    revisionSha256: sha256,
  }),
  datasetAction({ ...workspace, action: z.literal("discard"), preparationId: identity }),
  datasetAction({ ...selection, action: z.literal("confirmApproval"), revisionSha256: sha256 }),
  datasetAction({ ...selection, action: z.literal("historyRevision"), revisionSha256: sha256 }),
  historyRestoreRequest,
  datasetAction({
    ...selection,
    action: z.literal("prepareMigration"),
    migrationPath: z.string().min(1).max(1024).nullable().optional(),
  }),
  datasetAction({
    ...selection,
    action: z.literal("askToApply"),
    migrationPath: z.string().min(1).max(1024).nullable().optional(),
    note: z.string().trim().min(1).max(500).optional(),
  }),
  datasetAction({
    ...workspace,
    action: z.literal("migrationPreviewPage"),
    preparationId: identity,
    after: z.string().min(1).max(1024).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),
  DATASET_RULE_OPTIONS.prepareSchemaChange,
  DATASET_RULE_OPTIONS.approveMigration,
  datasetAction({
    ...workspace,
    action: z.literal("discardMigration"),
    preparationId: identity,
  }),
  DATASET_RULE_OPTIONS.invoke,
  DATASET_RULE_OPTIONS.invokeMany,
  datasetAction({ ...workspace, action: z.literal("cancelInvoke"), invocationId: identity }),
] as const;

const DATASET_ACTIONS = DATASET_REQUEST_OPTIONS.map((option) => option.shape.action.value);
export const DatasetRequest = z.discriminatedUnion("action", DATASET_REQUEST_OPTIONS, {
  error: (issue) =>
    issue.code === "invalid_union"
      ? `Unsupported Collection action. Valid actions: ${DATASET_ACTIONS.join(", ")}.`
      : undefined,
});
export type DatasetRequest = z.infer<typeof DatasetRequest>;
const rawBytes = z.custom<Uint8Array>(
  (value) => value instanceof Uint8Array && value.byteLength <= APP_BACKEND_UPLOAD_BYTES,
  "Invalid Collection file bytes.",
);
/** An approved operation run by its name, with fields by their names, under the rules approved when it runs. */
export const DatasetCallRequest = datasetAction({
  ...selection,
  action: z.literal("call"),
  operation: z
    .string()
    .min(1)
    .max(256)
    .describe("The operation's name. A wrong name answers with the ones there are."),
  input: inputJson("bulk")
    .default({})
    .describe(
      "Create takes { values: { <field name>: value } }, edit { id, expectedVersion, values }, delete { id, expectedVersion }. Read takes { limit, after, search, filters: [{ field, value }], sort: { field, direction }, range: { field, start, end } }, all optional. limit is 1 to 100, and after is the nextCursor of the page before.",
    ),
  idempotencyKey: retryKey
    .describe(
      "Required to change records: a new key for each change, never used before, such as a short name and random characters. When no answer comes, send the same call with the same key and expectedDatasetId, and it saves once. If that is refused, read the records before you use a new key.",
    )
    .optional(),
});
export type DatasetCallRequest = z.infer<typeof DatasetCallRequest>;
const byId = { datasetPath: true, expectedDatasetId: true } as const;
export const ReceivedListRequest = z.discriminatedUnion("action", [
  DATASET_RULE_OPTIONS.describe.omit(byId).extend({ datasetId: identity }),
  DATASET_RULE_OPTIONS.invoke.omit(byId).extend({ datasetId: identity }),
]);
export type ReceivedListRequest = z.infer<typeof ReceivedListRequest>;
export const CliDatasetRequest = z.union([DatasetRequest, DatasetCallRequest, ReceivedListRequest]);
export type CliDatasetRequest = z.infer<typeof CliDatasetRequest>;
/** The requests the desktop answers from the Collection. A `watch` waits, reading `history` as it does. */
export type AnsweredDatasetRequest = Exclude<CliDatasetRequest, { action: "watch" }>;
export function isReceivedListRequest(
  request: DesktopDatasetRequest | CliDatasetRequest,
): request is ReceivedListRequest {
  return (request.action === "describe" || request.action === "invoke") && "datasetId" in request;
}
/**
 * The desktop window's requests, which carry a file's bytes rather than base64.
 * A received share holds no dataset.json for a list its owner granted, so its
 * window reads and uses that list by id. Main refuses these anywhere else.
 * `account` is whose change it is, or null while nobody was signed in. Main refuses a change to a list on a
 * server as `other_account`, unsent, unless that account is signed in.
 * `onlyHere`: the window takes the Collection for one on this computer alone, and keeps no copy of the change.
 * Once the Collection is on a server, main refuses it as `moved` before it is sent.
 */
const madeBy = {
  account: z.string().max(200).nullable().optional(),
  onlyHere: z.literal(true).optional(),
};
const windowRequest = z.union([
  z.discriminatedUnion("action", [
    datasetAction({ ...uploadFields, bytes: rawBytes, ...madeBy }),
    datasetAction({ ...DATASET_RULE_OPTIONS.invokeMany.shape, ...madeBy }),
    // Only a window can account for its unsaved editors before asking for the shortcut.
    datasetAction({
      ...DATASET_RULE_OPTIONS.prepareSchemaChange.shape,
      checkUnused: z.literal(true).optional(),
    }),
    datasetAction({
      ...DATASET_RULE_OPTIONS.approveMigration.shape,
      onlyIfUnused: z.literal(true).optional(),
    }),
    datasetAction({
      ...DATASET_RULE_OPTIONS.invoke.shape,
      ...madeBy,
      undoOf: identity.optional(),
      historyUndo: z
        .object({ revision: z.number().int().positive().safe(), digest: sha256 })
        .strict()
        .optional(),
    }),
    historyRestoreRequest.extend({
      undoRemoval: identity.optional(),
      reviewRemovedField: z.literal(true).optional(),
    }),
    ...DATASET_REQUEST_OPTIONS.filter(
      (
        option,
      ): option is Exclude<
        (typeof DATASET_REQUEST_OPTIONS)[number],
        | typeof historyRestoreRequest
        | typeof uploadRequest
        | typeof watchRequest
        | typeof DATASET_RULE_OPTIONS.invoke
        | typeof DATASET_RULE_OPTIONS.invokeMany
        | typeof DATASET_RULE_OPTIONS.prepareSchemaChange
        | typeof DATASET_RULE_OPTIONS.approveMigration
      > =>
        option !== historyRestoreRequest &&
        option !== uploadRequest &&
        option !== watchRequest &&
        option !== DATASET_RULE_OPTIONS.invoke &&
        option !== DATASET_RULE_OPTIONS.invokeMany &&
        option !== DATASET_RULE_OPTIONS.prepareSchemaChange &&
        option !== DATASET_RULE_OPTIONS.approveMigration,
    ),
  ]),
  DatasetCallRequest,
  z.discriminatedUnion("action", [
    ReceivedListRequest.options[0],
    ReceivedListRequest.options[1].extend({ account: madeBy.account, undoOf: identity.optional() }),
  ]),
]);
export const DesktopDatasetRequest = windowRequest.refine(
  (request) =>
    request.action !== "invoke" ||
    request.undoOf === undefined ||
    (request.undoOf !== request.idempotencyKey &&
      !("historyUndo" in request && request.historyUndo !== undefined)),
  "Use a new retry key for Undo and choose only one edit to undo.",
);
export type DesktopDatasetRequest = z.infer<typeof DesktopDatasetRequest>;
/** One for each table, and one for the actions that stop asking a person. */
const preparationWarnings = z
  .array(z.string().min(1).max(512))
  .max(DATASET_MAX_TABLES + 1)
  .optional();
export const DatasetPreparation = z
  .object({
    preparationId: identity,
    revision,
    sourceDigest: sha256,
    warnings: preparationWarnings,
  })
  .strict();
export type DatasetPreparation = z.infer<typeof DatasetPreparation>;
const boundAppReasons = z.array(z.string().min(1).max(512)).max(16).optional();
export const DatasetBoundApp = z.union([
  z
    .object({
      scope: z.enum(["local", "link", "workspace", "owner"]),
      publicationId: sha256,
      authorityRevision: z.number().int().positive(),
      appRoot: z.string().min(1).max(1024),
      alias: z.string().min(1).max(64).optional(),
      shareId: z.string().min(1).max(200).optional(),
      grantId: z.string().min(1).max(200).optional(),
      pinnedRevision: z.number().int().positive(),
      pinnedRevisionSha256: sha256,
      operationIds: z.array(identity).min(1).max(128),
      status: z.enum(["compatible", "needs-refresh", "incompatible"]),
      reasons: boundAppReasons,
    })
    .strict(),
  // A form published from a List kept on this computer. It follows the List's changes by itself,
  // and only ending its link fixes one that would stop.
  z
    .object({
      scope: z.literal("form"),
      publicationId: z.string().regex(/^intake:[0-9a-f-]{36}$/),
      appRoot: z.string().min(1).max(1024),
      pinnedRevision: z.number().int().positive(),
      pinnedRevisionSha256: sha256,
      operationIds: z.array(identity).min(1).max(128),
      status: z.enum(["compatible", "incompatible"]),
      reasons: boundAppReasons,
    })
    .strict(),
]);
export type DatasetBoundApp = z.infer<typeof DatasetBoundApp>;
export const DatasetMigrationPreparation = z
  .object({
    preparationId: identity,
    previousRevision: revision,
    revision,
    expected: DatasetCursor,
    candidate: DatasetMigrationCandidate,
    sourceDigest: sha256,
    approvalDigest: sha256,
    schemaSql: z.string().max(256 * 1024),
    operationSource: z.string().max(256 * 1024),
    migrationSql: z
      .string()
      .min(1)
      .max(256 * 1024),
    expiresAtMs: z.number().int().positive(),
    preservesAccess: z.boolean().optional(),
    /** The empty field a private list can remove or add for Calendar, rechecked at approval. */
    unusedField: identity.optional(),
    boundApps: z.array(DatasetBoundApp).max(100).optional(),
    boundAppsIncomplete: z.literal(true).optional(),
    warnings: preparationWarnings,
  })
  .strict();
export type DatasetMigrationPreparation = z.infer<typeof DatasetMigrationPreparation>;
export const DatasetCopyStatus = z
  .object({
    offline: z.boolean(),
    savedAtMs: z.number().int().nonnegative(),
    coverage: z.literal("saved-pages").optional(),
    /** The server that holds an owner's Collection, which it needs to change. */
    host: z.string().min(1).max(260).optional(),
    /** No one is signed in: the owner's copy is read-only until someone signs in. */
    signedOut: z.literal(true).optional(),
    /**
     * The server answered, but this computer could not bring its copy up to
     * date, as on a full disk. The copy is read-only until it can.
     */
    updateFailed: z.literal(true).optional(),
  })
  .strict();
export type DatasetCopyStatus = z.infer<typeof DatasetCopyStatus>;
export const DatasetInvocationResult = z
  .object({
    result: z.custom<AppBackendJson>((value) => value !== undefined),
    snapshotDigest: sha256.optional(),
    profile: z.literal("bulk").optional(),
    revision: z.number().int().nonnegative(),
    replayed: z.boolean(),
    copy: DatasetCopyStatus.optional(),
  })
  .strict()
  .superRefine(({ result, profile }, context) => {
    try {
      parseAppBackendJson(
        result,
        profile === "bulk" ? APP_BACKEND_BULK_LIMITS.resultBytes : 256 * 1024,
        profile,
      );
    } catch (error) {
      context.addIssue({
        code: "custom",
        path: ["result"],
        message: error instanceof Error ? error.message : "Invalid Collection result.",
      });
    }
  });
export type DatasetInvocationResult = z.infer<typeof DatasetInvocationResult>;
/** What became of one `invokeMany` row. Only `saved` surely changed a record. `uncertain` may have, and `not_run` was not reached by this call. */
export const DatasetRowOutcome = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("saved"),
      result: z.custom<AppBackendJson>((value) => value !== undefined),
      revision: z.number().int().nonnegative(),
      replayed: z.boolean(),
    })
    .strict(),
  z.object({ kind: z.literal("refused"), code: z.string(), message: z.string() }).strict(),
  z.object({ kind: z.literal("failed"), message: z.string() }).strict(),
  z.object({ kind: z.literal("uncertain"), message: z.string() }).strict(),
  z.object({ kind: z.literal("not_run") }).strict(),
]);
export type DatasetRowOutcome = z.infer<typeof DatasetRowOutcome>;
export const DatasetBatchOutcome = z
  .object({ rows: z.array(DatasetRowOutcome).max(DATASET_BATCH_ROWS) })
  .strict();
const DatasetHistoryUndo = z
  .object({
    /** Present only if this edit still identifies the current record. */
    eventDigest: sha256.optional(),
    operationId: identity,
    ...revisionFields,
    recordId: z.union([z.string().min(1).max(512), z.number().int().safe()]),
    expectedVersion: z.number().int().positive().safe(),
    fields: z
      .array(
        z.object({ fieldId: identity, name: z.string().min(1).max(128), value: json }).strict(),
      )
      .min(1)
      .max(128),
  })
  .strict();
export const DatasetHistoryRevision = z
  .object({
    approvalAgent: PublicationAgent.nullable().optional(),
    revision,
    schemaSql: z.string().max(256 * 1024),
    operationSource: z.string().max(256 * 1024),
    generatedSources: z.boolean().optional(),
  })
  .strict();
export type DatasetHistoryRevision = z.infer<typeof DatasetHistoryRevision>;
export const DatasetHistoryPage = z
  .object({
    datasetId: identity,
    name: z.string().min(1).max(128).optional(),
    lineage: sha256.optional(),
    olderRecordedAtMs: z.number().int().nullable().optional(),
    archived: z.boolean().optional(),
    headRevision: z.number().int().nonnegative(),
    snapshotDigest: sha256.optional(),
    entries: z
      .array(
        z
          .object({
            revision: z.number().int().positive(),
            operation: z.string().min(1).max(64),
            callerReference: sha256.nullable(),
            recordedAtMs: z.number().int().min(0).max(8_640_000_000_000_000).nullable(),
            approvedRevisionHash: sha256,
            changesetBytes: z.number().int().nonnegative(),
            attachmentCount: z.number().int().nonnegative(),
            // The tables whose records it changed. Left out when nobody asked or it can't be told.
            tableIds: z.array(z.string().min(1)).optional(),
            undo: DatasetHistoryUndo.optional(),
            // The automation that made the change. The desktop adds its name from the Collection's automations.yaml.
            automation: z
              .object({
                automationId: z.string().min(1).max(1024),
                depth: z.number().int().min(1).max(4),
                name: z.string().min(1).max(120).optional(),
              })
              .strict()
              .optional(),
            approvalAgent: PublicationAgent.nullable().optional(),
            // Who made the change, as the host derived it at commit. Older changes have none.
            actor: z
              .object({
                kind: z.enum(["owner", "named", "link", "agent", "webhook"]),
                userId: z.string().min(1).max(1024).optional(),
                appId: z.string().min(1).max(1024).optional(),
                agentId: z.string().min(1).max(1024).optional(),
                webhookId: z.string().min(1).max(1024).optional(),
              })
              .strict()
              .optional(),
            // The desktop replaces `actor` with the names its History shows.
            by: z
              .object({
                kind: z.enum(["person", "agent", "link", "webhook"]),
                name: z.string().min(1).max(320),
                person: z.string().min(1).max(320).optional(),
                app: z.string().min(1).max(256).optional(),
              })
              .strict()
              .optional(),
            schema: z
              .object({ previousRevisionHash: sha256, revisionHash: sha256 })
              .strict()
              .optional(),
          })
          .strict(),
      )
      .max(100),
    nextBeforeRevision: z.number().int().positive().nullable(),
  })
  .strict();
export type DatasetHistoryPage = z.infer<typeof DatasetHistoryPage>;
const description = z.unknown().transform((value, context) => {
  try {
    const {
      datasetPath: path,
      datasetAddressStatus,
      datasetPaths,
      ...metadata
    } = value as Record<string, unknown>;
    const status = z
      .enum(["available", "missing", "ambiguous", "unreadable"])
      .optional()
      .parse(datasetAddressStatus);
    const paths = z.array(resultDatasetPath).min(1).optional().parse(datasetPaths);
    return {
      ...parseDatasetDescription(metadata),
      datasetPath: path === null ? null : resultDatasetPath.parse(path),
      ...(status ? { datasetAddressStatus: status } : {}),
      ...(paths ? { datasetPaths: paths } : {}),
    };
  } catch {
    context.addIssue({ code: "custom", message: "Invalid Collection description." });
    return z.NEVER;
  }
});
export type AddressedDatasetDescription = z.infer<typeof description>;
// A computer's name, checked as the Collections record checks it, so every name a record holds passes.
const computerLabel = z
  .string()
  .refine(
    (label) => isNoticeLine(label, AUTOMATION_COMPUTER_LABEL_MAX_CHARS),
    "Invalid computer name.",
  );
// No limit: an unreadable record's words can carry the error that stopped dohc reading it, with the workspace's path.
const refusalWords = z.string().min(1);
const refusalComputer = computerLabel.nullable();
/**
 * Why this computer can't list a workspace's Collections. `words` say why
 * and what to do. `elsewhere`: another computer keeps them, and `computer`
 * names it.
 */
export const DatasetListRefusal = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.enum(["unclaimed", "joined", "unreadable", "missing", "replaced", "changed"]),
      words: refusalWords,
    })
    .strict(),
  z
    .object({ kind: z.literal("elsewhere"), words: refusalWords, computer: refusalComputer })
    .strict(),
]);
export type DatasetListRefusal = z.infer<typeof DatasetListRefusal>;
/** Who approved the rules a Collection runs. `former`: the Admin who approved them is no longer one. */
export const DatasetApproval = z
  .object({
    revisionSha256: sha256,
    approvedBy: z
      .object({
        role: z.enum(["owner", "admin"]),
        name: z.string().min(1).max(256).nullable(),
        former: z.boolean(),
        approvedAtMs: z.number().int().nonnegative(),
      })
      .strict()
      .nullable(),
    needsOwnerConfirmation: z.boolean(),
  })
  .strict();
export type DatasetApproval = z.infer<typeof DatasetApproval>;
const fileResult = z.object({ kind: z.literal("file"), file, bytesBase64: fileBytes }).strict();
const migrationResult = DatasetMigrationPreparation.extend({
  kind: z.literal("migration-prepared"),
});
// Only the desktop window can request the unused-field check.
const cliMigrationResult = migrationResult.omit({ unusedField: true });
const descriptionResult = z
  .object({
    kind: z.literal("description"),
    dataset: description,
    copy: DatasetCopyStatus.optional(),
  })
  .strict();
const refusedResult = z
  .object({
    kind: z.literal("refused"),
    code: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
    message: z.string().max(1024),
  })
  .strict();
const changesResult = z
  .object({
    kind: z.literal("changes"),
    datasetId: identity,
    /** Oldest first. Empty when the wait ran out. */
    changes: z.array(
      DatasetHistoryPage.shape.entries.element.pick({
        revision: true,
        operation: true,
        recordedAtMs: true,
        tableIds: true,
        automation: true,
        actor: true,
      }),
    ),
    /** Where the next `watch` continues. */
    afterRevision: z.number().int().nonnegative(),
  })
  .strict();
export type DatasetChanges = z.infer<typeof changesResult>;
export const DatasetResult = z.discriminatedUnion("kind", [
  DatasetApproval.extend({ kind: z.literal("approval") }).strict(),
  z.object({ kind: z.literal("invoke-cancel-requested"), outcome: z.literal("unknown") }).strict(),
  DatasetHistoryRevision.extend({ kind: z.literal("history-revision") }).strict(),
  DatasetDeletePreview.extend({ kind: z.literal("delete-preview") }).strict(),
  DatasetDeleted.extend({ kind: z.literal("deleted") }).strict(),
  DatasetLifecyclePage.extend({ kind: z.literal("lifecycle") }).strict(),
  DatasetLifecycleState.extend({ kind: z.literal("lifecycle-updated") }).strict(),
  DatasetPendingAttemptsPage.extend({ kind: z.literal("pending-attempts") }).strict(),
  z.object({ kind: z.literal("attempt-reconciled"), cleared: z.literal(true) }).strict(),
  z.object({ kind: z.literal("attempt-cancelled"), cancelled: z.literal(true) }).strict(),
  z
    .object({
      kind: z.literal("recovery-prepared"),
      recovery: DatasetRecoveryPreparation.nullable(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("recovery-claimed"),
      transferId: identity,
      manifestSha256: sha256,
      sourceCursor: DatasetCursor,
      targetCursor: DatasetCursor,
      datasetPath: resultDatasetPath.nullable(),
      sourceError: z.string().max(1024).optional(),
    })
    .strict(),
  z.object({ kind: z.literal("recovery-discarded") }).strict(),
  DatasetHistoryPage.extend({
    kind: z.literal("history"),
    place: DatasetPlace.optional(),
  }).strict(),
  changesResult,
  z
    .object({
      kind: z.literal("list"),
      datasets: z.array(description).max(100),
      nextCursor: identity.nullable(),
    })
    .strict(),
  z.object({ kind: z.literal("collections-refused"), refusal: DatasetListRefusal }).strict(),
  z
    .object({
      kind: z.literal("types-written"),
      path: z.string().min(1).max(4096),
      revision: z.number().int().positive(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("sql"),
      columns: z.array(z.string().max(1024)).max(1024),
      rows: z
        .array(z.array(z.union([z.string(), z.number().finite(), z.null()])).max(1024))
        .max(1000),
      truncated: z.boolean(),
      durationMs: z.number().int().nonnegative(),
      revision: z.number().int().nonnegative(),
      explain: z.boolean(),
      copy: DatasetCopyStatus.optional(),
    })
    .strict(),
  DatasetTracePage.extend({ kind: z.literal("trace") }),
  descriptionResult,
  DatasetPermissionsPage.extend({
    kind: z.literal("permissions"),
    place: DatasetPlace.optional(),
    boundApps: z.array(DatasetBoundApp).max(100).optional(),
    boundAppsIncomplete: z.literal(true).optional(),
  }).strict(),
  z.object({ kind: z.literal("grant-updated") }).strict(),
  z
    .object({ kind: z.literal("exported"), savedPath: z.string().min(1).max(4096).nullable() })
    .strict(),
  CreationPartial,
  z
    .object({
      kind: z.literal("form-created"),
      appRoot: z.string().min(1).max(900),
      paths: z.array(z.string().min(1).max(1024)).min(1).max(4),
    })
    .strict(),
  DatasetPreparation.extend({ kind: z.literal("prepared") }).strict(),
  z.object({ kind: z.literal("approved"), revision, warnings: preparationWarnings }).strict(),
  DatasetInvocationResult.safeExtend({
    kind: z.literal("invoked"),
    place: DatasetPlace.optional(),
  }).strict(),
  DatasetBatchOutcome.extend({
    kind: z.literal("invoked-many"),
    place: DatasetPlace.optional(),
  }).strict(),
  refusedResult,
  z.object({ kind: z.literal("uploaded"), file, replayed: z.boolean() }).strict(),
  fileResult,
  z.object({ kind: z.literal("discarded") }).strict(),
  cliMigrationResult,
  DatasetMigrationPreviewPage.extend({ kind: z.literal("migration-preview-page") }).strict(),
  z.object({ kind: z.literal("migrated"), revision, cursor: DatasetCursor }).strict(),
  z.object({ kind: z.literal("migration-discarded") }).strict(),
  z
    .object({
      kind: z.literal("change-asked"),
      path: z.string().min(1).max(1024),
      changeSha256: sha256,
    })
    .strict(),
]);
export type DatasetResult = z.infer<typeof DatasetResult>;
/** The desktop window receives raw file bytes and where a Collection is, and can request field-removal checks. */
export const DesktopDatasetResult = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("file"), file, bytes: rawBytes }).strict(),
  descriptionResult.extend({ place: DatasetPlace.optional() }).strict(),
  migrationResult,
  // `nothingSent`: dohc turned the request away itself. A Collection's rules can refuse with any code.
  refusedResult.extend({ nothingSent: z.literal(true).optional() }).strict(),
  ...DatasetResult.options.filter(
    (
      option,
    ): option is Exclude<
      (typeof DatasetResult.options)[number],
      | typeof fileResult
      | typeof descriptionResult
      | typeof cliMigrationResult
      | typeof changesResult
      | typeof refusedResult
    > =>
      option !== fileResult &&
      option !== descriptionResult &&
      option !== cliMigrationResult &&
      option !== changesResult &&
      option !== refusedResult,
  ),
]);
export type DesktopDatasetResult = z.infer<typeof DesktopDatasetResult>;
/** Runs a CLI request through the desktop's handler, converting a file's base64 to bytes and back once. */
export async function runDesktopDataset(
  input: AnsweredDatasetRequest,
  run: (request: DesktopDatasetRequest) => Promise<DesktopDatasetResult>,
): Promise<DatasetResult> {
  let request: DesktopDatasetRequest = input as Exclude<
    AnsweredDatasetRequest,
    { action: "upload" }
  >;
  if (input.action === "upload") {
    const { bytesBase64, ...rest } = input;
    request = { ...rest, bytes: Buffer.from(bytesBase64, "base64") };
  }
  const result = await run(request);
  if (result.kind === "file" && result.bytes.byteLength > DATASET_CLI_FILE_BYTES)
    throw new AppBackendLimitError(cliFileLimit(result.bytes.byteLength));
  if (result.kind === "description") {
    // Only the window reads where the Collection is. This answer stays as earlier versions read it.
    const { place: _, ...described } = result;
    return DatasetResult.parse(described);
  }
  if (result.kind === "refused") {
    const { nothingSent: _, ...refusal } = result;
    return DatasetResult.parse(refusal);
  }
  return DatasetResult.parse(
    result.kind === "file"
      ? {
          kind: "file",
          file: result.file,
          bytesBase64: Buffer.from(result.bytes).toString("base64"),
        }
      : result,
  );
}

// Local metadata only. These ids never enter a request or its authorship.
export const DESKTOP_DATASET_CAPABILITIES = {
  list: "dataset.list",
  describe: "dataset.describe",
  types: "dataset.types.write",
  sql: "dataset.sql.read",
  trace: "dataset.trace.read",
  history: "dataset.history.list",
  historyRevision: "dataset.history.revision",
  prepareHistoryRestore: "dataset.history.restore.prepare",
  lifecycle: "dataset.lifecycle.read",
  deletePreview: "dataset.delete.preview",
  delete: "dataset.delete",
  archive: "dataset.archive",
  restore: "dataset.restore",
  pendingAttempts: "dataset.attempts.list",
  reconcileAttempt: "dataset.attempt.reconcile",
  cancelAttempt: "dataset.attempt.cancel",
  permissions: "dataset.permissions.read",
  setGrant: "dataset.grant.set",
  removeGrant: "dataset.grant.remove",
  export: "dataset.export",
  prepareRecovery: "dataset.recovery.prepare",
  claimRecovery: "dataset.recovery.claim",
  discardRecovery: "dataset.recovery.discard",
  upload: "dataset.file.upload",
  file: "dataset.file.read",
  createForm: "dataset.form.create",
  prepareRelationChoices: "dataset.relation.choices.prepare",
  create: "dataset.create",
  prepare: "dataset.prepare",
  approve: "dataset.approve",
  approval: "dataset.approval.read",
  confirmApproval: "dataset.approval.confirm",
  discard: "dataset.discard",
  prepareMigration: "dataset.migration.prepare",
  askToApply: "dataset.change.ask",
  migrationPreviewPage: "dataset.migration.preview",
  prepareSchemaChange: "dataset.schema.change.prepare",
  approveMigration: "dataset.migration.approve",
  discardMigration: "dataset.migration.discard",
  invoke: "dataset.operation.invoke",
  call: "dataset.operation.invoke",
  invokeMany: "dataset.operation.batch",
  cancelInvoke: "dataset.operation.cancel",
} as const satisfies Record<DesktopDatasetRequest["action"], CapabilityId>;
export const DATASET_CAPABILITIES = {
  ...DESKTOP_DATASET_CAPABILITIES,
  watch: "dataset.history.list",
} as const satisfies Record<CliDatasetRequest["action"], CapabilityId>;
