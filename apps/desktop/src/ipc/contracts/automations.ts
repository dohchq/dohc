import type {
  CollectionAutomationButton,
  CollectionAutomationGroup,
  CollectionAutomationHolds,
  CollectionAutomationPeople,
  CollectionAutomationRetry,
  CollectionAutomationRun,
  CollectionAutomationsFile,
  CollectionAutomationShareStop,
  CollectionAutomationTarget,
  CollectionAutomationUndo,
  CollectionFieldMark,
  PressSettled,
  PressWaitReason,
} from "@dohc/automation-executor/collection-automations";
import { PRESS_WAITING } from "@dohc/automation-executor/press-waiting";
import { MAX_CANVAS_SHARE_LISTS } from "@dohc/security-contract/share-selector";
import type {
  AutomationDefinitionList,
  AutomationSwitchResult,
} from "@dohc/workspace-contracts/automation-controls";
import type { Automation, AutomationDiagnostic } from "@dohc/workspace-contracts/automations";
import type { CollectionRecord } from "@dohc/workspace-contracts/collection";
import { isNormalizedRelativePath } from "@dohc/workspace-contracts/collection-values";
import { SharedReversalsSchema } from "@dohc/workspace-contracts/shared-file-settlement";
import { z } from "zod";
import type { OperationTable } from "../operationTable";
import {
  EMAIL_STRING,
  OPAQUE_ID,
  PATH_STRING,
  SHARE_ACCESS,
  WORKSPACE_ID,
  WORKSPACE_TEXT_CONTENT_HASH,
  WorkspaceIdPayload,
  WorkspacePolicyPath,
} from "./fields";

// ---- Collection automations (the ⚡ panel) ----
// Main parses and writes automations.yaml, so the renderer never loads the
// file contract. Shared views expose definitions without executor state.
const COLLECTION_AUTOMATION_ID = z.string().min(1).max(4096);

export const ListCollectionAutomationsPayload = z.object({
  workspaceId: WORKSPACE_ID,
  collectionPath: PATH_STRING,
});
export type ListCollectionAutomationsPayload = z.infer<typeof ListCollectionAutomationsPayload>;
export type ListCollectionAutomationsResult =
  | CollectionAutomationsFile
  | { status: "unavailable" }
  | { status: "shared"; definitions: AutomationDefinitionList };

export const SwitchCollectionAutomationPayload = z.strictObject({
  workspaceId: WORKSPACE_ID,
  collectionPath: PATH_STRING,
  automation: z.string().min(1).max(64),
  enabled: z.boolean(),
  expectedContentHash: WORKSPACE_TEXT_CONTENT_HASH,
  reformat: z.boolean(),
  submitId: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[\x20-\x7e]+$/u),
});
export type SwitchCollectionAutomationPayload = z.infer<typeof SwitchCollectionAutomationPayload>;
export type SwitchCollectionAutomationResult = AutomationSwitchResult;

// One page of an automation's runs, newest first. `before` is the `next`
// of the page before; `next` is null after the oldest.
export const ListCollectionAutomationRunsPayload = z.object({
  workspaceId: WORKSPACE_ID,
  automationId: COLLECTION_AUTOMATION_ID,
  before: z.string().min(1).max(512).optional(),
});
export type ListCollectionAutomationRunsPayload = z.infer<
  typeof ListCollectionAutomationRunsPayload
>;
// A shared view keeps no runs: its automations run on the owner's computer.
export type ListCollectionAutomationRunsResult =
  | { status: "listed"; runs: CollectionAutomationRun[]; next: string | null }
  | { status: "unavailable"; reason?: string };

// One run however old, as run history lists it, such as the run a notice opens.
export const GetCollectionAutomationRunPayload = z.object({
  workspaceId: WORKSPACE_ID,
  automationId: COLLECTION_AUTOMATION_ID,
  claimId: z.string().min(1).max(256),
  onServer: z.boolean(),
});
export type GetCollectionAutomationRunPayload = z.infer<typeof GetCollectionAutomationRunPayload>;
export type GetCollectionAutomationRunResult =
  | { status: "found"; run: CollectionAutomationRun }
  | { status: "missing" }
  | { status: "unavailable"; reason?: string };

