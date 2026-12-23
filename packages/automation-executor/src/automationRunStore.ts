import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readdir, readFile, rename, rm, rmdir } from "node:fs/promises";
import type { Stats } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { JsonValue } from "@dohc/app-backend-runtime/automation";
import { ownedFileRefusal, readOwnedFile } from "@dohc/workspace-core/owned-file";
import type { AutomationChangeKind } from "@dohc/workspace-engine-client";
import type { PlannedEffect, StepOutput } from "./automationPlan";
import { StoredReachVerdictSchema, type StoredReachVerdict } from "./reachVerdicts";
import {
  SharedFileUpdateSchema,
  UndoWriteSchema,
  type UndoWrite,
} from "@dohc/workspace-contracts/shared-file-settlement";
import { sharedFileUpdateKey } from "./sharedFileSettlement";
export { sharedFileUpdateKey } from "./sharedFileSettlement";
export type { UndoWrite } from "@dohc/workspace-contracts/shared-file-settlement";

const AppliedWriteSchema = z.object({ of: z.string(), draft: SharedFileUpdateSchema.optional() });
/**
 * A person applied again the refused write whose shared update has key `of`.
 * A shared host that accepted it at once leaves no draft.
 */
export type AppliedWrite = z.infer<typeof AppliedWriteSchema>;

// This computer's record of each Collection automation run, under
// <workspace>/.dohc/local/automations. Claims are local to the computer that
// ran them, so their runs are too. Each step is appended to a run's progress once
// it is planned, before its first effect, and each effect as it lands, before
// the next one starts. A run that stops part way, from a crash or a failed
// write, resumes from here: it evaluates no saved step again, so no effect
// lands twice. Undo and run history read the same records.
//
// A whole file is written to a temporary name, flushed to disk, and renamed
// over the old one, so a crash leaves the old record or the new one. An
// appended line is flushed before the next effect starts.
//
// What is saved here decides what automations may do: which steps a person
// allowed, which runs can resume, what an Undo reverses. So the store reads
// only files this user owns and alone can change, and a file it does not
// trust reads as one it cannot read, which never allows more.

/** A kept field's identity and display name, at its document or dataset Collection path. */
export type UndoKeptField = {
  recordId: string;
  field: string;
  path: string | null;
  fieldName: string;
  datasetRecordId: string | number | null;
};

// The executor refuses a step that would make a run's saved steps, with every
// effect recorded as planned, larger than this, before the step writes.
export const RUN_PLAN_BUDGET_BYTES = 4 * 1024 * 1024;
// The largest saved run this store writes or reads. It leaves room for
// values other people changed that are larger than the plan expected.
export const MAX_RUN_FILE_BYTES = 4 * RUN_PLAN_BUDGET_BYTES;
// Progress cannot consume the space needed for terminal state and Undo.
const MAX_RUN_HEADER_BYTES = RUN_PLAN_BUDGET_BYTES;
const MAX_RUN_PROGRESS_BYTES = MAX_RUN_FILE_BYTES - MAX_RUN_HEADER_BYTES;
// Run history keeps a claim's saved runs this long after its last run
// ended, as both ledgers keep the claim itself.
const RUN_HISTORY_MS = 30 * 24 * 60 * 60 * 1000;
// A folder is read whole at most this often, so a busy automation's runs
// are not all read every pass; a run may stay this much past its 30 days.
const WHOLE_READ_MS = 24 * 60 * 60 * 1000;
// The most plan files one expiry batch reads, unless the store is told otherwise.
export const EXPIRE_BATCH_RUNS = 200;

// Values are this computer's own writes, read back as JSON.parse left them;
// the write seam checks each one again before it writes.
const JsonValueSchema = z.custom<JsonValue>((value) => value !== undefined);
const TargetSchema = z.object({
  recordId: z.string(),
  collectionPath: z.string(),
  path: z.string(),
});
const DatasetRecordIdSchema = z.union([z.string(), z.number()]);
// The approved rules a dataset effect was planned under. It runs under them
// or not at all.
const DatasetRulesSchema = z.object({
  datasetId: z.string(),
  revision: z.number().int().positive(),
  revisionSha256: z.string(),
});
const DatasetFieldSchema = z.object({
  fieldId: z.string(),
  field: z.string(),
  before: JsonValueSchema,
  after: JsonValueSchema,
});
const EffectSchema = z.union([
  z.object({
    kind: z.literal("set"),
    target: TargetSchema,
    fields: z.array(
      z.object({ field: z.string(), before: JsonValueSchema, after: JsonValueSchema }),
    ),
  }),
  z.object({
    kind: z.literal("add"),
    collectionPath: z.string(),
    recordId: z.string(),
    name: z.string(),
    fields: z.array(z.object({ field: z.string(), value: JsonValueSchema })),
  }),
  z.object({
    kind: z.literal("dataset-edit"),
    collectionPath: z.string().optional(),
    rules: DatasetRulesSchema,
    operationId: z.string(),
    tableId: z.string(),
    // A record the step read, at the version it read.
    target: z.object({ recordId: DatasetRecordIdSchema, version: z.number().int().positive() }),
    fields: z.array(DatasetFieldSchema),
  }),
  z.object({
    kind: z.literal("dataset-create"),
    collectionPath: z.string().optional(),
    rules: DatasetRulesSchema,
    operationId: z.string(),
    tableId: z.string(),
    values: z.array(z.object({ fieldId: z.string(), field: z.string(), value: JsonValueSchema })),
    // The approved deletes every editor could use when the run was planned,
    // which an Undo may delete the added record with (datasetUndoDeletes).
    deletes: z.array(z.string()),
  }),
  // An action to run with the input its formulas gave, saved before it is
  // sent so a resumed run sends the same input under the same key.
  z.object({
    kind: z.literal("dataset-action"),
    collectionPath: z.string().optional(),
    rules: DatasetRulesSchema,
    operationId: z.string(),
    tableId: z.string(),
    input: z.record(z.string(), JsonValueSchema),
  }),
  z.object({
    kind: z.literal("message"),
    effectId: z.string(),
    messageId: z.string(),
    threadId: z.string(),
    to: z.object({
      kind: z.literal("group"),
      channelId: z.string(),
      lane: z.enum(["posts", "chat"]),
    }),
    name: z.string(),
    channelWireId: z.string(),
    body: z.string(),
  }),
  // Retired step kind kept readable for History and Undo of saved runs.
  z.object({
    kind: z.literal("message"),
    effectId: z.string(),
    messageId: z.string(),
    threadId: z.string(),
    to: z.object({ kind: z.literal("direct-message"), userId: z.string(), threadId: z.string() }),
    name: z.string(),
    channelWireId: z.string(),
    body: z.string(),
    byFormula: z.boolean().optional(),
  }),
  z.object({ kind: z.literal("wake-skipped") }),
  z.object({
    kind: z.literal("wake"),
    effectId: z.string(),
    messageId: z.string(),
    threadId: z.string(),
    person: z.string(),
    body: z.string(),
  }),
  z.object({
    kind: z.literal("notice"),
    name: z.string(),
    notice: z.object({
      noticeId: z.string(),
      kind: z.literal("automation-notify"),
      title: z.string(),
      body: z.string(),
      target: z.object({
        path: z.string(),
        record: z.string().optional(),
        automation: z.string(),
        run: z.string(),
      }),
      recipientUserId: z.string(),
    }),
    byFormula: z.boolean().optional(),
    // The person's operations on the list read all of this text when it was
    // written. Without it, those operations never let the notice go.
    readInList: z.literal(true).optional(),
  }),
  z.object({
    kind: z.literal("http"),
    deliveryId: z.string().min(1),
    collectionPath: z.string().min(1),
    automationId: z.string().min(1),
    stepOrdinal: z.number().int().nonnegative(),
    targetLabel: z.string().min(1),
    url: z.union([
      z.object({ kind: z.literal("literal"), url: z.string().min(1) }),
      z.object({ kind: z.literal("secret"), secret: z.string().min(1) }),
    ]),
    headers: z.array(z.object({ name: z.string().min(1), value: z.string() })),
    secretHeaders: z.array(
      z.object({
        name: z.string().min(1),
        secret: z.string().min(1),
        prefix: z.string().nullable(),
      }),
    ),
    body: z.string().nullable(),
    defaultContentType: z.enum(["application/json", "text/plain; charset=utf-8"]).nullable(),
  }),
]);
const RefSchema = z.object({
  id: z.string(),
  key: DatasetRecordIdSchema.optional(),
  path: z.string(),
});
const OutputSchema = z.union([
  z.object({ kind: z.literal("find"), records: z.array(RefSchema) }),
  z.object({ kind: z.literal("if"), branch: z.boolean() }),
  z.object({ kind: z.literal("code"), value: JsonValueSchema }),
]);
// A step as it was planned: its effects, and what it leaves for later steps.
const CollectionRefSchema = z.object({ collectionId: z.string().min(1), path: z.string().min(1) });
// A step as it was planned: its effects, what it leaves for later steps, and
// each Collection it writes that the run had not named before it.
const StepSchema = z.object({
  ordinal: z.number().int().nonnegative(),
  findMs: z.number().nonnegative().optional(),
  planMs: z.number().nonnegative().optional(),
  appendMs: z.number().nonnegative().optional(),
  appendCount: z.number().int().nonnegative().optional(),
  codeFileSha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/u)
    .optional(),
  httpRefusedBeforeSend: z.literal(true).optional(),
  effects: z.array(EffectSchema),
  output: OutputSchema.optional(),
  collections: z.array(CollectionRefSchema).optional(),
  destinations: z
    .array(z.object({ path: z.string(), rules: DatasetRulesSchema.nullable() }))
    .optional(),
});
const SettlementSchema = z.object({
  draft: SharedFileUpdateSchema,
  state: z.enum(["settled", "not-accepted", "absent"]),
});
export function sharedReversalsOf(
  runs: readonly StoredRun[],
): NonNullable<import("./collectionAutomationUndo").CollectionAutomationUndone["sharedReversals"]> {
  const statuses = new Map(
    runs
      .flatMap((run) => run.sharedSettlements ?? [])
      .map((status) => [sharedFileUpdateKey(status.draft), status.state]),
  );
  return recordedReversalsOf(runs).flatMap((write) => {
    const state = statuses.get(sharedFileUpdateKey(write.draft));
    return state === "settled" || state === "absent"
      ? []
      : [{ ...write, state: state ?? "pending" }];
  });
}
export function recordedReversalsOf(runs: readonly StoredRun[]): UndoWrite[] {
  return [
    ...new Map(
      runs
        .flatMap((run) => run.undoWrites ?? [])
        .map((write) => [JSON.stringify([write.recordId, write.field]), write]),
    ).values(),
  ];
}
export const WriteSchema = z.union([
  z.object({
    kind: z.literal("field"),
    sharedFileUpdate: SharedFileUpdateSchema.optional(),
    sharedFileUpdateState: z.enum(["pending", "settled", "not-accepted", "absent"]).optional(),
    applied: z.enum(["pending", "settled", "not-accepted", "absent"]).optional(),
    recordId: z.string(),
    path: z.string(),
    field: z.string(),
    before: JsonValueSchema,
    after: JsonValueSchema,
  }),
  z.object({ kind: z.literal("created"), recordId: z.string(), path: z.string() }),
  z.object({
    kind: z.literal("kept"),
    recordId: z.string(),
    path: z.string(),
    field: z.string(),
    planned: JsonValueSchema,
    current: JsonValueSchema,
  }),
  z.object({
    kind: z.literal("skipped"),
    recordId: z.string(),
    path: z.string(),
    reason: z.string(),
  }),
  // A dataset edit that landed: each field's value before (the operation's
  // priorValues) and after, and the record's version it was sent at and the
  // version it left. A gap between one write's version and the next shows
  // that someone else wrote in between.
  z.object({
    kind: z.literal("dataset-edit"),
    rules: DatasetRulesSchema,
    operationId: z.string(),
    tableId: z.string(),
    recordId: DatasetRecordIdSchema,
    expectedVersion: z.number().int().positive(),
    version: z.number().int().positive(),
    fields: z.array(DatasetFieldSchema),
  }),
  // A record the run added, and the deletes its plan recorded for an Undo.
  z.object({
    kind: z.literal("dataset-created"),
    rules: DatasetRulesSchema,
    operationId: z.string(),
    tableId: z.string(),
    recordId: DatasetRecordIdSchema,
    version: z.number().int().positive(),
    deletes: z.array(z.string()),
  }),
  // An action that ran, by its label then, and the dataset revision its
  // commit made. `undo` is what its reverse action takes, for an action the
  // rules say can be reversed, and `reverseOperationId` is that reverse.
  z.object({
    kind: z.literal("dataset-action"),
    rules: DatasetRulesSchema,
    operationId: z.string(),
    tableId: z.string(),
    name: z.string(),
    revision: z.number().int().nonnegative(),
    undo: JsonValueSchema.optional(),
    // The reverse action the rules named when this one ran; Undo runs that one or none.
    reverseOperationId: z.string().optional(),
  }),
  z.object({
    kind: z.literal("dataset-kept"),
    datasetId: z.string(),
    tableId: z.string(),
    recordId: DatasetRecordIdSchema,
    fieldId: z.string(),
    field: z.string(),
    planned: JsonValueSchema,
    current: JsonValueSchema,
  }),
  z.object({
    kind: z.literal("dataset-skipped"),
    datasetId: z.string(),
    tableId: z.string(),
    recordId: DatasetRecordIdSchema,
    reason: z.string(),
  }),
  z.object({ kind: z.literal("wake-skipped") }),
  // A post the automation wrote, and where it went.
  z.object({ kind: z.literal("message"), messageId: z.string(), name: z.string() }),
  // A notice the automation sent, and to whom.
  z.object({
    kind: z.literal("notice"),
    noticeId: z.string(),
    name: z.string(),
    supersededBy: z.string().optional(),
  }),
  z.object({
    kind: z.literal("http-sent"),
    target: z.string(),
    status: z.number().int(),
    deliveryId: z.string(),
    method: z.literal("GET").optional(),
    fetched: z.literal(true).optional(),
  }),
]);
// Effect application time excludes the progress append. The count is per
// completed effect, including effects whose fields were kept or skipped.
const AppliedSchema = z.object({
  ordinal: z.number().int().nonnegative(),
  writes: z.array(WriteSchema),
  writeMs: z.number().nonnegative().optional(),
  writeCount: z.number().int().nonnegative().optional(),
  response: JsonValueSchema.optional(),
  code: z.array(z.object({ file: z.string(), sha256: z.string() })).optional(),
});
// A record the run created: the id its plan gave it, which finds it again on
// a retry, and the id and path the engine gave it.
const CreatedSchema = z.object({
  ordinal: z.number().int().nonnegative(),
  planned: z.string(),
  recordId: z.string(),
  path: z.string(),
});
// A dataset edit refused because its record changed, sent again: the record's
// new version, the fields still to write, and what the re-read kept.
const ReplanSchema = z.object({
  effect: z.number().int().nonnegative(),
  replan: z.number().int().positive(),
  version: z.number().int().positive(),
  fields: z.array(DatasetFieldSchema),
  kept: z.array(WriteSchema),
});
// A dataset Undo's request sent again after its record changed: saved before
// it is sent, so an Undo that stops part way sends it again under the same key.
const UndoRequestSchema = z.object({
  datasetId: z.string(),
  tableId: z.string(),
  recordId: DatasetRecordIdSchema,
  operationId: z.string(),
  version: z.number().int().positive(),
  values: z.record(z.string(), JsonValueSchema),
});
// A dataset Undo's call, exactly as it is sent: the reverse of an action the
// runs ran, by the commit it made, or the delete of a record they added.
// Every one is saved, in the order sent, before the first is sent, so an
// Undo that stops part way sends the same requests under the same keys and
// never chooses again.
const UndoCallSchema = z.union([
  z.object({
    kind: z.literal("reverse"),
    rules: DatasetRulesSchema,
    operationId: z.string(),
    // The action it reverses, and the dataset revision that action's commit made.
    action: z.string(),
    revision: z.number().int().nonnegative(),
    input: JsonValueSchema,
    idempotencyKey: z.string(),
  }),
  z.object({
    kind: z.literal("delete"),
    rules: DatasetRulesSchema,
    tableId: z.string(),
    recordId: DatasetRecordIdSchema,
    operationId: z.string(),
    expectedVersion: z.number().int().positive(),
    idempotencyKey: z.string(),
  }),
]);
const StoredRunSchema = z.object({
  version: z.literal(13),
  durableEffects: z.number().int().nonnegative().default(0),
  claimId: z.string().min(1),
  automationId: z.string().min(1),
  definitionHash: z.string().min(1),
  keySeed: z.string().min(1),
  startedAtMs: z.number(),
  finishedAtMs: z.number().nullable(),
  steps: z.array(StepSchema),
  applied: z.array(AppliedSchema),
  created: z.array(CreatedSchema),
  replans: z.array(ReplanSchema),
  undoRequests: z.array(UndoRequestSchema),
  undoCalls: z.array(UndoCallSchema),
  undoCovers: z.array(z.string()),
  readableFields: z.array(z.string()).nullable(),
  collections: z.array(CollectionRefSchema),
  rules: DatasetRulesSchema.nullable(),
  superseded: z.boolean(),
  undo: z.enum(["started", "done"]).nullable(),
  undoScope: z.string().min(1).optional(),
  undoKeptScope: z.string().min(1).optional(),
  undoKeptRuns: z.array(z.string().min(1)).optional(),
  undoKept: z.array(
    z.object({
      recordId: z.string(),
      field: z.string(),
      path: z.string().nullable(),
      fieldName: z.string(),
      datasetRecordId: DatasetRecordIdSchema.nullable(),
    }),
  ),
  sharedSettlements: z.array(SettlementSchema).optional(),
  undoWrites: z.array(UndoWriteSchema).optional(),
  appliedWrites: z.array(AppliedWriteSchema).optional(),
  settled: z.boolean(),
  outcome: z
    .union([
      z.object({ state: z.literal("done") }),
      z.object({
        state: z.literal("failed"),
        error: z.string(),
        run: z.number().int().positive(),
        step: z.number().int().nonnegative(),
      }),
    ])
    .nullable(),
});

// The first JSONL line names the format and holds everything but progress.
const HeaderSchema = StoredRunSchema.omit({
  steps: true,
  applied: true,
  created: true,
  replans: true,
  undoRequests: true,
  undoCalls: true,
  undoCovers: true,
  undoWrites: true,
  appliedWrites: true,
}).extend({ kind: z.literal("header") });
// When each folder of saved runs next holds a claim past its 30 days, and
// the claims in it that expiry asks about on every pass.
const ExpirySchema = z.object({
  version: z.literal(1),
  folders: z.array(
    z.object({ folder: z.string().min(1), until: z.number(), recheck: z.array(z.string().min(1)) }),
  ),
});

const PendingRestoreSchema = z.object({
  id: z.string().min(1),
  claims: z.array(z.string().min(1)),
  serverRelease: z.literal(true).optional(),
  session: z
    .object({
      grants: z.array(z.string().min(1)),
      target: z.union([
        z.object({ kind: z.literal("person"), userId: z.string().min(1) }),
        z.object({ kind: z.literal("link"), grantId: z.string().min(1) }),
      ]),
      label: z.string(),
      definitions: z.array(
        z.object({ collectionPath: z.string(), id: z.string(), definitionHash: z.string() }),
      ),
      filesUndone: z.boolean(),
      undoingFiles: z.boolean().optional(),
      restoreGrants: z.array(z.string().min(1)).optional(),
      nextGrants: z.array(z.string().min(1)).optional(),
      receipts: z.array(
        z.object({
          path: z.string(),
          restoredMomentId: z.string(),
          removed: z.boolean().optional(),
        }),
      ),
      intents: z.array(z.string().min(1)).optional(),
      // The desktop validates its outcome with the bridge contract on recovery.
      result: z.unknown(),
    })
    .optional(),
});
export type PendingRestore = z.infer<typeof PendingRestoreSchema>;
export type PendingRestoreUpdate = Pick<PendingRestore, "id"> & Partial<Omit<PendingRestore, "id">>;
const RestoreReceiptSchema = z.object({
  path: z.string(),
  restoredMomentId: z.string(),
  removed: z.boolean().optional(),
});
const RestoreLineSchema = z.discriminatedUnion("kind", [
  z.object({ version: z.literal(2), kind: z.literal("restore"), entry: PendingRestoreSchema }),
  z.object({
    version: z.literal(2),
    kind: z.literal("intents"),
    id: z.string(),
    momentIds: z.array(z.string().min(1)),
  }),
  z.object({
    version: z.literal(2),
    kind: z.literal("receipts"),
    id: z.string(),
    receipts: z.array(RestoreReceiptSchema),
    originalMomentIds: z.array(z.string()).default([]),
  }),
  z.object({
    version: z.literal(2),
    kind: z.literal("undo-receipts"),
    id: z.string(),
    momentIds: z.array(z.string()),
    originalMomentIds: z.array(z.string()).default([]),
  }),
]);

/**
 * What one effect did: a field the automation wrote, a record it added, a
 * field someone else had changed since the plan (kept as they left it), or a
 * record it could no longer find.
 */
export type RunWrite = z.infer<typeof WriteSchema> & { unconfirmed?: true };
/** A planned effect on a dataset record, through one of its approved operations. */
export type DatasetEffect = Extract<
  z.infer<typeof EffectSchema>,
  { kind: "dataset-edit" | "dataset-create" | "dataset-action" }