// The runs the owner's self-hosted server made, newest first. Read apart
// from this computer's, so those show without waiting on the server. Null
// when the server has no copy of the workspace, or this computer cannot ask
// as its owner.
export const ListServerAutomationRunsPayload = ListCollectionAutomationRunsPayload;
export type ListServerAutomationRunsPayload = z.infer<typeof ListServerAutomationRunsPayload>;
export type ListServerAutomationRunsResult = {
  /** The relay could not be reached. No run was confirmed missing. */
  offline?: true;
  runs: CollectionAutomationRun[] | null;
  next: string | null;
  reason?: string;
};

// Try again for a failed run. `startOver` confirms running an automation
// that changed since the run began from its first step. `onServer` names a
// run the owner's self-hosted server made, which runs again there.
export const RetryCollectionAutomationPayload = z.object({
  workspaceId: WORKSPACE_ID,
  automationId: COLLECTION_AUTOMATION_ID,
  claimId: z.string().min(1).max(256),
  startOver: z.boolean(),
  onServer: z.boolean(),
});
export type RetryCollectionAutomationPayload = z.infer<typeof RetryCollectionAutomationPayload>;
export type RetryCollectionAutomationResult = CollectionAutomationRetry;

// The builder's Collection picker: every Collection, with why a step in
// this Collection's automations cannot reach it, or null.
export const ListAutomationTargetsPayload = z.object({
  workspaceId: WORKSPACE_ID,
  collectionPath: PATH_STRING,
});
export type ListAutomationTargetsPayload = z.infer<typeof ListAutomationTargetsPayload>;
export type ListAutomationTargetsResult =
  | { collections: CollectionAutomationTarget[] }
  | { status: "unavailable" };

// The builder's Group pickers: the Groups on this computer, with why one
// cannot start this Collection's automations or take their posts, or null.
// A shared view gets none: its automations run on the owner's computer.
export const ListAutomationGroupsPayload = z.object({
  workspaceId: WORKSPACE_ID,
  collectionPath: PATH_STRING,
});
export type ListAutomationGroupsPayload = z.infer<typeof ListAutomationGroupsPayload>;
export type ListAutomationGroupsResult =
  | { groups: CollectionAutomationGroup[] }
  | { status: "unavailable" };

// The builder's people pickers, for Direct message and Notify steps: this
// computer's person and each person who accepted a share, by the name the
// owner knows them by, with why a step cannot reach one, or null. A shared
// view gets nobody: its automations run on the owner's computer.
export const ListAutomationPeoplePayload = z.object({
  workspaceId: WORKSPACE_ID,
  collectionPath: PATH_STRING,
});
export type ListAutomationPeoplePayload = z.infer<typeof ListAutomationPeoplePayload>;
export type ListAutomationPeopleResult = CollectionAutomationPeople | { status: "unavailable" };

// The builder checks a draft the way saving would: what the file contract
// refuses, the syntax error of each formula and message in it and each Find
// its Collection cannot query, at its JSON Pointer from the automation, why
// dohc would not run it in its Collection, and the code files its steps name
// that the Collection's folder lacks. The last two do not stop a save.
// Nothing runs.
export const CheckCollectionAutomationPayload = z.object({
  workspaceId: WORKSPACE_ID,
  collectionPath: PATH_STRING,
  automation: z.custom<Automation>(
    (value) => typeof value === "object" && value !== null && !Array.isArray(value),
  ),
});
export type CheckCollectionAutomationPayload = z.infer<typeof CheckCollectionAutomationPayload>;
export type CheckCollectionAutomationResult = {
  diagnostics: AutomationDiagnostic[];
  formulaProblems: Array<
    { path: string; problem: string } | { path: string; code: AutomationDiagnostic["code"] }
  >;
  /** Each Find whose condition its Collection cannot query, with what a Find there can check. */
  findProblems: Array<{ path: string; problem: string }>;
  cannotRun: string | null;
  /** Each code file a step names, relative to the Collection's folder, that dohc cannot find. */
  missingFiles: string[];
};

// Undo for a finished run, as the person who clicked it. `deletes` is null
// until the person confirms the preview of a run that added dataset records;
// then it carries that preview's token and the delete they chose for each
// choice it asked.
export const UndoCollectionAutomationRunPayload = z.object({
  workspaceId: WORKSPACE_ID,
  automationId: COLLECTION_AUTOMATION_ID,
  claimId: z.string().min(1).max(256),
  deletes: z
    .object({
      token: z.string().min(1).max(128),
      chosen: z
        .array(
          z.object({ key: z.string().min(1).max(16_384), operationId: z.string().min(1).max(256) }),
        )
        .max(64),
    })
    .nullable(),
  onServer: z.boolean(),
});
export type UndoCollectionAutomationRunPayload = z.infer<typeof UndoCollectionAutomationRunPayload>;
export type UndoCollectionAutomationRunResult = CollectionAutomationUndo;