>;
export type DatasetReplan = z.infer<typeof ReplanSchema>;
export type DatasetUndoRequest = z.infer<typeof UndoRequestSchema>;
export type DatasetUndoCall = z.infer<typeof UndoCallSchema>;
/** A retired direct-message effect kept readable for History and Undo of saved runs. */
export type LegacyDirectMessageEffect = Extract<
  z.infer<typeof EffectSchema>,
  { kind: "message"; to: { kind: "direct-message" } }
>;
/** One planned step: its effects, on document records or on dataset records, and its result. */
export interface StoredStep {
  /** Step reads and Finds, excluding planning and formula evaluation. */
  findMs?: number;
  /** Planning and formula evaluation, excluding reads. */
  planMs?: number;
  /** Effect-result appends, persisted by the existing run save. */
  appendMs?: number;
  appendCount?: number;
  codeFileSha256?: string;
  httpRefusedBeforeSend?: true;
  destinations?: Array<{
    path: string;
    rules: { datasetId: string; revision: number; revisionSha256: string } | null;
  }>;
  ordinal: number;
  effects: Array<
    PlannedEffect | DatasetEffect | LegacyDirectMessageEffect | { kind: "wake-skipped" }
  >;
  output?: StepOutput;
  /**
   * Each document Collection the step writes that the run had not named
   * before it, saved in the same line as the step, so its identity is never
   * missing while the step is there.
   */
  collections?: Array<{ collectionId: string; path: string }>;
}

/** Writes whose durability depends on the engine WAL barrier. */
export function engineWrite(write: RunWrite): boolean {
  return write.kind === "field" || write.kind === "created" || write.kind === "message";
}

/** Whether History and Undo can trust this recorded write. */
export function writeConfirmed(run: StoredRun, index: number, write: RunWrite): boolean {
  return index < run.durableEffects || !engineWrite(write);
}

/** One run of one claim under one definition of its automation. */
export interface StoredRun {
  version: 13;
  /** Recorded effects whose writes survived the engine durability barrier. */
  durableEffects: number;
  claimId: string;
  /** The engine automation id, "collection:<collection id>#<id>". */
  automationId: string;
  definitionHash: string;
  /** What the run's idempotency keys and added record ids derive from: the definition hash and the claim's run. */
  keySeed: string;
  startedAtMs: number;
  /**
   * When the run ended: its outcome was saved, or a person started its claim
   * over. Null while it can still go on. An Undo leaves it, so an undone run
   * leaves run history when it would have anyway.
   */
  finishedAtMs: number | null;
  /** The steps planned so far, in the order they ran, each saved before its first effect. */
  steps: StoredStep[];
  /** Effect receipts in step order. The watermark confirms their durability. */
  applied: Array<z.infer<typeof AppliedSchema>>;
  /**
   * Records the run created, each under the id its plan gave it and the id
   * the engine gave it, saved before their fields are written.
   */
  created: Array<{ ordinal: number; planned: string; recordId: string; path: string }>;
  /** Dataset edits sent again after their record changed, saved before each is sent. */
  replans: DatasetReplan[];
  /** Dataset Undo requests sent again after their record changed, saved before each is sent. */
  undoRequests: DatasetUndoRequest[];
  /** A dataset Undo's reverses of actions and deletes of added records, all saved before the first is sent. */
  undoCalls: DatasetUndoCall[];
  /**
   * The runs of the claim, by key seed, whose reverses and deletes an Undo
   * planned and saved in `undoCalls`. A run no saved list covers, such as
   * one Stop and restore left out, is planned when an Undo takes it.
   */
  undoCovers: string[];
  /**
   * Dataset, table, and field keys the plan's formulas could see, or null for
   * a document Collection. Each must remain readable when the run resumes.
   */
  readableFields: string[] | null;
  /**
   * Each document Collection the saved steps write, by its Collection id and
   * its path when the run last saw it. A resume or an Undo moves the run's
   * paths to where each Collection is now.
   */
  collections: Array<{ collectionId: string; path: string }>;
  /**
   * The dataset and approved rules a dataset Collection's run started under,
   * or null for a document Collection. A run resumes only while its
   * Collection keeps that dataset and those rules still resolve.
   */
  rules: { datasetId: string; revision: number; revisionSha256: string } | null;
  /** A person chose to run the claim again from the start under a newer definition. */
  superseded: boolean;
  /**
   * A person's Undo of what this run changed: "started" is saved before it
   * reverses anything, and "done" once it has. Either way the run's keys
   * and record ids are spent, so the claim never runs again, and an Undo
   * that stopped part way resumes.
   */
  undo: "started" | "done" | null;
  /** Stable engine-key scope, saved before Undo starts and shared by the runs it reverses together. */
  undoScope?: string;
  undoKeptScope?: string;
  /** Exact members of the interrupted kept-field attempt, including scope saves not yet completed. */
  undoKeptRuns?: string[];
  /**
   * The fields a done Undo left because they no longer held what the run
   * wrote. Another run may have written them after this one, so Undo and
   * Stop and restore try them again.
   */
  undoKept: UndoKeptField[];
  sharedSettlements?: Array<z.infer<typeof SettlementSchema>>;
  undoWrites?: UndoWrite[];
  /** Each change a person applied again after a shared file did not accept it, oldest first. */
  appliedWrites?: AppliedWrite[];
  /** The engine accepted this run's claim as done, so nothing will resume it. */
  settled: boolean;
  /**
   * A failed run names the claim's run it failed in (1, plus one per Try
   * again) and the step it failed at.
   */
  outcome: { state: "done" } | { state: "failed"; error: string; run: number; step: number } | null;
}

const SubscriptionsSchema = z.object({
  version: z.literal(1),
  subscriptions: z.array(
    z.union([
      z.object({
        automationId: z.string().min(1),
        path: z.string().min(1),
        kinds: z.array(z.enum(["added", "changed", "removed"])),
        fields: z.array(z.string()).optional(),
      }),
      z.object({
        automationId: z.string().min(1),
        groupId: z.string().min(1),
        startsWith: z.string().optional(),
      }),
    ]),
  ),
});

const ReachVerdictsSchema = z.object({
  version: z.literal(3),
  verdicts: z.array(StoredReachVerdictSchema),
  hostRecord: z.number().int().nonnegative(),
  unproven: z.array(z.string()),
  unprovenAll: z.boolean(),
  unprovenFolders: z.array(z.string()),
  unprovenPaths: z.array(z.string()),
  pending: z.number().int().nonnegative().nullable(),
  taken: z.number().int().nonnegative().nullable(),
});

/**
 * Each step's last reach verdict, the relay's last release or take over this
 * computer took them at, the definitions whose steps it holds until a
 * current editor confirms them because it could not take the last host's,
 * whether that covers every definition it has not seen yet, the Collections
 * whose automations it could not list, the host generation whose record it
 * has not read yet, and the one it took.
 */
export interface StoredReach {
  verdicts: StoredReachVerdict[];
  hostRecord: number;
  unproven: string[];
  unprovenAll: boolean;
  unprovenFolders: string[];
  unprovenPaths: string[];
  pending: number | null;
  taken: number | null;
}

const TimeoutsSchema = z.object({
  version: z.literal(1),
  timeouts: z.array(
    z.object({ automationId: z.string().min(1), count: z.number().int().nonnegative() }),
  ),
});

const CircuitBreakersSchema = z.object({
  version: z.literal(1),
  breakers: z.array(
    z.object({
      automationId: z.string().min(1),
      claimId: z.string().min(1),
      datasetInstance: z.string().min(1).nullable(),
      reason: z.literal("consecutive-timeouts"),
      collectionPath: z.string().min(1),
      run: z.number().int().positive(),
    }),
  ),
});
export type StoredCircuitBreaker = z.infer<typeof CircuitBreakersSchema>["breakers"][number];

const ReportedFailuresSchema = z.object({
  version: z.literal(1),
  failures: z.array(
    z.object({
      automationId: z.string().min(1),
      datasetInstance: z.string().min(1).nullable(),
      // The failed run the notice names.
      claimId: z.string().min(1),
      generation: z.number().int().nonnegative(),
      open: z.boolean(),
    }),
  ),
});

// The runs whose Undo started and has not finished, so run history keeps
// their claims. One entry per run, since each of a claim's runs is saved
// undone in turn.
const UnfinishedUndosSchema = z.object({
  version: z.literal(1),
  runs: z.array(
    z.object({
      automationId: z.string().min(1),
      claimId: z.string().min(1),
      run: z.string().min(1),
    }),
  ),
});

const SharedWaitingSchema = z.object({
  version: z.literal(1),
  runs: z.array(
    z.object({
      automationId: z.string().min(1),
      claimId: z.string().min(1),
      keySeed: z.string().min(1),
      told: z.literal(true).optional(),
    }),
  ),
});
export type SharedWaitingRun = z.infer<typeof SharedWaitingSchema>["runs"][number];

const EnabledAutomationsSchema = z.object({
  version: z.literal(1),
  collections: z.array(z.object({ path: z.string().min(1), enabled: z.array(z.string().min(1)) })),
});

/** The newest failure of one automation this computer sent a notice for. */
export type ReportedFailure = z.infer<typeof ReportedFailuresSchema>["failures"][number];

/** A claim whose saved runs expiry weighs. */
export interface ExpiringClaim {
  automationId: string;
  claimId: string;
  /** The dataset its Collection kept, whose own ledger may hold the claim. */
  datasetId: string | null;
}

/**
 * What the ledgers say of a claim expiry weighs. `open`: it may still run
 * or change, as while it is pending or running, or an Undo or Try again is
 * changing it. `settled`: a ledger holds it done or failed. `gone`: no
 * ledger holds it. `unknown`: a ledger that may hold it cannot say.
 */
export type ClaimStanding = "open" | "settled" | "gone" | "unknown";

/** An engine subscription this computer holds: records under a path, or one Group's messages. */
export type StoredSubscription =
  | { automationId: string; path: string; kinds: AutomationChangeKind[]; fields?: string[] }
  | { automationId: string; groupId: string; startsWith?: string };

const RUN_SUFFIX = ".json";