// Stop and restore (ADR 0013): the owner stops a person they shared with,
// or ends an Edit share link, and puts back what it wrote directly. Main
// finds the grants on this workspace from the relay; the renderer names only
// the person or the link's grant.
export const StopAndRestoreTarget = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("person"), userId: z.string().min(1).max(256) }).strict(),
  z.object({ kind: z.literal("link"), grantId: OPAQUE_ID }).strict(),
]);
export type StopAndRestoreTarget = z.infer<typeof StopAndRestoreTarget>;
export const StopAndRestorePayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    target: StopAndRestoreTarget,
    label: z.string().max(2_000).optional(),
    reviewPaths: z.array(PATH_STRING.refine(isNormalizedRelativePath)).max(4096).optional(),
  })
  .strict();
export type StopAndRestorePayload = z.infer<typeof StopAndRestorePayload>;
export const KeptAutomationFieldShape = z
  .object({
    id: z.string().regex(/^[a-f0-9]{32}$/),
    path: PATH_STRING.refine(isNormalizedRelativePath).nullable(),
    field: z.string(),
    recordId: z.union([z.string(), z.number()]).nullable(),
  })
  .strict();
const RestoredFile = z.object({
  path: PATH_STRING,
  restoredMomentId: OPAQUE_ID,
  removed: z.boolean().optional(),
});
export const StopAndRestoreResult = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("restored"),
      // Each file put back, with the forward moment its Undo restores before.
      restored: z.array(RestoredFile),
      // Files left for the owner to check, each with why.
      review: z.array(
        z.discriminatedUnion("reason", [
          z
            .object({
              path: PATH_STRING,
              reason: z.literal("changed-since"),
              changedBy: z.string().optional(),
            })
            .strict(),
          z.object({ path: PATH_STRING, reason: z.literal("folder-in-use") }).strict(),
          z
            .object({
              path: PATH_STRING,
              reason: z.literal("restore-refused"),
              detail: z.string().max(2_000),
              refusal: z.literal("synced-deletion").optional(),
            })
            .strict(),
          // History's rules could not be read, so restoring the file was refused.
          z
            .object({
              path: PATH_STRING,
              reason: z.literal("rules-unreadable"),
              unreadable: z.array(WorkspacePolicyPath).min(1),
            })
            .strict(),
        ]),
      ),
      runsUndone: z.number().int().nonnegative(),
      sharedReversals: SharedReversalsSchema.optional(),
      runsLeft: z.number().int().nonnegative(),
      runChangesKept: z.number().int().nonnegative(),
      // They wrote automations: runs another computer holds are not undone here.
      wroteAutomations: z.boolean(),
      // One of those automations sends messages, which no Undo takes back.
      sendsMessages: z.boolean(),
      // Fields those runs wrote that kept a later value, and fields on records
      // no longer in their Collection.
      keptFields: z.array(KeptAutomationFieldShape),
      fieldsMissing: z.number().int().nonnegative(),
      // The step a failure stopped, with why; what the fields above count happened.
      // At files, this try undid no run.
      unfinished: z
        .object({ step: z.enum(["files", "runs"]), message: z.string() })
        .strict()
        .nullable(),
      canUndoFiles: z.boolean().optional(),
    })
    .strict(),
  // Access stopped, but this computer has not received every change the
  // person wrote yet. Nothing was restored; trying again continues.
  z.object({ status: z.literal("waiting") }).strict(),
]);
export type StopAndRestoreResult = z.infer<typeof StopAndRestoreResult>;
export const PendingStopAndRestoresPayload = WorkspaceIdPayload.strict();
export type PendingStopAndRestoresPayload = z.infer<typeof PendingStopAndRestoresPayload>;
export const PendingStopAndRestoresResult = z.array(
  z.object({
    target: StopAndRestoreTarget,
    label: z.string(),
    filesUndone: z.boolean(),
    undoingFiles: z.boolean().optional(),
    receipts: z.array(RestoredFile),
    result: StopAndRestoreResult,
  }),
);
export type PendingStopAndRestoresResult = z.infer<typeof PendingStopAndRestoresResult>;
export const stopAndRestoreRecoveryOperations = {
  dismissStopAndRestore: {
    capabilityId: "share.restore.pending.dismiss",
    channel: "desktop:dismiss-stop-and-restore",
    payload: z.object({ workspaceId: WORKSPACE_ID, target: StopAndRestoreTarget }).strict(),
    guard: "active-workspace",
    scope: "workspace",
    inactiveMessage: "This window changed workspaces.",
  },
  pendingStopAndRestores: {
    capabilityId: "share.restore.pending.read",
    channel: "desktop:pending-stop-and-restores",
    reads: true,
    payload: PendingStopAndRestoresPayload,
    result: PendingStopAndRestoresResult,
    guard: "active-workspace",
    scope: "workspace",
    inactiveMessage:
      "dohc could not read unfinished Stop and restore progress because this window changed workspaces.",
  },
} satisfies OperationTable;
export const UndoStopAndRestorePayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    target: StopAndRestoreTarget.optional(),
    restoredMomentIds: z.array(OPAQUE_ID).max(20_000),
    reviewPaths: z.array(PATH_STRING.refine(isNormalizedRelativePath)).max(4096).optional(),
  })
  .strict()
  .refine((input) => input.restoredMomentIds.length > 0 || input.target !== undefined);
export type UndoStopAndRestorePayload = z.infer<typeof UndoStopAndRestorePayload>;
export const UndoStopAndRestoreResult = z
  .object({
    errorMessage: z.string().max(2_000).nullable(),
    recovered: z.array(RestoredFile).optional(),
    // Outcomes identify the submitted restore moment, newest first.
    files: z.array(
      z.discriminatedUnion("kind", [
        z
          .object({
            momentId: OPAQUE_ID,
            kind: z.literal("restored"),
            receipt: z.object({ path: PATH_STRING, restoredMomentId: OPAQUE_ID }).strict(),
          })
          .strict(),
        z
          .object({
            momentId: OPAQUE_ID,
            kind: z.literal("refused"),
            detail: z.string().max(2_000),
            refusal: z.literal("synced-deletion").optional(),
          })
          .strict(),
        z
          .object({
            momentId: OPAQUE_ID,
            kind: z.literal("rules-unreadable"),
            unreadable: z.array(WorkspacePolicyPath).min(1),
          })
          .strict(),
      ]),
    ),
  })
  .strict();
export type UndoStopAndRestoreResult = z.infer<typeof UndoStopAndRestoreResult>;

// A current editor allows a step that became reachable only because an
// editor left. `seq` names the hold the person saw.
export const ConfirmCollectionAutomationStepPayload = z.object({
  workspaceId: WORKSPACE_ID,
  automationId: COLLECTION_AUTOMATION_ID,
  definitionHash: z.string().regex(/^[a-f0-9]{16}$/),
  step: z.string().min(1).max(512),
  seq: z.number().int().nonnegative(),
  // A person a formula named, or a Collection a code step named, whose hold this is.
  recipient: z.string().min(1).max(1_024).optional(),
  // The step waits on the owner's self-hosted server.
  onServer: z.boolean(),
});
export type ConfirmCollectionAutomationStepPayload = z.infer<
  typeof ConfirmCollectionAutomationStepPayload
>;
export type ConfirmCollectionAutomationStepResult = { status: "confirmed" | "changed" };

// Steps waiting for a current editor to allow them, one notice each, and
// steps a narrower share stopped, one notice for all of them.
export const ListAutomationHoldsPayload = z.object({
  workspaceId: WORKSPACE_ID,
  retryPath: z.string().optional(),
});
export type ListAutomationHoldsPayload = z.infer<typeof ListAutomationHoldsPayload>;
export type ListAutomationHoldsResult = CollectionAutomationHolds;

// Steps the owner's self-hosted server holds for Allow. Read apart from this
// computer's own holds, so showing those never waits on the server.
export type ListServerAutomationHoldsResult = { holds: CollectionAutomationHolds["holds"] };

// After the saved verdicts could not be read, hold every step the roster
// allows now. "roster-unknown" means dohc cannot check who can edit yet.
export type ResetAutomationHoldsResult = { status: "reset" | "roster-unknown" };
// Dismisses the stopped-steps notice. `seq` names each step's verdict the
// person saw, so a step that stopped again since keeps its notice.
export const DismissAutomationStopsPayload = z.object({
  workspaceId: WORKSPACE_ID,
  stops: z
    .array(
      z.object({
        automationId: COLLECTION_AUTOMATION_ID,
        definitionHash: z.string().regex(/^[a-f0-9]{16}$/),
        step: z.string().min(1).max(512),
        seq: z.number().int().nonnegative(),
      }),
    )
    .max(1_000),
});
export type DismissAutomationStopsPayload = z.infer<typeof DismissAutomationStopsPayload>;