function hashName(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

// Makes a new directory entry durable. On POSIX that is an fsync of the
// folder that holds it. Node cannot open a folder for fsync on Windows, where
// NTFS journals the rename or create itself, so a flushed file plus the
// rename is the strongest guarantee there.
async function syncFolder(folder: string): Promise<void> {
  if (process.platform === "win32") return;
  const handle = await open(folder, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

// Something other than a real folder only this user can change: a planted
// link could send run records outside the workspace, and another user who
// can write the folder can delete or replace a file in it. No check on the
// file sees a deletion, and a deleted run starts its claim over, repeating
// its effects. Windows reports no owner or mode.
function unusableFolder(stats: Stats): boolean {
  if (stats.isSymbolicLink() || !stats.isDirectory()) return true;
  const uid = process.getuid?.();
  return uid !== undefined && (stats.uid !== uid || (stats.mode & 0o022) !== 0);
}

// A folder inside the store's folder, made when missing.
async function realFolder(path: string): Promise<string> {
  let stats = await lstat(path).catch(() => null);
  if (stats === null) {
    // Two writers can both find it missing; the second finds the first's
    // folder. 0700 whatever the umask, as each file in it is 0600.
    await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    await syncFolder(dirname(path));
    stats = await lstat(path);
  }
  if (unusableFolder(stats))
    throw new Error(`${path} must be a folder in this workspace that only you can change.`);
  return path;
}

// A folder that must already exist, for reads that change nothing: null only
// when it is not there, and "unusable" when something other than a real
// folder is there or dohc can't look at it, since it may hold saved steps and
// Undo.
async function existingFolder(path: string): Promise<string | null | "unusable"> {
  const stats = await lstat(path).catch((error: NodeJS.ErrnoException) =>
    error.code === "ENOENT" ? null : ("unusable" as const),
  );
  if (stats === null || stats === "unusable") return stats;
  return unusableFolder(stats) ? "unusable" : path;
}

// Share ordering across store instances on every platform. A run rewrite
// holds this queue from its read through rename, so no append can be lost.
const fileQueues = new Map<string, Promise<unknown>>();
function withFile<T>(path: string, work: () => Promise<T>): Promise<T> {
  const absolute = resolve(path);
  const key = process.platform === "win32" ? absolute.toLowerCase() : absolute;
  const next = (fileQueues.get(key) ?? Promise.resolve()).then(work, work);
  const tail = next.then(
    () => undefined,
    () => undefined,
  );
  fileQueues.set(key, tail);
  return next.finally(() => {
    if (fileQueues.get(key) === tail) fileQueues.delete(key);
  });
}

async function retryFileAccess<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (
        process.platform !== "win32" ||
        attempt >= 99 ||
        !["EPERM", "EACCES", "EBUSY"].includes(code ?? "")
      )
        throw error;
      // At most 100 attempts and 2,381 ms of backoff, then the real error.
      await delay(Math.min(2 ** attempt, 25));
    }
  }
}

async function writeDurablyUnlocked(
  path: string,
  text: string,
  assertCurrent: () => void = () => {},
): Promise<void> {
  const temp = `${path}.tmp-${process.pid}-${randomUUID()}`;
  try {
    // 0600 whatever the umask: a reader refuses a file others can write.
    const file = await open(temp, "w", 0o600);
    try {
      await file.writeFile(text);
      await file.sync();
    } finally {
      await file.close();
    }
    // Windows MoveFileEx cannot replace an open destination, even when the
    // reader shares deletion. Keep the flushed snapshot while brief reads finish.
    await retryFileAccess(() => {
      assertCurrent();
      return rename(temp, path);
    });
    await syncFolder(dirname(path));
  } finally {
    await rm(temp, { force: true }).catch(() => undefined);
  }
}

// A file's text, undefined when it does not exist, or null when it is not a
// file of this user's within the size bound.
function readBounded(path: string): Promise<string | undefined | null> {
  return withFile(path, () => readBoundedUnlocked(path));
}

async function readBoundedUnlocked(path: string): Promise<string | undefined | null> {
  const read = await readOwnedFile(path, MAX_RUN_FILE_BYTES).catch(() => null);
  if (read?.status === "missing") return undefined;
  return read?.status === "read" ? read.content : null;
}

const firstLine = (text: string | null | undefined): string | null | undefined => {
  if (typeof text !== "string") return text;
  const end = text.indexOf("\n");
  return end < 0 ? null : text.slice(0, end);
};

function parseHeader(text: string | null | undefined): z.infer<typeof HeaderSchema> | null {
  if (typeof text !== "string") return null;
  try {
    return HeaderSchema.parse(JSON.parse(text));
  } catch {
    return null;
  }
}

async function readHeaderLine(path: string): Promise<string | null | undefined> {
  return firstLine(await readBounded(path));
}

async function readHeaderLineUnlocked(path: string): Promise<string | null | undefined> {
  return firstLine(await readBoundedUnlocked(path));
}

// A file's JSON, undefined when it does not exist, or null when it cannot be
// read as JSON within the size bound.
async function readJson(path: string): Promise<unknown> {
  return parseJson(await readBounded(path));
}

function parseJson(text: string | undefined | null): unknown {
  if (text === undefined || text === null) return text;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const tooLarge = () =>
  new Error(
    "This run's progress is too large for dohc to save, so it stopped. Narrow its Find steps, or split it into smaller automations.",
  );

export interface AutomationRunStore {
  /** Throws AutomationStoreNotOpenedError before the host opens the workspace. */
  pendingRestores(): Promise<PendingRestore[]>;
  savePendingRestore(restore: PendingRestoreUpdate, whilePending?: string): Promise<void>;
  recordRestoreIntents(id: string, momentIds: readonly string[]): Promise<void>;
  recordRestoreReceipts(
    id: string,
    receipts: readonly z.infer<typeof RestoreReceiptSchema>[],
    originalMomentIds?: readonly string[],
  ): Promise<void>;
  undoRestoreReceipts(
    id: string,
    momentIds: readonly string[],
    originalMomentIds?: readonly string[],
  ): Promise<void>;
  removePendingRestore(id: string): Promise<void>;
  recordUndoWrites(run: StoredRun, writes: readonly UndoWrite[]): Promise<void>;
  recordAppliedWrite(run: StoredRun, write: AppliedWrite): Promise<void>;
  /**
   * Every run of one claim, one per run it was planned in. `unreadable` is
   * true when a saved run exists that cannot be read: the claim must not
   * start over as if it had none. Reads only: it makes no folder.
   */
  runsOf(
    automationId: string,
    claimId: string,
  ): Promise<{ runs: StoredRun[]; unreadable: boolean }>;
  /**
   * Batch equivalent of `runsOf`: lists the automation's runs folder once and
   * reads only files matching the requested claims through the same trust and
   * validation checks.
   */
  runsForClaims(
    automationId: string,
    claimIds: readonly string[],
  ): Promise<Map<string, { runs: StoredRun[]; unreadable: boolean }>>;
  /**
   * Saves a run: its state, and its progress as `steps` and `applied` hold
   * it. Refuses a run too large to read back.
   */
  save(run: StoredRun): Promise<void>;
  /** Records one planned step after the run's saved progress, before its first effect. */
  appendStep(run: StoredRun, step: StoredStep): Promise<void>;
  /**
   * Changes a run's settled or Undo state as it is saved now, rewriting
   * its file, so the settle and an Undo never overwrite each other's state
   * with a copy read before it. Throws when the saved run cannot be read.
   */
  updateState(
    run: StoredRun,
    state: Partial<
      Pick<
        StoredRun,
        | "settled"
        | "undo"
        | "undoScope"
        | "undoKeptScope"
        | "undoKeptRuns"
        | "undoKept"
        | "sharedSettlements"
        | "undoWrites"
      >
    >,
  ): Promise<void>;
  supersedeWake(
    automationId: string,
    claimId: string,
    keySeed: string,
    noticeId: string,
    supersededBy: string,
  ): Promise<void>;
  /** Records one landed effect after the run's saved progress. */
  appendEffect(run: StoredRun, applied: StoredRun["applied"][number]): Promise<void>;
  /**
   * Records the record an add-record step created, with the id the engine
   * gave it, before its fields are written.
   */
  recordCreated(run: StoredRun, created: StoredRun["created"][number]): Promise<void>;
  /** Records a dataset edit's replan before it is sent under its new key. */
  recordReplan(run: StoredRun, replan: DatasetReplan): Promise<void>;
  /** Records a dataset Undo request before it is sent again at a record's new version. */
  recordUndoRequest(run: StoredRun, request: DatasetUndoRequest): Promise<void>;
  /**
   * Records every call a dataset Undo sends for the runs `covers` names, in
   * order, in one line, before it sends the first.
   */
  recordUndoCalls(
    run: StoredRun,
    covers: readonly string[],
    calls: readonly DatasetUndoCall[],
  ): Promise<void>;
  /**
   * Removes one batch of saved runs past run history's 30 days: every run
   * of a claim, once each ended 30 days before `now`, none has an
   * unfinished Undo, and no ledger holds the claim. A run that has not
   * ended stays while its claim is open; once it is not, it ended `now`.
   * Reads run headers without parsing progress, and skips a folder until it
   * holds a claim that can go. It asks `standing` and reads each header
   * outside the store write queue, then removes or ends a claim inside it
   * only when its headers are as it read them. `from` is what the
   * batch before answered; the answer is null after the last batch.
   */
  expire(
    now: number,
    standing: (claim: ExpiringClaim) => Promise<ClaimStanding>,
    from: string | null,
  ): Promise<string | null>;
  /**
   * The claims of the runs whose Undo started and has not finished, as each
   * run was last saved, or null when their list cannot be read.
   */
  unfinishedUndos(): Promise<ReadonlySet<string> | null>;
  /** The runs that saved a field update to a shared file that has not ended, when the store lists them. */
  sharedWaiting(): Promise<SharedWaitingRun[]>;
  /**
   * With null, marks a listed run's owner as told. With the number of effects
   * checked, removes the run from the list unless it has saved more since.
   */
  settleSharedWaiting(run: SharedWaitingRun, checkedEffects: number | null): Promise<void>;
  readSubscriptions(): Promise<StoredSubscription[]>;
  saveSubscriptions(subscriptions: readonly StoredSubscription[]): Promise<void>;
  /**
   * The reach verdicts. `unreadable` is true when the file is there and
   * cannot be read, so no step can be treated as seen before.
   */
  readReachVerdicts(): Promise<StoredReach & { unreadable: boolean; missing: boolean }>;
  saveReachVerdicts(reach: StoredReach): Promise<void>;
  /** Where the reach verdicts are saved, for a person to look at. */
  reachVerdictsPath(): Promise<string>;
  /** Consecutive timed-out runs per automation, for the circuit breaker. */
  readTimeouts(): Promise<Map<string, number>>;
  saveTimeouts(timeouts: ReadonlyMap<string, number>): Promise<void>;
  readCircuitBreakers(): Promise<StoredCircuitBreaker[]>;
  recordCircuitBreaker(breaker: StoredCircuitBreaker): Promise<void>;
  clearCircuitBreaker(run: { automationId: string; claimId: string }): Promise<void>;
  /**
   * The newest failure this computer sent a notice for, per automation, so
   * a failure is sent once. `open` is false once its notice was taken back.
   */
  readReportedFailures(): Promise<ReportedFailure[]>;
  saveReportedFailures(reported: readonly ReportedFailure[]): Promise<void>;
  /**
   * The ids of the switched-on automations in each Collection, as this
   * computer last read them, or null before the first save. A switch off
   * made while dohc was closed shows against these.
   */
  readEnabledAutomations(): Promise<Map<string, string[]> | null>;
  saveEnabledAutomations(enabled: ReadonlyMap<string, readonly string[]>): Promise<void>;
}

type ProgressLine =
  | ({ kind: "step" } & StoredStep)
  | ({ kind: "effect" } & StoredRun["applied"][number])
  | ({ kind: "created" } & StoredRun["created"][number])
  | ({ kind: "replan" } & DatasetReplan)
  | ({ kind: "undo-request" } & DatasetUndoRequest)
  | { kind: "undo-calls"; covers: string[]; calls: DatasetUndoCall[] }
  | { kind: "undo-writes"; writes: UndoWrite[] }
  | { kind: "applied-writes"; writes: AppliedWrite[] };

const ProgressLineSchema = z.union([
  StepSchema.extend({ kind: z.literal("step") }),
  AppliedSchema.extend({ kind: z.literal("effect") }),
  CreatedSchema.extend({ kind: z.literal("created") }),
  ReplanSchema.extend({ kind: z.literal("replan") }),
  UndoRequestSchema.extend({ kind: z.literal("undo-request") }),
  z.object({
    kind: z.literal("undo-calls"),
    covers: z.array(z.string()),
    calls: z.array(UndoCallSchema),
  }),
  z.object({ kind: z.literal("undo-writes"), writes: z.array(UndoWriteSchema) }),
  z.object({ kind: z.literal("applied-writes"), writes: z.array(AppliedWriteSchema) }),
]);

function progressText(run: StoredRun): string {
  const lines: ProgressLine[] = [
    ...run.steps.map((step) => ({ kind: "step" as const, ...step })),
    ...run.created.map((created) => ({ kind: "created" as const, ...created })),
    ...run.replans.map((replan) => ({ kind: "replan" as const, ...replan })),
    ...run.applied.map((applied) => ({ kind: "effect" as const, ...applied })),
    ...run.undoRequests.map((request) => ({ kind: "undo-request" as const, ...request })),
    ...(run.undoCovers.length > 0
      ? [{ kind: "undo-calls" as const, covers: run.undoCovers, calls: run.undoCalls }]
      : []),
    ...(run.undoWrites?.length ? [{ kind: "undo-writes" as const, writes: run.undoWrites }] : []),
    ...(run.appliedWrites?.length
      ? [{ kind: "applied-writes" as const, writes: run.appliedWrites }]
      : []),
  ];
  return lines.map((line) => `${JSON.stringify(line)}\n`).join("");
}

/**
 * The folder a host keeps this computer's automation state in, such as the
 * desktop's `<workspace>/.dohc/local`. The store keeps everything under
 * `automations` in it, and never makes the folder itself.
 */
export interface AutomationStoreFolder {
  /**
   * The folder, for a write. Refuses with words a person can read until the
   * host has prepared it, and makes nothing.
   */
  forWrite(): Promise<string>;
  /**
   * Runs `work` on the folder, for a read, or on null when it does not
   * exist, and returns what `work` returned. Refuses when the host does not
   * trust the folder, before `work` runs or after it, so nothing read in it is
   * used. A host that has not opened the workspace refuses with
   * AutomationStoreNotOpenedError. Makes nothing.
   */
  read<T>(work: (dir: string | null) => Promise<T>): Promise<T>;
}

const REFUSED = Symbol("refused");

/**
 * The host has not opened the workspace, so nothing in its store folder can
 * be read yet. The read of the steps a person allowed passes this on, so they
 * don't read as unreadable because of it. Other reads take it as any refusal.
 */
export class AutomationStoreNotOpenedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AutomationStoreNotOpenedError";
  }
}

/**
 * The run store under `automations` in `home`. Reads make no folders.
 * Tests lower `expireBatchRuns` to cross batches with a few runs.
 */
export function createAutomationRunStore(
  home: AutomationStoreFolder,
  assertCurrent: () => void = () => {},
  {
    expireBatchRuns = EXPIRE_BATCH_RUNS,
    listSharedUpdates = false,
  }: { expireBatchRuns?: number; listSharedUpdates?: boolean } = {},
): AutomationRunStore {
  if (!Number.isInteger(expireBatchRuns) || expireBatchRuns < 1)
    throw new RangeError(
      `An expiry batch must read at least one plan file, not ${expireBatchRuns}.`,
    );
  const writeCurrentUnlocked = (path: string, text: string) => {
    assertCurrent();
    return writeDurablyUnlocked(path, text, assertCurrent);
  };
  const writeCurrent = (path: string, text: string) =>
    withFile(path, () => writeCurrentUnlocked(path, text));
  // Writes queue behind each other, so two saves never race one rename.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const guarded = () => {
      assertCurrent();
      return work();
    };
    const next = queue.then(guarded, guarded);
    queue = next.catch(() => undefined);
    return next;
  };
  // The store's folder for a write, made inside the host's folder when missing.
  const base = async () => realFolder(join(await home.forWrite(), "automations"));
  // Runs `work` on the store's folder at `segments` for a read: null when it
  // does not exist, and "unusable" when something other than a folder only
  // this user can change is there. Returns REFUSED when the host refuses its
  // folder, before `work` or after it, or throws when the host has not opened
  // the workspace and `notOpened` says so. Makes nothing.
  const readStoreFolder = async <T>(
    segments: string[],
    work: (found: string | null | "unusable") => Promise<T>,
    notOpened: "refused" | "throws" = "refused",
  ): Promise<T | typeof REFUSED> => {
    // What `work` threw, which is not the host's refusal.
    const failed: { error?: unknown } = {};
    try {
      return await home.read(async (dir) => {
        let found: string | null | "unusable" = dir;
        for (const segment of ["automations", ...segments]) {
          if (found === null || found === "unusable") break;
          found = await existingFolder(join(found, segment));
        }
        try {
          return await work(found);
        } catch (error) {
          failed.error = error;
          throw error;
        }
      });
    } catch (error) {
      if ("error" in failed) throw failed.error;
      if (notOpened === "throws" && error instanceof AutomationStoreNotOpenedError) throw error;
      return REFUSED;
    }
  };
  // One of the store's own files, for a read: undefined when it does not
  // exist, and null when it cannot be read or is not trusted.
  const readStored = async (
    name: string,
    notOpened: "refused" | "throws" = "refused",
  ): Promise<string | undefined | null> => {
    const read = await readStoreFolder(
      [],
      async (found) =>
        found === null ? undefined : found === "unusable" ? null : readBounded(join(found, name)),
      notOpened,
    );
    return read === REFUSED ? null : read;
  };
  const readStoredJson = async (
    name: string,
    notOpened: "refused" | "throws" = "refused",
  ): Promise<unknown> => parseJson(await readStored(name, notOpened));
  const runsFolder = async (automationId: string) =>
    realFolder(join(await realFolder(join(await base(), "runs")), hashName(automationId)));
  const runName = (claimId: string, keySeed: string) =>
    `${hashName(claimId)}-${keySeed.replace(/[^a-z0-9-]/g, "")}`;
  // The unfinished Undos, keyed by automation and run, read once; null when
  // their file cannot be read, so nothing counts as finished.
  let undos: Map<string, { automationId: string; claimId: string; run: string }> | null | undefined;
  const undosFile = async () => join(await base(), "undoing.json");
  let restores: Map<string, PendingRestore> | null | undefined;
  let restoreClaims = new Set<string>();
  const releasedRestores = new Set<string>();
  const restoresFile = async () => join(await base(), "restoring.json");
  const setRestores = (entries: PendingRestore[]) => {
    for (const entry of entries) if (entry.serverRelease) releasedRestores.add(entry.id);
    restores = new Map(entries.map((entry) => [entry.id, entry]));
    restoreClaims = new Set(entries.flatMap((entry) => entry.claims));
  };
  const parseRestores = (text: string | undefined | null): Map<string, PendingRestore> | null => {
    const entries = new Map<string, PendingRestore>();
    if (text === null) {
      restores = null;
      return null;
    }
    try {
      for (const line of (text ?? "").split("\n").slice(0, -1)) {
        const entry = RestoreLineSchema.parse(JSON.parse(line));
        if (entry.kind === "restore") entries.set(entry.entry.id, entry.entry);
        else {
          const session = entries.get(entry.id)?.session;
          if (!session) throw new Error("Restore receipt without a session");
          if (entry.kind === "intents")
            session.intents = [...new Set([...(session.intents ?? []), ...entry.momentIds])];
          else {
            if (entry.kind === "receipts")
              session.receipts = [
                ...new Map(
                  [...session.receipts, ...entry.receipts].map((receipt) => [
                    receipt.restoredMomentId,
                    receipt,
                  ]),
                ).values(),
              ];
            else
              session.receipts = session.receipts.filter(
                (file) => !entry.momentIds.includes(file.restoredMomentId),
              );
            session.intents = session.intents?.filter(
              (id) => !entry.originalMomentIds.includes(id),
            );
          }
        }
      }
      setRestores([...entries.values()]);
    } catch {
      restores = null;
    }
    return restores!;
  };
  const readRestores = async (refresh = false): Promise<Map<string, PendingRestore> | null> =>
    !refresh && restores !== undefined
      ? restores
      : parseRestores(await readStored("restoring.json"));
  const changeRestore = (id: string, entry?: PendingRestoreUpdate, whilePending?: string) =>
    serial(async () => {
      const path = await restoresFile();
      return withFile(path, async () => {
        const known = parseRestores(await readBoundedUnlocked(path));
        if (known === null)
          throw new Error(
            "dohc could not read unfinished Stop and restore progress. Reopen the workspace, then try again.",
          );
        if (whilePending !== undefined) {
          const parent = known.get(whilePending);
          if (!parent?.session || parent.serverRelease) return;
        }
        if (entry && releasedRestores.has(id) && !entry.serverRelease) return;
        const next = new Map(known);
        if (entry)
          next.set(id, PendingRestoreSchema.parse({ claims: [], ...known.get(id), ...entry }));
        else next.delete(id);
        // Whole-state boundaries compact; only per-file receipts append.
        const text = [...next.values()]
          .map((entry) => `${JSON.stringify({ version: 2, kind: "restore", entry })}\n`)
          .join("");
        if (Buffer.byteLength(text) > MAX_RUN_FILE_BYTES) throw tooLarge();
        await writeCurrentUnlocked(path, text);
        setRestores([...next.values()]);
      });
    });
  const readUndos = async () => {
    if (undos !== undefined) return undos;
    const read = await readStoredJson("undoing.json");
    const parsed =
      read === undefined
        ? { success: true as const, data: { version: 1 as const, runs: [] } }
        : UnfinishedUndosSchema.safeParse(read);
    undos = parsed.success
      ? new Map(parsed.data.runs.map((entry) => [`${entry.automationId}\n${entry.run}`, entry]))
      : null;
    return undos;
  };
  // Records whether a saved run's Undo is unfinished, before the run itself is saved.
  const noteUndo = async (run: StoredRun, name: string) => {
    const known = await readUndos();
    if (known === null) return;
    const key = `${run.automationId}\n${name}`;
    if ((run.undo === "started") === known.has(key)) return;
    const next = new Map(known);
    if (run.undo === "started")
      next.set(key, { automationId: run.automationId, claimId: run.claimId, run: name });
    else next.delete(key);
    await writeCurrent(
      await undosFile(),
      `${JSON.stringify({ version: 1, runs: [...next.values()] })}\n`,
    );
    undos = next;
  };
  const sharedWaitingFile = async () => join(await base(), "shared-waiting.json");
  const readSharedWaiting = async () => {
    const parsed = SharedWaitingSchema.safeParse(await readStoredJson("shared-waiting.json"));
    return parsed.success ? parsed.data.runs : [];
  };
  const sameRun = (left: SharedWaitingRun, right: SharedWaitingRun) =>
    left.automationId === right.automationId &&
    left.claimId === right.claimId &&
    left.keySeed === right.keySeed;
  const writeSharedWaiting = async (runs: SharedWaitingRun[]) =>
    writeCurrent(await sharedWaitingFile(), `${JSON.stringify({ version: 1, runs })}\n`);
  const parseRun = (
    text: string | null | undefined,
    name: string,
    automationId: string,
  ): StoredRun | null => {
    if (typeof text !== "string") return null;
    const newline = text.indexOf("\n");
    if (newline < 0) return null;
    const header = parseHeader(text.slice(0, newline));
    if (
      header === null ||
      header.automationId !== automationId ||
      runName(header.claimId, header.keySeed) !== name
    )
      return null;
    const { kind: _kind, ...state } = header;
    const run: StoredRun = {
      ...state,
      steps: [],
      applied: [],
      created: [],
      replans: [],
      undoRequests: [],
      undoCalls: [],
      undoCovers: [],
    };
    const progress = text.slice(newline + 1);
    // A line cut short by a crash is an effect that may have landed and was
    // not recorded; the run resumes it as one.
    const lines = progress.split("\n").slice(0, -1);
    for (const line of lines) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return null;
      }
      const entry = ProgressLineSchema.safeParse(parsed);
      if (!entry.success) return null;
      if (entry.data.kind === "step") {
        const { kind: _kind, ...step } = entry.data;
        run.steps.push(step);
        // The run's state names each Collection where it last saw it; a step
        // names one only until the state is saved again.
        for (const named of step.collections ?? []) {
          if (!run.collections.some((known) => known.collectionId === named.collectionId))
            run.collections.push(named);
        }
      } else if (entry.data.kind === "effect") {
        const { kind: _kind, ...applied } = entry.data;
        run.applied.push(applied);
      } else if (entry.data.kind === "replan")
        run.replans.push({
          effect: entry.data.effect,
          replan: entry.data.replan,
          version: entry.data.version,
          fields: entry.data.fields,
          kept: entry.data.kept,
        });
      else if (entry.data.kind === "undo-request") {
        const { kind: _kind, ...request } = entry.data;
        run.undoRequests.push(request);
      } else if (entry.data.kind === "undo-calls") {
        run.undoCovers.push(...entry.data.covers);
        run.undoCalls.push(...entry.data.calls);
      } else if (entry.data.kind === "applied-writes") {
        run.appliedWrites = [...(run.appliedWrites ?? []), ...entry.data.writes];
      } else if (entry.data.kind === "undo-writes") {
        run.undoWrites = [
          ...new Map(
            [...(run.undoWrites ?? []), ...entry.data.writes].map((write) => [
              JSON.stringify([write.recordId, write.field]),
              write,
            ]),
          ).values(),
        ];
      } else {
        // The newest line for a planned record is the record it created.
        const { ordinal, planned, recordId, path } = entry.data;
        run.created = [
          ...run.created.filter((created) => created.planned !== planned),
          { ordinal, planned, recordId, path },
        ];
      }
    }
    // Steps run in order, and an effect lands only after its step was saved.
    const planned = run.steps.reduce((count, step) => count + step.effects.length, 0);
    if (run.steps.some((step, index) => index > 0 && step.ordinal <= run.steps[index - 1]!.ordinal))
      return null;
    if (run.durableEffects > run.applied.length) return null;
    if (run.applied.length > planned || run.replans.some((replan) => replan.effect >= planned))
      return null;
    return run;
  };
  const readRun = async (folder: string, name: string, automationId: string) =>
    parseRun(await readBounded(join(folder, `${name}${RUN_SUFFIX}`)), name, automationId);
  const runText = (run: StoredRun) => {
    const head = `${JSON.stringify({ ...header(run), kind: "header" })}\n`;
    const progress = progressText(
      run.superseded || run.outcome?.state === "done"
        ? { ...run, applied: run.applied.map(({ response: _response, ...applied }) => applied) }
        : run,
    );
    // Replacing null with any finite JSON timestamp grows by fewer than 32 bytes.
    const headerLimit = MAX_RUN_HEADER_BYTES - (run.finishedAtMs === null ? 32 : 0);
    if (
      Buffer.byteLength(head) > headerLimit ||
      Buffer.byteLength(progress) > MAX_RUN_PROGRESS_BYTES
    )
      throw tooLarge();
    return head + progress;
  };
  // Appends one line durably. A torn line a crash left at the end goes first,
  // so the new line starts on a line of its own.
  const appendLine = async (run: StoredRun, line: ProgressLine) => {
    const folder = await runsFolder(run.automationId);
    const name = runName(run.claimId, run.keySeed);
    const path = join(folder, `${name}${RUN_SUFFIX}`);
    return appendDurableLine(path, line, MAX_RUN_PROGRESS_BYTES);
  };
  const appendDurableLine = async (path: string, line: unknown, limit: number, create = false) => {
    return withFile(path, async () => {
      const text = `${JSON.stringify(line)}\n`;
      const existing = await lstat(path).catch(() => null);
      if (existing === null && create) {
        if (Buffer.byteLength(text) > limit) throw tooLarge();
        await writeCurrentUnlocked(path, text);
        return;
      }
      // A file dohc does not trust is not one to add to.
      if (existing === null || ownedFileRefusal(existing) !== null)
        throw new Error("dohc could not read this run's saved changes in .dohc/local/automations.");
      // Count the header too, so an append needs no separate header read.
      if (existing.size + Buffer.byteLength(text) > limit) throw tooLarge();
      const repair = await open(path, "r+");
      try {
        const last = Buffer.alloc(1);
        if (
          existing.size > 0 &&
          (await repair.read(last, 0, 1, existing.size - 1)).bytesRead === 1 &&
          last[0] !== 0x0a
        ) {
          const whole = await readFile(path);
          assertCurrent();
          await repair.truncate(whole.lastIndexOf(0x0a) + 1);
          await repair.sync();
        }
      } finally {
        await repair.close();
      }
      assertCurrent();
      const file = await retryFileAccess(() => open(path, "a"));
      try {
        assertCurrent();
        await file.appendFile(text);
        await file.sync();
      } finally {
        await file.close();
      }
    });
  };
  const isMissingFile = async (path: string): Promise<boolean> => {
    try {
      await lstat(path);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
  };
  const removeListedFiles = async (folder: string, files: readonly string[]) => {
    for (const file of files) {
      assertCurrent();
      await rm(join(folder, file), { force: true });
    }
  };
  // When each folder next holds a claim past its 30 days, and the claims in
  // it asked about on every pass: read from expiry.json when a pass starts,
  // saved when it ends.
  let schedule: Map<string, { until: number; recheck: string[] }> | null = null;
  const scheduleFile = async () => join(await base(), "expiry.json");
  let expiring: {
    folder: string;
    path: string;
    claims: string[][];
    groups: Map<string, string[]>;
    tmps: Map<string, string[]>;
    removed: Set<string>;
    until: number;
    recheck: string[];
  } | null = null;
  const claimOf = (run: string) => run.slice(0, run.indexOf("-"));
  // What to do with one claim's runs, from their headers as read now.
  type Weighed =
    | { kind: "keep"; until?: number; recheck?: true }
    | { kind: "remove" | "end"; texts: Map<string, string | null | undefined> };
  const weigh = async (
    folder: string,
    names: readonly string[],
    now: number,
    standing: (claim: ExpiringClaim) => Promise<ClaimStanding>,
  ): Promise<Weighed> => {
    if ((await readRestores()) === null) return { kind: "keep", recheck: true };
    const texts = new Map<string, string | null | undefined>();
    const runs: Array<{
      claimId: string;
      automationId: string;
      datasetId: string | null;
      undo: StoredRun["undo"];
      finishedAtMs: number | null;
    }> = [];
    for (const name of names) {
      const path = join(folder, `${name}${RUN_SUFFIX}`);
      const text = await readHeaderLine(path);
      texts.set(name, text);
      // Removed since the folder was listed.
      if (text === undefined) continue;
      const current = parseHeader(text);
      if (current !== null && runName(current.claimId, current.keySeed) === name) {
        const { rules, ...end } = current;
        runs.push({ ...end, datasetId: rules?.datasetId ?? null });
        continue;
      }
      return { kind: "keep" };
    }
    const [first] = runs;
    if (
      first === undefined ||
      runs.some((run) => run.claimId !== first.claimId || run.automationId !== first.automationId)
    )
      return { kind: "keep" };
    if (restoreClaims.has(first.claimId)) return { kind: "keep", recheck: true };
    if (runs.some((run) => run.undo === "started")) return { kind: "keep", recheck: true };
    const claim = {
      automationId: first.automationId,
      claimId: first.claimId,
      datasetId: runs.find((run) => run.datasetId !== null)?.datasetId ?? null,
    };
    if (runs.some((run) => run.finishedAtMs === null)) {
      const state = await standing(claim);
      return state === "open" || state === "unknown"
        ? { kind: "keep", recheck: true }
        : { kind: "end", texts };
    }
    const due = Math.max(...runs.map((run) => run.finishedAtMs!)) + RUN_HISTORY_MS;
    if (due > now) return { kind: "keep", until: due };
    return (await standing(claim)) === "gone"
      ? { kind: "remove", texts }
      : { kind: "keep", recheck: true };
  };
  // Removes a claim's runs, or records that its unended runs ended `now`,
  // only while its headers are as expiry read them and no run joined it.
  const apply = (
    folder: string,
    names: readonly string[],
    weighed: Extract<Weighed, { texts: unknown }>,
    now: number,
    tmps: Map<string, string[]>,
    removed: Set<string>,
  ) =>
    serial(async () => {
      if (names.length !== weighed.texts.size) return false;
      for (const name of names) {
        if (
          (await readHeaderLine(join(folder, `${name}${RUN_SUFFIX}`))) !== weighed.texts.get(name)
        )
          return false;
      }
      for (const name of names) {
        const path = join(folder, `${name}${RUN_SUFFIX}`);
        const applied = await withFile(path, async () => {
          const text =
            weighed.kind === "end"
              ? await readBoundedUnlocked(path)
              : await readHeaderLineUnlocked(path);
          if ((weighed.kind === "end" ? firstLine(text) : text) !== weighed.texts.get(name))
            return false;
          if (weighed.kind === "remove") {
            const listed = tmps.get(name);
            await removeListedFiles(folder, [`${name}${RUN_SUFFIX}`, ...(listed ?? [])]);
            tmps.delete(name);
            removed.add(name);
          } else if (typeof text === "string") {
            const newline = text.indexOf("\n");
            const header = parseHeader(text.slice(0, newline));
            if (header !== null && header.finishedAtMs === null) {
              const head = `${JSON.stringify({ ...header, finishedAtMs: now })}\n`;
              const next = head + text.slice(newline + 1);
              if (
                Buffer.byteLength(head) > MAX_RUN_HEADER_BYTES ||
                Buffer.byteLength(next) > MAX_RUN_FILE_BYTES
              )
                throw tooLarge();
              await writeCurrentUnlocked(path, next);
            }
          }
          return true;
        });
        if (!applied) return false;
      }
      return true;
    });
  const header = (run: StoredRun) => {
    const {
      steps: _steps,
      applied: _applied,
      created: _created,
      replans: _replans,
      undoRequests: _undoRequests,
      undoCalls: _undoCalls,
      undoCovers: _undoCovers,
      undoWrites: _undoWrites,
      appliedWrites: _appliedWrites,
      ...rest
    } = run;
    return rest;
  };

  const readClaims = async (
    automationId: string,
    claimIds: readonly string[],
  ): Promise<Map<string, { runs: StoredRun[]; unreadable: boolean }>> => {
    const unique = [...new Set(claimIds)];
    if (unique.length === 0) return new Map();
    const unreadableAll = () =>
      new Map(unique.map((claimId) => [claimId, { runs: [] as StoredRun[], unreadable: true }]));
    const read = await readStoreFolder(["runs", hashName(automationId)], async (runs) => {
      if (runs === null)
        return new Map(
          unique.map((claimId) => [claimId, { runs: [] as StoredRun[], unreadable: false }]),
        );
      if (runs === "unusable") return unreadableAll();
      const byHash = new Map<string, string[]>();
      const results = new Map<string, { runs: StoredRun[]; unreadable: boolean }>();
      for (const claimId of unique) {
        results.set(claimId, { runs: [], unreadable: false });
        const hashed = hashName(claimId);
        const bucket = byHash.get(hashed);
        if (bucket === undefined) byHash.set(hashed, [claimId]);
        else bucket.push(claimId);
      }
      const matched = new Map<string, string[]>();
      for (const file of await readdir(runs)) {
        if (!file.endsWith(RUN_SUFFIX)) continue;
        const dash = file.indexOf("-");
        if (dash <= 0) continue;
        const prefix = file.slice(0, dash);
        if (!byHash.has(prefix)) continue;
        const list = matched.get(prefix);
        if (list === undefined) matched.set(prefix, [file]);
        else list.push(file);
      }
      for (const [prefix, files] of matched) {
        const claims = byHash.get(prefix)!;
        for (const file of files) {
          const run = await readRun(runs, file.slice(0, -RUN_SUFFIX.length), automationId);
          for (const claimId of claims) {
            const entry = results.get(claimId)!;
            if (run?.claimId === claimId) entry.runs.push(run);
            else entry.unreadable = true;
          }
        }
      }
      return results;
    });
    return read === REFUSED ? unreadableAll() : read;
  };

  return {
    async runsOf(automationId, claimId) {
      return (await readClaims(automationId, [claimId])).get(claimId)!;
    },
    runsForClaims(automationId, claimIds) {
      return readClaims(automationId, claimIds);
    },
    save(run) {
      return serial(async () => {
        const folder = await runsFolder(run.automationId);
        const name = runName(run.claimId, run.keySeed);
        const path = join(folder, `${name}${RUN_SUFFIX}`);
        return withFile(path, async () => {
          const previous = parseHeader(await readHeaderLineUnlocked(path));
          const terminal = new Map(
            [...(run.sharedSettlements ?? []), ...(previous?.sharedSettlements ?? [])].map(
              (status) => [sharedFileUpdateKey(status.draft), status],
            ),
          );
          const saved =
            terminal.size > 0 ? { ...run, sharedSettlements: [...terminal.values()] } : run;
          const text = runText(saved);
          if (expiring?.folder === hashName(run.automationId)) {
            const group = expiring.groups.get(hashName(run.claimId));
            if (group === undefined) {
              const added = [name];
              expiring.groups.set(hashName(run.claimId), added);
              expiring.claims.push(added);
            } else if (!group.includes(name)) group.push(name);
          }
          // Saved first, so a run saved with its Undo started is always listed.
          if (run.undo === "started") await noteUndo(run, name);
          await writeCurrentUnlocked(path, text);
          if (run.undo !== "started") await noteUndo(run, name);
        });
      });
    },
    unfinishedUndos() {
      return serial(async () => {
        const known = await readUndos();
        const pending = await readRestores(true);
        return known === null || pending === null
          ? null
          : new Set([...restoreClaims, ...[...known.values()].map((entry) => entry.claimId)]);
      });
    },
    pendingRestores() {
      return serial(async () => {
        const known = parseRestores(await readStored("restoring.json", "throws"));
        if (known === null)
          throw new Error(
            "dohc could not read unfinished Stop and restore progress. Reopen the workspace, then try again.",
          );
        return structuredClone([...known.values()]);
      });
    },
    savePendingRestore(entry, whilePending) {
      return changeRestore(entry.id, entry, whilePending);
    },
    recordRestoreIntents(id, momentIds) {
      return serial(async () => {
        const session = (await readRestores())?.get(id)?.session;
        if (!session) throw new Error("dohc could not save this restore's progress.");
        const saved = z.array(z.string().min(1)).parse(momentIds);
        await appendDurableLine(
          await restoresFile(),
          { version: 2, kind: "intents", id, momentIds: saved },
          MAX_RUN_FILE_BYTES,
        );
        session.intents = [...new Set([...(session.intents ?? []), ...saved])];
      });
    },
    recordRestoreReceipts(id, receipts, originalMomentIds = []) {
      return serial(async () => {
        const known = await readRestores();
        const entry = known?.get(id);
        if (!entry?.session) throw new Error("dohc could not save this restore's progress.");
        const saved = z.array(RestoreReceiptSchema).parse(receipts);
        await appendDurableLine(
          await restoresFile(),
          { version: 2, kind: "receipts", id, receipts: saved, originalMomentIds },
          MAX_RUN_FILE_BYTES,
        );
        entry.session.receipts = [
          ...new Map(
            [...entry.session.receipts, ...saved].map((receipt) => [
              receipt.restoredMomentId,
              receipt,
            ]),
          ).values(),
        ];
        entry.session.intents = entry.session.intents?.filter(
          (id) => !originalMomentIds.includes(id),
        );
      });
    },
    removePendingRestore(id) {
      return changeRestore(id);
    },
    undoRestoreReceipts(id, momentIds, originalMomentIds = []) {
      return serial(async () => {
        const session = (await readRestores())?.get(id)?.session;
        if (!session) throw new Error("dohc could not save this restore's progress.");
        await appendDurableLine(
          await restoresFile(),
          { version: 2, kind: "undo-receipts", id, momentIds, originalMomentIds },
          MAX_RUN_FILE_BYTES,
        );
        session.receipts = session.receipts.filter(
          (file) => !momentIds.includes(file.restoredMomentId),
        );
        session.intents = session.intents?.filter((id) => !originalMomentIds.includes(id));
      });
    },
    recordUndoWrites(run, writes) {
      return serial(() => appendLine(run, { kind: "undo-writes", writes: [...writes] }));
    },
    recordAppliedWrite(run, write) {
      return serial(() => appendLine(run, { kind: "applied-writes", writes: [write] }));
    },
    appendStep(run, step) {
      return serial(() => appendLine(run, { kind: "step", ...step }));
    },
    updateState(run, state) {
      return serial(async () => {
        const folder = await runsFolder(run.automationId);
        const name = runName(run.claimId, run.keySeed);
        const path = join(folder, `${name}${RUN_SUFFIX}`);
        return withFile(path, async () => {
          const saved = parseRun(await readBoundedUnlocked(path), name, run.automationId);
          if (saved === null)
            throw new Error(
              "dohc could not read this run's saved changes in .dohc/local/automations.",
            );
          const next = { ...saved, ...state };
          if (state.sharedSettlements)
            next.sharedSettlements = [
              ...new Map(
                [...state.sharedSettlements, ...(saved.sharedSettlements ?? [])].map((status) => [
                  sharedFileUpdateKey(status.draft),
                  status,
                ]),
              ).values(),
            ];
          // As a save does: an Undo that starts is listed before its run says so, and leaves the list after.
          if (next.undo === "started") await noteUndo(next, name);
          await writeCurrentUnlocked(path, runText(next));
          if (next.undo !== "started") await noteUndo(next, name);
        });
      });
    },
    supersedeWake(automationId, claimId, keySeed, noticeId, supersededBy) {
      return serial(async () => {
        const folder = await runsFolder(automationId);
        const name = runName(claimId, keySeed);
        const path = join(folder, `${name}${RUN_SUFFIX}`);
        return withFile(path, async () => {
          const text = await readBoundedUnlocked(path);
          if (text === undefined) return;
          const saved = parseRun(text, name, automationId);
          if (saved === null)
            throw new Error("This server could not record the superseded agent wake.");
          let changed = false;
          const applied = saved.applied.map((step) => ({
            ...step,
            writes: step.writes.map((write) => {
              if (write.kind !== "notice" || write.noticeId !== noticeId || write.supersededBy)
                return write;
              changed = true;
              return {
                ...write,
                supersededBy,
                name: write.name + "; agent wake superseded by a later run",
              };
            }),
          }));
          if (changed) await writeCurrentUnlocked(path, runText({ ...saved, applied }));
        });
      });
    },
    appendEffect(run, applied) {
      return serial(async () => {
        if (
          listSharedUpdates &&
          applied.writes.some((write) => write.kind === "field" && write.sharedFileUpdate)
        ) {
          const listed = {
            automationId: run.automationId,
            claimId: run.claimId,
            keySeed: run.keySeed,
          };
          const waiting = await readSharedWaiting();
          if (!waiting.some((entry) => sameRun(entry, listed)))
            await writeSharedWaiting([...waiting, listed]);
        }
        await appendLine(run, { kind: "effect", ...applied });
      });
    },
    sharedWaiting() {
      return serial(readSharedWaiting);
    },
    settleSharedWaiting(run, checkedEffects) {
      return serial(async () => {
        const waiting = await readSharedWaiting();
        if (!waiting.some((entry) => sameRun(entry, run))) return;
        if (checkedEffects === null) {
          await writeSharedWaiting(
            waiting.map((entry) => (sameRun(entry, run) ? { ...entry, told: true } : entry)),
          );
          return;
        }
        const stored = await readRun(
          await runsFolder(run.automationId),
          runName(run.claimId, run.keySeed),
          run.automationId,
        );
        if ((stored?.applied.length ?? 0) === checkedEffects)
          await writeSharedWaiting(waiting.filter((entry) => !sameRun(entry, run)));
      });
    },
    recordCreated(run, created) {
      return serial(() => appendLine(run, { kind: "created", ...created }));
    },
    recordReplan(run, replan) {
      return serial(() => appendLine(run, { kind: "replan", ...replan }));
    },
    recordUndoRequest(run, request) {
      return serial(() => appendLine(run, { kind: "undo-request", ...request }));
    },
    recordUndoCalls(run, covers, calls) {
      return serial(() =>
        appendLine(run, { kind: "undo-calls", covers: [...covers], calls: [...calls] }),
      );
    },
    async expire(now, standing, from) {
      const runs = await serial(async () => {
        // Expiry removes and rewrites, so the host refuses it as it refuses
        // any write until its folder is ready. A refused pass ends here, and
        // the next pass tries again. It makes nothing.
        let found: string | null;
        try {
          found = await home.forWrite();
        } catch {
          return null;
        }
        for (const segment of ["automations", "runs"]) {
          const next = await existingFolder(join(found, segment));
          if (next === null || next === "unusable") return null;
          found = next;
        }
        await readRestores(true);
        if (from === null) {
          expiring = null;
          if (schedule === null) {
            const read = ExpirySchema.safeParse(await readJson(await scheduleFile()));
            schedule = new Map(
              read.success ? read.data.folders.map(({ folder, ...rest }) => [folder, rest]) : [],
            );
          }
        }
        return found;
      });
      if (runs === null || schedule === null) return null;
      const planned = schedule;
      // Folders in name order, and each folder's claims in the order its
      // listing gave, so `from` names where to go on.
      const [fromFolder = "", fromIndex = "0"] = from?.split("/") ?? [];
      const folders = (await readdir(runs)).sort();
      let read = 0;
      for (const name of folders.filter((entry) => entry >= fromFolder)) {
        if (expiring?.folder !== name) {
          const plan = planned.get(name);
          // Before a folder's first claim can go, only the claims asked about on every pass are read.
          const whole = plan === undefined || plan.until <= now;
          if (!whole && plan.recheck.length === 0) continue;
          const recheck = new Set(plan?.recheck);
          const listed = await serial(async () => {
            const path = await existingFolder(join(runs, name));
            if (path === null || path === "unusable") return null;
            const entries = await readdir(path);
            const published = new Set<string>();
            const tmps = new Map<string, string[]>();
            for (const file of entries) {
              if (file.endsWith(RUN_SUFFIX)) {
                published.add(file.slice(0, -RUN_SUFFIX.length));
                continue;
              }
              const split = file.indexOf(`${RUN_SUFFIX}.tmp-`);
              if (split >= 0) {
                const run = file.slice(0, split);
                const list = tmps.get(run);
                if (list === undefined) tmps.set(run, [file]);
                else list.push(file);
              }
            }
            // A crash before the first rename leaves no published run. The file queue
            // excludes active writers before expiry discards that run's temporary files.
            for (const [run, tmpFiles] of [...tmps]) {
              if (published.has(run)) continue;
              const runPath = join(path, `${run}${RUN_SUFFIX}`);
              await withFile(runPath, async () => {
                if (await isMissingFile(runPath)) await removeListedFiles(path, tmpFiles);
              });
              tmps.delete(run);
            }
            const groups = new Map<string, string[]>();
            for (const run of published) {
              if (!whole && !recheck.has(claimOf(run))) continue;
              const bucket = groups.get(claimOf(run));
              if (bucket === undefined) groups.set(claimOf(run), [run]);
              else bucket.push(run);
            }
            // A folder read whole is read whole again 30 days on, at the latest.
            expiring = {
              folder: name,
              path,
              claims: [...groups.values()],
              groups,
              tmps,
              removed: new Set(),
              until: whole ? now + RUN_HISTORY_MS : plan.until,
              recheck: [],
            };
            return expiring;
          });
          if (listed === null) continue;
        }
        const current = expiring!;
        for (
          let index = name === fromFolder ? Number(fromIndex) : 0;
          index < current.claims.length;
          index += 1
        ) {
          if (read >= expireBatchRuns) return `${name}/${index}`;
          const names = current.claims[index]!;
          read += names.length;
          let weighed = await weigh(current.path, names, now, standing);
          if (weighed.kind !== "keep") {
            const ended: Weighed = { kind: "keep", until: now + RUN_HISTORY_MS };
            weighed = !(await apply(
              current.path,
              names,
              weighed,
              now,
              current.tmps,
              current.removed,
            ))
              ? { kind: "keep", recheck: true }
              : weighed.kind === "end"
                ? ended
                : weighed;
          }
          if (weighed.kind !== "keep") continue;
          if (weighed.until !== undefined)
            current.until = Math.min(current.until, Math.max(weighed.until, now + WHOLE_READ_MS));
          if (weighed.recheck) current.recheck.push(claimOf(names[0]!));
        }
        await serial(async () => {
          expiring = null;
          let entries = await readdir(current.path);
          if (current.removed.size > 0) {
            const leftover = new Map<string, string[]>();
            for (const file of entries) {
              const split = file.indexOf(`${RUN_SUFFIX}.tmp-`);
              if (split < 0) continue;
              const run = file.slice(0, split);
              if (!current.removed.has(run)) continue;
              const list = leftover.get(run);
              if (list === undefined) leftover.set(run, [file]);
              else list.push(file);
            }
            if (leftover.size > 0) {
              for (const [run, tmpFiles] of leftover) {
                const runPath = join(current.path, `${run}${RUN_SUFFIX}`);
                await withFile(runPath, async () => {
                  if (await isMissingFile(runPath)) await removeListedFiles(current.path, tmpFiles);
                });
              }
              entries = await readdir(current.path);
            }
          }
          // An automation whose every run left, such as one deleted since, leaves no folder.
          if (entries.length === 0) {
            await rmdir(current.path).catch(() => undefined);
            planned.delete(name);
          } else {
            planned.set(name, { until: current.until, recheck: current.recheck });
          }
        });
      }
      await serial(async () => {
        for (const folder of planned.keys()) if (!folders.includes(folder)) planned.delete(folder);
        const entries = [...planned].map(([folder, plan]) => ({ folder, ...plan }));
        await writeCurrent(
          await scheduleFile(),
          `${JSON.stringify({ version: 1, folders: entries })}\n`,
        );
      });
      return null;
    },
    async readSubscriptions() {
      const parsed = SubscriptionsSchema.safeParse(await readStoredJson("subscriptions.json"));
      return parsed.success ? parsed.data.subscriptions : [];
    },
    saveSubscriptions(subscriptions) {
      return serial(async () => {
        await writeCurrent(
          join(await base(), "subscriptions.json"),
          `${JSON.stringify({ version: 1, subscriptions })}\n`,
        );
      });
    },
    async readReachVerdicts() {
      // With no open, every automation waits for it, not for a reset of holds.
      const read = await readStoredJson("reach.json", "throws");
      const none = {
        verdicts: [],
        hostRecord: 0,
        unproven: [],
        unprovenAll: false,
        unprovenFolders: [],
        unprovenPaths: [],
        pending: null,
        taken: null,
      };
      if (read === undefined) return { ...none, unreadable: false, missing: true };
      const parsed = ReachVerdictsSchema.safeParse(read);
      return parsed.success
        ? {
            verdicts: parsed.data.verdicts,
            hostRecord: parsed.data.hostRecord,
            unproven: parsed.data.unproven,
            unprovenAll: parsed.data.unprovenAll,
            unprovenFolders: parsed.data.unprovenFolders,
            unprovenPaths: parsed.data.unprovenPaths,
            pending: parsed.data.pending,
            taken: parsed.data.taken,
            unreadable: false,
            missing: false,
          }
        : { ...none, unreadable: true, missing: false };
    },
    saveReachVerdicts(reach) {
      return serial(async () => {
        await writeCurrent(
          join(await base(), "reach.json"),
          `${JSON.stringify({ version: 3, ...reach })}\n`,
        );
      });
    },
    async reachVerdictsPath() {
      const found = await home.read(async (dir) => dir);
      if (found === null)
        throw new Error(
          "dohc has not saved which automation steps were allowed in this workspace.",
        );
      return join(found, "automations", "reach.json");
    },
    async readTimeouts() {
      const parsed = TimeoutsSchema.safeParse(await readStoredJson("timeouts.json"));
      return new Map(
        parsed.success
          ? parsed.data.timeouts.map((entry) => [entry.automationId, entry.count])
          : [],
      );
    },
    saveTimeouts(timeouts) {
      return serial(async () => {
        const entries = [...timeouts].map(([automationId, count]) => ({ automationId, count }));
        await writeCurrent(
          join(await base(), "timeouts.json"),
          `${JSON.stringify({ version: 1, timeouts: entries })}\n`,
        );
      });
    },
    async readCircuitBreakers() {
      const parsed = CircuitBreakersSchema.safeParse(await readStoredJson("circuit-breakers.json"));
      return parsed.success ? parsed.data.breakers : [];
    },
    recordCircuitBreaker(breaker) {
      return serial(async () => {
        const parsed = CircuitBreakersSchema.safeParse(
          await readJson(join(await base(), "circuit-breakers.json")),
        );
        const breakers = [
          ...(parsed.success ? parsed.data.breakers : []).filter(
            (entry) =>
              entry.automationId !== breaker.automationId ||
              entry.datasetInstance !== breaker.datasetInstance,
          ),
          breaker,
        ];
        await writeCurrent(
          join(await base(), "circuit-breakers.json"),
          `${JSON.stringify({ version: 1, breakers })}\n`,
        );
      });
    },
    clearCircuitBreaker(run) {
      return serial(async () => {
        const parsed = CircuitBreakersSchema.safeParse(
          await readJson(join(await base(), "circuit-breakers.json")),
        );
        if (!parsed.success) return;
        const breakers = parsed.data.breakers.filter(
          (entry) => entry.automationId !== run.automationId || entry.claimId !== run.claimId,
        );
        if (breakers.length === parsed.data.breakers.length) return;
        await writeCurrent(
          join(await base(), "circuit-breakers.json"),
          `${JSON.stringify({ version: 1, breakers })}\n`,
        );
      });
    },
    async readReportedFailures() {
      const parsed = ReportedFailuresSchema.safeParse(await readStoredJson("failures.json"));
      return parsed.success ? parsed.data.failures : [];
    },
    saveReportedFailures(failures) {
      return serial(async () => {
        await writeCurrent(
          join(await base(), "failures.json"),
          `${JSON.stringify({ version: 1, failures })}\n`,
        );
      });
    },
    async readEnabledAutomations() {
      const read = await readStoredJson("enabled.json");
      if (read === undefined) return null;
      const parsed = EnabledAutomationsSchema.safeParse(read);
      return parsed.success
        ? new Map(parsed.data.collections.map((entry) => [entry.path, entry.enabled]))
        : null;
    },
    saveEnabledAutomations(enabled) {
      return serial(async () => {
        const collections = [...enabled].map(([path, ids]) => ({ path, enabled: [...ids] }));
        await writeCurrent(
          join(await base(), "enabled.json"),
          `${JSON.stringify({ version: 1, collections })}\n`,
        );
      });
    },
  };
}