// The automation steps a share with these paths and access would stop,
// asked before the share is made. `recipientEmail` is null for a link,
// which makes an editor of whoever opens it.
export const AutomationShareImpactPayload = z.object({
  workspaceId: WORKSPACE_ID,
  recipientEmail: EMAIL_STRING.nullable(),
  paths: z.array(PATH_STRING).min(1).max(100),
  access: SHARE_ACCESS,
  // The folders of the Document Collections a canvas share includes. They can
  // pause an incoming webhook. They never make anyone an editor of a list's
  // automations, which stay the owner's.
  collections: z.array(PATH_STRING).max(MAX_CANVAS_SHARE_LISTS).optional(),
});
export type AutomationShareImpactPayload = z.infer<typeof AutomationShareImpactPayload>;
export interface IncomingWebhookSharePause {
  webhookId: string;
  name: string;
  collectionPath: string;
}
export type AutomationShareImpactResult = {
  stops: CollectionAutomationShareStop[];
  pausedWebhooks?: IncomingWebhookSharePause[];
  /** Who can edit couldn't be listed, so the share may stop automation steps. */
  automationsUnchecked?: true;
  /** The server's incoming webhooks couldn't be read, so the share may pause some. */
  webhooksUnchecked?: true;
};

// The fields in one Collection that switched-on automations set, for the
// ⚡ marks on the table and the record's properties. A document Collection
// is named by its folder, and a dataset Collection by its id and table.
export const ListCollectionFieldMarksPayload = z.union([
  z.strictObject({ workspaceId: WORKSPACE_ID, collectionPath: PATH_STRING }),
  z.strictObject({
    workspaceId: WORKSPACE_ID,
    datasetId: z.uuid(),
    table: z.string().min(1).max(256),
  }),
]);
export type ListCollectionFieldMarksPayload = z.infer<typeof ListCollectionFieldMarksPayload>;
export type ListCollectionFieldMarksResult = { marks: CollectionFieldMark[] };

// The folder that holds a dataset Collection's automations.yaml, which the
// ⚡ panel reads and saves, or why dohc cannot run its automations. A
// shared view holds no executor: its automations run on the owner's computer.
export const FindDatasetCollectionPayload = z.strictObject({
  workspaceId: WORKSPACE_ID,
  datasetId: z.uuid(),
});
export type FindDatasetCollectionPayload = z.infer<typeof FindDatasetCollectionPayload>;
export type FindDatasetCollectionResult =
  | { status: "found"; collectionPath: string }
  | { status: "cannot-run"; reason: string }
  | { status: "unavailable" };

// Where an automation's Collection is now, found by its Collection id, so a
// Notice's Open follows a Collection that moved. A dataset's automation opens
// on the List whose panel lists it. A shared view holds no executor.
export const FindAutomationCollectionPayload = z.strictObject({
  workspaceId: WORKSPACE_ID,
  automationId: COLLECTION_AUTOMATION_ID,
});
export const FindAutomationCollectionResult = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("found"),
    collectionPath: z.string(),
    dataset: z.strictObject({ datasetPath: z.string(), tableId: z.string() }).nullable(),
  }),
  z.strictObject({ status: z.literal("missing") }),
  z.strictObject({ status: z.literal("unavailable") }),
]);
export type FindAutomationCollectionResult = z.infer<typeof FindAutomationCollectionResult>;
export const automationPlaceOperations = {
  findAutomationCollection: {
    capabilityId: "automation.notice.open",
    scope: "workspace",
    channel: "desktop:find-automation-collection",
    payload: FindAutomationCollectionPayload,
    result: FindAutomationCollectionResult,
    guard: "active-workspace",
    inactiveMessage: "This window changed workspaces.",
    reads: true,
  },
} satisfies OperationTable;

// Replaces the file's automations with these, over the content the panel
// read (null when the file did not exist). `reformat` is the person's
// agreement to lose the file's comments and hand formatting.
export const WriteCollectionAutomationsPayload = z.object({
  workspaceId: WORKSPACE_ID,
  collectionPath: PATH_STRING,
  expectedContentHash: WORKSPACE_TEXT_CONTENT_HASH.nullable(),
  // The shape is only checked here; main's writer reads its own text back
  // and refuses anything the file contract would not produce.
  automations: z
    .array(
      z.custom<Automation>(
        (value) => typeof value === "object" && value !== null && !Array.isArray(value),
      ),
    )
    .max(50),
  reformat: z.boolean(),
});
export type WriteCollectionAutomationsPayload = z.infer<typeof WriteCollectionAutomationsPayload>;
export type WriteCollectionAutomationsResult =
  | { status: "written"; contentHash: string }
  | { status: "conflict" }
  // The file has entries dohc cannot read; it has to be fixed by hand.
  | { status: "unreadable" }
  // The writer would lose the file's comments or hand formatting, and the
  // person has not agreed to that. Nothing was written.
  | { status: "reformats" }
  | { status: "refused"; diagnostics: AutomationDiagnostic[] }
  | { status: "unavailable" };

// ---- Button fields ----
// Main decides which automation a button runs and who may press it. A window
// makes a UUID for each press and sends it again after a lost reply. The
// person a press acts for is main's own signed-in person, never a value a
// window sends. A document Collection is named by its folder, and a dataset
// Collection by its id.
// `check` asks a shared view's host again, past any answer main holds; the
// buttons it asks about list as checking until the host answers.
export const ListAutomationButtonsPayload = z.union([
  z.strictObject({
    workspaceId: WORKSPACE_ID,
    collectionPath: PATH_STRING,
    check: z.literal(true).optional(),
  }),
  z.strictObject({ workspaceId: WORKSPACE_ID, datasetId: z.uuid() }),
]);
export type ListAutomationButtonsPayload = z.infer<typeof ListAutomationButtonsPayload>;
/** A Button field, with its dataset table's name; null in a document Collection. */
export type ListedAutomationButton = CollectionAutomationButton & { table: string | null };
export type ListAutomationButtonsResult = { buttons: ListedAutomationButton[] };

// The record an open file is, and its Collection's Button fields. Null when
// the file is not a record in a Collection. What each button does comes only
// from listAutomationButtons.
export const ListRecordButtonsPayload = z.object({
  workspaceId: WORKSPACE_ID,
  path: PATH_STRING,
});
export type ListRecordButtonsPayload = z.infer<typeof ListRecordButtonsPayload>;
export type ListRecordButtonsResult =
  | { record: null }
  | { record: CollectionRecord; collectionPath: string; fields: string[] };

const PressedButton = {
  workspaceId: WORKSPACE_ID,
  field: z.string().min(1).max(256),
  // A document record's id, or a dataset record's primary key as JSON.
  recordId: z.string().min(1).max(1024),
  pressId: z.uuid(),
};
export const PressAutomationButtonPayload = z.union([
  z.strictObject({
    ...PressedButton,
    collectionPath: PATH_STRING,
    confirmed: z.array(z.string().max(256)).max(64).optional(),
  }),
  // `confirmed` holds the operation names of the actions the person was told can't be undone and chose to run.
  z.strictObject({
    ...PressedButton,
    datasetId: z.uuid(),
    table: z.string().min(1).max(256),
    confirmed: z.array(z.string().max(256)).max(64).optional(),
  }),
]);
export type PressAutomationButtonPayload = z.infer<typeof PressAutomationButtonPayload>;
export type PressAutomationButtonResult =
  // `settled` is set when a press sent again finds its run already ended;
  // otherwise the window hears the end as an automation run event.
  | { busy: false; claimId: string; settled: Omit<PressSettled, "claimId"> | null }
  // A shared view's press went to the relay, to run on the owner's computer.
  // Its changes arrive as synced edits, and a failure as a notice.
  | { busy: false; relayed: true }
  // The button is running on this record for someone else.
  | { busy: true; reason: string };

/** Main to the pressing window: the engine settled the press's run. */
export const AutomationRunSettledEvent = z.object({
  workspaceId: z.string(),
  claimId: z.string(),
  outcome: z.enum(["done", "skipped", "failed", "ended"]),
  error: z.string().nullable(),
});
export type AutomationRunSettledEvent = PressSettled & { workspaceId: string };
/** Main to the pressing window: the run waits, and why. */
export const AutomationRunWaitingEvent = z.object({
  workspaceId: z.string(),
  claimId: z.string(),
  reason: z.enum(Object.keys(PRESS_WAITING) as (keyof typeof PRESS_WAITING)[]),
});
export type AutomationRunWaitingEvent = {
  workspaceId: string;
  claimId: string;
  reason: PressWaitReason;
};
