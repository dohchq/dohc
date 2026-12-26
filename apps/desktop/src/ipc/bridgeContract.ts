import { PRESS_WAITING } from "@dohc/automation-executor/press-waiting";
import { WorkRecordId, WorkReference } from "@dohc/workspace-contracts/links";
import { MAX_FILE_TOKENS, WRITE_ASSET_MAX_BYTES } from "./bridgeConstants";
import { RESTORE_FENCED_RECOVERY_LIMIT } from "../workspaces/ownerLiveRecoveryLimits";
import { ChatFileMentionEntry } from "@dohc/workspace-contracts/chat-file-mentions";
import { WorkspaceSyncPauseStatus } from "@dohc/workspace-contracts/workspace-sync";
import { OutsideChange } from "@dohc/workspace-contracts/outside-changes";
import { LiveNoteRecord } from "@dohc/workspace-contracts/live-note";
import { HomeOpenQuestions } from "@dohc/workspace-contracts/open-questions";
import { isSafeRelativePath } from "@dohc/workspace-contracts/workspace-paths";
import { documentSearchTooLong } from "@dohc/workspace-contracts/document-views";
import { SharedDocumentOpenState } from "./sharedDocumentOpenState";
export type { ShareCopyInput, ShareCopyResult } from "@dohc/workspace-contracts/share-copy";
import {
  RelayShareLinkAgent,
  ShareLinkAgentDisconnectInput,
  ShareLinkAgentsInput,
} from "@dohc/workspace-contracts/share-link-agents";
import { ScheduleHostResult } from "@dohc/workspace-contracts/relay";
export { ScheduleHostResult, type ScheduleHostComputer } from "@dohc/workspace-contracts/relay";
export {
  DisconnectRelayShareLinkAgentResult,
  ListRelayShareLinkAgentsResult,
  RelayShareLinkAgent,
} from "@dohc/workspace-contracts/share-link-agents";
import { EditorDraftsAskedEvent } from "./canvasFileMoveOperations";
import { SaveStateSchema } from "@dohc/workspace-contracts/save-state-schema";
import { EMOJI_GRAPHEME_PATTERN, nameByteLength } from "@dohc/workspace-contracts/names";
import { LIVE_UPDATE_IDENTIFIER_MAX_BYTES } from "@dohc/live-session-contract/live-update-admission";
import { MAX_SHARE_PROPOSAL_OPS } from "@dohc/security-contract/share-proposal-bound";
import { WORKSPACE_POLICY_PATHS } from "@dohc/security-contract/effective-policy";
import { SECRET_PREFIXES } from "@dohc/security-contract/secret-prefix";
import { PublicationAgent } from "@dohc/cli/app-publication";
import {
  ServerAccountDeletionPreview,
  ServerAccountDeleteRequest,
  ServerAccountDeleteResult,
} from "@dohc/cli/account";
import type {
  OwnerAppPublicationRequest,
  OwnerAppPublicationResult,
} from "./ownerAppPublicationContract";
import type { WorkspaceRefTarget } from "@dohc/workspace-contracts/workspace-ref";
import {
  OperationRecovery,
  HistoryOperationId,
  HistoryOperationReadResult,
  HistoryOperationUndoResult,
  type UndoRefusal,
} from "@dohc/workspace-contracts/history-operation";
import { DatasetHistoryPage } from "@dohc/cli/dataset";
import type { OwnerAppResponsesRequest, OwnerAppResponsesResult } from "@dohc/cli/app-responses";
import { APP_DATASET_MAX_BINDINGS } from "@dohc/security-contract/dataset";
import { normalizeShareDiscussionBody } from "@dohc/security-contract/share-discussion";
import {
  isValidShareVersionId,
  MAX_CANVAS_SHARE_LISTS,
  SHARE_ACCESS_VALUES,
  shareAccessRank,
} from "@dohc/security-contract/share-selector";
import { hasEngineIgnoredSegment, WORKSPACE_KINDS, WORKSPACE_MODES } from "@dohc/workspace-core";
import { z } from "zod";
import { AGENT_HUES } from "@dohc/workspace-contracts/agent-hues";
import { CHAT_WORK_STATUSES, isWorkUrl } from "@dohc/workspace-contracts/chat-work";
import { SharedReversalsSchema } from "@dohc/workspace-contracts/shared-file-settlement";
import {
  AgentModel,
  PROFILE_TOOLS,
  ToolSessionId,
  type AgentToolsResult,
} from "../agents/agentToolCatalog";
import type { Automation, AutomationDiagnostic } from "@dohc/workspace-contracts/automations";
import type {
  AutomationDefinitionList,
  AutomationSwitchResult,
} from "@dohc/workspace-contracts/automation-controls";
import type {
  CollectionAutomationHolds,
  CollectionAutomationButton,
  CollectionAutomationRetry,
  CollectionAutomationRun,
  CollectionAutomationShareStop,
  CollectionAutomationsFile,
  CollectionFieldMark,
  CollectionAutomationGroup,
  CollectionAutomationPeople,
  CollectionAutomationTarget,
  CollectionAutomationUndo,
  PressSettled,
  PressWaitReason,
} from "@dohc/automation-executor/collection-automations";
import { MAX_VERSIONED_BINARY_FILE_BYTES } from "@dohc/workspace-contracts/engine";
import {
  NOTICE_BODY_MAX_CHARS,
  NOTICE_ID_MAX_CHARS,
  NOTICE_SENDER_LABEL_MAX_CHARS,
  NOTICE_TARGET_FIELD_MAX_CHARS,
  NOTICE_TITLE_MAX_CHARS,
  isNoticeTarget,
} from "@dohc/workspace-contracts/relay";
import {
  COLLECTION_SCHEMA_REASON_CODES,
  FIELD_VALUE_REASON_CODES,
  OPTION_COLORS,
} from "@dohc/workspace-contracts/collection";
import {
  isNormalizedRelativePath,
  MAX_SCHEMA_COLLECTION_ITEMS,
} from "@dohc/workspace-contracts/collection-values";
import type {
  CollectionGetResult as CollectionGetResultContract,
  CollectionListResult as CollectionListResultContract,
  CollectionQueryCursor,
  CollectionQueryFilter,
  CollectionQueryResult as CollectionQueryResultContract,
  CollectionQuerySort,
  CollectionRecord,
  CollectionSchema as CollectionSchemaContract,
  CollectionSummary as CollectionSummaryContract,
  CollectionValue,
  FieldDefinition,
  ViewDefinition,
} from "@dohc/workspace-contracts/collection";
import type { ArtifactAssetDescriptor, EngineStoreRefusal } from "@dohc/workspace-engine-client";
export type { EngineStoreRefusal } from "@dohc/workspace-engine-client";
import {
  DROP_IMPORT_LIMITS,
  EDIT_HISTORY_COMMANDS,
  EXPLORER_MENU_COMMANDS,
  IMPORT_SKIP_REASONS,
  IMPORT_SKIPPED_PATH_MAX_CHARS,
  IMPORT_SKIPS_LISTED,
  MENU_COMMANDS,
  ENGINE_YDOC_SESSION_ID_MAX_CHARS,
  ENGINE_YDOC_UPDATE_MAX_BYTES,
  SEARCH_EVENT_MAX_ENTRIES,
  SEARCH_EVENT_MAX_ID_CHARS,
  SEARCH_EVENT_MAX_NOTICE_CHARS,
  SEARCH_EVENT_MAX_PREVIEW_CHARS,
} from "./channels";
import {
  UpdateActionResult,
  UpdateCheckResult,
  UpdateStateEvent,
} from "@dohc/workspace-contracts/desktop-update";
import {
  EndedCopyActionInput,
  EndedCopyActionResult,
  EndedCopyInput,
  EndedCopyPreviewResult,
} from "@dohc/workspace-contracts/ended-copy";
export {
  UpdateActionResult,
  UpdateCheckResult,
  UpdateStateEvent,
} from "@dohc/workspace-contracts/desktop-update";
import { CanvasFolder, MoveWidgets } from "@dohc/workspace-contracts/canvas";
import type { OperationBridge, OperationTable } from "./operationTable";
import type { OperationTablesBridge } from "./operationTables";
import type { WindowEventBridge, WindowEventTable } from "./windowEventTable";
import type { stoppedRunOperations } from "./writeOperations";
import {
  AgentId,
  AgentThread,
  DesktopUserSettings as DesktopUserSettingsSchema,
  DesktopUserSettingsResult as DesktopUserSettingsResultSchema,
} from "../settings/userSettings";
import type {
  DesktopUserSettings as DesktopUserSettingsType,
  DesktopUserSettingsResult as DesktopUserSettingsResultType,
} from "../settings/userSettings";
import {
  WorkspaceSettings as WorkspaceSettingsSchema,
  WorkspaceSettingsPatch as WorkspaceSettingsPatchSchema,
  WorkspaceSettingsResult as WorkspaceSettingsResultSchema,
} from "../workspaces/workspaceSettings";
import type {
  WorkspaceSettings as WorkspaceSettingsType,
  WorkspaceSettingsPatch as WorkspaceSettingsPatchType,
  WorkspaceSettingsResult as WorkspaceSettingsResultType,
} from "../workspaces/workspaceSettings";
import {
  newFileTextLimitReason,
  utf8ByteLength,
  WORKSPACE_TEXT_EDITOR_MAX_BYTES,
  workspaceTextLimitReason,
} from "../workspaces/workspaceTextLimits";

// Typed contract for everything the preload bridge exposes. Main-process
// handlers validate payloads on arrival and results before returning them.
// The renderer never sees raw Electron APIs.

const OPAQUE_ID = z.string().min(1).max(200);
const newChatId = (kind: "message" | "thread") =>
  z
    .string()
    .regex(new RegExp(`^${kind}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`));
const SESSION_STAMP = z.string().min(1).max(1024).nullable();
const CHAT_CHANNEL_SLUG = z
  .string()
  .min(1)
  .refine((value) => nameByteLength(value) <= 200);

// Length caps: IPC payloads are untrusted; bound every renderer-supplied
// string so a hostile/buggy caller cannot cause memory/latency pressure.
// workspaceId doubles as the dohc-file:// URL HOSTNAME, so it must be
// hostname-safe and lowercase (URL hostnames lowercase silently — a
// case-variant id would break asset serving or alias another workspace).
// Our own ids are UUIDs; a foreign manifest with any other shape is rejected
// at attach time with a visible error.
export const WORKSPACE_ID = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[a-z0-9][a-z0-9-]*$/, "workspace id must be lowercase alphanumeric/hyphens");
const PATH_STRING = z.string().min(1).max(4096);
const SAFE_RELATIVE_PATH = PATH_STRING.refine(
  isSafeRelativePath,
  "path must be a safe workspace-relative path",
);
const WORKSPACE_EDITOR_TEXT = z.string().superRefine((text, ctx) => {
  const observedBytes = utf8ByteLength(text);
  if (observedBytes <= WORKSPACE_TEXT_EDITOR_MAX_BYTES) return;
  ctx.addIssue({
    code: "custom",
    message: workspaceTextLimitReason(observedBytes),
  });
});

// Stored-body fields are the exception to the caps above. Every RESPONSE field
// on this schema carries text the ENGINE already accepted, not text a renderer
// supplied. The engine accepts a text write up to MAX_TEXT_BYTES — 10 MiB of
// UTF-8 (`crates/dohc-engine-domain/src/store.rs`) — and it never gates a
// settle on the smaller in-band response cap
// (`crates/dohc-engine-runtime/src/actor.rs` settle), so an over-cap document
// lands on disk like any other. The bound below is the engine's own, so the
// bridge is never the gate that rejects a stored body. Zod counts UTF-16 code
// units and UTF-8 never spends less than one byte per code unit, so this
// character bound admits every body the engine could hold.
//
// Matching the storage contract does not promise that every stored body
// arrives. The daemon caps one wire string at 8 MiB (`WireLimits`,
// `crates/dohc-engine-protocol/src/limits.rs`), so a larger body reaches the
// renderer only by blob hydration. `versionedText.read`, the moment timeline,
// compare rows, and conflict listing all hydrate withheld bodies — see
// VERSION_TEXT.
//
// One REQUEST field shares the schema — the combined conflict resolution at
// VERSION_TEXT. There this bound is only a ceiling on what crosses IPC; the
// engine owns the real limit and re-checks it.
export const ENGINE_TEXT_MAX_CHARS = 10 * 1024 * 1024;
function engineStoredText(label: string) {
  return z.string().superRefine((text, ctx) => {
    if (text.length <= ENGINE_TEXT_MAX_CHARS) return;
    ctx.addIssue({
      code: "custom",
      message:
        `${label} is ${text.length} characters; the IPC bridge carries at most ` +
        `${ENGINE_TEXT_MAX_CHARS} characters (the engine's 10 MiB UTF-8 text cap)`,
    });
  });
}

const SITE_ROOT_STRING = PATH_STRING.superRefine((value, ctx) => {
  if (
    value.includes("\0") ||
    value.includes("\\") ||
    value.startsWith("/") ||
    /^[A-Za-z]:/.test(value) ||
    value
      .split("/")
      .some((segment) => segment === "" || segment === ".." || (segment === "." && value !== "."))
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "site root must be a safe workspace-relative path",
    });
  }
});

// Enums derive from the workspace-core tuples (single source of truth) so a
// new kind/mode cannot make the type and the runtime validator disagree.
const KIND_ENUM = z.enum(WORKSPACE_KINDS);
const MODE_ENUM = z.enum(WORKSPACE_MODES);

export const PickWorkspaceRootResult = PATH_STRING.nullable();
export type PickWorkspaceRootResult = z.infer<typeof PickWorkspaceRootResult>;

// The level a recipient holds on a path/version share, from the same
// one place the relay and the engine read it. All three levels read the same
// files. At comment and edit the relay accepts chat about those files, but
// the desktop refuses every chat write in a received share (`chatWrites.ts`).
// Only edit opens file writes (`shareViewTakesLocalWrites`).
// The chat grant's own binary access is a different field.
const SHARE_ACCESS = z.enum(SHARE_ACCESS_VALUES);
// The relay's own rule, so this side reads no version id the relay would refuse.
const SHARE_VERSION_ID = z.string().refine(isValidShareVersionId);
export type ShareAccess = z.infer<typeof SHARE_ACCESS>;

// Ops a share pull skipped, and why. Durable state, not a status: the pull
// commits its cursor past a refused op, so that content never arrives again
// unless the granter writes the same path a second time.
export const ShareSkippedOpsSummary = z.object({
  ops: z
    .array(
      z.object({
        originId: z.string().min(1).max(512),
        originSeq: z.number().int().nonnegative(),
        opKind: z.string().min(1).max(128),
        code: z.string().min(1).max(128),
        detail: z.string().min(1).max(2048),
        atMs: z.number().int().nonnegative(),
      }),
    )
    .max(20),
  more: z.number().int().nonnegative(),
  // Bumped whenever a pull adds a skipped op. A dismissal names the
  // generation the user saw, so a refusal recorded between the render and the
  // click survives it.
  generation: z.number().int().nonnegative(),
  // The generation the user has seen. Dismissing raises this and deletes
  // nothing, so the warning is hidden while the evidence stays.
  acknowledgedGeneration: z.number().int().nonnegative().optional(),
  // `more` may over-report past the tracked-origin bound; the copy says "at
  // least" rather than a number it cannot stand behind.
  inexact: z.boolean().optional(),
});
export type ShareSkippedOpsSummary = z.infer<typeof ShareSkippedOpsSummary>;
export const ShareUnconfirmedChangesSchema = z.object({
  paths: z.array(z.string()),
  unchecked: z.boolean(),
  checked: z.number().int().nonnegative(),
  dismissedKey: z.string().optional(),
});

export const WorkspaceSummary = z.object({
  workspaceId: WORKSPACE_ID,
  joinBootstrapPending: z.literal(true).optional(),
  rootPath: PATH_STRING,
  kind: KIND_ENUM,
  mode: MODE_ENUM,
  // Epoch ms of the last open in any window; absent when never stamped.
  lastOpenedAt: z.number().int().nonnegative().optional(),
  // This device's sync link: on, or paused and kept for resuming. Absent
  // when the workspace has none.
  sync: z.enum(["on", "paused"]).optional(),
  // Shared chats joined into this workspace that the person has not left.
  // Absent when there are none.
  joinedChatCount: z.number().int().positive().optional(),
  // Present only on a shared VIEW received through a relay share grant:
  // the workspace is read-only, refreshed from the share, and
  // carries who shared it for honest copy. `ended` marks a revoked share.
  shareView: z
    .object({
      // Absent only on a `damaged` marker whose stored record had no readable
      // id. Never invented: a placeholder id is a lie the rest of the app
      // could act on. A marker without one is damaged by definition — every
      // live-share action (refresh, dismiss) is addressed by share id, so a
      // marker that cannot name itself cannot be presented as a live share.
      shareId: OPAQUE_ID.optional(),
      recipientUserId: OPAQUE_ID.optional(),
      relayUrl: z.string().min(1).max(500).optional(),
      subjectName: z.string().max(320).nullable().optional(),
      sharerName: z.string().max(320).nullable().optional(),
      granterEmail: z.string().min(3).max(320).nullable(),
      // The pinned level. Absent only when `damaged` says the stored
      // grant could not be read. The banner states the level; it never
      // decides anything with it.
      access: SHARE_ACCESS.optional(),
      // Whether any file or folder in this share view currently takes Edit
      // (including folder-level rules on a joined workspace), and the view is
      // healthy, active, and not rebuilding.
      canSendChanges: z.boolean().optional(),
      // The person can build apps of their own here, at any level, until the share ends.
      personalApps: z.literal(true).optional(),
      // The person can offer the canvas's owner an app they built: the canvas
      // was shared with them by name, at Edit.
      canOfferApps: z.literal(true).optional(),
      editingNotReady: z.literal(true).optional(),
      genericChatWritable: z.boolean().optional(),
      // A workspace the account joined: the pin covers the whole workspace.
      // The shell names it as a membership; the relay's grant still decides.
      membership: z.literal(true).optional(),
      // A share of one saved version: a fixed copy of its files, which carries
      // none of their comments. The shell shows no comments for it and names it
      // at View and Comment.
      savedVersion: z.literal(true).optional(),
      // The folders of the Document Collections a canvas share includes. Their
      // records take the share's level, and their definitions stay the owner's.
      // Main and the relay enforce it either way.
      collectionFolders: z
        .array(z.string().min(1).max(4096))
        .max(MAX_CANVAS_SHARE_LISTS)
        .optional(),
      // A membership's file levels from its stored reach: the root level plus
      // each folder whose rule differs from its parent. Main enforces every
      // write either way.
      fileLevels: z
        .object({
          rootLevel: SHARE_ACCESS.nullable(),
          folders: z
            .array(z.object({ path: z.string().min(1).max(4096), level: SHARE_ACCESS }).strict())
            .max(100_000),
        })
        .strict()
        .optional(),
      // A membership's Group levels from its stored reach: each listed Group's,
      // else `groupDefault`. Chats locks a Group's composer at View. Main
      // refuses the post either way.
      groupLevels: z
        .object({
          groupDefault: SHARE_ACCESS,
          groups: z
            .array(
              z.object({ channelWireId: z.string().min(1).max(256), level: SHARE_ACCESS }).strict(),
            )
            .max(100_000),
        })
        .strict()
        .optional(),
      // The stored grant is unreadable. The marker still stands, because a
      // share view whose grant cannot be read must not present as an ordinary
      // workspace: the restrictive stance is what fails closed. The shell
      // keeps the view read-only, keeps the share surfaces hidden, skips the
      // refresh it has no grant to pull with, and says so in the banner.
      damaged: z.literal(true).optional(),
      unsavedPaths: z.array(z.string()).nullable().optional(),
      unconfirmedChanges: ShareUnconfirmedChangesSchema.optional(),
      ended: z.boolean().optional(),
      skippedOps: ShareSkippedOpsSummary.optional(),
      // The relay changed which items this member sees, and the copy is
      // closed while it is rebuilt. The shell shows "Updating access"
      // instead of the workspace.
      updatingAccess: z.literal(true).optional(),
      // Why the update stopped, when it did; Try again starts it again.
      updatingAccessStopped: z
        .object({
          reason: z.enum(["waiting", "failed", "ended"]),
          // What failed, when `detail` says only why and what to do.
          title: z.string().optional(),
          detail: z.string(),
          // The engine's code, for Copy details only.
          cause: z.string().optional(),
        })
        .optional(),
      // The recovery folder the last update of access saved items into, until
      // the member opens it from its notice.
      accessSaved: z
        .object({ folder: z.string(), count: z.number().int().nonnegative() })
        .optional(),
    })
    .optional(),
  // Share mounts: received shares materialized into this workspace's
  // shared-with-me/<label>/ as ordinary read-only files. `ended` marks a
  // revoked share (the mounted copy stays readable, stops refreshing).
  shareMounts: z
    .array(
      z.object({
        // Both required, damaged or not: they are what the Remove action is
        // addressed by (`shareId`) and what names the folder on disk
        // (`label`). A row that cannot supply them cannot be acted on, so it
        // is the one shape that is dropped instead of kept.
        shareId: OPAQUE_ID,
        label: z.string().min(1).max(64),
        granterEmail: z.string().min(3).max(320).nullable(),
        // The pinned level, so a mount the relay no longer lists can
        // still say what it grants. Absent only when `damaged` says the
        // stored grant could not be read.
        access: SHARE_ACCESS.optional(),
        // The stored grant is unreadable. The row is kept so the mount stays
        // removable: its folder is on disk, and dropping the row would strand
        // it with no way back through the UI. It shows no level, refreshes
        // nothing, and says what happened.
        damaged: z.literal(true).optional(),
        ended: z.boolean().optional(),
        skippedOps: ShareSkippedOpsSummary.optional(),
      }),
    )
    .max(200)
    .optional(),
});
export type WorkspaceSummary = z.infer<typeof WorkspaceSummary>;

// A workspace main activates in a window, and what to open there once it is
// ready: a workspace-relative file, as when the OS opens a file with dohc, or
// a message, as when the OS opens a work link with dohc. A message's chat is
// the Group or DM its thread is in, or null for a file's conversation.
export const WorkspaceActivatedMessage = z
  .object({
    channelId: OPAQUE_ID.nullable(),
    threadId: OPAQUE_ID,
    messageId: OPAQUE_ID,
  })
  .strict();
export type WorkspaceActivatedMessage = z.infer<typeof WorkspaceActivatedMessage>;
export const WorkspaceActivated = WorkspaceSummary.extend({
  file: PATH_STRING.optional(),
  message: WorkspaceActivatedMessage.optional(),
});

export const WorkspaceRegistryResult = z.object({
  workspaces: z.array(WorkspaceSummary),
});
export type WorkspaceRegistryResult = z.infer<typeof WorkspaceRegistryResult>;

export const DefaultWorkspaceRootResult = PATH_STRING;

// Where a share opened as its own view goes when the person does not pick a
// folder: a sibling of the default workspace root, named after the share.
// The main process approves the path so the open can use it without a
// dialog; the renderer never invents roots.
export const DefaultShareRootPayload = z.object({
  shareId: z.string().min(1).max(128),
  // A membership's workspace name, which names its folder.
  name: z.string().min(1).max(320).optional(),
  // Another folder when an earlier copy left files in the share's own.
  unused: z.literal(true).optional(),
});
export type DefaultShareRootPayload = z.infer<typeof DefaultShareRootPayload>;
export const DefaultShareRootResult = PATH_STRING;

export const CreateLocalWorkspacePayload = z.object({
  rootPath: PATH_STRING,
  kind: z.enum(["personal", "shared"]),
});
export type CreateLocalWorkspacePayload = z.infer<typeof CreateLocalWorkspacePayload>;

export const AttachWorkspaceFolderPayload = z.object({
  rootPath: PATH_STRING,
});
export type AttachWorkspaceFolderPayload = z.infer<typeof AttachWorkspaceFolderPayload>;

export const WorkspaceIdPayload = z.object({
  workspaceId: WORKSPACE_ID,
});
export type WorkspaceIdPayload = z.infer<typeof WorkspaceIdPayload>;

export const CollectionRulesChangedEvent = z.strictObject({
  workspaceId: WORKSPACE_ID,
  datasetId: z.uuid(),
});
export type CollectionRulesChangedEvent = z.infer<typeof CollectionRulesChangedEvent>;

export const CollectionRecordsChangedEvent = CollectionRulesChangedEvent;
export type CollectionRecordsChangedEvent = CollectionRulesChangedEvent;

// No Collection: the saved Collections list changed.
export const CollectionCopyChangedEvent = z.strictObject({
  workspaceId: WORKSPACE_ID,
  datasetId: z.uuid().optional(),
});
export type CollectionCopyChangedEvent = z.infer<typeof CollectionCopyChangedEvent>;

export const RevealWorkspaceFolderPayload = WorkspaceIdPayload.extend({
  recoveryCopies: z.boolean().optional(),
  // The recovery folder an update of access saved into.
  accessSaved: z.literal(true).optional(),
});

// How a refresh of a joined copy answers while its access is being updated:
// it starts the update, and how that ends arrives as the view's state.
export const UPDATING_ACCESS_MESSAGE =
  "dohc could not refresh this workspace while its access is being updated.";
export type RevealWorkspaceFolderPayload = z.infer<typeof RevealWorkspaceFolderPayload>;

// Who asked for a sync pass now. A person's retry counts toward the attempts
// a failure's notice weighs; a retry on reconnecting or waking does not.
export const RetryCloudSyncPayload = WorkspaceIdPayload.extend({
  reason: z.enum(["person", "reconnect"]),
});
export type RetryCloudSyncPayload = z.infer<typeof RetryCloudSyncPayload>;

// One document whose owner edits the server refused for good. The edits wait
// in a queue on this computer, or on the server when the server hosts the
// document, until the owner tries again or stops live editing. `incident`
// changes with each refusal, so a repeated refusal is news.
export const OwnerLiveQuarantine = z
  .object({
    objectId: z.string().min(1).max(512),
    path: SAFE_RELATIVE_PATH,
    reason: z.string().min(1).max(128),
    storedOn: z.enum(["this-computer", "server"]),
    incident: z.string().min(1).max(1024),
    // paused: waiting for the owner. retrying: the owner's Try again waits for
    // delivery. stopping: a Stop waits for the server to stop live editing.
    // not-written: a Stop took the edits into the document but could not write
    // them to the file.
    // copied: the server keeps them, and a recovery copy is on this computer.
    // cannot-write: as not-written, but dohc can only save a recovery copy.
    // unreadable: the engine on this computer refused to read the queue, for
    // `reason`; only Try again, which reads it again, can act on it.
    recovery: z.enum([
      "paused",
      "retrying",
      "stopping",
      "not-written",
      "cannot-write",
      "copied",
      "unreadable",
    ]),
    // The server keeps them in an earlier copy of the workspace, copied or not, so Try again cannot reach them.
    earlier: z.literal(true).optional(),
    // A restore set these edits aside; only a recovery copy can return them.
    saveOnly: z.literal(true).optional(),
  })
  .strict();
export type OwnerLiveQuarantine = z.infer<typeof OwnerLiveQuarantine>;
export const RetryOwnerLiveQuarantinePayload = WorkspaceIdPayload.extend({
  objectId: OwnerLiveQuarantine.shape.objectId,
  incident: OwnerLiveQuarantine.shape.incident,
}).strict();
export type RetryOwnerLiveQuarantinePayload = z.infer<typeof RetryOwnerLiveQuarantinePayload>;
// With `incident`, Save writes exactly that row's kept edits; with a path
// alone, the earliest a Stop still owes the file comes first.
export const SaveOwnerLiveRecoveryCopyPayload = WorkspaceIdPayload.extend({
  path: SAFE_RELATIVE_PATH,
  incident: OwnerLiveQuarantine.shape.incident.optional(),
}).strict();
export type SaveOwnerLiveRecoveryCopyPayload = z.infer<typeof SaveOwnerLiveRecoveryCopyPayload>;
// The readable copy is null when the kept edits could not be read as a document;
// the package, kept on this computer in .dohc/local, always holds their
// original bytes. `notInNote` counts kept edits the copy lists at its end
// because the note has no place for them. `storedOn` is where the kept edits
// came from. kept: they stay there. copied: the server heard of the copy and
// may now release them. ended: a Stop's stored edits, which dohc no longer keeps.
export const SaveOwnerLiveRecoveryCopyResult = z
  .object({
    copyPath: SAFE_RELATIVE_PATH.nullable(),
    packagePath: SAFE_RELATIVE_PATH,
    notInNote: z.number().int().nonnegative(),
    storedOn: OwnerLiveQuarantine.shape.storedOn,
    keptEdits: z.enum(["kept", "copied", "ended"]),
  })
  .strict();
export type SaveOwnerLiveRecoveryCopyResult = z.infer<typeof SaveOwnerLiveRecoveryCopyResult>;
// Packages Save recovery copy kept on this computer with no readable copy in
// the workspace. `path` is the note, or null when the package can't be read.
export const ListOwnerLiveRecoveryPackagesResult = z
  .object({
    packages: z.array(
      z.object({ path: SAFE_RELATIVE_PATH.nullable(), packagePath: SAFE_RELATIVE_PATH }).strict(),
    ),
  })
  .strict();
export type ListOwnerLiveRecoveryPackagesResult = z.infer<
  typeof ListOwnerLiveRecoveryPackagesResult
>;

export const OwnerLiveDocument = z
  .object({
    path: SAFE_RELATIVE_PATH,
    status: z.enum(["ready", "preparing", "paused", "unavailable", "retired"]),
    reason: z
      .enum([
        "document-unavailable",
        "workspace-changed",
        "session-host-refused",
        "session-host-diverged",
        "live-document-without-lineage",
        "live-seed-fidelity-refused",
        "live-document-too-large",
        "live-edit-unadmitted",
        "conflict-parent-withheld",
        "live-history-over-budget",
        "live-start-failing",
        "note-format-old",
      ])
      .optional(),
    // The server's word for why the row isn't live, and since when; a live-start-failing row has it. The server takes the word from a known list.
    failure: z
      .object({ word: z.string().regex(/^[a-z0-9-]{1,64}$/), since: z.iso.datetime() })
      .strict()
      .optional(),
    canResume: z.boolean(),
    historyHeld: z
      .object({
        since: z.iso.datetime(),
        limitBytes: z.number().int().nonnegative(),
      })
      .strict()
      .optional(),
    record: LiveNoteRecord.optional(),
    movedTo: SAFE_RELATIVE_PATH.optional(),
    // A retired row's: its owner's Pause or Stop retired it. One the server released without either goes live again when its owner opens it.
    stopped: z.boolean().optional(),
    // The server answered this computer's Stop, which finishes once this computer has the server's last save.
    stopping: z.literal(true).optional(),
    // The server refused this document's edits for good, and dohc keeps them where `storedOn` says.
    quarantine: OwnerLiveQuarantine.shape.recovery.optional(),
    earlier: OwnerLiveQuarantine.shape.earlier,
    saveOnly: OwnerLiveQuarantine.shape.saveOnly,
    // Save-only edits whose live editing session ended with their page's live lineage.
    sessionEnded: z.literal(true).optional(),
    storedOn: OwnerLiveQuarantine.shape.storedOn.optional(),
    // Those kept edits' incident, which Save recovery copy names to save them.
    incident: OwnerLiveQuarantine.shape.incident.optional(),
    // The server's document at this path, whose kept edits the row shows and which its Stop and Try again name.
    objectId: OwnerLiveQuarantine.shape.objectId,
  })
  .strict();
export type OwnerLiveDocument = z.infer<typeof OwnerLiveDocument>;
// Edits a restore set aside get a row each, apart from the server's document.
// Sync status carries the same queues, so Live documents can list these rows
// when it cannot read the server's list.
export function saveOnlyLiveDocuments(
  quarantines: readonly OwnerLiveQuarantine[],
): OwnerLiveDocument[] {
  return quarantines
    .filter((row) => row.saveOnly)
    .map((row) => ({
      path: row.path,
      objectId: row.objectId,
      status: "paused",
      canResume: false,
      quarantine: row.recovery,
      storedOn: row.storedOn,
      incident: row.incident,
      saveOnly: true,
      ...(row.reason === "retired" ? { sessionEnded: true } : {}),
    }));
}
// What a Stop did with edits the server refused: wrote them into the file,
// or kept them on this computer because it could not. `already` when the
// server says live editing was already stopped, so this Stop changed nothing.
export const StopOwnerLiveDocumentResult = z
  .object({
    keptEdits: z.enum(["none", "recovered", "kept"]),
    already: z.literal(true).optional(),
  })
  .strict();
export type StopOwnerLiveDocumentResult = z.infer<typeof StopOwnerLiveDocumentResult>;
export const ListOwnerLiveDocumentsPayload = WorkspaceIdPayload.extend({
  retiredAfter: SAFE_RELATIVE_PATH.optional(),
}).strict();
export type ListOwnerLiveDocumentsPayload = z.infer<typeof ListOwnerLiveDocumentsPayload>;
export const OwnerLiveDocumentsResult = z
  .object({
    documents: z.array(OwnerLiveDocument).max(128 + RESTORE_FENCED_RECOVERY_LIMIT),
    nextCursor: SAFE_RELATIVE_PATH.nullable(),
  })
  .strict();
export type OwnerLiveDocumentsResult = z.infer<typeof OwnerLiveDocumentsResult>;
export const OwnerLiveDocumentActionPayload = WorkspaceIdPayload.extend({
  path: SAFE_RELATIVE_PATH,
}).strict();
export type OwnerLiveDocumentActionPayload = z.infer<typeof OwnerLiveDocumentActionPayload>;
// Stop again from a kept-edits row names that row's document, so it acts on no other.
// `objectId` is the server's document a list row names: the Stop acts on it
// alone, and on the server only when this computer no longer has it.
export const StopOwnerLiveDocumentPayload = OwnerLiveDocumentActionPayload.extend({
  objectId: OwnerLiveQuarantine.shape.objectId.optional(),
  again: z
    .object({
      objectId: OwnerLiveQuarantine.shape.objectId,
      recovery: z.enum(["not-written", "stopping"]),
    })
    .strict()
    .optional(),
}).strict();
export type StopOwnerLiveDocumentPayload = z.infer<typeof StopOwnerLiveDocumentPayload>;

const OWNER_LIVE_SHARE_ID = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^\u0000-\u001f\u007f]+$/);
export const OwnerLiveRefusal = z
  .object({
    shareId: OWNER_LIVE_SHARE_ID,
    paths: z.array(SAFE_RELATIVE_PATH).max(100),
    code: z.string().min(1).max(128),
    message: z.string().min(1).max(1024),
  })
  .strict();
export type OwnerLiveRefusal = z.infer<typeof OwnerLiveRefusal>;
export const ListOwnerLiveRefusalsPayload = WorkspaceIdPayload.extend({
  after: OWNER_LIVE_SHARE_ID.optional(),
}).strict();
export type ListOwnerLiveRefusalsPayload = z.infer<typeof ListOwnerLiveRefusalsPayload>;
export const OwnerLiveRefusalsResult = z
  .object({
    refusals: z.array(OwnerLiveRefusal).max(64),
    nextCursor: OWNER_LIVE_SHARE_ID.nullable(),
  })
  .strict();
export type OwnerLiveRefusalsResult = z.infer<typeof OwnerLiveRefusalsResult>;
export const RetryOwnerLiveSharePayload = WorkspaceIdPayload.extend({
  shareId: OWNER_LIVE_SHARE_ID,
}).strict();
export type RetryOwnerLiveSharePayload = z.infer<typeof RetryOwnerLiveSharePayload>;

export const ListWorkspaceFilesPayload = WorkspaceIdPayload.extend({
  includeListDelivery: z.literal(true).optional(),
  filePath: PATH_STRING.optional(),
  // Activity refreshes may reuse main's last complete listing. Every other
  // caller omits this and forces a disk/share walk, so direct mutations and
  // the Explorer's explicit refresh cannot observe a pre-watcher cache.
  allowCached: z.literal(true).optional(),
});
export type ListWorkspaceFilesPayload = z.infer<typeof ListWorkspaceFilesPayload>;

export const WorkspaceFileEntry = z.object({
  path: PATH_STRING,
  /** A table here has changes this computer keeps for its server. `attention`: they won't go by themselves. */
  listChangesWaiting: z
    .object({
      datasetId: z.string().min(1).max(200),
      tableId: z.string().min(1).max(200),
      attention: z.boolean(),
    })
    .strict()
    .optional(),
  kind: z.enum(["file", "database"]),
});
export type WorkspaceFileEntry = z.infer<typeof WorkspaceFileEntry>;

export const WorkspacePathListing = z.object({
  files: z.array(WorkspaceFileEntry),
  // Directories ride along so empty folders
  // appear in the tree. Optional so older fixtures/consumers keep parsing;
  // the main-side walk always provides it.
  folders: z.array(PATH_STRING).optional(),
  // Hit-only presentation provenance. Absence means this request performed
  // the owned-workspace walk; a cached answer must be revalidated before the
  // renderer uses it as evidence that a path is missing.
  cached: z.literal(true).optional(),
});
export type WorkspacePathListing = z.infer<typeof WorkspacePathListing>;

export const WorkspaceListingVisibility = z.object({
  status: z.enum(["ready", "degraded", "unavailable"]),
  rules: z.array(
    z.object({
      path: z.string().min(1),
      visibility: z.enum(["visible", "hidden"]).optional(),
      export: z.enum(["included", "excluded", "redacted"]).optional(),
    }),
  ),
});
export type WorkspaceListingVisibility = z.infer<typeof WorkspaceListingVisibility>;

export const ListWorkspaceFilesResult = WorkspacePathListing.extend({
  visibility: WorkspaceListingVisibility,
});
export type ListWorkspaceFilesResult = z.infer<typeof ListWorkspaceFilesResult>;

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

// One page of a document record's field history, newest first. Main names
// each change's agent or automation author, and says whether the person can
// open the automation run that made it without asking the server. `beforeHistoryId` is the
// `nextBeforeHistoryId` of the page before; that is null after the oldest.
export const RECORD_HISTORY_PAGE = 50;
export const GetCollectionRecordHistoryPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    collectionPath: PATH_STRING,
    recordId: OPAQUE_ID,
    beforeHistoryId: z.number().int().nonnegative().optional(),
  })
  .strict();
export type GetCollectionRecordHistoryPayload = z.infer<typeof GetCollectionRecordHistoryPayload>;

const RecordHistoryValue = z.object({ present: z.boolean(), value: CollectionValueSchema });
// Whether the person reading History can open a run on this computer:
// "available" when this computer keeps it, "unchecked" otherwise.
const RecordHistoryRunLocation = z.enum(["available", "unchecked"]);
const RecordHistoryAuthor = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("link"), agentName: z.string().min(1).max(4096).optional() }).strict(),
  z.object({ kind: z.literal("human"), name: z.string().min(1).max(4096) }),
  z.object({
    kind: z.literal("agent"),
    name: z.string().min(1).max(4096),
    person: z.string().min(1).max(4096).optional(),
  }),
  z.object({
    kind: z.literal("automation"),
    automationId: z.string().min(1).max(4096),
    // The automation's name when it ran, or its name now for a change recorded without its run.
    name: z.string().min(1).max(4096),
    person: z.string().min(1).max(4096).optional(),
    // The run that made the change, or null for a change recorded without it.
    run: z
      .object({ claimId: z.string().min(1).max(256), location: RecordHistoryRunLocation })
      .nullable(),
  }),
]);
export const GetCollectionRecordHistoryResult = z.object({
  entries: z
    .array(
      z.object({
        historyId: z.number().int(),
        field: z.string().min(1).max(4096),
        previous: RecordHistoryValue,
        next: RecordHistoryValue,
        recordedAtMs: z.number().int(),
        // Null for a person's change and an unattributed one.
        author: RecordHistoryAuthor.nullable(),
      }),
    )
    .max(RECORD_HISTORY_PAGE),
  nextBeforeHistoryId: z.number().int().nullable(),
});
export type GetCollectionRecordHistoryResult = z.infer<typeof GetCollectionRecordHistoryResult>;
export type RecordHistoryEntry = GetCollectionRecordHistoryResult["entries"][number];

// A live document starts within the editor's limit. Any other new file, such
// as a CSV export, may be larger.
export const CreateWorkspaceFilePayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    relativePath: PATH_STRING,
    initialText: z.string(),
    exclusive: z.boolean().optional(),
  })
  .superRefine(({ relativePath, initialText }, ctx) => {
    const reason = newFileTextLimitReason(relativePath, utf8ByteLength(initialText));
    if (reason) ctx.addIssue({ code: "custom", path: ["initialText"], message: reason });
  });
export type CreateWorkspaceFilePayload = z.infer<typeof CreateWorkspaceFilePayload>;

export const CreateWorkspaceFileResult = z.object({
  path: PATH_STRING,
});
export const MoveWorkspacePathResult = CreateWorkspaceFileResult.extend(
  OperationRecovery.partial().shape,
);
export type MoveWorkspacePathResult = z.infer<typeof MoveWorkspacePathResult>;
export type CreateWorkspaceFileResult = z.infer<typeof CreateWorkspaceFileResult>;

// Phase E3 file-management surfaces. Every op mirrors createWorkspaceFile's
// handler shape (assertTrustedSender → parse → requireWorkspace → op →
// result parse) and the workspaceFiles containment sandwich on every path.

export const CreateWorkspaceFolderPayload = z.object({
  workspaceId: WORKSPACE_ID,
  relativePath: PATH_STRING,
  exclusive: z.boolean().optional(),
});
export type CreateWorkspaceFolderPayload = z.infer<typeof CreateWorkspaceFolderPayload>;

// rename === move: one engine — F2, inline rename, and drag-drop all call it.
export const DuplicateWorkspaceFilePayload = z
  .object({ workspaceId: WORKSPACE_ID, relativePath: PATH_STRING })
  .strict();
export const DuplicateWorkspaceFileResult = CreateWorkspaceFileResult.extend({
  ...OperationRecovery.shape,
  materialized: z.boolean(),
});

// confirmNotVersioned: the person agreed to change, in a version, files that
// version does not track, so the change happens in Main too.
export const MoveWorkspacePathPayload = z.object({
  workspaceId: WORKSPACE_ID,
  fromPath: PATH_STRING,
  toPath: PATH_STRING,
  confirmNotVersioned: z.literal(true).optional(),
  // The person agreed that the move may change who can see the item.
  confirmAccessChange: z.literal(true).optional(),
});
export type MoveWorkspacePathPayload = z.infer<typeof MoveWorkspacePathPayload>;

export const DeleteWorkspacePathPayload = z.object({
  workspaceId: WORKSPACE_ID,
  relativePath: PATH_STRING,
  emptyFolderOnly: z.boolean().optional(),
  confirmNotVersioned: z.literal(true).optional(),
});
export type DeleteWorkspacePathPayload = z.infer<typeof DeleteWorkspacePathPayload>;

// With emptyFolderOnly, false also means an empty folder was removed or a
// nonempty folder was preserved. This mode never trashes descendants.
// trashed: true = OS trash; false = the .dohc/local/trash fallback (cross-
// filesystem mounts where g_file_trash rejects), which is recoverable too — or
// a share view, whose delete removes the projection of a moment rather than a
// file the workspace owns. There the change is what can be taken back: the
// granter's copy is untouched until they accept it.
export const DeleteWorkspacePathResult = z
  .object({ trashed: z.boolean() })
  .extend(OperationRecovery.partial().shape);
export const ReadHistoryOperationPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    operationId: HistoryOperationId,
    cursor: z.string().optional(),
  })
  .strict();
export { HistoryOperationReadResult as ReadHistoryOperationResult };
export const UndoHistoryOperationPayload = z
  .object({ workspaceId: WORKSPACE_ID, operationId: HistoryOperationId })
  .strict();
export { HistoryOperationUndoResult as UndoHistoryOperationResult };
export type UndoHistoryOperationRefusal = z.infer<typeof UndoRefusal>;
export type DeleteWorkspacePathResult = z.infer<typeof DeleteWorkspacePathResult>;

// relativePath absent = export the whole workspace. The output path comes
// from a MAIN-process save dialog — the renderer never names one. null =
// the user cancelled the dialog.
export const ExportWorkspaceZipPayload = z.object({
  workspaceId: WORKSPACE_ID,
  relativePath: PATH_STRING.optional(),
});
export type ExportWorkspaceZipPayload = z.infer<typeof ExportWorkspaceZipPayload>;

export const ExportWorkspaceZipResult = z.object({
  path: PATH_STRING.nullable(),
});
export type ExportWorkspaceZipResult = z.infer<typeof ExportWorkspaceZipResult>;

// Document export ("Copy as Markdown" ships purely through the renderer's own
// clipboard call — no IPC needed). Markdown/HTML/PDF export all land through
// this one channel. For `kind: "markdown"` the content is the document's raw
// markdown (frontmatter included), written verbatim to a .md file — the
// text-first export. For HTML/PDF the renderer builds the same self-contained
// HTML (title + rendered body + inline styles, no external assets); main
// either writes it verbatim (`kind: "html"`) or renders it in a hidden
// offscreen window and writes the resulting PDF bytes (`kind: "pdf"`). The
// output path — like ExportWorkspaceZipPayload — comes from a MAIN-process
// save dialog outside the workspace, since export is explicitly
// user-directed; null = cancelled.
const EXPORT_DOCUMENT_SUGGESTED_NAME = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => !/[/\\\0]/.test(value), {
    message: "suggested export name must not contain path separators",
  });

export const ExportDocumentFilePayload = z.object({
  workspaceId: WORKSPACE_ID,
  suggestedName: EXPORT_DOCUMENT_SUGGESTED_NAME,
  // kind "markdown": the raw document markdown, written verbatim.
  // kind "html"/"pdf": the rendered, self-contained HTML document — for a PDF
  // export this is the source main prints, not the output bytes. Bounded
  // generously; a document this large has no business round-tripping through
  // IPC as a single string.
  content: z
    .string()
    .min(1)
    .max(20 * 1024 * 1024),
  kind: z.enum(["markdown", "html", "pdf"]),
});
export type ExportDocumentFilePayload = z.infer<typeof ExportDocumentFilePayload>;

export const ExportDocumentFileResult = z.object({
  path: PATH_STRING.nullable(),
});
export type ExportDocumentFileResult = z.infer<typeof ExportDocumentFileResult>;

export const EXPLORER_MENU_SURFACES = ["files", "home", "home-object"] as const;
export type ExplorerMenuSurface = (typeof EXPLORER_MENU_SURFACES)[number];

// Explorer context menu: the renderer names what was right-clicked, main
// answers with the entries it offers there, labels included, and the renderer
// draws exactly those. Each entry's handler still checks its own authority.
export const ReadExplorerMenuPayload = z.object({
  workspaceId: WORKSPACE_ID,
  // Absent for the root (container background) menu.
  path: PATH_STRING.optional(),
  kind: z.enum(["file", "folder", "root"]),
  // Which Explorer surface opened the menu; only narrows what Files offers.
  surface: z.enum(EXPLORER_MENU_SURFACES),
  // Whether the row is pinned. For a selection, whether every row in it is.
  pinned: z.boolean(),
  // How many rows the menu acts on, when the row is in a selection of two
  // or more. The menu then offers only what acts on every row, and says how
  // many.
  count: z.number().int().min(2).optional(),
  object: z.enum(["app", "collection", "data-collection"]).optional(),
});
export type ReadExplorerMenuPayload = z.infer<typeof ReadExplorerMenuPayload>;

export const ExplorerMenuCommand = z.enum(EXPLORER_MENU_COMMANDS);
export type ExplorerMenuCommand = z.infer<typeof ExplorerMenuCommand>;

export const ExplorerMenuEntry = z.discriminatedUnion("kind", [
  z
    .object({ kind: z.literal("item"), label: z.string().min(1).max(80), id: ExplorerMenuCommand })
    .strict(),
  z.object({ kind: z.literal("separator") }).strict(),
]);
export type ExplorerMenuEntry = z.infer<typeof ExplorerMenuEntry>;
export const ExplorerMenuEntries = z.array(ExplorerMenuEntry).max(32);

// The menu's Show in Finder row, and its Windows and Linux twins. main checks
// the path is inside the workspace before the OS sees it.
export const RevealExplorerPathPayload = z.object({
  workspaceId: WORKSPACE_ID,
  path: PATH_STRING,
});
export type RevealExplorerPathPayload = z.infer<typeof RevealExplorerPathPayload>;

export const ImportWorkspaceFilesPayload = z.object({
  workspaceId: WORKSPACE_ID,
  // OS drag-in: absolute source paths resolved by the PRELOAD
  // (webUtils.getPathForFile) from a drop event. TRUST DELTA vs the dialog
  // flow: these are renderer-supplied — main re-validates every one through
  // the picker-grade import path (importDroppedPaths: regular files and
  // folders, never a link or a registered workspace's .dohc) and the count is
  // capped here.
  droppedPaths: z.array(PATH_STRING).max(DROP_IMPORT_LIMITS.items).optional(),
  // Destination folder for the import, workspace-relative ("" / absent =
  // root — the empty string is legal here, unlike PATH_STRING). Files land
  // where the user aimed: the folder that was dropped on, or the folder
  // whose context menu ran "Import Files…". Renderer-supplied, so main
  // re-validates it end to end (resolveImportDestination: lexical
  // validation, every component a real non-symlink directory, realpath
  // containment) before any copy.
  targetDir: z.string().max(4096).optional(),
  // The import places its files on a canvas, so a file the engine cannot
  // record is skipped before it is copied rather than left unplaceable.
  canvas: z.literal(true).optional(),
});
export type ImportWorkspaceFilesPayload = z.infer<typeof ImportWorkspaceFilesPayload>;

export const SkippedImportSource = z.object({
  // The path from what the person handed over, such as Trip/photos/key.txt
  // for a file inside a dropped folder.
  path: z.string().min(1).max(IMPORT_SKIPPED_PATH_MAX_CHARS),
  reason: z.enum(IMPORT_SKIP_REASONS),
  // The file's size, for a reason that names a size limit.
  bytes: z.number().int().min(0).optional(),
});
export type SkippedImportSource = z.infer<typeof SkippedImportSource>;

export const ImportWorkspaceFilesResult = z.object({
  imported: z.array(PATH_STRING),
  // Sources that did not land, such as a link or a name that cannot be
  // saved, so the import is never silently smaller than what was handed over.
  skipped: z.number().int().min(0),
  // The first skipped sources and why each did not land, present only when
  // the import skipped any.
  skippedSources: z.array(SkippedImportSource).min(1).max(IMPORT_SKIPS_LISTED).optional(),
  // Some files landed before the import stopped: a copy failed, or the owner
  // lost a trustworthy completion result. This is not an ordinary skip: the
  // Explorer must refresh before the user decides what, if anything, to
  // retry, and importing the same sources again would copy the landed files
  // a second time.
  interrupted: z.literal(true).optional(),
  // Dropped folders that landed, by workspace path, present only when any
  // did. A dropped empty folder lands no file, so the Explorer selects it
  // from here.
  folders: z.array(PATH_STRING).min(1).optional(),
  // An ordinary import stopped at a failed copy: the source file's name, and
  // either the filesystem's error code or a refusal dohc makes itself
  // (`refusal`), with raw text that only goes into copied details.
  stop: z
    .object({
      file: z.string().min(1).max(4096),
      code: z.string().min(1).max(64).optional(),
      detail: z.string().min(1).max(500).optional(),
      refusal: z.enum(["dangling-link", "changed"]).optional(),
    })
    .optional(),
});
export type ImportWorkspaceFilesResult = z.infer<typeof ImportWorkspaceFilesResult>;

const OpenWorkspacePayload = z.object({
  workspaceId: WORKSPACE_ID,
});
type OpenWorkspacePayload = z.infer<typeof OpenWorkspacePayload>;

// Preload adds one identity for its renderer document. It is intentionally not
// part of DohcDesktopBridge: renderer code cannot choose or reuse it across a
// reload, while main can distinguish a late invoke from the outgoing document.
export const OpenWorkspaceRequestPayload = OpenWorkspacePayload.extend({
  rendererDocumentId: z.uuid(),
});
export const ReloadRendererRequestPayload = z.object({
  rendererDocumentId: z.uuid(),
});

export const ReadWorkspaceTextPayload = z.object({
  workspaceId: WORKSPACE_ID,
  relativePath: PATH_STRING,
  expectedVersionId: z.string().min(1).max(200).optional(),
});
export type ReadWorkspaceTextPayload = z.infer<typeof ReadWorkspaceTextPayload>;

// What each file holds, as short tokens a widget compares with the ones it last showed.
export const FileTokensPayload = z.object({
  workspaceId: WORKSPACE_ID,
  paths: z.array(PATH_STRING).max(MAX_FILE_TOKENS),
});
// In the order asked. Null when a file can't be read now, "gone" when there is none.
export const FileTokensResult = z.object({ tokens: z.array(z.string().max(100).nullable()) });

const previewRequest = z.strictObject({ workspaceId: WORKSPACE_ID, requestId: z.uuid() });
export const ReadDocumentPreviewPayload = z.union([
  previewRequest.extend({ relativePath: PATH_STRING }),
  previewRequest.extend({ cancel: z.literal(true) }),
]);

const WORKSPACE_TEXT_CONTENT_HASH = z
  .string()
  .regex(/^[a-f0-9]{64}$/, "content hash must be a lowercase SHA-256 digest");

export const OpenFileExternallyPayload = z.object({
  workspaceId: WORKSPACE_ID,
  relativePath: PATH_STRING,
});
export type OpenFileExternallyPayload = z.infer<typeof OpenFileExternallyPayload>;

// What Open externally gives for a file: the file itself, or a read-only copy.
export const ReadExternalOpenResult = z.object({ readOnlyCopy: z.boolean() });
export type ReadExternalOpenResult = z.infer<typeof ReadExternalOpenResult>;

export const WriteWorkspaceTextPayload = z.object({
  workspaceId: WORKSPACE_ID,
  relativePath: PATH_STRING,
  // Require History to check Main at write time, even if another version has identical bytes.
  localMainOnly: z.literal(true).optional(),
  // The version the text was made in. A save refuses once another one is open.
  expectedVersionId: z.string().min(1).max(200).optional(),
  // Editor saves are bounded like reads; the handler re-checks UTF-8 bytes.
  text: WORKSPACE_EDITOR_TEXT,
  // SHA-256 of the exact bytes returned by the last complete read. Main uses
  // it for optimistic conflict detection immediately before replacement.
  expectedContentHash: WORKSPACE_TEXT_CONTENT_HASH,
});
export type WriteWorkspaceTextPayload = z.infer<typeof WriteWorkspaceTextPayload>;

// Image bytes pasted/dropped into the editor cross IPC as a raw Uint8Array
// (structured clone). z.custom (not z.instanceof) keeps the inferred type a
// plain `Uint8Array` and enforces the same 20MB bound the main-process writer
// re-checks. Bounded like the text write path so a huge paste can't stream
// unbounded bytes through IPC.
export const CHAT_FILE_REFERENCES_MAX = 20;
const WORKSPACE_ASSET_BYTES = z.custom<Uint8Array>(
  (value) =>
    value instanceof Uint8Array &&
    value.byteLength > 0 &&
    value.byteLength <= WRITE_ASSET_MAX_BYTES,
  "Asset bytes are not a Uint8Array within the 20MB write bound.",
);

// `copyOf` names an image already in the workspace. The renderer can show
// one but can't read its bytes, so main makes the copy.
const ASSET_TARGET = z.object({ workspaceId: WORKSPACE_ID, relativePath: PATH_STRING });
export const WriteWorkspaceAssetPayload = z.union([
  ASSET_TARGET.extend({ bytes: WORKSPACE_ASSET_BYTES }),
  ASSET_TARGET.extend({ copyOf: PATH_STRING }),
]);
export type WriteWorkspaceAssetPayload = z.infer<typeof WriteWorkspaceAssetPayload>;

// The `/image` slash command's file picker. A renderer <input type="file">
// cannot be opened at a chosen starting directory (browser security), so the
// picker is a MAIN-process dialog that opens at the workspace ROOT — where a
// user's images actually live. Main reads the chosen files itself (it already
// has fs access), so the whole pick is one round trip: the renderer gets the
// bytes it needs for the existing write+insert path, never learns an absolute
// path, and needs no second read IPC.
export const PickImageFilesPayload = z.object({
  workspaceId: WORKSPACE_ID,
});
export type PickImageFilesPayload = z.infer<typeof PickImageFilesPayload>;

// One picked image: its original basename (never a path — the renderer only
// slugifies it into an asset filename), the media type main resolved from the
// extension, and the bytes under the same 20MB bound the asset write enforces.
// Oversize picks are dropped in main exactly as paste drops them in the
// renderer, so this array only ever carries files that are writable.
const PICKED_IMAGE_NAME = z
  .string()
  .min(1)
  .max(255)
  .refine((value) => !/[/\\\0]/.test(value), {
    message: "picked image name must be a basename, not a path",
  });

export const PickedImageFile = z.object({
  name: PICKED_IMAGE_NAME,
  mediaType: z.string().min(1).max(120),
  bytes: WORKSPACE_ASSET_BYTES,
});
export type PickedImageFile = z.infer<typeof PickedImageFile>;

// A single `/image` invocation is a handful of images, not a photo library:
// bounded so one pick can't stream hundreds of megabytes through IPC.
export const MAX_PICKED_IMAGES = 20;

export const PickImageFilesResult = z.object({
  // Empty = the user cancelled, or every pick was refused as oversize.
  files: z.array(PickedImageFile).max(MAX_PICKED_IMAGES),
  warning: z.string().optional(),
});
export type PickImageFilesResult = z.infer<typeof PickImageFilesResult>;

export const ReadWorkspaceTextResult = z.discriminatedUnion("truncated", [
  z.object({
    text: z.string(),
    truncated: z.literal(false),
    contentHash: WORKSPACE_TEXT_CONTENT_HASH,
    // The bytes aren't UTF-8, so the text has lost characters and can't be saved.
    notUtf8: z.literal(true).optional(),
  }),
  // Capped: text views are for human-scale files; very large files fall back
  // to a download affordance rather than streaming megabytes through IPC.
  z.object({
    text: z.string(),
    truncated: z.literal(true),
    contentHash: z.null(),
  }),
]);
export type ReadWorkspaceTextResult = z.infer<typeof ReadWorkspaceTextResult>;

export const WriteWorkspaceTextResult = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("written"),
    contentHash: WORKSPACE_TEXT_CONTENT_HASH,
  }),
  z.object({
    status: z.literal("conflict"),
    currentContentHash: WORKSPACE_TEXT_CONTENT_HASH.nullable(),
    // History saved the text before the file changed.
    keptInHistory: z.literal(true).optional(),
  }),
  // Another version is open now, so nothing was written.
  z.object({ status: z.literal("version-changed") }),
]);
export type WriteWorkspaceTextResult = z.infer<typeof WriteWorkspaceTextResult>;

export const ListWorkspaceHeadingsPayload = z.object({
  workspaceId: WORKSPACE_ID,
  path: PATH_STRING,
});
export type ListWorkspaceHeadingsPayload = z.infer<typeof ListWorkspaceHeadingsPayload>;

export const WorkspaceHeadingRecord = z.object({
  text: z.string().min(1).max(300),
  level: z.number().int().min(1).max(6),
  anchor: z.string().min(1).max(400),
  occurrence: z.number().int().nonnegative(),
  line: z.number().int().positive(),
});
export type WorkspaceHeadingRecord = z.infer<typeof WorkspaceHeadingRecord>;

export const ListWorkspaceHeadingsResult = z.object({
  headings: z.array(WorkspaceHeadingRecord).max(2000),
});
export type ListWorkspaceHeadingsResult = z.infer<typeof ListWorkspaceHeadingsResult>;

// Visible SQLite: the studio reads a snapshot (tables/columns/bounded rows),
// edits rows in place, and imports a source file into a new database. The
// on-disk .sqlite is canonical; raw bytes never CRDT-sync (edits flow as an
// op log). Identifiers are bounded — IPC payloads are untrusted.
const SQL_IDENT = z.string().min(1).max(256);

const DatabaseColumnView = z.object({
  name: z.string(),
  type: z.string(),
  primaryKey: z.boolean().optional(),
  nullable: z.boolean().optional(),
});

const DatabaseTableView = z.object({
  name: z.string(),
  rowIdColumn: z.string().optional(),
  columns: z.array(DatabaseColumnView),
  rows: z.array(z.record(z.string(), z.unknown())),
  nextOffset: z.number().int().nonnegative().nullable(),
});

export const DatabaseSnapshotResult = z.object({
  path: z.string(),
  tables: z.array(DatabaseTableView),
});
export type DatabaseSnapshotResult = z.infer<typeof DatabaseSnapshotResult>;

export const ReadWorkspaceDatabasePayload = z.object({
  workspaceId: WORKSPACE_ID,
  relativePath: PATH_STRING,
});
export type ReadWorkspaceDatabasePayload = z.infer<typeof ReadWorkspaceDatabasePayload>;

export const ReadWorkspaceDatabasePagePayload = z.object({
  workspaceId: WORKSPACE_ID,
  relativePath: PATH_STRING,
  table: SQL_IDENT,
  offset: z.number().int().nonnegative(),
});
export type ReadWorkspaceDatabasePagePayload = z.infer<typeof ReadWorkspaceDatabasePagePayload>;

export const DatabasePageResult = z.object({
  path: z.string(),
  table: z.string(),
  offset: z.number().int().nonnegative(),
  rows: z.array(z.record(z.string(), z.unknown())),
  nextOffset: z.number().int().nonnegative().nullable(),
});
export type DatabasePageResult = z.infer<typeof DatabasePageResult>;

export const ApplyDatabaseEditPayload = z.object({
  workspaceId: WORKSPACE_ID,
  relativePath: PATH_STRING,
  edit: z.object({
    table: SQL_IDENT,
    op: z.literal("update"),
    pkColumn: SQL_IDENT,
    rowId: z.union([z.string().max(4096), z.number()]),
    payload: z.record(z.string(), z.union([z.string(), z.number()])),
  }),
});
export type ApplyDatabaseEditPayload = z.infer<typeof ApplyDatabaseEditPayload>;

export const DatabaseEditResult = z.object({
  path: z.string(),
  table: z.string(),
  page: z.object({
    offset: z.number().int().nonnegative(),
    rows: z.array(z.record(z.string(), z.unknown())),
    nextOffset: z.number().int().nonnegative().nullable(),
  }),
  version: z.number().int().nonnegative(),
});
export type DatabaseEditResult = z.infer<typeof DatabaseEditResult>;

export const ImportToDatabasePayload = z.object({
  workspaceId: WORKSPACE_ID,
  sourceRelativePath: PATH_STRING,
  databaseRelativePath: PATH_STRING,
  tableName: SQL_IDENT,
});
export type ImportToDatabasePayload = z.infer<typeof ImportToDatabasePayload>;

export const ImportToDatabaseResult = z.object({
  operationId: HistoryOperationId,
  path: z.string(),
  tableName: z.string(),
  rowCount: z.number().int().nonnegative(),
});
export type ImportToDatabaseResult = z.infer<typeof ImportToDatabaseResult>;
export const UndoDatabaseImportPayload = z.object({
  workspaceId: WORKSPACE_ID,
  operationId: z.string().min(1),
});
export type UndoDatabaseImportPayload = z.infer<typeof UndoDatabaseImportPayload>;
export const databaseImportOperations = {
  importToDatabase: {
    capabilityId: "data.import",
    channel: "desktop:import-to-database",
    scope: "workspace",
    guard: "trusted-sender",
    handlerCheck: {
      check: "withRendererWorkspaceOperation + assertWritableWorkspace",
      reason: "Import retains renderer and workspace admission.",
    },
    payload: ImportToDatabasePayload,
    result: ImportToDatabaseResult,
  },
  undoDatabaseImport: {
    capabilityId: "data.import.undo",
    channel: "desktop:undo-database-import",
    scope: "workspace",
    guard: "trusted-sender",
    handlerCheck: {
      check: "withRendererWorkspaceOperation + withExclusiveWorkspaceOperation",
      reason: "Main checks workspace ownership and unchanged bytes before recoverable deletion.",
    },
    payload: UndoDatabaseImportPayload,
    result: DeleteWorkspacePathResult,
  },
} as const satisfies OperationTable;

// The renderer cannot import the engine client package, so the list lives
// here and the type check keeps it complete.
const ENGINE_STORE_REFUSALS = [
  "unsupported-fingerprint",
  "foreign-database",
  "state-corrupt",
  "migration-failed",
  "migrated-by-newer-build",
] as const satisfies readonly EngineStoreRefusal[];
type AssertNever<T extends never> = T;
type _AllEngineStoreRefusalsRepresented = AssertNever<
  Exclude<EngineStoreRefusal, (typeof ENGINE_STORE_REFUSALS)[number]>
>;

export const CaptureFileHold = z.object({
  workspaceId: z.string().min(1),
  sourceVersionId: z.string().min(1),
  objectId: z.string().min(1),
  path: z.string().min(1),
  observedSha256: z.string().min(1),
  observedSize: z.number().int(),
  reason: z.literal("ydoc-resolution-not-representable"),
  observedAtMs: z.number().int(),
  attemptCount: z.number().int(),
  retryRequested: z.boolean(),
});
export type CaptureFileHold = z.infer<typeof CaptureFileHold>;
export const CaptureHoldsEvent = z
  .object({ workspaceId: WORKSPACE_ID, heldFiles: z.array(CaptureFileHold) })
  .strict();
export type CaptureHoldsEvent = z.infer<typeof CaptureHoldsEvent>;

const SYNC_STATUS_BASE_FIELDS = {
  syncPause: WorkspaceSyncPauseStatus.optional(),
  state: z.enum([
    "synced",
    "syncing",
    "local-changes",
    "conflict",
    "sync-failed",
    // A synced workspace while nobody is connected to a server.
    "not-connected",
    // Signed in, but not as the account that syncs this workspace.
    "account-unconfirmed",
    // The server stopped accepting this computer's sign-in.
    "sign-in-expired",
    "update-required",
  ]),
  pendingChangeCount: z.number().int().nonnegative(),
  // Changes the server took so far while a backlog uploads. Omitted once
  // nothing is left to send.
  uploadedChangeCount: z.number().int().positive().optional(),
  lastSyncedAtMs: z.number().nullable(),
  // How many files conflict, not just that
  // one does. Fed from the sync-engine snapshot in workspaceActivity —
  // optional so older producers/fixtures keep parsing.
  conflictCount: z.number().int().nonnegative().optional(),
  // Sync stopped because the server does not serve this dohc's relay API
  // version: "app" means update dohc, "server" means the server is older.
  updateRequired: z.enum(["app", "server"]).optional(),
  // True while the server refuses this computer's sign-in, even when a
  // state ahead of it, such as a conflict, is the one shown. Omitted
  // otherwise.
  signInExpired: z.boolean().optional(),
  claimingIdentity: z.boolean().optional(),
  // True when the recorder could not be built at workspace open. Required:
  // an omitted boolean reads as false, and a producer that cannot say which
  // cause it means must not compile.
  historyRecordingUnavailable: z.boolean(),
  /** This workspace syncs with the signed-in server, but sync can't start without History. */
  syncNotRunning: z.literal(true).optional(),
  // A failed feed read or unavailable watcher does not establish that the
  // history recorder stopped. Omitted once observation recovers.
  fileObservationFailure: z.enum(["read-failed", "unavailable"]).optional(),
  // True once the workspace folder is gone from its path while open: deleted,
  // moved to the Trash, or renamed outside dohc. Nothing in the workspace can
  // work until it is back, so the window shows one whole-workspace state.
  workspaceFolderMissing: z.literal(true).optional(),
  // True while the workspace folder is there but dohc can't open it, such
  // as after its permissions changed. Omitted once it opens again.
  workspaceFolderUnreadable: z.literal(true).optional(),
  // True when this workspace is a shared view, fed by the share's pull
  // and never a recorder of its own. A capability, not a failure. Required
  // for the same reason as its neighbour.
  historyShareView: z.boolean(),
  // True when the workspace's drive cannot refuse to replace a file (FAT,
  // exFAT, some network shares), so a save can lose another program's change
  // made at the same moment. Optional, unlike its neighbours: an omitted
  // warning reads as "no warning", which is the safe reading.
  atomicPlacementUnavailable: z.boolean().optional(),
  // True when the workspace is on a network share, whose server, not dohc,
  // decides who can read its History. Omitted otherwise.
  onNetworkShare: z.boolean().optional(),
  // Present when a Windows workspace sits inside a cloud-synced folder such as
  // OneDrive, Google Drive, or Dropbox, which can corrupt `.dohc/engine`.
  // `acknowledged` is true when the person already confirmed this folder at
  // pick or open time, so the shell records it without toasting again.
  cloudSyncFolder: z
    .object({
      service: z.string().min(1).nullable(),
      acknowledged: z.boolean().optional(),
    })
    .optional(),
  recoveryUnavailable: z.boolean().optional(),
  // Why protected files such as `.env` wait on the workspace secret key, as
  // the engine's code, such as `key-missing`. Omitted while the key works.
  secretKeyUnavailable: z.string().min(1).optional(),
  // "locked": protected files from other computers wait for this computer to
  // unlock them with the workspace passphrase. "need-passphrase": this
  // computer's protected files need a passphrase before other computers can
  // open them.
  protectedFiles: z.enum(["locked", "need-passphrase"]).optional(),
  // True once a relay check confirmed a key envelope exists for this workspace's
  // local secret key. Omitted before the check runs or when no key exists.
  protectedFilesConfirmed: z.boolean().optional(),
  outsideWriteCopies: z.array(z.tuple([z.string(), z.string(), z.string()])).optional(),
  outsideWriteCopyReadError: z.string().nullable().optional(),
  // A protected file's change a sync replaced, kept on this computer, as
  // [path, id, keptAtMs]. Paths and ids only, never the kept text.
  protectedCopies: z.array(z.tuple([z.string(), z.string(), z.number().int()])).optional(),
  protectedCopyReadError: z.string().nullable().optional(),
  keptFiles: z.array(z.tuple([z.string(), z.string()])).optional(),
  // Old versions of files the engine keeps on a drive that cannot tell it
  // whether a program still has one open, so it never deletes them: how
  // many, and their logical size in bytes. Omitted until the engine reports.
  retainedCopies: z
    .object({
      count: z.number().int().nonnegative(),
      bytes: z.number().int().nonnegative(),
    })
    .optional(),
  heldFiles: z.array(CaptureFileHold).optional(),
  appsNotSent: z
    .array(
      z.object({
        appRoot: z.string().min(1).nullable(),
        reason: z.string(),
        // The app was never allowed on this computer. Its access shows this, and Notices doesn't.
        unapproved: z.literal(true).optional(),
      }),
    )
    .optional(),
  outsideChanges: z.array(OutsideChange).optional(),
  // Files too large to sync, whose older version stays on other devices.
  outgrownFiles: z.array(z.string().min(1)).optional(),
  // Files History has that are missing from this computer's folder, by why:
  // the disk can't use the name, this computer's rules leave the file out, or
  // it fits now and waits for the next sync. `paths` names the first few.
  setAsideFiles: z
    .array(
      z.object({
        reason: z.enum(["name", "rules", "waiting"]),
        count: z.number().int().positive(),
        paths: z.array(z.string().min(1)),
      }),
    )
    .optional(),
  // Collection updates wait for a pull that has not finished, as the engine
  // answers. "sync" while ordinary sync is on, signed in or not, so a pass
  // that finishes the pull ends it. "reopen" after sync paused but the
  // workspace did not reopen, which is what ends the wait. Local writes are
  // saved either way.
  collectionsWaitingForSync: z.enum(["sync", "reopen"]).optional(),
  // Why the last sync pass failed, present until a pass succeeds. Local work
  // is saved either way. A refused claim waits for Try again; network failures back off.
  syncFailure: z
    .object({
      // A busy server is fixed by a later pass, so it shows as a ring first.
      cause: z.enum([
        "server-unreachable",
        "server-busy",
        "limit-reached",
        "claim-refused",
        "workspace-unavailable",
        "files-blocked",
        "unknown",
      ]),
      detail: z.string(),
      // When this failure began, and how many passes have failed since.
      sinceMs: z.number(),
      attempts: z.number().int().positive(),
    })
    .optional(),
  // Active describes owner live delivery, not a fully synchronized workspace.
  ownerLiveDelivery: z.enum(["preparing", "active", "retrying"]).optional(),
  ownerLiveDeliveryReason: z
    .enum([
      "document-unavailable",
      "workspace-changed",
      "session-host-refused",
      "session-host-diverged",
      "live-document-without-lineage",
      "live-seed-fidelity-refused",
      "live-edit-unadmitted",
      "conflict-parent-withheld",
      "live-history-over-budget",
      "live-start-failing",
      "live-history-held",
      "note-format-old",
      "restart-required",
      "unsent-edits-limit",
      "live-hosting-unavailable",
      "server-unreachable",
    ])
    .optional(),
  // Files that take no edits until the ones waiting for the server reach it.
  ownerLivePausedPaths: z.array(SAFE_RELATIVE_PATH).optional(),
  ownerLiveStopFailures: z
    .array(z.object({ objectId: z.string().min(1), path: SAFE_RELATIVE_PATH, detail: z.string() }))
    .optional(),
  // Notes the server paused for good, each with its copy written next to it.
  ownerLivePauses: z
    .array(
      z.object({
        pauseId: z.string().min(1),
        objectId: z.string().min(1),
        path: SAFE_RELATIVE_PATH,
        cause: z.enum(["refused", "failing", "ended"]),
        names: z.array(z.string()).max(256),
        copyPath: SAFE_RELATIVE_PATH.nullable(),
        leftOut: z.boolean(),
      }),
    )
    .max(64)
    .optional(),
  ownerLiveQuarantines: z
    .array(OwnerLiveQuarantine)
    .max(256 + RESTORE_FENCED_RECOVERY_LIMIT)
    .optional(),
  // Shared notes whose edits wait on this computer for the server.
  ownerPendingShare: z.array(SAFE_RELATIVE_PATH).optional(),
  // New notes the server has no file for until their open editor is left.
  notSentWhileOpen: z.array(SAFE_RELATIVE_PATH).optional(),
  // Those of them a share shows: the editor says the note is pending share.
  pendingShareWhileOpen: z.array(SAFE_RELATIVE_PATH).optional(),
  hasOwnerLiveRefusals: z.boolean().optional(),
  // A shared view can have canonical file state that has not yet
  // reached its local folder. The producer bounds each path sample while the
  // counts report the full repair debt.
  shareProjection: z
    .discriminatedUnion("state", [
      z.object({ state: z.literal("current") }),
      z.object({
        state: z.literal("pending"),
        pendingPathCount: z.number().int().nonnegative(),
        pendingPaths: z.array(PATH_STRING),
        collisionPathCount: z.number().int().nonnegative(),
        collisionPaths: z.array(PATH_STRING),
        // Recorded collisions held for a person's step, from the last refresh
        // or repair: a file from this computer in the way, or two shared names
        // this disk treats as one.
        heldPathCount: z.number().int().nonnegative(),
        heldPaths: z.array(
          z.object({
            path: PATH_STRING,
            reason: z.enum(["local-collision", "spelling-collision"]),
            owner: PATH_STRING.optional(),
          }),
        ),
        pullInFlight: z.boolean(),
      }),
    ])
    .optional(),
  // Increments whenever main retires this workspace's live
  // editor sessions. Every renderer re-reads status after an activity ping,
  // so the generation makes every mounted editor release its retired session.
  // Required because workspaceActivity includes it in every status.
  liveSessionsGeneration: z.number().int().nonnegative(),
  // Files that are safe locally but cannot fit in the relay's
  // encoded payload limit. The notice center keeps this visible until a
  // later successful sync no longer reports the path.
  ownerAdmissionPending: z
    .array(
      z.object({
        workspaceId: z.string(),
        originId: z.string(),
        originSeq: z.number().int().nonnegative(),
        versionId: z.string(),
        objectId: z.string(),
        path: PATH_STRING,
        historyHeld: z
          .object({
            limitBytes: z.number().int().nonnegative(),
          })
          .optional(),
      }),
    )
    .optional(),
  sharingDeclined: z
    .array(
      z.object({
        path: PATH_STRING,
        objectId: z.string().min(1),
        versionId: z.string().min(1),
        lineagePruned: z.boolean(),
        headBlobSha256: z.string().min(1).nullable(),
        constraint: z.string().min(1).max(200),
        limitBytes: z.number().int().nonnegative(),
        observedBytes: z.number().int().nonnegative(),
      }),
    )
    .optional(),
};

export const SyncStatusResult = z.union([
  z.object({
    ...SYNC_STATUS_BASE_FIELDS,
    historyCaptureFailed: z.literal(true),
    // A failed producer must say whether the engine refused the store. Null
    // means history capture failed for another reason.
    engineStoreRefused: z.enum(ENGINE_STORE_REFUSALS).nullable(),
    // The engine's own words for the refusal, when it gave them.
    engineStoreRefusedDetail: z.string().min(1).max(500).optional(),
  }),
  z
    .object({
      ...SYNC_STATUS_BASE_FIELDS,
      historyCaptureFailed: z.literal(false).optional(),
      engineStoreRefused: z.never().optional(),
      engineStoreRefusedDetail: z.never().optional(),
    })
    .superRefine((status, context) => {
      if (Object.hasOwn(status, "engineStoreRefused")) {
        context.addIssue({
          code: "custom",
          path: ["engineStoreRefused"],
          message: "A healthy status must omit the store refusal field.",
        });
      }
    }),
]);
export type SyncStatusResult = z.infer<typeof SyncStatusResult>;

export const CaptureRecoveryStatusResult = z.object({
  captureRecoveries: z.array(
    z.object({
      momentId: z.string(),
      versionId: z.string(),
      objectId: z.string(),
      path: z.string(),
      captureMomentId: z.string(),
      deleted: z.boolean(),
    }),
  ),
  // Text a merged change from elsewhere removed without having seen it,
  // kept until its notice is dismissed. Each carries the text's start and its whole
  // length, in UTF-16 units; the History change holds all of it.
  mergeRemovals: z.array(
    z.object({
      momentId: z.string(),
      versionId: z.string(),
      objectId: z.string(),
      path: z.string(),
      quote: z.string().min(1),
      length: z.number().int().positive(),
      authorKnown: z.boolean(),
    }),
  ),
});
export type CaptureRecoveryStatusResult = z.infer<typeof CaptureRecoveryStatusResult>;
export const ClearCaptureRecoveryPayload = WorkspaceIdPayload.extend({ momentId: z.string() });
export type ClearCaptureRecoveryPayload = z.infer<typeof ClearCaptureRecoveryPayload>;

export const captureRecoveryOperations = {
  retryHeldCapture: {
    capabilityId: "capture.held.retry",
    channel: "desktop:retry-held-capture",
    payload: WorkspaceIdPayload.extend({ path: PATH_STRING }),
    result: z.object({
      deferredWrites: z.array(z.string().min(1)),
      settled: z.boolean(),
      running: z.boolean(),
      degraded: z.boolean(),
      retried: z.boolean(),
      heldFiles: z.array(CaptureFileHold),
    }),
    guard: "trusted-sender",
    scope: "workspace",
    handlerCheck: {
      check: "withRendererWorkspaceOperation",
      reason: "Only the sending window's active workspace can retry a held file.",
    },
  },
  getCaptureRecoveryStatus: {
    capabilityId: "capture.recovery.read",
    channel: "desktop:get-capture-recovery-status",
    reads: true,
    payload: WorkspaceIdPayload,
    result: CaptureRecoveryStatusResult,
    guard: "trusted-sender",
    scope: "workspace",
    handlerCheck: {
      check: "withRendererWorkspaceOperation",
      reason: "The handler reads only the sending window's active workspace.",
    },
  },
  clearCaptureRecovery: {
    capabilityId: "capture.recovery.clear",
    channel: "desktop:clear-capture-recovery",
    payload: ClearCaptureRecoveryPayload,
    guard: "trusted-sender",
    scope: "workspace",
    handlerCheck: {
      check: "withRendererWorkspaceOperation",
      reason: "The handler clears recovery only in the sending window's active workspace.",
    },
  },
  // Keep a copy, from a live note's outside change Notices row.
  keepOutsideChange: {
    capabilityId: "capture.outside.keep",
    channel: "desktop:keep-outside-change",
    payload: WorkspaceIdPayload.extend({ path: PATH_STRING }),
    result: z.object({ kept: z.boolean() }),
    guard: "trusted-sender",
    scope: "workspace",
    handlerCheck: {
      check: "withRendererWorkspaceOperation",
      reason: "Only the sending window's active workspace keeps its outside change.",
    },
  },
  // Restarts History recording that stopped. Rejects while it is still paused.
  retryHistoryCapture: {
    capabilityId: "capture.history.retry",
    channel: "desktop:retry-history-capture",
    payload: WorkspaceIdPayload,
    guard: "trusted-sender",
    scope: "workspace",
    handlerCheck: {
      check: "withRendererWorkspaceOperation + assertWritableWorkspace",
      reason:
        "The restart starts only in the sending window's active, writable workspace, and is awaited outside its workspace operation.",
    },
  },
  // Rescans, so a protected file waiting on the secret key is captured again.
  // Rejects while the key is still unavailable.
  retrySecretKey: {
    capabilityId: "capture.secret.retry",
    channel: "desktop:retry-secret-key",
    payload: WorkspaceIdPayload,
    guard: "trusted-sender",
    scope: "workspace",
    handlerCheck: {
      check: "withRendererWorkspaceOperation + assertWritableWorkspace",
      reason: "The rescan runs only in the sending window's active, writable workspace.",
    },
  },
} satisfies OperationTable;

export const fileObservationOperations = {
  retryFileObservation: {
    capabilityId: "file.observation.retry",
    channel: "desktop:retry-file-observation",
    payload: WorkspaceIdPayload,
    result: SyncStatusResult,
    guard: "trusted-sender",
    scope: "workspace",
    handlerCheck: {
      check: "withRendererWorkspaceOperation",
      reason: "The read starts only for the sending window's active workspace.",
    },
  },
} satisfies OperationTable;

export const RebuildEngineStorePayload = z.object({
  workspaceId: WORKSPACE_ID,
});
export type RebuildEngineStorePayload = z.infer<typeof RebuildEngineStorePayload>;

export const RebuildEngineStoreResult = z.object({
  outcome: z.enum(["moved", "backup-exists"]),
  reopenFailed: z.string().min(1).max(2000).optional(),
});
export type RebuildEngineStoreResult = z.infer<typeof RebuildEngineStoreResult>;

// Engine history: the timeline reads engine moments. Every handler is gated
// in main on the workspace's engine capture.

const MOMENT_TEXT = engineStoredText("moment body");

// An identifier the relay accepted a shared change under: a live document's
// collaborator or Edit link, or a direct write's. A live author snapshot's
// names have the same bound.
const SHARED_AUTHOR_ID = z
  .string()
  .min(1)
  .refine(
    (value) => new TextEncoder().encode(value).byteLength <= LIVE_UPDATE_IDENTIFIER_MAX_BYTES,
    "Shared author identifiers are at most 512 UTF-8 bytes.",
  );

// Display only. This token grants no workspace or author authority.
export const ActorPresentation = z.object({
  group: z.string(),
  hue: z.enum(["rust", "amber", "teal", "blue", "indigo", "plum", "rose"]).nullable(),
  self: z.boolean(),
  // The Settings agent that wrote your agent's message. Its Settings color wins over `hue`.
  agentId: z.string().min(1).max(64).optional(),
  // A connected agent, writing outside a run dohc started: it takes the plug.
  // "unknown" is an agent post that came through a share, which serves no run
  // id, so it could be either kind. It takes the plug and claims no kind.
  connected: z.union([z.literal(true), z.literal("unknown")]).optional(),
});
export type ActorPresentation = z.infer<typeof ActorPresentation>;
export const AgentColorChangedEvent = z
  .object({
    workspaceId: WorkspaceIdPayload.shape.workspaceId,
    group: z.string(),
    hue: ActorPresentation.shape.hue,
  })
  .strict();
export type AgentColorChangedEvent = z.infer<typeof AgentColorChangedEvent>;
export const SetAgentColorPayload = AgentColorChangedEvent;

// A Collection automation's name or its Collection's, as History reads it.
export const AUTOMATION_AUTHOR_TEXT_MAX = 4096;
const AUTOMATION_AUTHOR_TEXT = z.string().min(1).max(AUTOMATION_AUTHOR_TEXT_MAX);

export const EngineMomentAuthor = z.union([
  z.object({ kind: z.literal("unattributed") }).strict(),
  z
    .object({
      kind: z.literal("agent"),
      agentId: z.string().min(1),
      agentName: SHARED_AUTHOR_ID.optional(),
      onBehalfOf: z.string().min(1).optional(),
      agentRunId: z.string().min(1).optional(),
      depth: z.number().int().positive().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("human"),
      humanId: z.string().min(1),
      relayConfirmed: z.literal(true).optional(),
      onBehalfOf: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("human"),
      humanId: SHARED_AUTHOR_ID,
      humanName: SHARED_AUTHOR_ID,
      relayConfirmed: z.literal(true).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("public"),
      principalId: z.string().min(1),
      grantId: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal("named"),
      userId: z.string().min(1),
      grantId: z.string().min(1),
      grantGeneration: z.number().int().positive(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("link"),
      grantId: z.string().min(1),
      grantGeneration: z.number().int().positive(),
      principalId: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal("link"),
      publicPrincipalId: SHARED_AUTHOR_ID,
      label: SHARED_AUTHOR_ID,
    })
    .strict(),
  z
    .object({
      kind: z.literal("automation"),
      automationId: z.string().min(1),
      onBehalfOf: z.string().min(1).optional(),
      depth: z.number().int().nonnegative(),
    })
    .strict(),
]);

const EngineMomentFields = z.object({
  fromOutsideFolder: z.literal(true).optional(),
  id: OPAQUE_ID,
  versionId: OPAQUE_ID,
  path: PATH_STRING,
  recordedAtMs: z.number(),
  operation: z.enum(["write", "rename", "delete"]),
  origin: z.enum([
    "api",
    "local-file",
    "restore",
    "sync",
    "unknown",
    "ydoc",
    "capture-recovery",
    "capture-recovery-cleared",
    "merge-removal",
    "merge-removal-cleared",
  ]),
  authors: z.array(EngineMomentAuthor).min(1).optional(),
  // How each author looks, in the order of `authors`: the same token chats use.
  authorPresentations: z.array(ActorPresentation).min(1).optional(),
  // Present only when a dohc-tracked agent run authored the moment; main
  // resolves the configured agent name for local runs. A live author
  // snapshot's agent reads as the name it declared.
  agentAuthorName: z.string().min(1).max(LIVE_UPDATE_IDENTIFIER_MAX_BYTES).optional(),
  // Present when this computer's person authored the moment: main names them
  // as the account settled here now, or this installation when signed out.
  personAuthorName: z.string().min(1).max(500).optional(),
  // Present when a live edit's relay-admitted author snapshot names its one
  // author: the account holder's name, or the link holder's label.
  liveAuthorName: z.string().min(1).max(4096).optional(),
  publicAuthor: z
    .object({
      kind: z.literal("public"),
      principalId: z.string().min(1).max(500),
      grantId: z.string().min(1).max(500),
    })
    .strict()
    .optional(),
  // Present when a Collection automation authored the moment: its name as
  // this computer's automations.yaml has it, and the Collection it belongs to.
  // `collection` is left out once this computer no longer has the automation's Collection.
  // `person` is who it ran for, such as whoever pressed its Button, unless that is the owner.
  automationAuthor: z
    .object({
      name: AUTOMATION_AUTHOR_TEXT,
      collection: AUTOMATION_AUTHOR_TEXT.optional(),
      person: AUTOMATION_AUTHOR_TEXT.optional(),
    })
    .strict()
    .optional(),
  // Present when a person the owner shared with wrote the moment directly
  // (ADR 0013): main names them from the owner's share roster. The user id
  // picks them for Stop and restore.
  namedAuthor: z
    .object({
      userId: SHARED_AUTHOR_ID,
      label: z.string().min(1).max(400),
    })
    .strict()
    .optional(),
  // Present when an Edit share link wrote the moment directly (ADR 0013).
  // The grant names the link, and the principal the browser session that
  // used it; neither names a person.
  linkAuthor: z
    .object({
      kind: z.literal("link"),
      grantId: SHARED_AUTHOR_ID,
      grantGeneration: z.number().int().positive(),
      principalId: SHARED_AUTHOR_ID,
    })
    .strict()
    .optional(),
  // Present when more than one author wrote the moment: how each reads, in
  // the order of `authors`. The singleton author fields stay absent then.
  // The longest reads as an automation's name in its Collection for a person.
  authorLabels: z
    .array(
      z
        .string()
        .min(1)
        .max(3 * AUTOMATION_AUTHOR_TEXT_MAX + " in ".length + " for ".length),
    )
    .min(2)
    .optional(),
  summary: z.string().max(500).optional(),
  correlationId: z.string().max(200).optional(),
  // Workspace-global recording order: the pagination cursor and a monotonic
  // refresh key. Real moments always have a nonnegative order.
  momentOrder: z.number().int().nonnegative(),
  // Secret-backed file moment: metadata-only by construction — the
  // row renders with a lock and its diff page shows "Contents are protected".
  protected: z.boolean().optional(),
  contentKind: z.enum(["text", "binary"]).optional(),
  byteLength: z.number().int().nonnegative().optional(),
});
const authorsPresented = (moment: {
  authors?: readonly unknown[];
  authorPresentations?: readonly unknown[];
}) => moment.authors?.length === moment.authorPresentations?.length;
const AUTHORS_PRESENTED = {
  path: ["authorPresentations"],
  message: "Every author needs one presentation.",
};
export const EngineMomentRecord = EngineMomentFields.refine(authorsPresented, AUTHORS_PRESENTED);
export type EngineMomentRecord = z.infer<typeof EngineMomentRecord>;

export const HistoryMomentPosition = z
  .object({ recordedAtMs: z.number().int(), momentOrder: z.number().int().nonnegative() })
  .strict();
export const HistoryCursor = z
  .object({
    format: z.literal(1),
    engineUuid: z.string().min(1),
    workspaceId: WORKSPACE_ID,
    versionId: OPAQUE_ID,
    operationId: OPAQUE_ID.nullable(),
    objectId: OPAQUE_ID.nullable(),
    pathPrefix: SAFE_RELATIVE_PATH.nullable(),
    textFence: z.number().int().min(-1),
    protectedFence: z.number().int().min(-1),
    markerFence: z.number().int().min(-1),
    text: HistoryMomentPosition.nullable(),
    protected: HistoryMomentPosition.nullable(),
    marker: z.object({ createdAtMs: z.number().int(), versionId: OPAQUE_ID }).strict().nullable(),
  })
  .strict();
export type HistoryCursor = z.infer<typeof HistoryCursor>;
export const HistoryVersionMarker = z
  .object({
    id: OPAQUE_ID,
    workspaceId: WORKSPACE_ID,
    kind: z.enum(["main", "named"]),
    name: z.string(),
    createdAtMs: z.number().int(),
    archivedAtMs: z.number().int().optional(),
    forkPoint: z
      .object({ versionId: OPAQUE_ID, momentId: OPAQUE_ID.optional() })
      .strict()
      .optional(),
  })
  .strict();
export const ListEngineMomentsPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    objectId: OPAQUE_ID.optional(),
    pathPrefix: SAFE_RELATIVE_PATH.optional(),
    limit: z.number().int().min(1).max(50).optional(),
    cursor: HistoryCursor.optional(),
  })
  .strict()
  .refine(
    (payload) => payload.objectId === undefined || payload.pathPrefix === undefined,
    "Pass either objectId or pathPrefix, not both.",
  );
export type ListEngineMomentsPayload = z.infer<typeof ListEngineMomentsPayload>;
export const ListEngineMomentsResult = z
  .object({
    moments: z.array(EngineMomentRecord),
    startCursor: HistoryCursor,
    nextCursor: HistoryCursor.nullable(),
    versionMarkers: z.array(HistoryVersionMarker),
    latestMomentOrder: z.number().int().min(-1),
    activeVersionId: OPAQUE_ID,
  })
  .strict();
export type ListEngineMomentsResult = z.infer<typeof ListEngineMomentsResult>;

// `history.page` can answer that its capture flush is still settling. Main
// classifies that typed daemon refusal before Electron serializes it into a
// generic rejected invoke, then sends this small progress result instead.
const ListEngineMomentsUpdatingResult = z.object({
  status: z.literal("updating"),
});
type ListEngineMomentsUpdatingResult = z.infer<typeof ListEngineMomentsUpdatingResult>;
// The workspace's rules for which files History tracks and who sees them,
// and the folder that holds them.
export const WorkspacePolicyPath = z.enum(WORKSPACE_POLICY_PATHS);
export type WorkspacePolicyPath = z.infer<typeof WorkspacePolicyPath>;
// The two rules files, which a person can open to fix. Main maps each to its
// file in the workspace's own .dohc folder; no other path opens.
export const WorkspacePolicyFile = WorkspacePolicyPath.exclude([".dohc"]);
export type WorkspacePolicyFile = z.infer<typeof WorkspacePolicyFile>;

// History hides everything while those rules cannot be read. `unreadable`
// names what to fix; `policyErrors` say why, for Copy details only.
export const HistoryPolicyUnreadableResult = z.object({
  status: z.literal("policy-unreadable"),
  unreadable: z.array(WorkspacePolicyPath).min(1),
  policyErrors: z.array(z.string()).min(1),
});
export type HistoryPolicyUnreadableResult = z.infer<typeof HistoryPolicyUnreadableResult>;

export const ListEngineMomentsResponse = z.union([
  ListEngineMomentsResult,
  ListEngineMomentsUpdatingResult,
  HistoryPolicyUnreadableResult,
]);
export type ListEngineMomentsResponse = z.infer<typeof ListEngineMomentsResponse>;

export type HistoryObject = Extract<WorkspaceRefTarget, { kind: "file" | "dataset" }>;
export const HistoryObject: z.ZodType<HistoryObject> = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("file"), objectId: OPAQUE_ID }).strict(),
  z.object({ kind: z.literal("dataset"), datasetId: z.string().uuid() }).strict(),
]);
export const HISTORY_MAX_SOURCES = 128;
export const HISTORY_CURSOR_BYTES = 64 * 1024;
export const TimelineCollectionCursor = z
  .object({
    datasetId: z.string().uuid(),
    remote: z.boolean(),
    fenceRevision: z.number().int().nonnegative(),
    beforeRevision: z.number().int().positive().safe(),
    lineage: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
    head: z
      .object({
        revision: z.number().int().positive().safe(),
        sortAtMs: z.number().int().safe().nullable(),
      })
      .strict()
      .nullable(),
    timeHint: z.number().int().nullable(),
    done: z.boolean(),
    excluded: z.enum(["deadline", "unavailable"]).nullable(),
  })
  .strict();
export const TimelineCursor = z
  .object({
    format: z.literal(1),
    workspaceId: WORKSPACE_ID,
    versionId: OPAQUE_ID,
    object: HistoryObject.nullable(),
    engine: HistoryCursor.nullable(),
    engineDone: z.boolean(),
    collections: z.array(TimelineCollectionCursor).max(HISTORY_MAX_SOURCES),
    omittedSources: z.number().int().nonnegative().safe(),
  })
  .strict()
  .refine(
    (cursor) =>
      new Set(cursor.collections.map((source) => source.datasetId)).size ===
      cursor.collections.length,
    "Collection IDs must be unique.",
  )
  .refine(
    (cursor) =>
      !cursor.engine ||
      (cursor.engine.workspaceId === cursor.workspaceId &&
        cursor.engine.versionId === cursor.versionId),
    "History cursor engine scope differs.",
  )
  .refine(
    (cursor) =>
      (cursor.versionId === "main" &&
        cursor.object?.kind !== "file" &&
        !cursor.engine?.pathPrefix) ||
      (cursor.collections.length === 0 && cursor.omittedSources === 0),
    "Collections belong only to main workspace History.",
  )
  .refine(
    (cursor) => !(cursor.object && cursor.engine?.pathPrefix),
    "History cursor cannot combine object and pathPrefix.",
  )
  .refine((cursor) => {
    const object = cursor.object;
    return (
      object?.kind !== "dataset" ||
      cursor.collections.every((source) => source.datasetId === object.datasetId)
    );
  }, "Collection cursor object differs.")
  .refine(
    (cursor) => new TextEncoder().encode(JSON.stringify(cursor)).byteLength <= HISTORY_CURSOR_BYTES,
    "History cursor exceeds 64 KiB.",
  );
export type TimelineCursor = z.infer<typeof TimelineCursor>;
export const TimelineEntry = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("file"), moment: EngineMomentRecord }).strict(),
  z.object({ kind: z.literal("version"), version: HistoryVersionMarker }).strict(),
  z
    .object({
      kind: z.literal("collection"),
      datasetId: z.string().uuid(),
      name: z.string(),
      sortAtMs: z.number().int().nullable(),
      change: DatasetHistoryPage.shape.entries.element.omit({ undo: true }),
    })
    .strict(),
]);
export type TimelineEntry = z.infer<typeof TimelineEntry>;
export const ListHistoryPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    versionId: OPAQUE_ID.optional(),
    object: HistoryObject.optional(),
    pathPrefix: SAFE_RELATIVE_PATH.optional(),
    limit: z.number().int().min(1).max(50).optional(),
    cursor: TimelineCursor.optional(),
  })
  .strict()
  .refine(
    (payload) => payload.object === undefined || payload.pathPrefix === undefined,
    "Pass either object or pathPrefix, not both.",
  );
export type ListHistoryPayload = z.infer<typeof ListHistoryPayload>;
export const ListHistoryPage = z
  .object({
    status: z.literal("ready"),
    workspaceId: WORKSPACE_ID,
    versionId: OPAQUE_ID,
    entries: z.array(TimelineEntry).max(50),
    nextCursor: TimelineCursor.nullable(),
    unavailableSources: z.array(
      z
        .object({ datasetId: z.string().uuid(), reason: z.enum(["deadline", "unavailable"]) })
        .strict(),
    ),
    omittedSources: z.number().int().nonnegative().safe(),
    completeness: z.enum(["complete", "partial"]),
  })
  .strict();
export const ListHistoryResult = z.union([
  ListHistoryPage,
  ListEngineMomentsUpdatingResult,
  HistoryPolicyUnreadableResult,
]);
export type ListHistoryResult = z.infer<typeof ListHistoryResult>;

export const historyOperations = {
  listHistory: {
    capabilityId: "history.list",
    channel: "desktop:list-history",
    reads: true,
    guard: "active-workspace",
    scope: "workspace",
    inactiveMessage: "History stopped loading because this window changed workspaces.",
    payload: ListHistoryPayload,
    result: ListHistoryResult,
  },
} as const satisfies OperationTable;

export const ReadEngineMomentPayload = z.object({
  workspaceId: WORKSPACE_ID,
  momentId: OPAQUE_ID,
});
export type ReadEngineMomentPayload = z.infer<typeof ReadEngineMomentPayload>;

// One payload side of a moment whose content is binary: presented as bytes
// (byteLength, plus the content hash when the store recorded one) — a binary
// side never serves text.
const ENGINE_MOMENT_BINARY_SIDE = z.object({
  byteLength: z.number().int().nonnegative(),
  sha256: z.string().min(1).max(128).optional(),
});

export const EngineMomentDetailRecord = EngineMomentFields.omit({
  momentOrder: true,
})
  .extend({
    // null before-text = the moment created the file OR the before side is
    // binary (then beforeBinary is set); delete moments carry the removed
    // content as beforeText and null afterText. Protected moments are
    // metadata-only: both sides are always null and the page renders
    // "Contents are protected" / "Binary contents" instead of a diff.
    beforeText: MOMENT_TEXT.nullable(),
    afterText: MOMENT_TEXT.nullable(),
    // Per-side content kinds: a text/binary transition moment has one
    // text side and one binary side; each side presents by its own kind.
    beforeBinary: ENGINE_MOMENT_BINARY_SIDE.optional(),
    afterBinary: ENGINE_MOMENT_BINARY_SIDE.optional(),
    syncRecordOnly: z.literal(true).optional(),
  })
  .refine(authorsPresented, AUTHORS_PRESENTED);
export type EngineMomentDetailRecord = z.infer<typeof EngineMomentDetailRecord>;

// `untracked`: the change is in History, but the current rules no longer
// track a file it touched, so its contents stay hidden.
export const ReadEngineMomentResult = z.union([
  HistoryPolicyUnreadableResult.extend({ moment: z.null() }),
  z.object({ status: z.literal("untracked"), moment: z.null() }),
  z.object({ moment: EngineMomentDetailRecord.nullable() }),
]);
export type ReadEngineMomentResult = z.infer<typeof ReadEngineMomentResult>;

export const RestoreEngineMomentFilePayload = ReadEngineMomentPayload;
export type RestoreEngineMomentFilePayload = z.infer<typeof RestoreEngineMomentFilePayload>;

export const RestoreEngineMomentFileResult = z.object({
  restored: z.enum(["text", "deleted"]),
  // The forward moment the restore recorded; undoing = restoring to before
  // this moment through the same channel.
  restoredMomentId: OPAQUE_ID,
  path: PATH_STRING,
});
export type RestoreEngineMomentFileResult = z.infer<typeof RestoreEngineMomentFileResult>;

// Linked Chats: per-file Chats stored in
// the engine, linked to the file's stable engine object id so the link
// survives renames. The renderer never supplies identity — main derives the
// author for every sent message.
// Chat writes validate normalized UTF-8 bytes in the main process.
const CHAT_BODY = z.string().min(1);
const CHAT_HEADING_TEXT = z.string().trim().min(1).max(300);
const CHAT_HEADING_ANCHOR = z.string().trim().min(1).max(400);

export const ChatThreadRecord = z.object({
  id: OPAQUE_ID,
  title: z.string().min(1).max(200),
  createdAtMs: z.number(),
  updatedAtMs: z.number(),
  quote: z.string().min(1).optional(),
});
export type ChatThreadRecord = z.infer<typeof ChatThreadRecord>;

export const ChatAttachmentRecord = z
  .object({
    attachmentId: OPAQUE_ID,
    threadId: OPAQUE_ID,
    messageId: OPAQUE_ID,
    targetKind: z.literal("file"),
    objectId: OPAQUE_ID.optional(),
    pathHint: PATH_STRING.optional(),
    headingText: CHAT_HEADING_TEXT.optional(),
    headingAnchor: CHAT_HEADING_ANCHOR.optional(),
    headingOccurrence: z.number().int().nonnegative().optional(),
    createdAtMs: z.number(),
  })
  .superRefine((attachment, ctx) => {
    if (attachment.headingOccurrence !== undefined && !attachment.headingAnchor) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["headingOccurrence"],
        message: "heading occurrence requires a heading anchor",
      });
    }
  });
export type ChatAttachmentRecord = z.infer<typeof ChatAttachmentRecord>;

// Renderer references paths/headings; main resolves them to stable engine
// object ids and validates the heading against the current canonical file.
// Identity and authorization never cross this renderer boundary.
export const ChatFileReferenceInput = z
  .object({
    path: PATH_STRING,
    headingAnchor: CHAT_HEADING_ANCHOR.optional(),
    headingOccurrence: z.number().int().nonnegative().optional(),
  })
  .superRefine((reference, ctx) => {
    if (reference.headingOccurrence !== undefined && !reference.headingAnchor) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["headingOccurrence"],
        message: "heading occurrence requires a heading anchor",
      });
    }
  });
export type ChatFileReferenceInput = z.infer<typeof ChatFileReferenceInput>;

// Messages and their authors as the renderer shows them. Only the automation
// executor in main writes an automation's message, and only the relay writes a
// link holder's; the renderer never sends either.
const CHAT_MESSAGE_AUTHOR_KIND = z.enum(["human", "agent", "automation", "link"]);
// Which automation wrote a message, when it ran on this computer, and
// where its Collection is now: null once this computer no longer has it.
const CHAT_MESSAGE_AUTOMATION = z.object({
  automationId: z.string().min(1).max(1024),
  collectionPath: SAFE_RELATIVE_PATH.nullable(),
});

// What an agent's client reported about itself: product, version, and the
// model the agent stated. dohc shows it as reported and never fills it in.
const REPORTED_AGENT_PART = z.string().min(1).max(64);
export const ChatReportedAgentRecord = z.object({
  product: REPORTED_AGENT_PART.optional(),
  version: REPORTED_AGENT_PART.optional(),
  model: REPORTED_AGENT_PART.optional(),
});
export type ChatReportedAgentRecord = z.infer<typeof ChatReportedAgentRecord>;

// What an agent reported about work it does outside dohc: where the work
// stands, and a web link to it. dohc shows both only as reported.
const ChatWorkReportRecord = z.object({
  status: z.enum(CHAT_WORK_STATUSES),
  url: z.string().refine(isWorkUrl).optional(),
});
// A thread's Work card: its newest work report, and the agent that wrote it.
export const ChatThreadWorkRecord = ChatWorkReportRecord.extend({
  messageId: OPAQUE_ID,
  authorDisplayName: z.string().min(1).max(200),
  authorOwnerDisplayName: z.string().min(1).max(200).optional(),
  reportedAtMs: z.number(),
});
export type ChatThreadWorkRecord = z.infer<typeof ChatThreadWorkRecord>;

// A personal agent's id, as the relay names it.
export const PERSONAL_AGENT_ID = /^p-[a-z2-7]{26}$/u;

export const ChatMessageRecord = z
  .object({
    id: OPAQUE_ID,
    threadId: OPAQUE_ID,
    presentation: ActorPresentation,
    authorKind: CHAT_MESSAGE_AUTHOR_KIND,
    // A link author that is an agent, signed in with the link.
    linkAgent: z.literal(true).optional(),
    authorDisplayName: z.string().min(1).max(200),
    authorOwnerDisplayName: z.string().min(1).max(200).optional(),
    authorUserId: z.string().min(1).max(256).optional(),
    authorReported: ChatReportedAgentRecord.optional(),
    work: ChatWorkReportRecord.optional(),
    // The agent in Settings that wrote it, which only main records, or the
    // personal agent the relay names on its post.
    authorAgentId: z.union([AgentId, z.string().regex(PERSONAL_AGENT_ID)]).optional(),
    parentMessageId: OPAQUE_ID.optional(),
    origin: z.enum(["cli", "app"]).optional(),
    // Empty once the relay deleted the message.
    body: z.string(),
    createdAtMs: z.number(),
    automation: CHAT_MESSAGE_AUTOMATION.optional(),
    // Optional on the wire so pre-phase-4 fixture objects and stored messages
    // remain compatible. Main includes the engine's authoritative array.
    attachments: z.array(ChatAttachmentRecord).optional(),
    // When the relay deleted the message. Its line shows only who wrote it and when.
    deletedAtMs: z.number().int().optional(),
    // Where this person's own post in a received canvas's Room stands on this
    // device, until it's sent. See workspaces/linkedRoomPosts.ts.
    delivery: z.enum(["waiting", "unanswered", "not-sent", "withheld", "refused"]).optional(),
  })
  .refine((message) => message.body !== "" || message.deletedAtMs !== undefined, {
    message: "Only a deleted message has an empty body.",
  });
export type ChatMessageRecord = z.infer<typeof ChatMessageRecord>;

export const ChatFileMentionRecord = ChatFileMentionEntry;
export type ChatFileMentionRecord = z.infer<typeof ChatFileMentionRecord>;

const CHAT_BOOKMARK_RECORD_BASE = z.object({
  bookmarkId: OPAQUE_ID,
  mode: z.enum(["live", "snapshot"]),
  destinationPath: PATH_STRING,
  state: z.enum(["active", "archived"]),
  projectionState: z.enum(["pending", "ready", "failed", "stale"]),
  generation: z.number().int().nonnegative(),
  createdAtMs: z.number(),
  updatedAtMs: z.number(),
});

export const ChatBookmarkRecord = z
  .discriminatedUnion("targetKind", [
    CHAT_BOOKMARK_RECORD_BASE.extend({
      targetKind: z.literal("thread"),
      targetId: OPAQUE_ID,
      threadId: OPAQUE_ID,
      messageId: z.undefined().optional(),
    }),
    CHAT_BOOKMARK_RECORD_BASE.extend({
      targetKind: z.literal("message"),
      targetId: OPAQUE_ID,
      threadId: OPAQUE_ID,
      messageId: OPAQUE_ID,
    }),
  ])
  .superRefine((bookmark, ctx) => {
    const canonicalTargetId =
      bookmark.targetKind === "thread" ? bookmark.threadId : bookmark.messageId;
    if (bookmark.targetId !== canonicalTargetId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["targetId"],
        message: `bookmark targetId must match its ${bookmark.targetKind} id`,
      });
    }
  });
export type ChatBookmarkRecord = z.infer<typeof ChatBookmarkRecord>;

export const ListChatBookmarksPayload = z.object({ workspaceId: WORKSPACE_ID });
export type ListChatBookmarksPayload = z.infer<typeof ListChatBookmarksPayload>;
export const ListChatBookmarksResult = z.object({
  bookmarks: z.array(ChatBookmarkRecord).max(5000),
});
export type ListChatBookmarksResult = z.infer<typeof ListChatBookmarksResult>;

export const SaveChatBookmarkPayload = z.object({
  workspaceId: WORKSPACE_ID,
  target: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("thread"), threadId: OPAQUE_ID }),
    z.object({
      kind: z.literal("message"),
      threadId: OPAQUE_ID,
      messageId: OPAQUE_ID,
    }),
  ]),
  mode: z.enum(["live", "snapshot"]).default("live"),
});
export type SaveChatBookmarkPayload = z.infer<typeof SaveChatBookmarkPayload>;
export const SaveChatBookmarkResult = z.object({ bookmark: ChatBookmarkRecord });
export type SaveChatBookmarkResult = z.infer<typeof SaveChatBookmarkResult>;

export const ArchiveChatBookmarkPayload = z.object({
  workspaceId: WORKSPACE_ID,
  bookmarkId: OPAQUE_ID,
});
export type ArchiveChatBookmarkPayload = z.infer<typeof ArchiveChatBookmarkPayload>;
export const ArchiveChatBookmarkResult = z.object({ bookmark: ChatBookmarkRecord });
export type ArchiveChatBookmarkResult = z.infer<typeof ArchiveChatBookmarkResult>;

export const ListFileChatsPayload = z.object({
  workspaceId: WORKSPACE_ID,
  path: PATH_STRING,
});
export type ListFileChatsPayload = z.infer<typeof ListFileChatsPayload>;

export const ListFileChatsResult = z.object({
  // null when the engine does not own the file (yet) — the rail explains
  // rather than failing.
  fileObjectId: OPAQUE_ID.nullable(),
  threads: z.array(ChatThreadRecord),
});
export type ListFileChatsResult = z.infer<typeof ListFileChatsResult>;

// Main classifies the daemon's typed refusal before Electron turns a rejected
// invoke into a message-only Error. The renderer receives this closed result,
// so retry behavior never depends on user-facing daemon copy.
export const ListFileChatsResponse = z.union([
  ListFileChatsResult,
  z
    .object({
      status: z.literal("refused"),
      code: z.literal("workspace-updating"),
    })
    .strict(),
]);
export type ListFileChatsResponse = z.infer<typeof ListFileChatsResponse>;

// A comment starts its file's chat untitled: the chat shows its first
// message's first line, so a delete of that message takes the words with it.
export const CreateFileChatPayload = z.object({
  workspaceId: WORKSPACE_ID,
  path: PATH_STRING,
});
export type CreateFileChatPayload = z.infer<typeof CreateFileChatPayload>;

export const CreateFileChatResult = z.object({
  thread: ChatThreadRecord,
});
export type CreateFileChatResult = z.infer<typeof CreateFileChatResult>;

export const ListChatMessagesPayload = z.object({
  workspaceId: WORKSPACE_ID,
  threadId: OPAQUE_ID,
});
export type ListChatMessagesPayload = z.infer<typeof ListChatMessagesPayload>;

export const ListChatMessagesResult = z.object({
  messages: z.array(ChatMessageRecord),
});
export type ListChatMessagesResult = z.infer<typeof ListChatMessagesResult>;

export const GetChatThreadRevisionPayload = z.object({
  workspaceId: WORKSPACE_ID,
  threadId: OPAQUE_ID,
});
export type GetChatThreadRevisionPayload = z.infer<typeof GetChatThreadRevisionPayload>;

export const GetChatThreadRevisionResult = z.object({
  revision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
});
export type GetChatThreadRevisionResult = z.infer<typeof GetChatThreadRevisionResult>;

export const CHAT_RESOLVES_MAX = 50;

export const ChatResolveTarget = z.object({
  messageId: OPAQUE_ID,
  chosenOption: z.string().min(1).max(200).optional(),
});
export type ChatResolveTarget = z.infer<typeof ChatResolveTarget>;

export const ChatResolveFailure = z.object({
  messageId: OPAQUE_ID,
  failure: z.string(),
});
export type ChatResolveFailure = z.infer<typeof ChatResolveFailure>;

export const SendChatMessagePayload = z.object({
  workspaceId: WORKSPACE_ID,
  threadId: OPAQUE_ID,
  messageId: newChatId("message").optional(),
  sessionKey: SESSION_STAMP.optional(),
  parentMessageId: OPAQUE_ID.optional(),
  body: CHAT_BODY,
  needsDecision: z.boolean().optional(),
  // A poll's choices. Implies needsDecision. The engine normalizes them.
  options: z.array(z.string().max(200)).max(12).optional(),
  fileReferences: z.array(ChatFileReferenceInput).max(CHAT_FILE_REFERENCES_MAX).optional(),
  // The questions or polls this message answers, and each chosen option if picked.
  resolves: z
    .array(ChatResolveTarget)
    .min(1)
    .superRefine((targets, ctx) => {
      if (targets.length > CHAT_RESOLVES_MAX) {
        ctx.addIssue({
          code: "custom",
          message: `A message can answer at most ${CHAT_RESOLVES_MAX} questions (got ${targets.length}).`,
        });
      }
    })
    .optional(),
  // The model this computer's person picked for the run this message starts.
  // Main keeps it on this computer; the chat never holds it.
  targetAgentId: AgentId.optional(),
  agentModel: AgentModel.optional(),
});
export type SendChatMessagePayload = z.infer<typeof SendChatMessagePayload>;

export const ChatDecisionRecord = z.object({
  threadId: OPAQUE_ID,
  messageId: OPAQUE_ID,
  state: z.enum(["open", "resolved"]),
  resolvedByMessageId: OPAQUE_ID.optional(),
  atMs: z.number(),
  // A poll's choices, in order. Absent for a bare question.
  options: z.array(z.string().min(1).max(200)).max(12).optional(),
  // One explanation per choice, in the same order. Absent when the poll has none.
  optionDetails: z.array(z.string().min(1).max(300).nullable()).max(12).optional(),
  chosenOption: z.string().min(1).max(200).optional(),
});
export type ChatDecisionRecord = z.infer<typeof ChatDecisionRecord>;

// A message that saved, when a step after the save failed or the window's
// workspace changed. It names only the message this window wrote, so the
// window does not send it again and reloads the thread itself. It carries
// nothing main read after the save.
export const SavedChatMessage = z.object({
  message: z.object({ id: OPAQUE_ID, threadId: OPAQUE_ID }),
  failure: z.string(),
});
export type SavedChatMessage = z.infer<typeof SavedChatMessage>;

export const SendChatMessageResult = z.union([
  z.object({
    message: ChatMessageRecord,
    // The question or poll the message asked, read back after the write.
    // Absent when it asked none, or when that read failed.
    decision: ChatDecisionRecord.optional(),
    // The questions or polls the message answered. One another message resolved
    // first comes back as that message left it.
    resolved: z.array(ChatDecisionRecord).optional(),
    // Questions that stayed open after the reply landed, with why each failed.
    resolveFailures: z.array(ChatResolveFailure).optional(),
    // What the person should know of the saved message, such as an agent it didn't ask.
    notice: z.string().optional(),
  }),
  // As above, answers whose questions stayed open also name why.
  SavedChatMessage.extend({ resolveFailures: z.array(ChatResolveFailure).optional() }),
]);
export type SendChatMessageResult = z.infer<typeof SendChatMessageResult>;

// Marks a question or poll answered with a reply that already saved, after
// the answer failed. It posts nothing. The reply must be one this person
// wrote from a window on this device, in the question's thread.
export const ResolveChatDecisionPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    threadId: OPAQUE_ID,
    // The question or poll.
    messageId: OPAQUE_ID,
    resolvedByMessageId: OPAQUE_ID,
    chosenOption: z.string().min(1).max(200).optional(),
  })
  .strict();
export type ResolveChatDecisionPayload = z.infer<typeof ResolveChatDecisionPayload>;

export const ResolveChatDecisionResult = z
  .object({
    resolved: ChatDecisionRecord,
  })
  .strict();
export type ResolveChatDecisionResult = z.infer<typeof ResolveChatDecisionResult>;

export const ListChatThreadDecisionsPayload = z.object({
  workspaceId: WORKSPACE_ID,
  threadId: OPAQUE_ID,
});
export type ListChatThreadDecisionsPayload = z.infer<typeof ListChatThreadDecisionsPayload>;

export const ListChatThreadDecisionsResult = z.object({
  decisions: z.array(ChatDecisionRecord),
});
export type ListChatThreadDecisionsResult = z.infer<typeof ListChatThreadDecisionsResult>;

// The open questions this person's own agents asked in their own home, newest
// first. It works with no account and no network, and refuses a workspace
// received from someone else. It holds none of a question's words, so read each
// thread before showing one. Read it again on every WorkspaceActivityEvent for
// the workspace, and on one that names no workspace. An event that only names
// `paths` counts too: a moved file can hide or show its threads, and the engine
// can take the move in after the event that first reports it.
export const ListOpenQuestionsPayload = z.object({ workspaceId: WORKSPACE_ID });
export type ListOpenQuestionsPayload = z.infer<typeof ListOpenQuestionsPayload>;

export const ListOpenQuestionsResult = HomeOpenQuestions;
export type ListOpenQuestionsResult = z.infer<typeof ListOpenQuestionsResult>;

export const ListChatThreadAttachmentsPayload = z.object({
  workspaceId: WORKSPACE_ID,
  threadId: OPAQUE_ID,
});
export type ListChatThreadAttachmentsPayload = z.infer<typeof ListChatThreadAttachmentsPayload>;

export const ListChatThreadAttachmentsResult = z.object({
  attachments: z.array(ChatAttachmentRecord),
});
export type ListChatThreadAttachmentsResult = z.infer<typeof ListChatThreadAttachmentsResult>;

export const ChatRunRecord = z.object({
  runId: OPAQUE_ID,
  threadId: OPAQUE_ID,
  triggerMessageId: OPAQUE_ID,
  command: z.string().min(1),
  startedAtMs: z.number(),
  endedAtMs: z.number().optional(),
  exitCode: z.number().int().optional(),
  logPath: PATH_STRING.optional(),
  // dohc removed the finished run's log after the time the settings file keeps it.
  logRemoved: z.literal(true).optional(),
});
export type ChatRunRecord = z.infer<typeof ChatRunRecord>;

export const ChatRunRecordsForThreadPayload = z.object({
  workspaceId: WORKSPACE_ID,
  threadId: OPAQUE_ID,
});
export type ChatRunRecordsForThreadPayload = z.infer<typeof ChatRunRecordsForThreadPayload>;

export const ChatRunRecordsForThreadResult = z.object({
  runs: z
    .record(z.string(), ChatRunRecord)
    .describe(
      "Run records linked to messages from the thread's 200 most recent runs, newest first.",
    ),
});
export type ChatRunRecordsForThreadResult = z.infer<typeof ChatRunRecordsForThreadResult>;

// Reactions. A reaction is durable, commutative chat data — an
// emoji reaction by an author on a message. The renderer never supplies
// identity: main derives the reactor from the local user, exactly like a sent
// message. Emojis are short graphemes, never message bodies.
//
// This schema is the TRUST BOUNDARY for chat.reaction.set payloads — including
// future replicated writes from other peers per the PR's forward-compat design.
// A length bound alone accepts URLs, profanity, and arbitrary ASCII text as an
// "emoji"; a hostile/buggy peer could inject those to render as reaction pills.
// So we validate the actual codepoints: a single emoji grapheme cluster — one
// pictographic (with optional variation selector / skin-tone modifier /
// keycap), a regional-indicator pair (flag), and ZWJ sequences thereof.
//
// Unicode property escapes (\p{…}) with the `u` flag are ES2018 and supported by
// every Node/Electron runtime this repo targets (tsconfig `target`/`lib` are
// ES2022), so `\p{Extended_Pictographic}` is safe here.
const CHAT_EMOJI = z
  .string()
  .min(1)
  .max(32)
  .regex(EMOJI_GRAPHEME_PATTERN, "must be a single emoji grapheme");

// One active reaction as the renderer paints it. The UI groups these by
// (messageId, emoji) into pills; `authorId` lets it mark the viewer's own.
export const ChatReactionRecord = z.object({
  reactionId: OPAQUE_ID,
  messageId: OPAQUE_ID,
  threadId: OPAQUE_ID,
  emoji: CHAT_EMOJI,
  authorId: OPAQUE_ID,
  authorKind: z.enum(["human", "agent"]),
  authorDisplayName: z.string().min(1).max(200),
});
export type ChatReactionRecord = z.infer<typeof ChatReactionRecord>;

// Chats channels: workspace-wide Chats organized in
// channels, plus per-thread monotonic read cursors. Same gate as the file
// rail: every handler needs the workspace's engine capture.
const CHAT_CHANNEL_NAME_MAX = 80;

// Which files a message in a chat may link: any, none, or only files inside
// every one of the Group's shares. Each entry is one share's folders, and a
// share that serves no file has none. The send refuses what this refuses, and
// the composer offers only what it covers.
export const ChatFileLinkScope = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("any") }),
  z.object({ kind: z.literal("none") }),
  z.object({
    kind: z.literal("shared"),
    shares: z.array(z.array(PATH_STRING).max(100)).min(1).max(1000),
  }),
]);
export type ChatFileLinkScope = z.infer<typeof ChatFileLinkScope>;

export const ChatChannelRecord = z.object({
  id: OPAQUE_ID,
  name: z.string().min(1).max(CHAT_CHANNEL_NAME_MAX),
  slug: CHAT_CHANNEL_SLUG,
  kind: z.enum(["channel", "dm", "agent"]),
  // The agent whose chat this is, on an agent's chat only.
  agentId: AgentId.optional(),
  // What the group holds and why it exists. Older fixtures omit them.
  type: z.enum(["posts", "chat", "both"]).optional(),
  purpose: z.string().max(200).optional(),
  folderPath: PATH_STRING.optional(),
  createdAtMs: z.number(),
  updatedAtMs: z.number(),
  threadCount: z.number().int().min(0),
  unreadCount: z.number().int().min(0),
  // The channel's cross-machine wire identity — what shared-channel
  // grants key on. Absent/null for channels with no recorded wire mapping.
  wireId: z.string().min(1).max(256).nullable().optional(),
  // What its messages may link, as the send reads it. The channel list always
  // sets it; a record built elsewhere may omit it.
  fileLinks: ChatFileLinkScope.optional(),
  // A canvas Room that a share of the canvas reaches, or whose sharing this
  // computer can't confirm now, so the owner's agent is off there.
  roomShared: z.literal(true).optional(),
});
export type ChatChannelRecord = z.infer<typeof ChatChannelRecord>;

export const ChannelThreadRecord = ChatThreadRecord.extend({
  channelId: OPAQUE_ID,
  messageCount: z.number().int().min(0),
  lastReadSequence: z.number().int().min(0),
  unreadCount: z.number().int().min(0),
  // Main always supplies the engine-derived count. Optionality keeps older
  // renderer fixtures and pre-phase-4 bridge consumers source-compatible.
  openDecisionCount: z.number().int().min(0).optional(),
  // The thread's Work card. Absent when no agent reported work in it.
  work: ChatThreadWorkRecord.optional(),
  // Feed-only opening-message data. Optional + nullable keeps older bridge
  // fixtures compatible while allowing an empty/corrupt legacy thread to be
  // represented without fabricating a message.
  openingMessage: z
    .object({
      id: OPAQUE_ID,
      presentation: ActorPresentation,
      authorKind: CHAT_MESSAGE_AUTHOR_KIND,
      linkAgent: z.literal(true).optional(),
      authorDisplayName: z.string().min(1).max(200),
      authorOwnerDisplayName: z.string().min(1).max(200).optional(),
      authorUserId: z.string().min(1).max(256).optional(),
      createdAtMs: z.number(),
      bodySnippet: z.string().max(500),
      automation: CHAT_MESSAGE_AUTOMATION.optional(),
      authorReported: ChatReportedAgentRecord.optional(),
      reactions: z.array(ChatReactionRecord),
      deletedAtMs: z.number().int().optional(),
    })
    .refine((message) => message.bodySnippet !== "" || message.deletedAtMs !== undefined, {
      message: "Only a deleted message has an empty snippet.",
    })
    .nullable()
    .optional(),
});
export type ChannelThreadRecord = z.infer<typeof ChannelThreadRecord>;

// A file-linked Chat as the Chats view lists it: the current path when the
// engine can resolve the stable object id, else the captured hint.
export const FileChatThreadRecord = ChatThreadRecord.extend({
  path: PATH_STRING.nullable(),
});
export type FileChatThreadRecord = z.infer<typeof FileChatThreadRecord>;

export const ListChatChannelsPayload = z.object({
  workspaceId: WORKSPACE_ID,
  localOnly: z.boolean().optional(),
  omitFileThreads: z.boolean().optional(),
});
export type ListChatChannelsPayload = z.infer<typeof ListChatChannelsPayload>;

export const ListChatChannelsResult = z.object({
  // Partial-freshness marker, as in ChatFileMentionsPage.
  sharedChannelRowsUncovered: z.number().int().positive().optional(),
  channels: z.array(ChatChannelRecord),
  // The "Files" grouping: file-linked Chats listed read-only beside the
  // channels (they live in the file rail; the Chats view cross-links).
  fileThreads: z.array(FileChatThreadRecord),
});
export type ListChatChannelsResult = z.infer<typeof ListChatChannelsResult>;

// Each chat's unread count, read from this computer alone: no relay pass, so
// a tab strip can ask after every workspace change.
export const ListChatUnreadPayload = z.object({
  workspaceId: WORKSPACE_ID,
});
export type ListChatUnreadPayload = z.infer<typeof ListChatUnreadPayload>;

export const ListChatUnreadResult = z.object({
  chats: z.array(
    z.object({
      channelId: z.string().min(1),
      kind: z.enum(["channel", "agent"]),
      agentId: z.string().min(1).optional(),
      unreadCount: z.number().int().min(0),
      title: z.string().min(1).max(CHAT_CHANNEL_NAME_MAX).optional(),
      folderPath: PATH_STRING.optional(),
      activeRun: z.boolean().optional(),
      // What agents did in it in the last minute, and whether a thread the
      // person linked is working on its message or waits on them. Absent in a
      // received share.
      agentWork: z
        .object({
          runId: z.string().min(1).optional(),
          forwarded: z.boolean(),
          waiting: z.literal(true).optional(),
          lastRun: z
            .object({ id: z.string().min(1), finished: z.boolean(), endedAtMs: z.number() })
            .optional(),
          lastPost: z.object({ id: z.string().min(1), atMs: z.number() }).optional(),
        })
        .optional(),
    }),
  ),
});
export type ListChatUnreadResult = z.infer<typeof ListChatUnreadResult>;
export type ChatUnreadRow = ListChatUnreadResult["chats"][number];

const CHAT_FOLLOW_TARGET_KIND = z.enum(["person", "agent", "channel", "thread"]);
const CHAT_FOLLOW_STATE = z.enum(["following", "unfollowed"]);

const ChatFollowRecord = z.object({
  targetKind: CHAT_FOLLOW_TARGET_KIND,
  targetId: z.string().min(1).max(300),
  state: CHAT_FOLLOW_STATE,
  updatedAtMs: z.number(),
});
type ChatFollowRecord = z.infer<typeof ChatFollowRecord>;

export const ListChatFollowsPayload = z.object({ workspaceId: WORKSPACE_ID });
export type ListChatFollowsPayload = z.infer<typeof ListChatFollowsPayload>;
export const ListChatFollowsResult = z.object({
  follows: z.array(ChatFollowRecord).max(5000),
});
export type ListChatFollowsResult = z.infer<typeof ListChatFollowsResult>;

export const SetChatFollowPayload = z.object({
  workspaceId: WORKSPACE_ID,
  target: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("channel"), channelId: OPAQUE_ID }),
    z.object({ kind: z.literal("thread"), threadId: OPAQUE_ID }),
    z.object({
      kind: z.literal("author"),
      threadId: OPAQUE_ID,
      messageId: OPAQUE_ID,
    }),
  ]),
  state: CHAT_FOLLOW_STATE,
});
export type SetChatFollowPayload = z.infer<typeof SetChatFollowPayload>;
export const SetChatFollowResult = z.object({ follow: ChatFollowRecord });
export type SetChatFollowResult = z.infer<typeof SetChatFollowResult>;

const ChatFeedChannelRecord = z.object({
  id: OPAQUE_ID,
  wireId: z.string().min(1).max(256).optional(),
  name: z.string().min(1).max(CHAT_CHANNEL_NAME_MAX),
  slug: CHAT_CHANNEL_SLUG,
  kind: z.enum(["channel", "dm", "agent"]),
});

export const ChatFeedItemRecord = z.object({
  message: ChatMessageRecord,
  thread: ChatThreadRecord,
  channel: ChatFeedChannelRecord.optional(),
  // Opaque, relay-verified identity used only to correlate persisted follow
  // state across this author's posts. It is never an email/display name.
  authorFollowTarget: z
    .object({
      targetKind: z.enum(["person", "agent"]),
      targetId: z.string().min(1).max(300),
    })
    .optional(),
  parentMessage: ChatMessageRecord.optional(),
  openingMessage: ChatMessageRecord.optional(),
  reactions: z.array(ChatReactionRecord),
  // Who the viewer is in this item's thread: the grant's account in a joined
  // channel, the owner elsewhere. The reactions are normalized to it, the
  // way listChatReactions does. Optional for older fixtures.
  viewerAuthorId: OPAQUE_ID.optional(),
  matchedBy: z.array(CHAT_FOLLOW_TARGET_KIND).max(4),
});
export type ChatFeedItemRecord = z.infer<typeof ChatFeedItemRecord>;

export const ListPersonalChatFeedPayload = z.object({
  workspaceId: WORKSPACE_ID,
  cursor: z.string().min(1).max(1000).optional(),
  limit: z.number().int().min(1).max(50).optional(),
});
export type ListPersonalChatFeedPayload = z.infer<typeof ListPersonalChatFeedPayload>;
export const ListPersonalChatFeedResult = z.object({
  // Partial-freshness marker, as in ChatFileMentionsPage.
  sharedChannelRowsUncovered: z.number().int().positive().optional(),
  items: z.array(ChatFeedItemRecord).max(50),
  nextCursor: z.string().max(1000).optional(),
  headCursor: z.string().max(1000).optional(),
});
export type ListPersonalChatFeedResult = z.infer<typeof ListPersonalChatFeedResult>;

export const MarkPersonalChatFeedSeenPayload = z.object({
  workspaceId: WORKSPACE_ID,
  headCursor: z.string().min(1).max(1000),
});
export type MarkPersonalChatFeedSeenPayload = z.infer<typeof MarkPersonalChatFeedSeenPayload>;

export const CreateChatChannelPayload = z.object({
  workspaceId: WORKSPACE_ID,
  name: z.string().min(1).max(CHAT_CHANNEL_NAME_MAX),
  type: z.enum(["posts", "chat", "both"]).optional(),
  purpose: z.string().max(200).optional(),
  // The group's folder. When absent main derives it from the name.
  folderPath: PATH_STRING.optional(),
});
export type CreateChatChannelPayload = z.infer<typeof CreateChatChannelPayload>;

export const CreateChatChannelResult = z.object({
  channel: ChatChannelRecord,
});
export type CreateChatChannelResult = z.infer<typeof CreateChatChannelResult>;

export const ListChannelThreadsPayload = z.object({
  workspaceId: WORKSPACE_ID,
  channelId: OPAQUE_ID,
  // The posts lane unless named.
  lane: z.enum(["posts", "chat"]).optional(),
});
export type ListChannelThreadsPayload = z.infer<typeof ListChannelThreadsPayload>;

export const ListChannelThreadsResult = z.object({
  threads: z.array(ChannelThreadRecord),
  // Main-derived, shared by every opening-message reaction summary in this
  // response. Optional for older callers/fixtures; main always supplies it.
  viewerAuthorId: OPAQUE_ID.optional(),
});
export type ListChannelThreadsResult = z.infer<typeof ListChannelThreadsResult>;

// The fast composer: body only, NO title. Untitled threads display their
// first-message snippet (the anti-forum rule) — main never asks for a title.
export const StartChannelThreadPayload = z.object({
  workspaceId: WORKSPACE_ID,
  channelId: OPAQUE_ID,
  threadId: newChatId("thread").optional(),
  messageId: newChatId("message").optional(),
  sessionKey: SESSION_STAMP.optional(),
  body: CHAT_BODY,
  needsDecision: z.boolean().optional(),
  // A poll's choices. Implies needsDecision. The engine normalizes them.
  options: z.array(z.string().max(200)).max(12).optional(),
  lane: z.enum(["posts", "chat"]).optional(),
  fileReferences: z.array(ChatFileReferenceInput).max(CHAT_FILE_REFERENCES_MAX).optional(),
  // The model this computer's person picked for the run this message starts.
  // Main keeps it on this computer; the chat never holds it.
  targetAgentId: AgentId.optional(),
  agentModel: AgentModel.optional(),
});
export type StartChannelThreadPayload = z.infer<typeof StartChannelThreadPayload>;

export const StartChannelThreadResult = z.union([
  z.object({
    thread: ChannelThreadRecord,
    message: ChatMessageRecord,
    // Main derives this from the author identity used for the opening message.
    viewerAuthorId: OPAQUE_ID,
    // As on SendChatMessageResult: the opening message's question or poll.
    decision: ChatDecisionRecord.optional(),
    notice: z.string().optional(),
  }),
  // The opening message saved. Its threadId names the new thread.
  SavedChatMessage,
]);
export type StartChannelThreadResult = z.infer<typeof StartChannelThreadResult>;

export const MarkChatThreadReadPayload = z.object({
  workspaceId: WORKSPACE_ID,
  threadId: OPAQUE_ID,
  // Monotonic: the store clamps to the thread's message count and never
  // moves the cursor backwards; the revision is server-owned.
  upToSequence: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
});
export type MarkChatThreadReadPayload = z.infer<typeof MarkChatThreadReadPayload>;

export const MarkChatThreadReadResult = z.object({
  lastReadSequence: z.number().int().min(0),
  revision: z.number().int().min(0),
});
export type MarkChatThreadReadResult = z.infer<typeof MarkChatThreadReadResult>;

export const ListChatReactionsPayload = z.object({
  workspaceId: WORKSPACE_ID,
  threadId: OPAQUE_ID,
});
export type ListChatReactionsPayload = z.infer<typeof ListChatReactionsPayload>;

export const ListChatReactionsResult = z.object({
  reactions: z.array(ChatReactionRecord),
  // The viewer's own reactor id (main-derived), so the renderer can highlight
  // "your" reactions and toggle them without ever learning another identity.
  viewerAuthorId: OPAQUE_ID,
});
export type ListChatReactionsResult = z.infer<typeof ListChatReactionsResult>;

// A file's comments in one read: each chat linked to the file, its messages,
// and the ✅ marks on its latest message, which resolve it.
export const FileCommentRecord = z.object({
  thread: ChatThreadRecord,
  messages: z.array(ChatMessageRecord),
  resolvedMarks: z.array(ChatReactionRecord),
  // The viewer's own reactor id for this chat (main-derived), as
  // listChatReactions gives it.
  viewerAuthorId: OPAQUE_ID,
});
export type FileCommentRecord = z.infer<typeof FileCommentRecord>;

// What alone stops this viewer's comment when the share's level takes
// comments: no account signed in, or another account than the one invited.
export const CommentBlockedBy = z.enum(["signed-out", "another-account"]);
export type CommentBlockedBy = z.infer<typeof CommentBlockedBy>;

export const ListFileCommentsResult = z.object({
  fileObjectId: OPAQUE_ID.nullable(),
  // Whether this viewer's comment on the file would be admitted now, which
  // also decides reply and resolve. Main and the relay check every write.
  canComment: z.boolean(),
  commentBlockedBy: CommentBlockedBy.optional(),
  comments: z.array(FileCommentRecord),
});
export type ListFileCommentsResult = z.infer<typeof ListFileCommentsResult>;

export const ListFileCommentsResponse = z.union([
  ListFileCommentsResult,
  z
    .object({
      status: z.literal("refused"),
      code: z.literal("workspace-updating"),
    })
    .strict(),
]);
export type ListFileCommentsResponse = z.infer<typeof ListFileCommentsResponse>;

export const SetChatReactionPayload = z.object({
  workspaceId: WORKSPACE_ID,
  threadId: OPAQUE_ID,
  messageId: OPAQUE_ID,
  emoji: CHAT_EMOJI,
  // add or remove your reaction. The store is a set-membership CRDT: this is
  // the observed cell state, resolved by LWW-per-cell.
  state: z.enum(["added", "removed"]),
});
export type SetChatReactionPayload = z.infer<typeof SetChatReactionPayload>;

export const SetChatReactionResult = z.object({
  reaction: ChatReactionRecord.extend({ state: z.enum(["added", "removed"]) }),
  viewerAuthorId: OPAQUE_ID,
});
export type SetChatReactionResult = z.infer<typeof SetChatReactionResult>;

export const EMAIL_STRING = z.email().max(320);

// Ephemeral presence. The renderer's presence transport is
// IPC-proxied so the relay bearer token never reaches the renderer: main holds
// cachedCredentials.token and makes the actual relay presence request. These
// payloads carry only the scope, an opaque display state, and the long-poll
// bookkeeping. The scope is authorized in MAIN (the caller's own workspace, or
// a share they hold a grant for) before the relay — which re-authorizes from
// the bearer independently.
export const PresenceScopeInput = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("workspace"), workspaceId: WORKSPACE_ID }),
  z.object({
    kind: z.literal("share"),
    workspaceId: WORKSPACE_ID,
    shareId: OPAQUE_ID,
  }),
]);
export type PresenceScopeInput = z.infer<typeof PresenceScopeInput>;

// Bounds mirror the relay's presence parser (MAX_PRESENCE_TOPIC_CHARS /
// MAX_CLIENT_ID_CHARS): reject early rather than round-trip an over-long value.
const PRESENCE_TOPIC = z.string().min(1).max(1024);
const PRESENCE_CLIENT_ID = z.string().min(1).max(128);
const PRESENCE_INCARNATION_ID = z.uuid();
const PRESENCE_POLL_ID = z.string().min(1).max(128);

// Cap the opaque presence state at the IPC boundary, mirroring the relay's
// MAX_PRESENCE_STATE_BYTES (services/sync-relay). Presence carries small display
// data ({ displayName, typing }); bounding it here stops a renderer from forcing
// main to JSON.stringify an attacker-sized (or cyclic / non-JSON) payload before
// the relay's own cap applies.
export const PRESENCE_STATE_MAX_BYTES = 8 * 1024;
const PRESENCE_STATE_MAX_DEPTH = 32;

// A cheap, short-circuiting size guard: it walks the already-deserialized value
// accumulating an UPPER BOUND on the serialized UTF-8 byte size and bails the
// moment it exceeds the cap — so an oversized payload is rejected without a full
// JSON.stringify. Returns false for cycles, over-depth nesting, and non-JSON
// values (bigint), which the relay would reject or main would throw on anyway.
// Printable ASCII minus `"` and `\` — characters JSON serializes verbatim.
const SAFE_JSON_STRING_CHARS = /^[ !#-[\]-~]*$/;

export function presenceStateWithinCap(
  value: unknown,
  maxBytes: number = PRESENCE_STATE_MAX_BYTES,
): boolean {
  let budget = maxBytes;
  const seen = new Set<object>();
  const spend = (n: number): boolean => {
    budget -= n;
    return budget >= 0;
  };
  const walk = (v: unknown, depth: number): boolean => {
    if (depth > PRESENCE_STATE_MAX_DEPTH) return false;
    if (v === null) return spend(4); // "null"
    switch (typeof v) {
      case "boolean":
        return spend(5); // up to "false"
      case "number":
        return spend(v && Number.isFinite(v) ? 24 : 4); // non-finite → "null"
      case "string":
        // Every JSON string costs at least its quotes plus one byte per
        // UTF-16 code unit — charge that floor first so a huge string still
        // bails without being scanned. Safe printable ASCII (the base64
        // awareness update) serializes at exactly the floor; anything else
        // may need a "\uXXXX" escape or multi-byte UTF-8, and 6 bytes per
        // code unit covers the worst case.
        if (!spend(2 + v.length)) return false;
        return SAFE_JSON_STRING_CHARS.test(v) || spend(v.length * 5);
      case "object": {
        const obj = v as object;
        if (seen.has(obj)) return false; // cycle → reject as over-cap
        seen.add(obj);
        try {
          if (Array.isArray(v)) {
            if (!spend(2)) return false; // []
            for (const item of v) {
              if (!spend(1)) return false; // element separator
              if (!walk(item, depth + 1)) return false;
            }
            return true;
          }
          if (!spend(2)) return false; // {}
          for (const [key, item] of Object.entries(v as Record<string, unknown>)) {
            if (item === undefined) continue; // omitted by JSON.stringify
            if (!spend(4 + key.length * 6)) return false; // "key": plus separator
            if (!walk(item, depth + 1)) return false;
          }
          return true;
        } finally {
          seen.delete(obj);
        }
      }
      default:
        // bigint isn't JSON-serializable (JSON.stringify throws); undefined /
        // function / symbol are omitted and cost nothing.
        return typeof v !== "bigint";
    }
  };
  return walk(value, 0);
}

export const PresencePublishPayload = z.object({
  scope: PresenceScopeInput,
  topic: PRESENCE_TOPIC,
  clientId: PRESENCE_CLIENT_ID,
  incarnationId: PRESENCE_INCARNATION_ID,
  // Opaque display payload (e.g. { displayName, typing }) — forwarded verbatim
  // to the relay, which caps its serialized size. Absent on a leave; bounded
  // here so main never serializes an attacker-sized payload.
  state: z
    .unknown()
    .optional()
    .refine((v) => v === undefined || presenceStateWithinCap(v), {
      message: "presence state exceeds the size cap",
    }),
  leave: z.boolean().optional(),
});
export type PresencePublishPayload = z.infer<typeof PresencePublishPayload>;
export const PresencePublishRequestPayload = PresencePublishPayload.extend({
  rendererDocumentId: z.uuid(),
});

export const PresencePollPayload = z.object({
  scope: PresenceScopeInput,
  topic: PRESENCE_TOPIC,
  clientId: PRESENCE_CLIENT_ID,
  since: z.number().int().min(0),
  // Renderer-minted correlation id so an in-flight long-poll can be aborted
  // over IPC (presenceCancel) on unmount / workspace switch.
  pollId: PRESENCE_POLL_ID,
});
export type PresencePollPayload = z.infer<typeof PresencePollPayload>;

export const PresenceCancelPayload = z.object({
  pollId: PRESENCE_POLL_ID,
});
export type PresenceCancelPayload = z.infer<typeof PresenceCancelPayload>;

const PresencePeerRecord = z.object({
  faceToken: z.string().max(128),
  sessionToken: z.string().max(128),
  isSelf: z.boolean(),
  displayName: z.string().max(160).nullable(),
  paletteSlot: z.number().int().min(0).max(6),
  // Identity-free state validated by the relay.
  state: z.unknown(),
  updatedAtMs: z.number(),
});
const PresenceSnapshotRecord = z.object({
  version: z.number(),
  peers: z.array(PresencePeerRecord),
});

// Discriminated so a dropped session / no-relay / aborted long-poll is a
// well-defined "unavailable"/"aborted" result the renderer treats as dormant,
// never a thrown IPC error that would churn a retry loop.
export const PresenceResult = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), snapshot: PresenceSnapshotRecord }),
  z.object({ ok: z.literal(false), reason: z.enum(["unavailable", "aborted"]) }),
]);
export type PresenceResult = z.infer<typeof PresenceResult>;

// Named versions. Product vocabulary only:
// a Version is a live parallel line of work; Main is the default one. All of
// these handlers are gated in main on the workspace's engine capture being
// attached.
// Conflict and compare sides are the hydrated stored bodies the timeline
// carries, passed through verbatim, so the bound is the engine's storage
// contract, not a transport ceiling. A side at that size does arrive:
// `compareVersionFilesPage` hydrates each differing path by `readTextBlob`,
// and `listTextConflicts` hydrates through `versionedText.readBlob` each side
// the engine withheld from a row past 8 MiB minus envelope headroom
// (`conflicts_list`, crates/dohc-workspace-engine/src/lib.rs).
//
// Do not add a second hand-copied constant. The one place the client mirrors
// the frame cap is `engineTextLimits.ts`, where `CONFLICT_ROW_HARD_CAP_BYTES`
// is derived from the frame constant the drift guard covers.
//
// The combined resolution (`keep-combined` below) is the one request use, and
// its contract is not this one: the engine bounds a combined resolution by the
// control frame that carries the whole request, measured in JSON-encoded bytes
// (`crates/dohc-workspace-engine/src/lib.rs`, `resolve_request_encoded_bytes`).
// Escaping counts: a newline-heavy body is twice its raw size on the wire, and
// this character bound cannot see that. This bound only keeps an unbounded
// string off the wire; the engine decides what applies.
const VERSION_TEXT = engineStoredText("version text");

export const WorkspaceVersionRecord = z.object({
  id: OPAQUE_ID,
  name: z.string().min(1).max(200),
  kind: z.enum(["main", "named"]),
  createdAtMs: z.number(),
  // False for versions created from another named version — the alpha merge
  // surface only combines a version with the Main it was created from.
  canMergeIntoMain: z.boolean(),
  // The version this one was made from. Main has none.
  madeFromVersionId: OPAQUE_ID.optional(),
  // When this computer archived the version. Archived versions stay out of
  // the version menu until restored.
  archivedAtMs: z.number().optional(),
});
export type WorkspaceVersionRecord = z.infer<typeof WorkspaceVersionRecord>;

export const ListWorkspaceVersionsResult = z.object({
  versions: z.array(WorkspaceVersionRecord),
  activeVersionId: OPAQUE_ID,
});
export type ListWorkspaceVersionsResult = z.infer<typeof ListWorkspaceVersionsResult>;

export const SwitchWorkspaceVersionPayload = z.object({
  workspaceId: WORKSPACE_ID,
  versionId: OPAQUE_ID,
});
export type SwitchWorkspaceVersionPayload = z.infer<typeof SwitchWorkspaceVersionPayload>;

export const SwitchWorkspaceVersionResult = z.object({
  activeVersionId: OPAQUE_ID,
  changedFileCount: z.number().int().min(0),
});
export type SwitchWorkspaceVersionResult = z.infer<typeof SwitchWorkspaceVersionResult>;

export const WorkspaceVersionConflict = z.object({
  conflictId: OPAQUE_ID,
  path: PATH_STRING,
  sourceVersionId: OPAQUE_ID,
  targetVersionId: OPAQUE_ID,
  // Where the conflict came from — a version merge, or two
  // machines editing the same file while apart ("sync"). The review UI
  // labels the sides accordingly ("On this machine" / "On another machine").
  origin: z.enum(["merge", "sync"]).default("merge"),
  contentKind: z.enum(["text", "binary"]).default("text"),
  // null means "no file on that side" (added on one side, deleted on the
  // other). Raw texts only — the UI renders sides, never conflict markers.
  currentText: VERSION_TEXT.nullable(),
  incomingText: VERSION_TEXT.nullable(),
  baseText: VERSION_TEXT.nullable(),
  currentBinary: z
    .object({ byteLength: z.number().int().nonnegative(), sha256: z.string().min(1).max(128) })
    .nullable()
    .optional(),
  incomingBinary: z
    .object({ byteLength: z.number().int().nonnegative(), sha256: z.string().min(1).max(128) })
    .nullable()
    .optional(),
  baseBinary: z
    .object({ byteLength: z.number().int().nonnegative(), sha256: z.string().min(1).max(128) })
    .nullable()
    .optional(),
  // A newer version another computer saved, held until this conflict is
  // resolved. Identifiers are bounded as the engine bounds them. Absent
  // reads as none.
  waitingVersion: z
    .object({
      code: z.literal("resolve-existing-conflict"),
      objectId: z.string().min(1).max(512),
      originId: z.string().min(1).max(512),
      originSeq: z.number().int().nonnegative(),
    })
    .strict()
    .nullable()
    .default(null),
  // Where the incoming side has the file, when that is not `path`. Null when
  // either side has no file.
  incomingPath: PATH_STRING.nullable().default(null),
  // Names what a sync conflict shows, for the answer to it.
  review: z.object({ id: OPAQUE_ID }).nullable().default(null),
});
export type WorkspaceVersionConflict = z.infer<typeof WorkspaceVersionConflict>;

const VersionConflictPair = z.object({
  sourceVersionId: OPAQUE_ID,
  targetVersionId: OPAQUE_ID,
});

export const ListWorkspaceVersionConflictsPayload = z.object({
  workspaceId: WORKSPACE_ID,
  afterConflictId: OPAQUE_ID.optional(),
  pair: VersionConflictPair.optional(),
});
export type ListWorkspaceVersionConflictsPayload = z.infer<
  typeof ListWorkspaceVersionConflictsPayload
>;

export const ListWorkspaceVersionConflictsResult = z.object({
  conflicts: z.array(WorkspaceVersionConflict),
  nextAfterConflictId: OPAQUE_ID.nullable(),
});
export type ListWorkspaceVersionConflictsResult = z.infer<
  typeof ListWorkspaceVersionConflictsResult
>;

export const ResolveWorkspaceVersionConflictPayload = z.object({
  workspaceId: WORKSPACE_ID,
  conflictId: OPAQUE_ID,
  resolution: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("keep-current") }),
    z.object({ kind: z.literal("keep-incoming") }),
    z.object({ kind: z.literal("keep-combined"), text: VERSION_TEXT }),
  ]),
  reviewId: OPAQUE_ID.optional(),
  pair: VersionConflictPair.optional(),
});
export type ResolveWorkspaceVersionConflictPayload = z.infer<
  typeof ResolveWorkspaceVersionConflictPayload
>;

// The first page of the conflicts still open after the resolution.
export const ResolveWorkspaceVersionConflictResult = z.object({
  conflicts: z.array(WorkspaceVersionConflict),
  nextAfterConflictId: OPAQUE_ID.nullable(),
});
export type ResolveWorkspaceVersionConflictResult = z.infer<
  typeof ResolveWorkspaceVersionConflictResult
>;

// Files dohc moved aside while it saved, because another program changed
// them meanwhile. Each waits in the engine's staging directory until
// saveKeptCopy moves it to a visible copy. That answer is `saved` with the
// copy's path, `gone` when nothing is kept under the id any more, or
// `no-valid-name` when no name beside the file fits, so the copy stays kept.
export const KeptCopy = z.object({
  id: z.number().int(),
  path: z.string().min(1),
  keptAtMs: z.number().int().nonnegative(),
});
export type KeptCopy = z.infer<typeof KeptCopy>;
export const ListKeptCopiesResult = z.object({
  keptCopies: z.array(KeptCopy),
  more: z.boolean(),
});
export type ListKeptCopiesResult = z.infer<typeof ListKeptCopiesResult>;
export const SaveKeptCopyPayload = z.object({
  workspaceId: WORKSPACE_ID,
  id: z.number().int(),
});
export const SaveKeptCopyResult = z.discriminatedUnion("status", [
  z.object({ status: z.literal("saved"), path: z.string().min(1) }),
  z.object({ status: z.literal("gone") }),
  z.object({ status: z.literal("no-valid-name") }),
]);
export type SaveKeptCopyResult = z.infer<typeof SaveKeptCopyResult>;

// A protected file's change a sync replaced, kept on this computer under a
// UUID until Restore writes it back or Discard removes it for good. Answers
// name the path only; the text never crosses IPC.
export const ProtectedCopyPayload = z.object({
  workspaceId: WORKSPACE_ID,
  id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
});
export const DiscardProtectedCopyResult = z.object({
  status: z.literal("discarded"),
  path: z.string().min(1),
});

// Old versions of files the engine keeps on a drive that cannot tell it
// whether a program still has one open. dohc never deletes them itself. A
// list names those a delete may remove now, each with the revision the
// delete must match; a delete takes at most 100 and accepts that a program
// still using one may lose what it writes next.
const RetainedCopiesSummary = z.object({
  count: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
});
export type RetainedCopiesSummary = z.infer<typeof RetainedCopiesSummary>;
export const RetainedCopy = z.object({
  id: z.number().int(),
  revision: z.number().int(),
});
export type RetainedCopy = z.infer<typeof RetainedCopy>;
export const ListRetainedCopiesResult = z.object({
  copies: z.array(RetainedCopy),
  more: z.boolean(),
  total: RetainedCopiesSummary,
});
export type ListRetainedCopiesResult = z.infer<typeof ListRetainedCopiesResult>;
export const MAX_RETAINED_COPIES_PER_DELETE = 100;
export const DeleteRetainedCopiesPayload = z.object({
  workspaceId: WORKSPACE_ID,
  copies: z.array(RetainedCopy).max(MAX_RETAINED_COPIES_PER_DELETE),
  acceptLateWriteRisk: z.literal(true),
});
export const DeleteRetainedCopiesResult = z.object({
  deleted: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  remaining: RetainedCopiesSummary,
});
export type DeleteRetainedCopiesResult = z.infer<typeof DeleteRetainedCopiesResult>;

// A window works only on the versions of the workspace open in it.
const versionGuard = {
  scope: "workspace",
  guard: "active-workspace",
  inactiveMessage:
    "Versions stopped because this window changed workspaces. Open the workspace and try again.",
} as const;

// A window deletes old file copies only in the workspace open in it.
const retainedCopiesGuard = {
  scope: "workspace",
  guard: "active-workspace",
  inactiveMessage:
    "dohc stopped deleting old file copies because this window changed workspaces. Open the workspace and try again.",
} as const;

export const HeldNoteChangePayload = z.discriminatedUnion("action", [
  z.object({ workspaceId: WORKSPACE_ID, path: PATH_STRING, action: z.literal("review") }).strict(),
  z
    .object({
      workspaceId: WORKSPACE_ID,
      path: PATH_STRING,
      action: z.enum(["drop", "undo"]),
      token: z.string().regex(/^[0-9a-f]{64}$/u),
    })
    .strict(),
]);
export const HeldNoteChangeResult = z
  .object({
    path: PATH_STRING,
    token: z.string(),
    authors: z.array(z.object({ name: z.string().nullable() }).strict()),
    held: z.boolean(),
    historyMomentId: z.string().nullable(),
    local: z.boolean().optional(),
  })
  .strict();
export type HeldNoteChangeResult = z.infer<typeof HeldNoteChangeResult>;

export const workspaceVersionOperations = {
  heldNoteChange: {
    capabilityId: "document.held.change",
    channel: "desktop:held-note-change",
    payload: HeldNoteChangePayload,
    result: HeldNoteChangeResult,
    ...versionGuard,
  },
  listWorkspaceVersions: {
    capabilityId: "version.list",
    channel: "desktop:list-workspace-versions",
    reads: true,
    payload: WorkspaceIdPayload,
    result: ListWorkspaceVersionsResult,
    ...versionGuard,
  },
  switchWorkspaceVersion: {
    capabilityId: "version.switch",
    channel: "desktop:switch-workspace-version",
    payload: SwitchWorkspaceVersionPayload,
    result: SwitchWorkspaceVersionResult,
    ...versionGuard,
  },
  listWorkspaceVersionConflicts: {
    capabilityId: "version.conflicts.list",
    channel: "desktop:list-workspace-version-conflicts",
    reads: true,
    payload: ListWorkspaceVersionConflictsPayload,
    result: ListWorkspaceVersionConflictsResult,
    ...versionGuard,
  },
  resolveWorkspaceVersionConflict: {
    capabilityId: "version.conflict.resolve",
    channel: "desktop:resolve-workspace-version-conflict",
    payload: ResolveWorkspaceVersionConflictPayload,
    result: ResolveWorkspaceVersionConflictResult,
    ...versionGuard,
  },
  listKeptCopies: {
    capabilityId: "file.kept.list",
    channel: "desktop:list-kept-copies",
    reads: true,
    payload: WorkspaceIdPayload,
    result: ListKeptCopiesResult,
    ...versionGuard,
  },
  saveKeptCopy: {
    capabilityId: "file.kept.save",
    channel: "desktop:save-kept-copy",
    payload: SaveKeptCopyPayload,
    result: SaveKeptCopyResult,
    ...versionGuard,
  },
  discardProtectedCopy: {
    capabilityId: "file.protected.discard",
    channel: "desktop:discard-protected-copy",
    payload: ProtectedCopyPayload,
    result: DiscardProtectedCopyResult,
    ...versionGuard,
  },
  listRetainedCopies: {
    capabilityId: "file.retained.list",
    channel: "desktop:list-retained-copies",
    reads: true,
    payload: WorkspaceIdPayload,
    result: ListRetainedCopiesResult,
    ...retainedCopiesGuard,
  },
  deleteRetainedCopies: {
    capabilityId: "file.retained.delete",
    channel: "desktop:delete-retained-copies",
    payload: DeleteRetainedCopiesPayload,
    result: DeleteRetainedCopiesResult,
    ...retainedCopiesGuard,
  },
} satisfies OperationTable;

const SiteDiagnostic = z.object({
  path: PATH_STRING.optional(),
  severity: z.enum(["warning", "error"]),
  code: z.string().min(1).max(100),
  message: z.string().max(10_000).optional(),
});
export type SiteDiagnostic = z.infer<typeof SiteDiagnostic>;

const SiteScripts = z.object({
  predev: z.string().optional(),
  dev: z.string().optional(),
  postdev: z.string().optional(),
  prestart: z.string().optional(),
  start: z.string().optional(),
  poststart: z.string().optional(),
  build: z.string().optional(),
});
export type SiteScripts = z.infer<typeof SiteScripts>;

const SitePackageScripts = z.record(z.string().min(1).max(200), z.string().max(10_000));

const SiteShareMountRoot = SITE_ROOT_STRING.refine((path) => path !== ".", {
  message: "site share mount roots must name the mounted share",
});

const SitePackageInfo = z
  .object({
    root: PATH_STRING,
    title: z.string().min(1).max(200),
    icon: z.string().min(1).max(64).optional(),
    summary: z.string().min(1).max(140).optional(),
    kind: z.enum(["static", "package", "configured"]),
    confidence: z.enum(["high", "medium", "low"]),
    entryPath: PATH_STRING.nullable(),
    configPath: PATH_STRING.nullable(),
    packagePath: PATH_STRING.nullable(),
    packageManager: z.enum(["pnpm", "npm", "yarn", "bun"]).nullable(),
    scripts: SitePackageScripts,
    configuredScripts: SiteScripts,
    configuredPreviewMode: z.enum(["static", "dev", "build"]).nullable(),
    configuredBuildOutput: PATH_STRING.nullable(),
    buildOutputs: z.array(PATH_STRING).max(100),
    sourceFiles: z.array(PATH_STRING),
    diagnostics: z.array(SiteDiagnostic).max(100),
    authority: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("workspace") }),
      z.object({ kind: z.literal("share"), mountRoot: SiteShareMountRoot }),
    ]),
    declaredCollections: z
      .object({
        datasetPaths: z.array(PATH_STRING).max(APP_DATASET_MAX_BINDINGS),
        collectionPaths: z.array(PATH_STRING).max(1),
      })
      .optional(),
  })
  .superRefine((site, ctx) => {
    if (
      site.authority.kind === "share" &&
      site.root !== site.authority.mountRoot &&
      !site.root.startsWith(`${site.authority.mountRoot}/`)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Shared app folders must stay inside the shared folder.",
        path: ["root"],
      });
    }
  });
export type SitePackageInfo = z.infer<typeof SitePackageInfo>;

export const ListSitesPayload = z.object({
  workspaceId: WORKSPACE_ID,
});
export type ListSitesPayload = z.infer<typeof ListSitesPayload>;

export const ListSitesResult = z.object({
  sites: z.array(SitePackageInfo),
});
export type ListSitesResult = z.infer<typeof ListSitesResult>;

export const SitePackagePayload = z.object({
  workspaceId: WORKSPACE_ID,
  path: PATH_STRING,
  includeDeclaredCollections: z.boolean().optional(),
  expectedVersionId: z.string().min(1).max(200).optional(),
});
export type SitePackagePayload = z.infer<typeof SitePackagePayload>;

export const SitePackageResult = SitePackageInfo.nullable();
export type SitePackageResult = z.infer<typeof SitePackageResult>;

export const AppViewId = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/);
const AppViewTarget = { workspaceId: WORKSPACE_ID, viewId: AppViewId };
export const APP_VIEWS_PER_WINDOW = 8;
/** Why a window opens no more apps or web pages until one closes. */
export const APP_VIEW_LIMIT = "Close another app or web page before opening this one.";
/** Reports the window's open-guest limit, unit and current usage on rejection. */
export function appViewLimitError(used: number, limit: number): string {
  return `This window can keep ${limit} open apps or web pages (${used} open). ${APP_VIEW_LIMIT}`;
}
/** The share-link visitors the owner can preview an app as, which never leave this computer. */
export const APP_PREVIEW_VISITORS = {
  a: { appUserId: "preview-a", email: "visitor-a@example.com" },
  b: { appUserId: "preview-b", email: "visitor-b@example.com" },
} as const;
const AppViewVisitor = z.enum(["signedOut", "a", "b"]);
export type AppViewVisitor = z.infer<typeof AppViewVisitor>;
export const AppViewRequest = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("inspectReceived"),
    workspaceId: WORKSPACE_ID,
    reference: WorkReference,
  }),
  z.strictObject({
    ...AppViewTarget,
    action: z.literal("openReceived"),
    reference: WorkReference,
    publicationId: WORKSPACE_TEXT_CONTENT_HASH,
    canvasPlacementId: AppViewId,
    colorScheme: z.enum(["light", "dark"]),
  }),
  z
    .object({
      ...AppViewTarget,
      action: z.literal("open"),
      appRoot: z.string().min(1).max(4096),
      versionId: OPAQUE_ID.optional(),
      colorScheme: z.enum(["light", "dark"]),
      // Only an explicit Open of a previously inspected, store-free page.
      sessionDigest: WORKSPACE_TEXT_CONTENT_HASH.optional(),
      // Routes native pointer input and identifies a canvas widget placement.
      canvasPlacementId: AppViewId.optional(),
      // Optional preferred local agent (e.g. the canvas Room's selected agent) for approved agent: true presses.
      agentId: z.string().min(1).max(200).optional(),
      // Runs the app as its share link's visitor would, where `visitors` allowed it. Absent: as the owner.
      visitor: AppViewVisitor.optional(),
    })
    .strict(),
  z.object({ ...AppViewTarget, action: z.literal("close") }).strict(),
  // Only the window turns it on: no CLI or MCP route reaches this channel.
  z.strictObject({
    ...AppViewTarget,
    action: z.literal("liveReload"),
    on: z.boolean(),
    applyUpdate: z.literal(true).optional(),
  }),
  z.strictObject({
    ...AppViewTarget,
    action: z.literal("agent"),
    agentId: z.string().min(1).max(200).nullable(),
  }),
  z
    .object({
      action: z.literal("colorScheme"),
      workspaceId: WORKSPACE_ID,
      colorScheme: z.enum(["light", "dark"]),
    })
    .strict(),
]);
export type AppViewRequest = z.infer<typeof AppViewRequest>;
export const AppViewResult = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("received"),
    publicationId: WORKSPACE_TEXT_CONTENT_HASH.nullable(),
  }),
  z
    .object({
      kind: z.literal("opened"),
      viewId: AppViewId,
      publicationId: z.string(),
      url: z.string(),
      partition: z.string(),
      liveReload: z.boolean(),
      autoUpdate: z.literal(true).optional(),
      temporary: z.literal(true).optional(),
      visitors: z.boolean(),
    })
    .strict(),
  z.strictObject({
    kind: z.literal("temporary"),
    viewId: AppViewId,
    digest: WORKSPACE_TEXT_CONTENT_HASH,
  }),
  z.object({ kind: z.literal("unapproved"), viewId: AppViewId }).strict(),
  z.object({ kind: z.literal("closed"), viewId: AppViewId }).strict(),
  z.object({ kind: z.literal("colorScheme") }).strict(),
  z.strictObject({ kind: z.literal("liveReload"), viewId: AppViewId, on: z.boolean() }),
  z.strictObject({ kind: z.literal("agent"), viewId: AppViewId }),
]);
export type AppViewResult = z.infer<typeof AppViewResult>;
const AppPreviewTitle = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[^\p{Cc}\p{Zl}\p{Zp}]*$/u);
const AppPreviewDigest = z.string().regex(/^[0-9a-f]{64}$/);
export const AppPreviewRequest = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("openLocal"),
    workspaceId: WORKSPACE_ID,
    previewId: z.uuid(),
    approvalId: z.uuid(),
    candidateDigest: AppPreviewDigest,
    title: AppPreviewTitle.optional(),
    exampleData: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal("openStaged"),
    workspaceId: WORKSPACE_ID,
    previewId: z.uuid(),
    stageId: z.uuid(),
    reviewDigest: AppPreviewDigest,
    title: AppPreviewTitle.optional(),
    exampleData: z.boolean().optional(),
  }),
  z.strictObject({ action: z.literal("close"), workspaceId: WORKSPACE_ID, previewId: z.uuid() }),
]);
export type AppPreviewRequest = z.infer<typeof AppPreviewRequest>;
export const AppPreviewResult = z.strictObject({
  kind: z.enum(["opened", "closed"]),
  notes: z.array(z.string().min(1).max(2000)).max(50).optional(),
});
export type AppPreviewResult = z.infer<typeof AppPreviewResult>;
const appNoticeLine = (max: number) =>
  z
    .string()
    .max(max)
    .regex(/^[^\p{Cc}\p{Zl}\p{Zp}]*$/u)
    .refine((value) => value.trim() !== "");
const CanvasInputEvent = z.strictObject({
  kind: z.literal("canvas-input"),
  viewId: AppViewId,
  placementId: AppViewId,
  // "stop" is a scroll or a key that stays in the page. It only stops a canvas that is coasting.
  phase: z.enum(["focus", "heading", "start", "move", "end", "cancel", "zoom", "stop"]),
  x: z.number(),
  y: z.number(),
  delta: z.number(),
});
const DownloadBlockedEvent = z
  .object({
    viewId: AppViewId,
    kind: z.literal("download-blocked"),
    filename: z.string(),
    // The person's own click began it, rather than the page.
    asked: z.boolean().optional(),
  })
  .strict();
const ExternalLinkEvent = z
  .object({ viewId: AppViewId, kind: z.literal("external-link"), url: z.string() })
  .strict();
const ViewShortcutEvent = z
  .object({
    viewId: AppViewId,
    kind: z.literal("shortcut"),
    key: z.string(),
    code: z.string(),
    ctrlKey: z.boolean(),
    shiftKey: z.boolean(),
    altKey: z.boolean(),
    metaKey: z.boolean(),
  })
  .strict();
const AppDataRead = {
  kind: z.literal("read"),
  // The Collection it read, the read itself and its answer, the last two as hashes.
  dataset: z.string(),
  read: z.string(),
  // The same read with each time in it given from now, for an app that asks about now or today.
  like: z.string().optional(),
  answer: z.string(),
  // It is from before a revision this app already knew when it asked, so the Collection was restored.
  back: z.boolean().optional(),
};
/** What a canvas app read and wrote. A write ends with where it was saved, if it was. */
export const AppData = z.union([
  z.strictObject({ ...AppDataRead, revision: z.number() }),
  // Files have no revision: a token for what they held, and when they were read. `from`: the token
  // before it, when this app itself made all that is new since.
  z.strictObject({
    ...AppDataRead,
    token: z.string(),
    from: z.string().optional(),
    at: z.number(),
  }),
  z.strictObject({ kind: z.literal("write"), id: z.string() }),
  z.strictObject({
    kind: z.literal("wrote"),
    id: z.string(),
    saved: z
      .strictObject({
        dataset: z.string(),
        revision: z.number(),
        back: z.boolean().optional(),
        // A retry, which gets the revision of the write it repeats.
        replayed: z.boolean().optional(),
      })
      .optional(),
  }),
  // The newest arrival in a work summary it read.
  z.strictObject({ kind: z.literal("work"), id: z.number() }),
  // The files it runs.
  z.strictObject({ kind: z.literal("files"), digest: z.string() }),
]);
export type AppData = z.infer<typeof AppData>;
export const AppViewEvent = z.discriminatedUnion("kind", [
  CanvasInputEvent,
  z.object({ viewId: AppViewId, kind: z.literal("approval-ended") }).strict(),
  z.object({ viewId: AppViewId, kind: z.literal("session-ended") }).strict(),
  DownloadBlockedEvent,
  ExternalLinkEvent,
  z
    .object({
      viewId: AppViewId,
      kind: z.literal("app-notice"),
      message: appNoticeLine(200),
      detail: appNoticeLine(500).optional(),
    })
    .strict(),
  // The app showed nothing after an uncaught error, which `message` names as the app threw it.
  z.strictObject({
    viewId: AppViewId,
    kind: z.literal("app-crashed"),
    message: appNoticeLine(500),
  }),
  z.strictObject({ viewId: AppViewId, kind: z.literal("app-data"), data: AppData }),
  z.strictObject({ viewId: AppViewId, kind: z.literal("app-open-access") }),
  // A preview visitor signed in or out in the app, so the tab opens again as that visitor.
  z.strictObject({
    viewId: AppViewId,
    kind: z.literal("app-visitor"),
    visitor: AppViewVisitor.exclude(["b"]),
  }),
  z.strictObject({ viewId: AppViewId, kind: z.literal("live-reloaded") }),
  z.strictObject({ viewId: AppViewId, kind: z.literal("live-update-ready") }),
  z.strictObject({ viewId: AppViewId, kind: z.literal("live-needs-review") }),
  // A build's errors span lines.
  z.strictObject({
    viewId: AppViewId,
    kind: z.literal("live-error"),
    message: z.string().min(1).max(4000),
  }),
  z.strictObject({
    viewId: AppViewId,
    kind: z.literal("app-agent-setup"),
    agentId: z.string().min(1).optional(),
  }),
  z.strictObject({ viewId: AppViewId, kind: z.literal("app-open-chat"), channelId: z.string() }),
  z.strictObject({ viewId: AppViewId, kind: z.literal("app-open-file"), path: z.string() }),
  z.strictObject({
    viewId: AppViewId,
    kind: z.literal("app-open-collection"),
    datasetPath: z.string(),
    datasetId: z.uuid(),
    tableId: z.uuid(),
    history: z.boolean(),
    recordKey: z.string().min(1).max(4096).optional(),
  }),
  ViewShortcutEvent,
]);
export type AppViewEvent = z.infer<typeof AppViewEvent>;
// A web page on a canvas. It counts toward the window's guest limit with its apps.
export const BrowserViewProfile = z.enum(["default", "incognito"]);
const BrowserViewUrl = z.string().min(1).max(8192);
export const BrowserViewRequest = z.discriminatedUnion("action", [
  z.strictObject({
    ...AppViewTarget,
    action: z.literal("open"),
    canvasId: AppViewId,
    placementId: AppViewId,
    url: BrowserViewUrl,
    profile: BrowserViewProfile,
  }),
  z.strictObject({ ...AppViewTarget, action: z.literal("navigate"), url: BrowserViewUrl }),
  z.strictObject({
    ...AppViewTarget,
    action: z.enum(["close", "back", "forward", "reload", "stop", "toggleDevTools"]),
  }),
  // The person's answer to a page's sign-in prompt. Only the window that shows the page can send it.
  z.strictObject({
    ...AppViewTarget,
    action: z.literal("auth"),
    challengeId: AppViewId,
    username: z.string().max(1024).optional(),
    password: z.string().max(1024).optional(),
    cancel: z.boolean().optional(),
  }),
  // The window placed, showed or focused the page an agent asked for, or says why it could not.
  z.strictObject({
    workspaceId: WORKSPACE_ID,
    action: z.literal("hostAck"),
    requestId: AppViewId,
    placementId: AppViewId.optional(),
    error: z.string().max(500).optional(),
  }),
]);
export type BrowserViewRequest = z.infer<typeof BrowserViewRequest>;
export const BrowserViewResult = z.discriminatedUnion("kind", [
  // The <webview> asks for this partition once. Main swaps in the profile's own.
  z.strictObject({ kind: z.literal("opened"), viewId: AppViewId, partition: z.string() }),
  z.strictObject({ kind: z.literal("done"), viewId: AppViewId }),
]);
export type BrowserViewResult = z.infer<typeof BrowserViewResult>;
export const BrowserViewEvent = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("state"),
    viewId: AppViewId,
    url: z.string(),
    title: z.string(),
    loading: z.boolean(),
    canGoBack: z.boolean(),
    canGoForward: z.boolean(),
    failed: z.strictObject({ code: z.number().int(), description: z.string() }).nullable(),
    crashed: z.boolean(),
    profile: BrowserViewProfile,
    control: z.enum(["none", "human", "agent"]),
    // A server asked for a name and password. Only the person answers it.
    auth: z
      .strictObject({
        challengeId: AppViewId,
        host: z.string().max(200),
        realm: z.string().max(200),
      })
      .nullable(),
  }),
  // An agent asked this window to place a page on a canvas and show it, to check the person can see it and
  // optionally give it the keyboard, or to pause it.
  z.strictObject({
    kind: z.literal("host-open"),
    requestId: AppViewId,
    workspaceId: WORKSPACE_ID,
    canvasId: AppViewId,
    placementId: AppViewId.optional(),
    url: BrowserViewUrl,
    profile: BrowserViewProfile,
  }),
  z.strictObject({
    kind: z.literal("host-focus"),
    requestId: AppViewId,
    workspaceId: WORKSPACE_ID,
    canvasId: AppViewId,
    placementId: AppViewId,
    viewId: AppViewId,
    focus: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal("host-close"),
    workspaceId: WORKSPACE_ID,
    canvasId: AppViewId,
    placementId: AppViewId,
  }),
  CanvasInputEvent,
  // A link the page opened as a tab, to show beside its view.
  z.strictObject({
    kind: z.literal("open-link-beside"),
    viewId: AppViewId,
    url: z.string(),
    background: z.boolean(),
  }),
  DownloadBlockedEvent,
  ExternalLinkEvent,
  ViewShortcutEvent,
  // From the page's right-click menu. The selection is what Chromium reported, never read from the page.
  z.strictObject({
    kind: z.literal("context-action"),
    viewId: AppViewId,
    action: z.enum(["clip-to-note", "add-to-room-draft"]),
    selectionText: z.string().max(8192).optional(),
  }),
]);
export type BrowserViewEvent = z.infer<typeof BrowserViewEvent>;
// A window opens, themes and closes apps only in the workspace open in it.
const intakeHome = { workspaceId: WORKSPACE_ID };
const intakeDigest = z.string().regex(/^[a-f0-9]{64}$/);
const intakeField = z.strictObject({
  fieldId: z.string(),
  name: z.string(),
  required: z.boolean(),
  type: z.enum(["text", "number", "checkbox", "date", "url", "select", "multi-select"]).optional(),
  options: z.array(z.string()).optional(),
  hasDefault: z.boolean().optional(),
});
const intakeReview = z.strictObject({
  appRoot: SAFE_RELATIVE_PATH,
  listName: z.string(),
  action: z.string(),
  fields: z.array(intakeField),
  files: z.array(z.string()),
});
export const IntakeRequest = z.discriminatedUnion("action", [
  z.strictObject({ ...intakeHome, action: z.literal("list") }),
  z.strictObject({ ...intakeHome, action: z.literal("receive") }),
  z.strictObject({ ...intakeHome, action: z.literal("review"), appRoot: SAFE_RELATIVE_PATH }),
  z.strictObject({ ...intakeHome, action: z.literal("publish"), digest: intakeDigest }),
  z.strictObject({ ...intakeHome, action: z.literal("link"), deploymentId: z.uuid() }),
  z.strictObject({ ...intakeHome, action: z.literal("end"), deploymentId: z.uuid() }),
]);
export type IntakeRequest = z.infer<typeof IntakeRequest>;
export const IntakeResult = z.strictObject({
  account: z.strictObject({ serverUrl: z.string(), email: z.string() }).nullable(),
  items: z.array(
    intakeReview.extend({
      deploymentId: z.uuid(),
      digest: intakeDigest,
      serverUrl: z.string(),
      accountMatches: z.boolean(),
      phase: z.enum(["starting", "live", "draining"]),
      problem: z.string().optional(),
    }),
  ),
  review: intakeReview.extend({ digest: intakeDigest }).optional(),
  link: z.strictObject({ url: z.string().url(), publicationId: intakeDigest }).optional(),
});
export type IntakeResult = z.infer<typeof IntakeResult>;

export const appViewOperations = {
  publishIntake: {
    capabilityId: "app.intake.publish",
    channel: "desktop:publish-intake",
    payload: IntakeRequest,
    result: IntakeResult,
    guard: "active-workspace",
    scope: "workspace",
    inactiveMessage: "Open the original workspace to manage this published app.",
  },
  appView: {
    capabilityId: "app.view",
    channel: "desktop:app-view",
    payload: AppViewRequest,
    result: AppViewResult,
    guard: "active-workspace",
    scope: "workspace",
    inactiveMessage:
      "This app does not belong to this window's workspace. Open it from its workspace.",
  },
  // Only the window turns it on: no CLI or MCP route reaches this channel.
  setAppWorkSummary: {
    capabilityId: "app.work.summary.set",
    channel: "desktop:set-app-work-summary",
    payload: z.strictObject({
      workspaceId: WORKSPACE_ID,
      appRoot: z.string().min(1).max(1024),
      on: z.boolean(),
    }),
    guard: "active-workspace",
    scope: "workspace",
    inactiveMessage:
      "This app does not belong to this window's workspace. Open it from its workspace.",
  },
} as const satisfies OperationTable;
export const browserViewOperations = {
  browserView: {
    capabilityId: "browser.view",
    channel: "desktop:browser-view",
    payload: BrowserViewRequest,
    result: BrowserViewResult,
    guard: "active-workspace",
    scope: "workspace",
    inactiveMessage:
      "This web page does not belong to this window's workspace. Open it from its workspace.",
  },
} as const satisfies OperationTable;
export const appPreviewOperations = {
  appPreview: {
    capabilityId: "app.preview",
    channel: "desktop:app-preview",
    payload: AppPreviewRequest,
    result: AppPreviewResult,
    guard: "active-workspace",
    scope: "workspace",
    inactiveMessage: "Preview this app from its workspace window.",
  },
} as const satisfies OperationTable;

// One sandboxed HTML snapshot the renderer already holds, served to a frame in
// this window under an unguessable URL until it closes.
const VisualPreviewToken = z.string().regex(/^[0-9a-f]{64}$/);
export const VisualPreviewRequest = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("open"),
    workspaceId: WORKSPACE_ID,
    kind: z.enum(["file", "inline"]),
    html: z.string().max(2 * 1024 * 1024),
  }),
  // An .html file in the workspace, which main reads the way the file's tab does.
  z.strictObject({
    action: z.literal("openFile"),
    workspaceId: WORKSPACE_ID,
    path: SAFE_RELATIVE_PATH.refine((path) => /\.html?$/i.test(path), "path must be an .html file"),
  }),
  z.strictObject({
    action: z.literal("close"),
    workspaceId: WORKSPACE_ID,
    token: VisualPreviewToken,
  }),
]);
export type VisualPreviewRequest = z.infer<typeof VisualPreviewRequest>;
export const VisualPreviewResult = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("opened"),
    token: VisualPreviewToken,
    url: z.url(),
    // For a file, whether it loads anything from the web, which the frame blocks.
    offline: z.boolean().optional(),
  }),
  z.strictObject({ kind: z.literal("closed") }),
]);
export type VisualPreviewResult = z.infer<typeof VisualPreviewResult>;
// An attribute or stylesheet that loads from another site, which the frame's
// policy blocks.
const WEB_ASSET =
  /(?:\b(?:src|href|srcset|poster)\s*=\s*["']?|url\(\s*["']?|@import\s+["'])\s*(?:https?:)?\/\//i;
export const loadsFromWeb = (html: string) => WEB_ASSET.test(html);
export const visualPreviewOperations = {
  visualPreview: {
    capabilityId: "visual.preview",
    channel: "desktop:visual-preview",
    payload: VisualPreviewRequest,
    result: VisualPreviewResult,
    guard: "active-workspace",
    scope: "workspace",
    inactiveMessage: "Open this preview from its workspace window.",
  },
} as const satisfies OperationTable;

// How many paths one activity ping may name before it stops being a useful
// hint and the payload omits it ("refresh broadly", which makes the renderer
// reload every canvas and drop its file listing). Agents write tens to a few
// hundred files inside one 100 ms window, so the cap sits above those bursts
// while a ping stays a few KB. One constant for the schema, the broadcaster,
// and the capture aggregation. The daemon truncates each capture event at its
// own, smaller cap (MAX_EVENT_PATHS in crates/dohc-workspace-engine), and a
// truncated event still refreshes broadly.
export const MAX_ACTIVITY_EVENT_PATHS = 512;

// What one workspace-activity ping says happened. Main already filters the
// send by each window's active workspace, so `workspaceId` is context for a
// path-scoped refresh, not an authorization fact. Absent workspaceId = a
// global event (logout, registry change, daemon relaunch) delivered to every
// window. `paths` is a bounded hint from the daemon's capture payload; a
// batch too large to enumerate omits it and means "refresh broadly".
export const WorkspaceActivityEvent = z
  .object({
    workspaceId: z.string().min(1).optional(),
    paths: z.array(z.string()).max(MAX_ACTIVITY_EVENT_PATHS).optional(),
    // When a batch also held activity without paths, `paths` is omitted and
    // these name the files it did report.
    namedPaths: z.array(z.string()).max(MAX_ACTIVITY_EVENT_PATHS).optional(),
    pathSetChanged: z.boolean().optional(),
    summaryChanged: z.literal(true).optional(),
    chatChanged: z.literal(true).optional(),
    liveDocumentStopped: z.string().min(1).optional(),
    // The server holds a change this person's agent made to a share: pull it.
    pullShare: z.literal(true).optional(),
  })
  .strict();
export type WorkspaceActivityEvent = z.infer<typeof WorkspaceActivityEvent>;

// Shared by main's complete-listing cache and the renderer's activity
// debounce. Keeping this decision beside the event prevents either side from
// broadening its idea of a visible path without the other.
export function activityPathsAffectWorkspaceListing(
  paths: readonly string[],
  platform: NodeJS.Platform,
): boolean {
  return paths.some(
    (path) =>
      isWorkspaceVisibilityPolicyPath(path, platform) || !hasEngineIgnoredSegment(path, platform),
  );
}

export function isWorkspaceVisibilityPolicyPath(path: string, platform: NodeJS.Platform): boolean {
  return (platform === "win32" ? path.toLowerCase() : path) === ".dohc/visibility.toml";
}

// An activity ping must never be dropped on a schema failure: under-notifying is the staleness bug the channel exists to
// prevent. A malformed payload degrades to the global, payload-free ping.
export function parseWorkspaceActivityEventForIpc(value: unknown): WorkspaceActivityEvent {
  const parsed = WorkspaceActivityEvent.safeParse(value);
  return parsed.success ? parsed.data : {};
}

// Server login (device-authorization flow): the desktop shows a short
// code, the user approves in the system browser, the desktop polls. The
// session token never reaches the renderer — main stores it via safeStorage
// and the renderer only ever sees connection status + email.
export const OpenExternalUrlPayload = z.object({
  url: z.string().min(1).max(2048),
});
export type OpenExternalUrlPayload = z.infer<typeof OpenExternalUrlPayload>;

export const CloudLoginStartPayload = z
  .object({
    serverUrl: z.url().max(2048),
  })
  .strict();
export type CloudLoginStartPayload = z.infer<typeof CloudLoginStartPayload>;

export const CloudLoginStartResult = z.object({
  userCode: z.string().min(1),
  verificationUri: z.string().min(1),
  // Polls that name it answer only for this sign-in.
  attempt: z.number().int().nonnegative(),
});
export type CloudLoginStartResult = z.infer<typeof CloudLoginStartResult>;

export const CloudLoginPollPayload = z
  .object({ attempt: z.number().int().nonnegative().optional() })
  .strict();
export type CloudLoginPollPayload = z.infer<typeof CloudLoginPollPayload>;

export const CloudLoginPollResult = z.object({
  status: z.enum(["pending", "complete", "denied", "expired"]),
  email: z.string().optional(),
});
export type CloudLoginPollResult = z.infer<typeof CloudLoginPollResult>;

// Homes this account owns on its server that this computer hasn't opened.
export const CloudSyncedHomesResult = z.object({
  homes: z.array(
    z.object({
      workspaceId: z.string().min(1),
      name: z.string().nullable(),
      relayUrl: z.string(),
      pendingRoot: PATH_STRING.optional(),
    }),
  ),
});
export type CloudSyncedHomesResult = z.infer<typeof CloudSyncedHomesResult>;

export const CloudStatusPayload = z.object({
  workspaceId: WORKSPACE_ID.optional(),
});
export type CloudStatusPayload = z.infer<typeof CloudStatusPayload>;

/** Whose work the window shows, as main decides it: see workspaces/windowAccount.ts. */
export const WindowAccountAnswer = z.object({
  account: z.string().nullable(),
  expired: z.boolean(),
  relay: z.string().nullable(),
  changes: z.number().int().nonnegative(),
  answer: z.number().int().positive(),
});

export type WindowAccountAnswer = z.infer<typeof WindowAccountAnswer>;

export const CloudStatusResult = z.object({
  account: WindowAccountAnswer.optional(),
  ownPresentation: ActorPresentation.optional(),
  connected: z.boolean(),
  // The signed-in account (server and user id), as onCloudSessionChanged names it. Read from this computer.
  sessionKey: z.string().optional(),
  settled: z.boolean(),
  email: z.string().optional(),
  serverUrl: z.string().optional(),
  relayUrl: z.string().optional(),
  networkAccess: z.enum(["private", "public"]).optional(),
  // Local ownership is independent of the server account session.
  workspaceSyncOwned: z.boolean().optional(),
  // Whether the named workspace has cloud sync enabled (registry remote set).
  workspaceSynced: z.boolean().optional(),
  // The server that remote syncs with, signed in or not, so Share can name it.
  workspaceServerUrl: z.string().optional(),
  syncPause: WorkspaceSyncPauseStatus.optional(),
  // Whether that remote is pinned to the current signed-in account.
  workspaceSyncConnected: z.boolean().optional(),
  // A received share: false while an account other than the one that received it is signed in.
  joinedBySignedInAccount: z.boolean().optional(),
  workspaceSecretState: z
    .enum(["none", "protected-key-present", "protected-key-missing"])
    .optional(),
});
export type CloudStatusResult = z.infer<typeof CloudStatusResult>;

// The signed-in account's storage, homes and published apps against its plan.
// A null limit is unlimited. billingUrl is where the server operator manages plans.
const USAGE_COUNT = z.number().int().nonnegative();
export const CloudAccountUsage = z.object({
  planName: z.string().nullable(),
  storageBytes: USAGE_COUNT,
  storageLimitBytes: USAGE_COUNT.nullable(),
  workspaces: USAGE_COUNT,
  workspaceLimit: USAGE_COUNT.nullable(),
  publications: USAGE_COUNT,
  publicationLimit: USAGE_COUNT.nullable(),
  billingUrl: z
    .string()
    .url()
    .refine((value) => {
      const protocol = new URL(value).protocol;
      return protocol === "https:" || protocol === "http:";
    }, "billingUrl must use http or https")
    .nullable(),
});
export type CloudAccountUsage = z.infer<typeof CloudAccountUsage>;

export const CloudAccountUsageResult = z.discriminatedUnion("status", [
  z.object({ status: z.literal("signed-out") }),
  z.object({ status: z.literal("unavailable") }),
  z.object({ status: z.literal("available"), usage: CloudAccountUsage }),
]);
export type CloudAccountUsageResult = z.infer<typeof CloudAccountUsageResult>;

// One of the account's sign-ins, as its server lists it. It never carries a token.
export const AccountDevice = z.object({
  sessionId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u),
  createdAtMs: z.number().int().nonnegative(),
  client: z.string().max(1024).nullable(),
  // Null from a server older than this field.
  kind: z.enum(["phone", "desktop", "browser"]).nullable().catch(null),
  current: z.boolean(),
});
export type AccountDevice = z.infer<typeof AccountDevice>;

// Both requests name the account the window shows, so an answer or a removal never crosses to another one.
export const AccountDevicesRequest = z.object({ sessionKey: z.string().min(1) }).strict();
export type AccountDevicesRequest = z.infer<typeof AccountDevicesRequest>;
export const AccountDevicesResult = z.discriminatedUnion("status", [
  z.object({ status: z.literal("signed-out") }),
  z.object({ status: z.literal("unavailable") }),
  z.object({ status: z.literal("available"), devices: z.array(AccountDevice) }),
]);
export type AccountDevicesResult = z.infer<typeof AccountDevicesResult>;

export const AccountDeviceRemoveRequest = AccountDevicesRequest.extend({
  sessionId: AccountDevice.shape.sessionId,
}).strict();
export type AccountDeviceRemoveRequest = z.infer<typeof AccountDeviceRemoveRequest>;
export const AccountDeviceRemoveResult = z.discriminatedUnion("status", [
  z.object({ status: z.literal("removed") }),
  z.object({ status: z.literal("signed-out") }),
  // The list as read after the failure, or null when that read failed too.
  z.object({ status: z.literal("not-removed"), devices: z.array(AccountDevice).nullable() }),
]);
export type AccountDeviceRemoveResult = z.infer<typeof AccountDeviceRemoveResult>;

// Set while the handoff is a canvas invitation rather than a share link.
const CanvasInvitationHandoff = z
  .object({
    serverUrl: z.string().min(1).max(2048),
    // The signed-in account it was looked up for.
    email: z.string().min(1).max(320).optional(),
  })
  .strict();

export const ShareHandoffStatus = z.discriminatedUnion("status", [
  z.object({ status: z.literal("idle") }).strict(),
  z
    .object({
      status: z.literal("waiting-for-sign-in"),
      statusId: OPAQUE_ID,
      invitation: CanvasInvitationHandoff.optional(),
    })
    .strict(),
  z
    .object({
      status: z.literal("waiting-for-acceptance"),
      statusId: OPAQUE_ID,
      email: z.string().min(1).max(320),
    })
    .strict(),
  z.object({ status: z.literal("redeeming"), statusId: OPAQUE_ID }).strict(),
  z
    .object({
      status: z.literal("failed-wrong-server"),
      statusId: OPAQUE_ID,
      linkRelayUrl: z.string().min(1).max(2048),
      invitation: CanvasInvitationHandoff.optional(),
    })
    .strict(),
  z
    .object({
      status: z.literal("failed-refused"),
      statusId: OPAQUE_ID,
    })
    .strict(),
  z
    .object({
      status: z.literal("failed-busy"),
      statusId: OPAQUE_ID,
    })
    .strict(),
  z
    .object({
      status: z.literal("failed-network"),
      statusId: OPAQUE_ID,
    })
    .strict(),
  z
    .object({
      status: z.literal("done"),
      statusId: OPAQUE_ID,
      shareId: OPAQUE_ID,
      invitation: CanvasInvitationHandoff.optional(),
    })
    .strict(),
]);
export type ShareHandoffStatus = z.infer<typeof ShareHandoffStatus>;

export const AcceptShareHandoffPayload = z.object({ statusId: OPAQUE_ID }).strict();
export type AcceptShareHandoffPayload = z.infer<typeof AcceptShareHandoffPayload>;

export const DismissShareHandoffPayload = z.object({ statusId: OPAQUE_ID }).strict();
export type DismissShareHandoffPayload = z.infer<typeof DismissShareHandoffPayload>;

export const CloudEnableSyncPayload = z.object({
  workspaceId: WORKSPACE_ID,
  passphrase: z.string().optional(),
  loginAttempt: z.number().int().positive().optional(),
  // A precondition on the account shown in Settings. Main still derives the owner.
  expectedSessionKey: z.string().optional(),
});
export type CloudEnableSyncPayload = z.infer<typeof CloudEnableSyncPayload>;

// Main derives the workspace from the requesting window.
export const CloudStopSyncPayload = z.void();
export type CloudStopSyncPayload = z.infer<typeof CloudStopSyncPayload>;

export const CloudStopSyncResult = z
  .object({
    workspaceId: WORKSPACE_ID,
    workspaceSynced: z.literal(false),
    syncPause: WorkspaceSyncPauseStatus.optional(),
    status: SyncStatusResult,
  })
  .strict();
export type CloudStopSyncResult = z.infer<typeof CloudStopSyncResult>;

export const workspaceSyncOperations = {
  cloudStopSync: {
    capabilityId: "workspace.sync.stop",
    channel: "desktop:cloud-stop-sync",
    payload: CloudStopSyncPayload,
    result: CloudStopSyncResult,
    guard: "trusted-sender",
    scope: "workspace",
    handlerCheck: {
      check: "withRendererWorkspaceOperation",
      reason:
        "Main derives the workspace from the sending window and fences its physical attachment and renderer session.",
    },
  },
} as const satisfies OperationTable;

// The same join handles a home picked by name and a pasted code. The session
// stamp only rejects stale choices. Main supplies the account and relay.
export const CloudJoinWorkspacePayload = z.object({
  sessionKey: z.string().min(1),
  syncCode: z.string().min(1).max(4096),
  rootPath: z.string().min(1).max(4096).optional(),
  preferredName: z.string().max(4096).optional(),
  resume: z.literal(true).optional(),
  passphrase: z.string().max(4096).optional(),
});
export type CloudJoinWorkspacePayload = z.infer<typeof CloudJoinWorkspacePayload>;

export const CloudJoinWorkspaceResult = z.union([
  z.object({ workspace: WorkspaceSummary }),
  z.object({ pendingRoot: PATH_STRING }),
]);
export type CloudJoinWorkspaceResult = z.infer<typeof CloudJoinWorkspaceResult>;

export const RelayShareSelector = z.object({
  paths: z.array(PATH_STRING).max(100),
  versionId: SHARE_VERSION_ID.nullable(),
  // The folders of the Document Collections a canvas share includes.
  collections: z.array(PATH_STRING).max(MAX_CANVAS_SHARE_LISTS).optional(),
});
export type RelayShareSelector = z.infer<typeof RelayShareSelector>;

const RelayShareReadableState = z.object({
  selector: RelayShareSelector,
  access: SHARE_ACCESS,
  damaged: z.never().optional(),
});

const RelayShareDamagedState = z.object({
  selector: z.null(),
  // Damage reports carry the raw stored value so Settings can keep the
  // reverse path available without treating that value as authority.
  access: z.string().max(64),
  damaged: z.literal(true),
});

const RelayShareGrantedRowBase = z.object({
  subjectName: z.string().max(320).nullable().optional(),
  sharerName: z.string().max(320).nullable().optional(),
  shareId: OPAQUE_ID,
  // The workspace coordinate. This device need not have that workspace in
  // its local registry.
  workspaceId: z.string().min(1).max(256),
  // null for a pending email invite (an addressed email that has no dohc
  // account yet); the recipientEmail carries who it was shared with.
  recipientUserId: z.string().min(1).max(256).nullable(),
  recipientEmail: EMAIL_STRING.nullable(),
  grantId: OPAQUE_ID,
  generation: z.number().int().min(1),
  createdAtMs: z.number().int().nonnegative(),
  revokedAtMs: z.number().int().nonnegative().nullable(),
  shareCode: z.string().min(1).max(4096),
  browserInvitationUrl: z.string().url().max(4096).optional(),
});

export const RelayShareGrantedRow = z.union([
  RelayShareGrantedRowBase.extend(RelayShareReadableState.shape),
  RelayShareGrantedRowBase.extend(RelayShareDamagedState.shape),
]);
export type RelayShareGrantedRow = z.infer<typeof RelayShareGrantedRow>;

// A path/version share granted TO this account (the receive side). The
// relay deliberately omits the granter's workspace id; the selector and
// granter identity are all a recipient ever sees.
const RelayShareReceivedRowBase = z.object({
  subjectName: z.string().max(320).nullable().optional(),
  sharerName: z.string().max(320).nullable().optional(),
  shareId: OPAQUE_ID,
  granterEmail: EMAIL_STRING.nullable(),
  genericChatWritable: z.boolean(),
  // The share of the canvas's Room. Present only when the share is a canvas.
  roomShareId: OPAQUE_ID.optional(),
  grantId: OPAQUE_ID,
  generation: z.number().int().min(1),
  createdAtMs: z.number().int().nonnegative(),
  shareCode: z.string().min(1).max(4096),
});

export const RelayShareReceivedRow = z.union([
  RelayShareReceivedRowBase.extend(RelayShareReadableState.shape),
  RelayShareReceivedRowBase.extend(RelayShareDamagedState.shape),
]);
export type RelayShareReceivedRow = z.infer<typeof RelayShareReceivedRow>;

export const GetRelayReceivedSharePayload = z
  .object({
    shareId: OPAQUE_ID,
  })
  .strict();
export type GetRelayReceivedSharePayload = z.infer<typeof GetRelayReceivedSharePayload>;

export const GetRelayReceivedShareResult = z.union([
  z
    .object({
      found: z.literal(false),
      // Present when the authenticated exact lookup confirms owner removal.
      removed: z
        .object({
          message: z.string().min(1).max(500),
          removedAtMs: z.number().int().nonnegative().optional(),
        })
        .strict()
        .optional(),
    })
    .strict(),
  z
    .object({
      found: z.literal(true),
      share: RelayShareReceivedRow,
    })
    .strict(),
  // A Group or a direct message. It opens in Chats, where the person joins
  // it into a workspace of their own, rather than as a share of files.
  z
    .object({
      found: z.literal(true),
      chats: z.literal(true),
    })
    .strict(),
]);
export type GetRelayReceivedShareResult = z.infer<typeof GetRelayReceivedShareResult>;

// A grant the owner removed from this account. The relay keeps the row apart
// from `received`, which stays active-only, and words the reason itself.
export const RelayShareRemovedRow = z.object({
  shareId: OPAQUE_ID,
  grantId: OPAQUE_ID,
  message: z.string().min(1).max(500),
  removedAtMs: z.number().int().nonnegative(),
});
export type RelayShareRemovedRow = z.infer<typeof RelayShareRemovedRow>;

export const ListRelaySharesResult = z.object({
  granted: z.array(RelayShareGrantedRow).max(1000),
  // Path/version shares and memberships addressed to this account (chat
  // grants are listed through listChatChannelShares).
  received: z.array(RelayShareReceivedRow).max(1000).default([]),
  removed: z.array(RelayShareRemovedRow).max(1000).default([]),
});
export type ListRelaySharesResult = z.infer<typeof ListRelaySharesResult>;

export const CreateRelaySharePayload = z.object({
  workspaceId: WORKSPACE_ID,
  recipientEmail: EMAIL_STRING,
  paths: z.array(PATH_STRING).min(1).max(100).optional(),
  versionId: SHARE_VERSION_ID.optional(),
  // Required. There is no default at either boundary: the relay
  // refuses a create that names no level, and so does this one. A caller that
  // sends nothing has not chosen `view`, it has failed to say what the share
  // grants.
  access: SHARE_ACCESS,
  // Sharing a canvas (ADR 0023): `paths` names its folder, and the relay adds
  // its Room and the lists the owner included, each with the operations chosen.
  canvas: z
    .object({
      channelWireId: z.string().min(1).max(256),
      subjectName: z.string().min(1).max(1000),
      lists: z
        .array(
          z
            .object({
              datasetId: OPAQUE_ID,
              operationIds: z.array(OPAQUE_ID).min(1).max(128),
              revision: z.number().int().positive(),
              revisionSha256: z.string().regex(/^[0-9a-f]{64}$/),
            })
            .strict(),
        )
        .max(MAX_CANVAS_SHARE_LISTS),
      // The folders of the Document Collections it includes. Absent when none,
      // since an older server refuses a key it doesn't know.
      collections: z.array(PATH_STRING).min(1).max(MAX_CANVAS_SHARE_LISTS).optional(),
    })
    .strict()
    .optional(),
});
export type CreateRelaySharePayload = z.infer<typeof CreateRelaySharePayload>;

export const InvitationEmail = z.enum(["sent", "unavailable", "limit", "failed"]);
export const InvitationEmailLimit = z.object({
  limit: z.number().int().positive(),
  windowHours: z.number().int().positive(),
  sent: z.number().int().nonnegative(),
});

export const SharedDocumentLists = z
  .array(z.object({ path: PATH_STRING, records: z.number().int().nonnegative() }))
  .max(MAX_CANVAS_SHARE_LISTS);

export const CreateRelayShareResult = z.object({
  shareId: OPAQUE_ID,
  grantId: OPAQUE_ID,
  browserInvitationUrl: z.string().url().max(4096).optional(),
  canvasInvitationUrl: z.string().url().max(4096).optional(),
  shareCode: z.string().min(1).max(4096),
  recipientEmail: EMAIL_STRING,
  invitationEmail: InvitationEmail,
  invitationEmailLimit: InvitationEmailLimit.optional(),
  // The Document Collections that went along, with the records the server holds for each.
  collections: SharedDocumentLists.optional(),
});
export type CreateRelayShareResult = z.infer<typeof CreateRelayShareResult>;

export const RevokeRelaySharePayload = z.object({
  shareId: OPAQUE_ID,
});

export const LeaveRelaySharePayload = z.object({ shareId: OPAQUE_ID, ended: z.boolean() }).strict();
export type LeaveRelaySharePayload = z.infer<typeof LeaveRelaySharePayload>;

export const LeaveRelayShareResult = z.object({ left: z.boolean() }).strict();
export type LeaveRelayShareResult = z.infer<typeof LeaveRelayShareResult>;

export const RelayShareLeaveResponse = LeaveRelayShareResult.extend({
  ok: z.literal(true),
}).strict();
export type RevokeRelaySharePayload = z.infer<typeof RevokeRelaySharePayload>;

// The relay's receipt for a removal it can put back. It restores the grants
// the removal ended, as they were; it never makes a new grant or link. The
// relay forgets the receipt at `expiresAtMs`, 10 minutes after the removal.
export const RelayShareUndoReceipt = z
  .object({
    undoId: z.string().min(1).max(256),
    expiresAtMs: z.number().int().nonnegative(),
  })
  .strict();
export type RelayShareUndoReceipt = z.infer<typeof RelayShareUndoReceipt>;

export const RevokeRelayShareResult = z.object({ undo: RelayShareUndoReceipt.optional() }).strict();
export type RevokeRelayShareResult = z.infer<typeof RevokeRelayShareResult>;

export const RelayShareRevokeResponse = z.object({
  ok: z.literal(true),
  undo: RelayShareUndoReceipt.optional(),
});

export const UndoRelaySharePayload = z
  .object({
    // The workspace the removal came from.
    workspaceId: WORKSPACE_ID,
    shareId: OPAQUE_ID,
    undoId: RelayShareUndoReceipt.shape.undoId,
  })
  .strict();
export type UndoRelaySharePayload = z.infer<typeof UndoRelaySharePayload>;

export const UndoRelayShareResult = z.object({ shareId: OPAQUE_ID }).strict();
export type UndoRelayShareResult = z.infer<typeof UndoRelayShareResult>;

export const RelayShareUndoResponse = z.object({
  ok: z.literal(true),
  shareId: OPAQUE_ID,
});

const RELAY_SHARE_LINK_ACCESS = z.enum(["view", "comment", "edit"]);

// The main process creates the share and its first link together. The
// renderer must name the exact public level; there is no default at this
// boundary once Comment exists.
export const CreateRelayShareLinkPayload = z.union([
  z
    .object({
      workspaceId: WORKSPACE_ID,
      paths: z.array(PATH_STRING).min(1).max(100),
      versionId: z.never().optional(),
      access: RELAY_SHARE_LINK_ACCESS,
    })
    .strict(),
  z
    .object({
      workspaceId: WORKSPACE_ID,
      paths: z.never().optional(),
      versionId: SHARE_VERSION_ID,
      access: z.enum(["view", "comment"]),
    })
    .strict(),
]);
export type CreateRelayShareLinkPayload = z.infer<typeof CreateRelayShareLinkPayload>;

const RELAY_SHARE_LINK_URL = z.url().max(4096);

export const CreateRelayShareLinkResult = z.object({
  shareId: OPAQUE_ID,
  grantId: OPAQUE_ID,
  url: RELAY_SHARE_LINK_URL,
});
export type CreateRelayShareLinkResult = z.infer<typeof CreateRelayShareLinkResult>;

export const AddRelayShareLinkPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    shareId: OPAQUE_ID,
    access: RELAY_SHARE_LINK_ACCESS,
  })
  .strict();
export type AddRelayShareLinkPayload = z.infer<typeof AddRelayShareLinkPayload>;

export const AddRelayShareLinkResult = CreateRelayShareLinkResult;
export type AddRelayShareLinkResult = z.infer<typeof AddRelayShareLinkResult>;

const RELAY_SHARE_LINK_CURSOR = z.string().min(1).max(1024);

export const ListRelayShareLinksPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    cursor: RELAY_SHARE_LINK_CURSOR.optional(),
    independentGrantCursor: RELAY_SHARE_LINK_CURSOR.optional(),
  })
  .strict();
export type ListRelayShareLinksPayload = z.infer<typeof ListRelayShareLinksPayload>;

export const RelayShareLinkDependent = z.object({
  grantId: OPAQUE_ID,
  recipientUserId: z.string().min(1).max(256).nullable(),
  recipientEmail: EMAIL_STRING.nullable(),
  access: SHARE_ACCESS,
  generation: z.number().int().min(1),
  createdAtMs: z.number().int().nonnegative(),
});
export type RelayShareLinkDependent = z.infer<typeof RelayShareLinkDependent>;

const RelayShareLinkRowBase = z.object({
  subjectName: z.string().nullable().optional(),
  url: z.string().url().max(4096).nullable(),
  shareId: OPAQUE_ID,
  grantId: OPAQUE_ID,
  generation: z.number().int().min(1),
  status: z.enum(["active", "revoked"]),
  createdAtMs: z.number().int().nonnegative(),
  revokedAtMs: z.number().int().nonnegative().nullable(),
  lastUsedAtMs: z.number().int().nonnegative().nullable(),
  urlIssuedAtMs: z.number().int().nonnegative().nullable(),
  creationProvenance: z
    .object({
      agent: PublicationAgent.nullable(),
      selector: z.unknown(),
      access: z.string(),
      subjectName: z.string().nullable(),
    })
    .optional(),
  dependents: z.array(RelayShareLinkDependent).max(1000),
});

export const RelayShareLinkRow = z.union([
  RelayShareLinkRowBase.extend({
    selector: RelayShareSelector,
    access: SHARE_ACCESS,
    damaged: z.never().optional(),
  }),
  RelayShareLinkRowBase.extend({
    selector: z.null(),
    access: z.string().max(64),
    damaged: z.literal(true),
  }),
]);
export type RelayShareLinkRow = z.infer<typeof RelayShareLinkRow>;

export const RelayShareLinkIndependentGrant = z.object({
  shareId: OPAQUE_ID,
  grantId: OPAQUE_ID,
  recipientUserId: z.string().min(1).max(256).nullable(),
  recipientEmail: EMAIL_STRING.nullable(),
  access: SHARE_ACCESS,
});
export type RelayShareLinkIndependentGrant = z.infer<typeof RelayShareLinkIndependentGrant>;

export const ListRelayShareLinksResult = z.object({
  supportedLinkAccess: z.union([
    z.tuple([z.literal("view"), z.literal("comment")]),
    z.tuple([z.literal("view"), z.literal("comment"), z.literal("edit")]),
  ]),
  preservesUrlOnWiden: z.boolean().optional(),
  links: z.array(RelayShareLinkRow).max(1000),
  independentGrants: z.array(RelayShareLinkIndependentGrant).max(1000),
  nextCursor: RELAY_SHARE_LINK_CURSOR.optional(),
  nextIndependentGrantCursor: RELAY_SHARE_LINK_CURSOR.optional(),
});
export type ListRelayShareLinksResult = z.infer<typeof ListRelayShareLinksResult>;

const RelayShareLinkMutationPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    shareId: OPAQUE_ID,
    grantId: OPAQUE_ID,
    expectedDependentGrantIds: z.array(OPAQUE_ID).max(1000),
  })
  .strict();

export const RotateRelayShareLinkPayload = RelayShareLinkMutationPayload;
export type RotateRelayShareLinkPayload = z.infer<typeof RotateRelayShareLinkPayload>;

export const RevokeRelayShareLinkPayload = RelayShareLinkMutationPayload;
export type RevokeRelayShareLinkPayload = z.infer<typeof RevokeRelayShareLinkPayload>;

export const RetuneRelayShareLinkPayload = RelayShareLinkMutationPayload.extend({
  access: RELAY_SHARE_LINK_ACCESS,
  preserveUrl: z.boolean().optional(),
});
export type RetuneRelayShareLinkPayload = z.infer<typeof RetuneRelayShareLinkPayload>;

export const RelayShareLinkDependentConflict = z.object({
  ok: z.literal(false),
  code: z.literal("dependents_changed"),
  dependents: z.array(RelayShareLinkDependent).max(1000),
});
export type RelayShareLinkDependentConflict = z.infer<typeof RelayShareLinkDependentConflict>;

export const RelayShareLinkCreateResponse = CreateRelayShareLinkResult.extend({
  ok: z.literal(true),
});

export const RelayShareLinkListResponse = ListRelayShareLinksResult.extend({
  ok: z.literal(true),
});

export const RelayShareLinkRotateResponse = z.object({
  ok: z.literal(true),
  url: RELAY_SHARE_LINK_URL,
});

export const RelayShareLinkRetuneWidenResponse = z
  .object({
    ok: z.literal(true),
    access: SHARE_ACCESS.refine((access) => shareAccessRank(access) > shareAccessRank("view")),
    url: RELAY_SHARE_LINK_URL.optional(),
    direction: z.literal("widened").optional(),
  })
  .refine((value) => value.url !== undefined || value.direction === "widened");

export const RelayShareLinkRetuneNarrowResponse = z.object({
  ok: z.literal(true),
  access: SHARE_ACCESS,
  url: z.never().optional(),
  direction: z.literal("narrowed").optional(),
});

export const RelayShareLinkEndResponse = z.object({
  ok: z.literal(true),
  undo: RelayShareUndoReceipt,
});

const RelayShareLinkDependentsChangedOutcome = z
  .object({
    outcome: z.literal("dependents-changed"),
    dependents: z.array(RelayShareLinkDependent).max(1000),
  })
  .strict();

export const RotateRelayShareLinkResult = z.discriminatedUnion("outcome", [
  z
    .object({
      outcome: z.literal("rotated"),
      url: RELAY_SHARE_LINK_URL,
    })
    .strict(),
  RelayShareLinkDependentsChangedOutcome,
]);
export type RotateRelayShareLinkResult = z.infer<typeof RotateRelayShareLinkResult>;

export const RetuneRelayShareLinkResult = z.discriminatedUnion("outcome", [
  z
    .object({
      outcome: z.literal("widened"),
      url: RELAY_SHARE_LINK_URL.optional(),
    })
    .strict(),
  z.object({ outcome: z.literal("narrowed") }).strict(),
  RelayShareLinkDependentsChangedOutcome,
]);
export type RetuneRelayShareLinkResult = z.infer<typeof RetuneRelayShareLinkResult>;

export const RevokeRelayShareLinkResult = z.discriminatedUnion("outcome", [
  z.object({ outcome: z.literal("ended"), undo: RelayShareUndoReceipt }).strict(),
  RelayShareLinkDependentsChangedOutcome,
]);
export type RevokeRelayShareLinkResult = z.infer<typeof RevokeRelayShareLinkResult>;

// The window, the CLI, and MCP share these contracts. The window's payload
// also names its workspace, which main checks against the window.
export const ListRelayShareLinkAgentsPayload = ShareLinkAgentsInput.extend({
  workspaceId: WORKSPACE_ID,
}).strict();
export type ListRelayShareLinkAgentsPayload = z.infer<typeof ListRelayShareLinkAgentsPayload>;

export const RelayShareLinkAgentsResponse = z.object({
  ok: z.literal(true),
  agents: z.array(RelayShareLinkAgent.extend({ status: z.literal("active") })).max(50),
  nextCursor: RELAY_SHARE_LINK_CURSOR.nullable(),
});

export const DisconnectRelayShareLinkAgentPayload = ShareLinkAgentDisconnectInput.extend({
  workspaceId: WORKSPACE_ID,
}).strict();
export type DisconnectRelayShareLinkAgentPayload = z.infer<
  typeof DisconnectRelayShareLinkAgentPayload
>;

// Disconnect is idempotent while the link is active: a connection already
// disconnected, or retired by Reset link or by widening the link, answers with
// its row. Once End link has ended the link, the relay answers 404, as for
// any link this owner does not hold, and End has already retired its agents.
export const RelayShareLinkAgentDisconnectResponse = z.object({
  ok: z.literal(true),
  agent: RelayShareLinkAgent.extend({ status: z.enum(["disconnected", "retired"]) }),
});

const RELAY_SHARE_DISCUSSION_CURSOR = z
  .string()
  .min(1)
  .max(1_024)
  .regex(/^[A-Za-z0-9_-]+$/u, "discussion cursor must be base64url");
const RELAY_SHARE_DISCUSSION_HANDLE = z.string().min(1).max(512);
const RELAY_SHARE_DISCUSSION_DISPLAY_NAME = z.string().min(1).max(512);
const RELAY_SHARE_DISCUSSION_BODY = z.string().superRefine((body, ctx) => {
  if (normalizeShareDiscussionBody(body) !== null) return;
  ctx.addIssue({
    code: "custom",
    message: "discussion body exceeds the relay limit",
  });
});
const RELAY_SHARE_DISCUSSION_IDEMPOTENCY_KEY = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[\x20-\x7e]+$/u, "idempotency key must be printable ASCII");

const RelayShareDiscussionNamedAuthor = z
  .object({
    kind: z.literal("named"),
    displayName: RELAY_SHARE_DISCUSSION_DISPLAY_NAME,
  })
  .strict();
const RelayShareDiscussionLinkAuthor = z
  .object({
    kind: z.literal("link"),
    displayName: RELAY_SHARE_DISCUSSION_DISPLAY_NAME,
    unverified: z.literal(true),
  })
  .strict();
const RelayShareDiscussionLinkModeration = z
  .object({
    linkGrantId: RELAY_SHARE_DISCUSSION_HANDLE,
    linkPrincipalId: RELAY_SHARE_DISCUSSION_HANDLE,
    blocked: z.boolean(),
  })
  .strict();
const RelayShareDiscussionMessageBase = {
  messageId: RELAY_SHARE_DISCUSSION_HANDLE,
  createdAtMs: z.number().int().nonnegative(),
};

export const RelayShareDiscussionMessage = z.union([
  z
    .object({
      ...RelayShareDiscussionMessageBase,
      deleted: z.literal(false),
      body: RELAY_SHARE_DISCUSSION_BODY,
      author: RelayShareDiscussionNamedAuthor,
    })
    .strict(),
  z
    .object({
      ...RelayShareDiscussionMessageBase,
      deleted: z.literal(false),
      body: RELAY_SHARE_DISCUSSION_BODY,
      author: RelayShareDiscussionLinkAuthor,
      moderation: RelayShareDiscussionLinkModeration,
    })
    .strict(),
  z
    .object({
      ...RelayShareDiscussionMessageBase,
      deleted: z.literal(true),
      author: RelayShareDiscussionNamedAuthor,
    })
    .strict(),
  z
    .object({
      ...RelayShareDiscussionMessageBase,
      deleted: z.literal(true),
      author: RelayShareDiscussionLinkAuthor,
      moderation: RelayShareDiscussionLinkModeration,
    })
    .strict(),
]);
export type RelayShareDiscussionMessage = z.infer<typeof RelayShareDiscussionMessage>;

export const ListRelayShareDiscussionPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    shareId: OPAQUE_ID,
    direction: z.literal("newest-first"),
    cursor: RELAY_SHARE_DISCUSSION_CURSOR.optional(),
  })
  .strict();
export type ListRelayShareDiscussionPayload = z.infer<typeof ListRelayShareDiscussionPayload>;

export const ListRelayShareDiscussionResult = z
  .object({
    activityRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    linkCommentsPaused: z.boolean(),
    messages: z.array(RelayShareDiscussionMessage).max(100),
    nextCursor: RELAY_SHARE_DISCUSSION_CURSOR.nullable(),
  })
  .strict();
export type ListRelayShareDiscussionResult = z.infer<typeof ListRelayShareDiscussionResult>;

export const RelayShareDiscussionPageResponse = ListRelayShareDiscussionResult.extend({
  ok: z.literal(true),
}).strict();

const RelayShareDiscussionActivityPrincipal = z
  .object({
    principalId: RELAY_SHARE_DISCUSSION_HANDLE,
    blocked: z.boolean(),
  })
  .strict();

export const PollRelayShareDiscussionActivityPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    shareId: OPAQUE_ID,
    since: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    hold: z.number().int().min(0).max(30_000),
    limit: z.number().int().min(1).max(100),
    pollId: z.uuid(),
  })
  .strict();
export type PollRelayShareDiscussionActivityPayload = z.infer<
  typeof PollRelayShareDiscussionActivityPayload
>;

const RelayShareDiscussionActivityResultShape = {
  latestRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  cursorRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  hasMore: z.boolean(),
  messages: z.array(RelayShareDiscussionMessage).max(100),
  principals: z.array(RelayShareDiscussionActivityPrincipal).max(100),
  linkCommentsPaused: z.boolean(),
};

function relayShareDiscussionActivityCursorMatchesProgress(result: {
  latestRevision: number;
  cursorRevision: number;
  hasMore: boolean;
}): boolean {
  return result.hasMore
    ? result.cursorRevision < result.latestRevision
    : result.cursorRevision === result.latestRevision;
}

const RELAY_SHARE_DISCUSSION_ACTIVITY_CURSOR_ISSUE = {
  message: "activity cursor must match the progress flag",
  path: ["cursorRevision"],
};

export const PollRelayShareDiscussionActivityResult = z
  .object(RelayShareDiscussionActivityResultShape)
  .strict()
  .refine(
    relayShareDiscussionActivityCursorMatchesProgress,
    RELAY_SHARE_DISCUSSION_ACTIVITY_CURSOR_ISSUE,
  );
export type PollRelayShareDiscussionActivityResult = z.infer<
  typeof PollRelayShareDiscussionActivityResult
>;

export const RelayShareDiscussionActivityResponse = z
  .object({ ok: z.literal(true), ...RelayShareDiscussionActivityResultShape })
  .strict()
  .refine(
    relayShareDiscussionActivityCursorMatchesProgress,
    RELAY_SHARE_DISCUSSION_ACTIVITY_CURSOR_ISSUE,
  );

export const CancelRelayShareDiscussionActivityPayload = z.object({ pollId: z.uuid() }).strict();
export type CancelRelayShareDiscussionActivityPayload = z.infer<
  typeof CancelRelayShareDiscussionActivityPayload
>;

export const AppendRelayShareDiscussionPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    shareId: OPAQUE_ID,
    body: RELAY_SHARE_DISCUSSION_BODY,
    idempotencyKey: RELAY_SHARE_DISCUSSION_IDEMPOTENCY_KEY,
  })
  .strict();
export type AppendRelayShareDiscussionPayload = z.infer<typeof AppendRelayShareDiscussionPayload>;

export const AppendRelayShareDiscussionResult = z
  .object({ message: RelayShareDiscussionMessage })
  .strict();
export type AppendRelayShareDiscussionResult = z.infer<typeof AppendRelayShareDiscussionResult>;

export const RelayShareDiscussionAppendResponse = AppendRelayShareDiscussionResult.extend({
  ok: z.literal(true),
}).strict();

const RelayShareDiscussionTargetPayload = z
  .object({ workspaceId: WORKSPACE_ID, shareId: OPAQUE_ID })
  .strict();

export const DeleteRelayShareDiscussionMessagePayload = RelayShareDiscussionTargetPayload.extend({
  messageId: RELAY_SHARE_DISCUSSION_HANDLE,
});
export type DeleteRelayShareDiscussionMessagePayload = z.infer<
  typeof DeleteRelayShareDiscussionMessagePayload
>;

export const BlockRelayShareDiscussionPrincipalPayload = RelayShareDiscussionTargetPayload.extend({
  principalId: RELAY_SHARE_DISCUSSION_HANDLE,
});
export type BlockRelayShareDiscussionPrincipalPayload = z.infer<
  typeof BlockRelayShareDiscussionPrincipalPayload
>;

export const UnblockRelayShareDiscussionPrincipalPayload =
  BlockRelayShareDiscussionPrincipalPayload;
export type UnblockRelayShareDiscussionPrincipalPayload = z.infer<
  typeof UnblockRelayShareDiscussionPrincipalPayload
>;

export const PauseRelayShareDiscussionPayload = RelayShareDiscussionTargetPayload;
export type PauseRelayShareDiscussionPayload = z.infer<typeof PauseRelayShareDiscussionPayload>;

export const ResumeRelayShareDiscussionPayload = RelayShareDiscussionTargetPayload;
export type ResumeRelayShareDiscussionPayload = z.infer<typeof ResumeRelayShareDiscussionPayload>;

const RelayShareDiscussionDeleteTombstone = z
  .object({
    messageId: RELAY_SHARE_DISCUSSION_HANDLE,
    createdAtMs: z.number().int().nonnegative(),
    deleted: z.literal(true),
  })
  .strict();

export const DeleteRelayShareDiscussionMessageResult = z
  .object({ message: RelayShareDiscussionDeleteTombstone })
  .strict();
export type DeleteRelayShareDiscussionMessageResult = z.infer<
  typeof DeleteRelayShareDiscussionMessageResult
>;

export const RelayShareDiscussionDeleteResponse = DeleteRelayShareDiscussionMessageResult.extend({
  ok: z.literal(true),
}).strict();

export const BlockRelayShareDiscussionPrincipalResult = z
  .object({ blocked: z.literal(true) })
  .strict();
export type BlockRelayShareDiscussionPrincipalResult = z.infer<
  typeof BlockRelayShareDiscussionPrincipalResult
>;

export const UnblockRelayShareDiscussionPrincipalResult = z
  .object({ blocked: z.literal(false) })
  .strict();
export type UnblockRelayShareDiscussionPrincipalResult = z.infer<
  typeof UnblockRelayShareDiscussionPrincipalResult
>;

export const RelayShareDiscussionBlockResponse = z
  .object({ ok: z.literal(true), blocked: z.boolean() })
  .strict();

export const PauseRelayShareDiscussionResult = z
  .object({ linkCommentsPaused: z.literal(true) })
  .strict();
export type PauseRelayShareDiscussionResult = z.infer<typeof PauseRelayShareDiscussionResult>;

export const ResumeRelayShareDiscussionResult = z
  .object({ linkCommentsPaused: z.literal(false) })
  .strict();
export type ResumeRelayShareDiscussionResult = z.infer<typeof ResumeRelayShareDiscussionResult>;

export const RelayShareDiscussionPauseResponse = z
  .object({ ok: z.literal(true), linkCommentsPaused: z.boolean() })
  .strict();

export const PromoteRelayShareGrantPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    shareId: OPAQUE_ID,
    grantId: OPAQUE_ID,
    expectedParentGrantId: OPAQUE_ID,
    expectedParentGeneration: z.number().int().min(1),
  })
  .strict();
export type PromoteRelayShareGrantPayload = z.infer<typeof PromoteRelayShareGrantPayload>;

export const RevokeRelayShareGrantPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    shareId: OPAQUE_ID,
    grantId: OPAQUE_ID,
  })
  .strict();
export type RevokeRelayShareGrantPayload = z.infer<typeof RevokeRelayShareGrantPayload>;

export const RetuneRelayShareGrantPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    shareId: OPAQUE_ID,
    grantId: OPAQUE_ID,
    access: SHARE_ACCESS,
  })
  .strict();
export type RetuneRelayShareGrantPayload = z.infer<typeof RetuneRelayShareGrantPayload>;

export const RetuneRelayShareGrantResult = z
  .object({
    grantId: OPAQUE_ID,
    access: SHARE_ACCESS,
    generation: z.number().int().min(1),
    status: z.literal("active"),
    revokedAtMs: z.null(),
    parentGrantId: OPAQUE_ID.nullable(),
  })
  .strict();
export type RetuneRelayShareGrantResult = z.infer<typeof RetuneRelayShareGrantResult>;

export const RelayShareGrantRetuneResponse = RetuneRelayShareGrantResult.extend({
  ok: z.literal(true),
}).strict();

export const ResendRelayShareInvitationPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    shareId: OPAQUE_ID,
    grantId: OPAQUE_ID,
  })
  .strict();
export type ResendRelayShareInvitationPayload = z.infer<typeof ResendRelayShareInvitationPayload>;

export const ResendRelayShareInvitationResult = z.union([
  z.object({ invitationEmail: z.enum(["sent", "unavailable", "recent", "failed"]) }).strict(),
  z
    .object({
      invitationEmail: z.literal("limit"),
      invitationEmailLimit: InvitationEmailLimit.strict(),
    })
    .strict(),
]);
export type ResendRelayShareInvitationResult = z.infer<typeof ResendRelayShareInvitationResult>;

export const RelayShareInvitationResendResponse = z
  .object({ ok: z.literal(true) })
  .passthrough()
  .transform(({ ok: _ok, ...answer }) => answer)
  .pipe(ResendRelayShareInvitationResult);

const RelayShareNamedGrantTransitionBase = {
  grantId: OPAQUE_ID,
  access: SHARE_ACCESS,
  generation: z.number().int().min(1),
  parentGrantId: z.null(),
};

export const PromoteRelayShareGrantResult = z
  .object({
    ...RelayShareNamedGrantTransitionBase,
    status: z.literal("active"),
    revokedAtMs: z.null(),
  })
  .strict();
export type PromoteRelayShareGrantResult = z.infer<typeof PromoteRelayShareGrantResult>;

export const RevokeRelayShareGrantResult = z
  .object({
    ...RelayShareNamedGrantTransitionBase,
    parentGrantId: OPAQUE_ID.nullable(),
    status: z.literal("revoked"),
    revokedAtMs: z.number().int().nonnegative(),
    undo: RelayShareUndoReceipt,
  })
  .strict();
export type RevokeRelayShareGrantResult = z.infer<typeof RevokeRelayShareGrantResult>;

export const RelayShareGrantPromotionResponse = PromoteRelayShareGrantResult.extend({
  ok: z.literal(true),
}).strict();

export const RelayShareGrantRevokeResponse = RevokeRelayShareGrantResult.extend({
  ok: z.literal(true),
}).strict();

// ---- Share changes ----
// An edit-level recipient edits its own share view and sends the result. The
// granter reads the changes and accepts or declines them; nothing lands in
// the granter's files without that act. The user-facing noun is `changes`
// throughout; `proposal` is code and storage only.

const SHARE_PROPOSAL_ID = z.string().min(1).max(128);

// A proposal carries at most what one submit carries, and that number is
// measured rather than borrowed from a paging bound
// (`@dohc/security-contract/share-proposal-bound`; the evidence is in
// the share-submit bound test in packages/security-contract). A body over the
// cap is relay damage, not a listing this surface should try to render.
//
// This surface can hold the number because it no longer renders content to do
// it: the rows carry paths, drift and sizes, and a file's text is fetched only
// when the granter opens that file.
// Rows a share-changes listing may carry, bounding a body dohc did not write
// and must parse in one go. Same class of thing and the same number as the
// chat-share lanes' own cap (MAX_CHAT_CHANNEL_SHARE_ROWS, declared below):
// relay-supplied rows this surface renders. Nothing here measured a smaller
// healthy range, so nothing here may state one.
const MAX_SHARE_PROPOSAL_ROWS = 4096;

export const ShareProposalState = z.enum(["open", "accepted", "declined", "withdrawn"]);
export type ShareProposalState = z.infer<typeof ShareProposalState>;

// What one op does to one file, net. A rename is a write at the after path.
export const ShareProposalOperation = z.enum(["write", "delete"]);
export type ShareProposalOperation = z.infer<typeof ShareProposalOperation>;

export const ListShareProposalsPayload = z.object({
  // The GRANTER's own workspace. A share view is refused this channel.
  workspaceId: WORKSPACE_ID,
});
export type ListShareProposalsPayload = z.infer<typeof ListShareProposalsPayload>;

const ShareProposalFileRow = z.object({
  // Position in the submit, dense from 0, so the last valid index is one
  // below the number of files a submit may carry.
  opIndex: z
    .number()
    .int()
    .nonnegative()
    .max(MAX_SHARE_PROPOSAL_OPS - 1),
  path: PATH_STRING,
  operation: ShareProposalOperation,
  // The granter's copy changed since the recipient sent this. Accepting still
  // works; it opens a conflict with a correct three-way base.
  drifted: z.boolean(),
  // How big the incoming side is. A row states this so the granter can judge a
  // file before opening it, and so the surface never has to fetch content to
  // describe it. null for a delete and for a size the relay did not state.
  afterByteLength: z.number().int().nonnegative().nullable(),
  // True when the op creates a new file (basedOnPath === null). Used to keep
  // a new Collection's files grouped when accepting individual files.
  isNew: z.boolean().optional(),
});
type ShareProposalFileRow = z.infer<typeof ShareProposalFileRow>;

export const ShareProposalRow = z.object({
  proposalId: SHARE_PROPOSAL_ID,
  shareId: OPAQUE_ID,
  // null when the relay could not state who sent the changes. The row stays
  // listed: reviewing them is still possible, and a missing email is damage
  // to state rather than a name to invent.
  proposedByEmail: EMAIL_STRING.nullable(),
  createdAtMs: z.number().int().nonnegative(),
  // How many files, not which ones. A timer polls this listing and renders a
  // sender and a count; carrying the rows made every tick cost the relay a
  // base resolution per file of every open proposal, to build rows no surface
  // read. `readShareProposalChanges` states the rows, for the one proposal a
  // granter opened.
  ops: z.number().int().nonnegative().max(MAX_SHARE_PROPOSAL_OPS),
});
export type ShareProposalRow = z.infer<typeof ShareProposalRow>;

export const ListShareProposalsResult = z.object({
  proposals: z.array(ShareProposalRow).max(MAX_SHARE_PROPOSAL_ROWS),
});
export type ListShareProposalsResult = z.infer<typeof ListShareProposalsResult>;

export const ReadShareProposalChangesPayload = z.object({
  workspaceId: WORKSPACE_ID,
  proposalId: SHARE_PROPOSAL_ID,
});
export type ReadShareProposalChangesPayload = z.infer<typeof ReadShareProposalChangesPayload>;

export const ReadShareProposalChangesResult = z.object({
  proposedByEmail: EMAIL_STRING.nullable(),
  files: z.array(ShareProposalFileRow).max(MAX_SHARE_PROPOSAL_OPS),
  // New app folders, each with the lists its app.publish.json asks for, by the name this workspace
  // knows them. A null list isn't set up here. Null lists: dohc didn't read what the app asks for.
  // `more` means it asks for something besides lists, such as an outside service.
  apps: z
    .array(
      z.object({
        folder: PATH_STRING,
        lists: z.array(z.string().min(1).nullable()).nullable(),
        more: z.literal(true).optional(),
      }),
    )
    .max(MAX_SHARE_PROPOSAL_OPS)
    .optional(),
});
export type ReadShareProposalChangesResult = z.infer<typeof ReadShareProposalChangesResult>;

// One file's two sides, fetched when the granter opens that file.
export const ReadShareProposalFileContentPayload = z.object({
  workspaceId: WORKSPACE_ID,
  proposalId: SHARE_PROPOSAL_ID,
  // Which file, by its position in the submit. The renderer never names a
  // path: a path from the renderer is a path this process would then read, and
  // the granter's own files are what it would read them from.
  opIndex: z
    .number()
    .int()
    .nonnegative()
    .max(MAX_SHARE_PROPOSAL_OPS - 1),
});
export type ReadShareProposalFileContentPayload = z.infer<
  typeof ReadShareProposalFileContentPayload
>;

export const ReadShareProposalFileContentResult = z.object({
  // The GRANTER's content now. null when the granter does not have the file,
  // or when it is not text this surface can show.
  currentText: WORKSPACE_EDITOR_TEXT.nullable(),
  // The proposal's after content. null for a delete, for binary content, for
  // content over the editor's text bound, and for content the relay would not
  // serve — every one of which the review states as "no preview" rather than
  // failing, because the granter can still decline what it cannot read.
  incomingText: WORKSPACE_EDITOR_TEXT.nullable(),
});
export type ReadShareProposalFileContentResult = z.infer<typeof ReadShareProposalFileContentResult>;

export const SettleShareProposalPayload = z.object({
  workspaceId: WORKSPACE_ID,
  proposalId: SHARE_PROPOSAL_ID,
  decision: z.enum(["accept", "decline"]),
  // Optional subset of op indices to accept. Omitted means all remaining open
  // files (accept) or declining the remaining open proposal (decline).
  opIndices: z
    .array(
      z
        .number()
        .int()
        .nonnegative()
        .max(MAX_SHARE_PROPOSAL_OPS - 1),
    )
    .min(1)
    .max(MAX_SHARE_PROPOSAL_OPS)
    .optional(),
});
export type SettleShareProposalPayload = z.infer<typeof SettleShareProposalPayload>;

export const SettleShareProposalResult = z.object({
  state: z.enum(["open", "accepted", "declined"]),
  remainingOps: z.number().int().nonnegative().optional(),
});
export type SettleShareProposalResult = z.infer<typeof SettleShareProposalResult>;

export const SubmitShareChangesPayload = z.object({
  // The SHARE VIEW. Main resolves the share and its pinned grant from the
  // registry; a client-supplied share id is never trusted.
  workspaceId: WORKSPACE_ID,
});
export type SubmitShareChangesPayload = z.infer<typeof SubmitShareChangesPayload>;

// What a successful submit did. The new proposal's id is not among these
// facts: the surface re-reads its own sent changes right after, and an id that
// arrived by two routes would be two answers to one question.
const SubmitShareChangesSuccessResult = z.object({
  ok: z.literal(true),
  submitted: z.number().int().nonnegative(),
  // Local changes the submit's capture pass journaled or repaired. Repairs can
  // change the projection, so the renderer uses this count to repaint files.
  capturedLocalChanges: z.number().int().nonnegative(),
  // Files this submit did not offer because they are not part of this share.
  // The count does not distinguish a file that left the shared paths from one
  // that was never in them — both are the same fact to the person who pressed
  // send. Silently dropping them is the failure this states: some of their
  // work is not sent, and nothing says so.
  skippedOutsideShare: z.number().int().nonnegative().max(MAX_SHARE_PROPOSAL_OPS),
  // More changes are waiting than one submit carries. A flag rather than a
  // count: the scan stops AT the bound, so it never measures the remainder.
  morePending: z.boolean(),
});

// Capture happens before the relay submit. A relay failure can therefore
// leave local repair or materialization changes that the renderer still has
// to repaint. Electron does not preserve custom Error properties across
// ipcMain.handle/ipcRenderer.invoke, so the failure is an ordinary result.
const SubmitShareChangesFailureResult = z.object({
  ok: z.literal(false),
  capturedLocalChanges: z.number().int().nonnegative(),
  errorMessage: z.string(),
});

export const SubmitShareChangesResult = z.discriminatedUnion("ok", [
  SubmitShareChangesSuccessResult,
  SubmitShareChangesFailureResult,
]);
export type SubmitShareChangesResult = z.infer<typeof SubmitShareChangesResult>;

export async function resolveSubmitShareChangesResult(
  capturedLocalChanges: number,
  submit: () => Promise<{
    submitted: number;
    skippedOutsideShare: number;
    morePending: boolean;
  }>,
): Promise<SubmitShareChangesResult> {
  try {
    return SubmitShareChangesResult.parse({
      ok: true,
      ...(await submit()),
      capturedLocalChanges,
    });
  } catch (error) {
    return SubmitShareChangesResult.parse({
      ok: false,
      capturedLocalChanges,
      errorMessage: error instanceof Error ? error.message : String(error),
    });
  }
}

export const PushShareDirectWritesPayload = z.object({
  // The SHARE VIEW, resolved to its share and pinned grant in main, like
  // SubmitShareChangesPayload.
  workspaceId: WORKSPACE_ID,
});
export type PushShareDirectWritesPayload = z.infer<typeof PushShareDirectWritesPayload>;

// A new Collection's batch is the largest write: its schema, an automations
// file, and 500 records.
const DirectWritePaths = z.array(z.string().min(1)).min(1).max(502);

// How one direct write to a Collection's own files ended (ADR 0013). A stale
// or refused write stays for Send changes.
export const DirectWriteRow = z.discriminatedUnion("result", [
  z.object({ result: z.literal("written"), paths: DirectWritePaths }),
  z.object({
    result: z.literal("stale"),
    paths: DirectWritePaths,
    stalePath: z.string().min(1),
    recoveredDraftPath: z.string().min(1).nullable(),
  }),
  z.object({ result: z.literal("refused"), paths: DirectWritePaths, reason: z.string() }),
]);
export type DirectWriteRow = z.infer<typeof DirectWriteRow>;

// One push's answer carries at most this many rows, over all its passes.
export const MAX_DIRECT_WRITE_ROWS = MAX_SHARE_PROPOSAL_OPS;
const DirectWriteRows = z.array(DirectWriteRow).max(MAX_DIRECT_WRITE_ROWS);

// What one push did. A failure is an ordinary result, for the reason a failed
// submit is one: Electron does not carry custom Error properties across IPC.
// `unavailable`: the relay knows no Edit grant of this person's on the share,
// because the owner ended the share or stopped them. `failed` keeps the writes answered before it;
// `lasting` says trying again will not help, as when the grant is not Edit.
// `pagesWaiting` counts the unsent writes when every one is a new page, so the
// Notice can say pages; otherwise null.
export const PushShareDirectWritesResult = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pushed"), writes: DirectWriteRows }),
  z.object({ status: z.literal("unavailable") }),
  z.object({
    status: z.literal("failed"),
    writes: DirectWriteRows,
    errorMessage: z.string(),
    lasting: z.boolean(),
    pagesWaiting: z.number().int().positive().nullable(),
  }),
]);
export type PushShareDirectWritesResult = z.infer<typeof PushShareDirectWritesResult>;

// A direct push main ran after a save in this share view finished.
export const ShareDirectWritesPushedEvent = z.object({
  answerId: z.uuid(),
  workspaceId: WORKSPACE_ID,
  result: PushShareDirectWritesResult,
});
export type ShareDirectWritesPushedEvent = z.infer<typeof ShareDirectWritesPushedEvent>;

const ShareDirectWriteListener = z.object({
  workspaceId: WORKSPACE_ID,
  rendererDocumentId: z.uuid(),
  subscriptionId: z.uuid(),
});
export const ShareDirectWriteDeliveryPayload = z.discriminatedUnion("action", [
  ShareDirectWriteListener.extend({ action: z.literal("listen"), listening: z.boolean() }),
  ShareDirectWriteListener.extend({
    action: z.enum(["claim", "acknowledge", "release"]),
    answerId: z.uuid(),
  }),
]);
export type ShareDirectWriteDeliveryPayload = z.infer<typeof ShareDirectWriteDeliveryPayload>;
export const shareDirectWriteDeliveryOperations = {
  updateShareDirectWriteDelivery: {
    capabilityId: "share.direct.writes.feedback",
    channel: "desktop:update-share-direct-write-delivery",
    scope: "workspace",
    guard: "trusted-sender",
    payload: ShareDirectWriteDeliveryPayload,
    result: z.boolean(),
    handlerCheck: {
      check: "shareDirectWriteDelivery.sessionWorkspaceAndDocumentMatch",
      reason:
        "Listen and claim match main's session workspace and renderer document. Acknowledgment and cleanup require that sender's exact issued subscription and claim.",
    },
  },
} satisfies OperationTable;

export interface ShareDirectWriteAnswerDelivery {
  claim(): Promise<boolean>;
  acknowledge(): Promise<boolean>;
  release(): Promise<boolean>;
}

export const ListMyShareChangesPayload = z.object({
  workspaceId: WORKSPACE_ID,
});
export type ListMyShareChangesPayload = z.infer<typeof ListMyShareChangesPayload>;

export const MyShareChangeRow = z.object({
  proposalId: SHARE_PROPOSAL_ID,
  state: ShareProposalState,
  createdAtMs: z.number().int().nonnegative(),
  files: z.number().int().nonnegative().max(MAX_SHARE_PROPOSAL_OPS),
  accepted: z.number().int().nonnegative().max(MAX_SHARE_PROPOSAL_OPS).optional(),
});
export type MyShareChangeRow = z.infer<typeof MyShareChangeRow>;

export const ListMyShareChangesResult = z.object({
  proposals: z.array(MyShareChangeRow).max(MAX_SHARE_PROPOSAL_ROWS),
});
export type ListMyShareChangesResult = z.infer<typeof ListMyShareChangesResult>;

export const WithdrawShareChangesPayload = z.object({
  workspaceId: WORKSPACE_ID,
  proposalId: SHARE_PROPOSAL_ID,
});
export type WithdrawShareChangesPayload = z.infer<typeof WithdrawShareChangesPayload>;

export const WithdrawShareChangesResult = z.object({
  state: z.literal("withdrawn"),
});
export type WithdrawShareChangesResult = z.infer<typeof WithdrawShareChangesResult>;

// ---- Shared channels ----
// A chat grant: a whole channel (threads + messages + reactions)
// shared to another relay account, read-write by default, read-only as the
// broadcast opt-in. Granted rows manage who a channel is shared with;
// received rows are invitations addressed to this account; joined rows are
// the ones pulled into a local workspace's chat store.

export const ChatShareAccess = z.enum(["read-write", "read-only"]);
export type ChatShareAccess = z.infer<typeof ChatShareAccess>;

const CHANNEL_WIRE_ID = z.string().min(1).max(256);

export const ShareChatChannelPayload = z.object({
  workspaceId: WORKSPACE_ID,
  channelId: OPAQUE_ID,
  recipientEmail: EMAIL_STRING,
  access: ChatShareAccess.optional(),
});
export type ShareChatChannelPayload = z.infer<typeof ShareChatChannelPayload>;

export const ShareChatChannelResult = z.object({
  shareId: OPAQUE_ID,
});
export type ShareChatChannelResult = z.infer<typeof ShareChatChannelResult>;

// How many rows the RELAY lanes may carry in one listing. It bounds a body
// dohc did not write and must parse in one go, and readRelayChatShareLanes
// applies it before this schema sees them: a relay-controlled body over the
// cap would otherwise fail the parse below, reject the IPC call, and clear
// every cached row on the sharing surface.
//
// It does not gate joining. The joined lane is answered per channel the
// caller names, so its response size does not depend on how many channels
// the account has ever joined, and nothing about the read needs a join to be
// refused. See scopeJoinedChannels.
export const MAX_CHAT_CHANNEL_SHARE_ROWS = 4096;

export const ChatChannelShareGrantRow = z.object({
  shareId: OPAQUE_ID,
  channelWireId: CHANNEL_WIRE_ID,
  access: ChatShareAccess,
  recipientEmail: EMAIL_STRING.nullable(),
  revokedAtMs: z.number().int().nonnegative().nullable(),
});
export type ChatChannelShareGrantRow = z.infer<typeof ChatChannelShareGrantRow>;

export const ChatChannelShareReceivedRow = z.object({
  subjectName: z.string().max(320).nullable().optional(),
  sharerName: z.string().max(320).nullable().optional(),
  shareId: OPAQUE_ID,
  channelWireId: CHANNEL_WIRE_ID,
  access: ChatShareAccess,
  granterEmail: EMAIL_STRING.nullable(),
});
export type ChatChannelShareReceivedRow = z.infer<typeof ChatChannelShareReceivedRow>;

export const JoinedSharedChannelRow = z.object({
  shareId: OPAQUE_ID,
  channelWireId: CHANNEL_WIRE_ID,
  access: ChatShareAccess,
  granterEmail: EMAIL_STRING.nullable(),
  ended: z.boolean(),
});
export type JoinedSharedChannelRow = z.infer<typeof JoinedSharedChannelRow>;

// The joined lane, answered one channel at a time.
//
// A caller names the channels it is showing and gets one answer per name:
// the registry row that gates that channel, or null when this workspace holds
// none. So the response is bounded by the caller's view, not by how many
// channels the account has ever joined — which is what lets tombstones be
// kept for as long as the write gate needs them, with no reaping and no
// compaction.
//
// A wire id the caller did not name is absent, and absent means UNKNOWN.
// Unknown locks the channel, exactly as an unresolved listing does: the
// renderer must never read a channel it has no gate row for as one it owns.
export const JoinedChannelAnswer = z.object({
  channelWireId: CHANNEL_WIRE_ID,
  joined: JoinedSharedChannelRow.nullable(),
});
export type JoinedChannelAnswer = z.infer<typeof JoinedChannelAnswer>;

// The wire ids a caller is showing. No cap, and it must not gain one: it is
// the caller's own channel list (ListChatChannelsResult carries no cap
// either), so a cap here could only reject a workspace for having channels.
const SHOWN_CHANNEL_WIRE_IDS = z.array(CHANNEL_WIRE_ID);

export const ListChatChannelSharesPayload = z.object({
  workspaceId: WORKSPACE_ID,
  // The channels the caller is showing. The answer covers these plus the
  // received invitations it returns — the caller cannot name those yet,
  // because this call is what tells it they exist.
  channelWireIds: SHOWN_CHANNEL_WIRE_IDS,
});
export type ListChatChannelSharesPayload = z.infer<typeof ListChatChannelSharesPayload>;

// The granted/received rows live on the relay; the joined rows are local.
// The relay side carries which of three different facts it learned, because
// each one means something different for cached rows:
//  - "answered": the relay's rows, authoritative (empty means no shares).
//  - "unreachable": the relay did not answer. Not an empty listing — the
//    caller keeps what it already knows.
//  - "signed-out": there is no valid session (signed out, expired, switched
//    account). Account-scoped rows do not exist for this caller, so cached
//    rows must clear — another account's invitations and recipient emails
//    must not survive a logout.
export const ListChatChannelSharesResult = z.object({
  // One answer per channel this listing covers: the caller's own
  // channelWireIds plus the received invitations below, because the sharing
  // surface shows those too and decides for each one whether this workspace
  // has already joined it.
  //
  // sharedChannelsIpc.test.ts checks requested local answers beyond the relay cap.
  // Do not add a cap. These are dohc's own registry rows and they are the
  // authority for channelIsLocked: a read that refuses them rejects the whole
  // IPC call, the renderer reads an unknown listing, and every channel goes
  // read-only. Nothing needs a cap here now — the caller's view bounds the size.
  joined: z.array(JoinedChannelAnswer),
  // The account the relay lanes are scoped to (server + stable user id), or
  // null when no session exists. Cached relay rows are preservable only
  // within the same session: an unreachable answer under a different account
  // must never preserve another account's rows.
  sessionKey: z.string().nullable(),
  relay: z.discriminatedUnion("state", [
    z.object({
      state: z.literal("answered"),
      granted: z.array(ChatChannelShareGrantRow).max(MAX_CHAT_CHANNEL_SHARE_ROWS),
      received: z.array(ChatChannelShareReceivedRow).max(MAX_CHAT_CHANNEL_SHARE_ROWS),
      // Share ids whose owner removed this account, as the relay confirms.
      // Only this lane may say "the owner removed your access".
      removed: z.array(OPAQUE_ID).max(1000).default([]),
    }),
    z.object({ state: z.literal("unreachable") }),
    // Over the per-lane cap. Not "unreachable": that word means dohc could not
    // read the answer, and a retry is the right next step for it. This answer
    // arrived and will arrive again identically, so a surface that shows it as
    // an outage offers a Try again that can never work and never says what is
    // wrong — the defect, reintroduced for the one condition dohc's own
    // cap creates. It carries what it observed and the configured limit so the
    // surface can name the constraint. Like "unreachable" it is not
    // authoritative: cached rows stand.
    z.object({
      state: z.literal("over-limit"),
      lanes: z
        .array(
          z.object({
            lane: z.enum(["granted", "received"]),
            rows: z.number().int().nonnegative(),
          }),
        )
        .min(1)
        .max(2),
      limit: z.number().int().positive(),
    }),
    z.object({ state: z.literal("signed-out") }),
  ]),
});
export type ListChatChannelSharesResult = z.infer<typeof ListChatChannelSharesResult>;

// The joined rows alone, read from the local registry. listChatChannelShares
// answers the same rows, but it asks the relay for the grant side first, so a
// caller that only needs to know what this machine joined would wait on the
// network for an answer the network does not hold.
export const ListJoinedSharedChannelsPayload = z.object({
  workspaceId: WORKSPACE_ID,
  // The channels the caller is showing. This read talks to nothing but the
  // registry, so it answers exactly these and nothing else.
  channelWireIds: SHOWN_CHANNEL_WIRE_IDS,
});
export type ListJoinedSharedChannelsPayload = z.infer<typeof ListJoinedSharedChannelsPayload>;

export const ListJoinedSharedChannelsResult = z.object({
  // One answer per named channel, and no row cap — see
  // ListChatChannelSharesResult.
  joined: z.array(JoinedChannelAnswer),
});
export type ListJoinedSharedChannelsResult = z.infer<typeof ListJoinedSharedChannelsResult>;

export const JoinSharedChannelPayload = z.object({
  workspaceId: WORKSPACE_ID,
  shareId: OPAQUE_ID,
});
export type JoinSharedChannelPayload = z.infer<typeof JoinSharedChannelPayload>;

export const JoinSharedChannelResult = z.object({
  joined: JoinedSharedChannelRow,
});
export type JoinSharedChannelResult = z.infer<typeof JoinSharedChannelResult>;

export const LeaveSharedChannelPayload = z.object({
  workspaceId: WORKSPACE_ID,
  shareId: OPAQUE_ID,
});
export type LeaveSharedChannelPayload = z.infer<typeof LeaveSharedChannelPayload>;

export const OpenSharedViewPayload = z.object({
  shareCode: z.string().min(1).max(4096),
  rootPath: PATH_STRING,
  // Answers with the copy this account already has instead of making another.
  reopen: z.literal(true).optional(),
});
export type OpenSharedViewPayload = z.infer<typeof OpenSharedViewPayload>;

export const OpenSharedViewResult = z.object({
  workspace: WorkspaceSummary,
});
export type OpenSharedViewResult = z.infer<typeof OpenSharedViewResult>;

// How many files a share view's pull has read so far, sent after each page
// that brought some. The open dialog names it while a first pull runs.
export const SharedViewPullProgressEvent = z.object({
  workspaceId: WORKSPACE_ID,
  shareId: OPAQUE_ID,
  files: z.number().int().nonnegative(),
});
export type SharedViewPullProgressEvent = z.infer<typeof SharedViewPullProgressEvent>;

export const RefreshSharedViewPayload = z.object({
  workspaceId: WORKSPACE_ID,
  // "held" is a background pull that waits at the relay for news. An open
  // shared view keeps one running in place of the 30 s poll.
  trigger: z.enum(["manual", "background", "press-burst", "held"]).optional(),
});
export type RefreshSharedViewPayload = z.infer<typeof RefreshSharedViewPayload>;

// Clearing a share's durable skip record. The content those ops carried is
// still missing — this says the user has seen the warning, which is the only
// honest recovery this surface can offer.
export const DismissShareSkipsPayload = z.object({
  workspaceId: WORKSPACE_ID,
  // Absent clears the workspace's own shared view; a shareId clears one
  // mounted share's record.
  shareId: OPAQUE_ID.optional(),
  // The generation the user saw. A refusal recorded after that render has a
  // higher generation, so it stays unacknowledged and speaks up again.
  generation: z.number().int().nonnegative(),
});
export type DismissShareSkipsPayload = z.infer<typeof DismissShareSkipsPayload>;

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
export const LiveDraftRecoveryRecord = z
  .object({
    recordId: z.string().regex(/^[a-f0-9]{64}$/),
    path: PATH_STRING.refine(isNormalizedRelativePath),
    objectId: z.string().min(1).max(512),
    text: z.string(),
    updateBase64: z.string(),
    // The text of a file deleted outside dohc.
    reason: z.literal("deleted").optional(),
  })
  .strict();
export type LiveDraftRecoveryRecord = z.infer<typeof LiveDraftRecoveryRecord>;
export const LiveDraftRecoveryChangedEvent = z
  // `kept` names a page whose unsaved text a version change just set aside.
  .object({ workspaceId: WORKSPACE_ID, kept: PATH_STRING.optional() })
  .strict();
export type LiveDraftRecoveryChangedEvent = z.infer<typeof LiveDraftRecoveryChangedEvent>;
const SET_ASIDE_DRAFT_KEY = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
export const SetAsideDraftFile = z.object({ key: SET_ASIDE_DRAFT_KEY, raw: z.string() }).strict();
export type SetAsideDraftFile = z.infer<typeof SetAsideDraftFile>;
export const SetAsideDraftFiles = z.array(SetAsideDraftFile);
export const SetAsideDraftChange = z
  .object({
    key: SET_ASIDE_DRAFT_KEY,
    raw: z.string().nullable(),
    // The person removed its workspace from dohc and agreed to lose the draft.
    workspaceRemoved: z.boolean().optional(),
  })
  .strict();
export type SetAsideDraftChange = z.infer<typeof SetAsideDraftChange>;
export const setAsideDraftOperations = {
  listSetAsideDrafts: {
    capabilityId: "document.aside.list",
    scope: "device",
    channel: "desktop:list-set-aside-drafts",
    payload: z.object({}).strict(),
    result: z.array(SetAsideDraftFile),
    guard: "trusted-sender",
  },
  writeSetAsideDraft: {
    capabilityId: "document.aside.write",
    scope: "device",
    channel: "desktop:write-set-aside-draft",
    payload: z
      .object({ key: SET_ASIDE_DRAFT_KEY, raw: z.string(), ifCurrent: z.string().nullable() })
      .strict(),
    result: z.boolean(),
    guard: "trusted-sender",
  },
  removeSetAsideDraft: {
    capabilityId: "document.aside.remove",
    scope: "device",
    channel: "desktop:remove-set-aside-draft",
    payload: z.object({ key: SET_ASIDE_DRAFT_KEY, ifCurrent: z.string() }).strict(),
    result: z.boolean(),
    guard: "trusted-sender",
  },
  moveSetAsideDrafts: {
    capabilityId: "document.aside.move",
    scope: "device",
    channel: "desktop:move-set-aside-drafts",
    payload: z
      .object({
        workspaceId: WORKSPACE_ID,
        changes: z.array(
          z.union([
            z
              .object({
                id: z.string(),
                kind: z.enum(["file", "folder"]),
                fromPath: PATH_STRING,
                toPath: PATH_STRING,
              })
              .strict(),
            z
              .object({
                id: z.string(),
                kind: z.enum(["create-file", "create-folder", "delete-file", "delete-folder"]),
                path: PATH_STRING,
              })
              .strict(),
          ]),
        ),
      })
      .strict(),
    result: z.null(),
    guard: "trusted-sender",
  },
} as const satisfies OperationTable;
export const DiscardLiveDraftRecoveryPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    path: PATH_STRING.refine(isNormalizedRelativePath),
    objectId: z.string().min(1).max(512),
    snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/),
    discardedAtMs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    recordId: LiveDraftRecoveryRecord.shape.recordId.optional(),
  })
  .strict();
export const TypingRecoveryFailureSchema = z
  .object({
    kind: z.enum(["checkpoint", "import"]),
    path: z.string(),
    detail: z.string(),
    checkpointId: z.string().min(1).optional(),
    reason: z.enum(["author-refused", "invalid-author", "history-missing"]).optional(),
  })
  .strict();
export const liveDraftRecoveryOperations = {
  typingRecovery: {
    capabilityId: "document.typing.recovery",
    channel: "desktop:typing-recovery",
    payload: z.discriminatedUnion("action", [
      z.object({ workspaceId: WORKSPACE_ID, action: z.enum(["read", "flush", "retry"]) }).strict(),
      z
        .object({
          workspaceId: WORKSPACE_ID,
          action: z.enum(["copy", "discard", "dismiss"]),
          checkpointId: z.string().min(1).max(512),
        })
        .strict(),
    ]),
    result: z.union([
      z
        .object({
          failures: z.array(TypingRecoveryFailureSchema),
          outcome: z.enum(["copied", "discarded", "missing"]).optional(),
        })
        .strict(),
      z
        .object({
          failures: z.array(TypingRecoveryFailureSchema),
          outcome: z.enum(["replayed", "covered"]),
          momentId: z.null(),
        })
        .strict(),
      z
        .object({
          failures: z.array(TypingRecoveryFailureSchema),
          outcome: z.literal("imported"),
          momentId: OPAQUE_ID,
        })
        .strict(),
    ]),
    guard: "active-workspace",
    scope: "workspace",
    inactiveMessage: "This window changed workspaces.",
  },
  listLiveDraftRecovery: {
    capabilityId: "document.draft.list",
    channel: "desktop:list-live-draft-recovery",
    reads: true,
    payload: z.object({ workspaceId: WORKSPACE_ID }).strict(),
    result: z.array(LiveDraftRecoveryRecord),
    guard: "active-workspace",
    scope: "workspace",
    inactiveMessage: "This window changed workspaces.",
  },
  discardLiveDraftRecovery: {
    capabilityId: "document.draft.discard",
    channel: "desktop:discard-live-draft-recovery",
    payload: DiscardLiveDraftRecoveryPayload,
    result: z.array(LiveDraftRecoveryRecord),
    guard: "active-workspace",
    scope: "workspace",
    inactiveMessage: "This window changed workspaces.",
  },
} satisfies OperationTable;
export const KeptAutomationFieldShape = z
  .object({
    id: z.string().regex(/^[a-f0-9]{32}$/),
    path: PATH_STRING.refine(isNormalizedRelativePath).nullable(),
    field: z.string(),
    recordId: z.union([z.string(), z.number()]).nullable(),
  })
  .strict();
export const StopAndRestoreResult = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("restored"),
      // Each file put back, with the forward moment its Undo restores before.
      restored: z.array(
        z.object({
          path: PATH_STRING,
          restoredMomentId: OPAQUE_ID,
          removed: z.boolean().optional(),
        }),
      ),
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
export const PendingStopAndRestoresPayload = z.object({ workspaceId: WORKSPACE_ID }).strict();
export type PendingStopAndRestoresPayload = z.infer<typeof PendingStopAndRestoresPayload>;
export const PendingStopAndRestoresResult = z.array(
  z.object({
    target: StopAndRestoreTarget,
    label: z.string(),
    filesUndone: z.boolean(),
    undoingFiles: z.boolean().optional(),
    receipts: z.array(
      z.object({ path: PATH_STRING, restoredMomentId: OPAQUE_ID, removed: z.boolean().optional() }),
    ),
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
    recovered: z
      .array(
        z.object({
          path: PATH_STRING,
          restoredMomentId: OPAQUE_ID,
          removed: z.boolean().optional(),
        }),
      )
      .optional(),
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
export const ListServerAutomationHoldsPayload = z.object({ workspaceId: WORKSPACE_ID });
export type ListServerAutomationHoldsPayload = z.infer<typeof ListServerAutomationHoldsPayload>;
export type ListServerAutomationHoldsResult = { holds: CollectionAutomationHolds["holds"] };

// After the saved verdicts could not be read, hold every step the roster
// allows now. "roster-unknown" means dohc cannot check who can edit yet.
export const ResetAutomationHoldsPayload = z.object({ workspaceId: WORKSPACE_ID });
export type ResetAutomationHoldsPayload = z.infer<typeof ResetAutomationHoldsPayload>;
export type ResetAutomationHoldsResult = { status: "reset" | "roster-unknown" };
export const RevealAutomationHoldsPayload = z.object({ workspaceId: WORKSPACE_ID });
export type RevealAutomationHoldsPayload = z.infer<typeof RevealAutomationHoldsPayload>;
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

const UnjournalableSharePaths = z.array(
  z.object({
    path: z.string(),
    reason: z.enum([
      "oversized-text",
      "oversized-binary",
      "non-utf8",
      "non-file-replacement",
      "local-collision",
      "spelling-collision",
      "unreadable",
    ]),
    owner: z.string().optional(),
  }),
);

// The person's own newest version of a file, which the share's replaced. It
// is kept in History under this change. A file moved, deleted or no longer
// shared is `removed`. History can't show a `binary` file.
const KeptShareEdits = z.array(
  z.object({
    path: z.string(),
    momentId: z.string(),
    removed: z.literal(true).optional(),
    binary: z.literal(true).optional(),
  }),
);
export type KeptShareEdit = z.infer<typeof KeptShareEdits>[number];

const RefreshSharedViewSuccessResult = z.object({
  ok: z.literal(true),
  keptEdits: KeptShareEdits.optional(),
  probed: z.literal(true).optional(),
  // "ended" means the granter revoked the share: the local view stays
  // readable but stops refreshing, and the UI says so honestly.
  status: z.enum(["updated", "unchanged", "ended"]),
  changedPaths: z.number().int().nonnegative(),
  excludedPaths: z.array(z.string()),
  unjournalablePaths: UnjournalableSharePaths,
  collisionRecordQuarantined: z.boolean().optional(),
  // Ops the pull refused. It skips them and keeps going, so a view that
  // quietly stopped carrying part of the share is invisible without this.
  refusedOps: z.number().int().nonnegative(),
  // The first refusal's engine message, for the banner's title attribute and
  // the log. Null when nothing was refused.
  refusedDetail: z.string().nullable(),
  // A held pull that finished: the next one can start now.
  held: z.literal(true).optional(),
  // The canvas's Room could not be waited on, or can be again after that. The
  // renderer asks about the Room, which says why or recovers.
  askRoom: z.literal(true).optional(),
  // The relay ended the hold because this account's level changed. The
  // renderer checks access again.
  levelChanged: z.literal(true).optional(),
  // Every change is to a document open in a live session, which already
  // shows it. The renderer lists the files again without reopening editors.
  shownLive: z.literal(true).optional(),
});

export const SHARE_EDITING_NOT_READY_MESSAGE =
  "dohc could not turn on editing for this share. Choose Refresh, or return to this window, to try again.";

const RefreshSharedViewFailureResult = z.object({
  ok: z.literal(false),
  // Each page of a pull is saved as it arrives, so one that fails can still
  // have replaced some.
  keptEdits: KeptShareEdits.optional(),
  probed: z.literal(true).optional(),
  // "file-arriving": a large file is still downloading, and the next refresh
  // goes on with it.
  errorKind: z.enum(["unauthorized", "transient", "collision-record", "file-arriving"]).optional(),
  // Capture runs before the pull. A failed pull can still leave repaired
  // projection files that the renderer must repaint.
  changedPaths: z.number().int().nonnegative(),
  errorMessage: z.string(),
  // For a collision-record refusal: what kept dohc from reading or setting
  // aside the record, for Details.
  errorCause: z.string().optional(),
  // This refresh set the record aside before it failed, so the person hears
  // of it all the same.
  collisionRecordQuarantined: z.boolean().optional(),
  editingNotReady: z.literal(true).optional(),
});

export const RefreshSharedViewResult = z.discriminatedUnion("ok", [
  RefreshSharedViewSuccessResult,
  RefreshSharedViewFailureResult,
]);
export type RefreshSharedViewResult = z.infer<typeof RefreshSharedViewResult>;

export const CheckSharedViewAccessPayload = WorkspaceIdPayload;
export type CheckSharedViewAccessPayload = z.infer<typeof CheckSharedViewAccessPayload>;
export const CheckSharedViewAccessResult = z.object({
  status: z.enum(["current", "ended", "unverified", "needs-reopen"]),
  access: z.enum(["view", "comment", "edit"]).optional(),
  // Whether this check changed a membership's level.
  levelChanged: z.literal(true).optional(),
  relayStatesMore: z.literal(true).optional(),
});
export type CheckSharedViewAccessResult = z.infer<typeof CheckSharedViewAccessResult>;

// A received canvas's Room under its own chat grant: which Room, and what this
// person may do in it now. See workspaces/linkedRoom.ts.
export const SharedRoom = z.object({
  roomShareId: z.string().min(1),
  channelWireId: z.string().min(1),
  access: ChatShareAccess,
  recipientUserId: z.string().min(1),
});
export type SharedRoom = z.infer<typeof SharedRoom>;
export const SharedRoomResult = z.object({ room: SharedRoom.nullable() });
export type SharedRoomResult = z.infer<typeof SharedRoomResult>;

export const MoveSharedWidgetsPayload = MoveWidgets.extend({ workspaceId: WORKSPACE_ID });
export type MoveSharedWidgetsPayload = z.infer<typeof MoveSharedWidgetsPayload>;
// False: a widget changed since the bounds the request named, so nothing moved.
export const MoveSharedWidgetsResult = z.object({ moved: z.boolean() });
export type MoveSharedWidgetsResult = z.infer<typeof MoveSharedWidgetsResult>;

export const sharedViewAccessOperations = {
  openSharedView: {
    capabilityId: "share.view.open",
    channel: "desktop:open-shared-view",
    scope: "device",
    guard: "trusted-sender",
    payload: OpenSharedViewPayload,
    result: OpenSharedViewResult,
  },
  refreshSharedView: {
    capabilityId: "share.view.refresh",
    scope: "workspace",
    handlerCheck: {
      check: "sharedViewsIpc.currentRendererSession/withRendererWorkspaceOperation",
      reason:
        "An unchanged probe checks the active session without opening the store. Full refreshes hold the workspace operation.",
    },
    channel: "desktop:refresh-shared-view",
    payload: RefreshSharedViewPayload,
    result: RefreshSharedViewResult,
    guard: "trusted-sender",
  },
  // Ends the wait of this window's held pull, so what asked next runs now.
  endSharedViewWait: {
    capabilityId: "share.view.refresh",
    scope: "workspace",
    handlerCheck: {
      check: "sharedViewsIpc.endSharedViewWait",
      reason: "The handler ends only a wait this window started for this workspace.",
    },
    channel: "desktop:end-shared-view-wait",
    payload: WorkspaceIdPayload,
    guard: "trusted-sender",
  },
  // Try again on Updating access. After a restart that panel shows with no
  // workspace open in its window, so no session names it. This starts only
  // the rebuild the copy's record names.
  retryShareViewRebuild: {
    capabilityId: "share.view.refresh",
    scope: "workspace",
    handlerCheck: {
      check: "sharedViewsIpc.retryShareViewRebuild",
      reason:
        "A closed copy has no session. The handler starts only the rebuild its record names, for a membership that has not ended.",
    },
    channel: "desktop:retry-share-view-rebuild",
    payload: z.object({ workspaceId: WORKSPACE_ID }),
    guard: "trusted-sender",
  },
  dismissShareCaptureNotice: {
    capabilityId: "share.capture.notice.dismiss",
    scope: "workspace",
    channel: "desktop:dismiss-share-capture-notice",
    payload: z.object({ workspaceId: WORKSPACE_ID, shareId: OPAQUE_ID, key: z.string() }),
    guard: "active-workspace",
    inactiveMessage: "This share's Notice is no longer open in this window.",
  },
  // Forgets the recovery folder an update of access saved into, so its Notice
  // stops coming back. The folder stays on disk.
  dismissAccessSavedNotice: {
    capabilityId: "share.access.saved.dismiss",
    scope: "workspace",
    channel: "desktop:dismiss-access-saved-notice",
    payload: z.object({ workspaceId: WORKSPACE_ID, folder: z.string() }),
    guard: "active-workspace",
    inactiveMessage: "This workspace's Notice is no longer open in this window.",
  },
  checkSharedViewAccess: {
    capabilityId: "share.access.read",
    scope: "workspace",
    handlerCheck: {
      check: "sharedViewsIpc.withRendererWorkspaceOperation",
      reason: "The handler owns the workspace operation so stale checks reply unverified.",
    },
    channel: "desktop:check-shared-view-access",
    payload: CheckSharedViewAccessPayload,
    result: CheckSharedViewAccessResult,
    guard: "trusted-sender",
  },
  // Brings the Room in first, so the panel opens on its history.
  sharedRoom: {
    capabilityId: "share.access.read",
    scope: "workspace",
    channel: "desktop:shared-room",
    payload: WorkspaceIdPayload,
    result: SharedRoomResult,
    guard: "active-workspace",
    inactiveMessage: "This shared canvas is no longer open in this window.",
  },
  // Sends this person's waiting and not-sent posts in a received canvas's Room.
  sendSharedRoomPosts: {
    capabilityId: "chat.reply",
    scope: "workspace",
    channel: "desktop:send-shared-room-posts",
    payload: WorkspaceIdPayload,
    guard: "active-workspace",
    inactiveMessage: "This shared canvas is no longer open in this window.",
  },
  // Moves widgets on the owner's canvas. The server checks each one.
  moveSharedWidgets: {
    capabilityId: "canvas.widget.update",
    scope: "workspace",
    channel: "desktop:move-shared-widgets",
    payload: MoveSharedWidgetsPayload,
    result: MoveSharedWidgetsResult,
    guard: "active-workspace",
    inactiveMessage: "This shared canvas is no longer open in this window.",
  },
} satisfies OperationTable;

// ---- Share mounts ----
// The receive side of a relay share materialized inside a host workspace as
// shared-with-me/<label>/ — ordinary read-only files (agent-readable through
// normal tools) that live-follow the share. Mounting/refreshing/unmounting
// are host-workspace operations; every path and label is re-validated in
// main before any disk effect.

export const MountSharePayload = z.object({
  workspaceId: WORKSPACE_ID,
  shareCode: z.string().min(1).max(4096),
});
export type MountSharePayload = z.infer<typeof MountSharePayload>;

export const ShareMountStatusRow = z.object({
  shareId: OPAQUE_ID,
  label: z.string().min(1).max(64),
  // "damaged": this mount's stored pin cannot be read, so it will never
  // refresh again. Permanent, like an ended share, and reported per ROW so
  // one damaged record cannot stop the other mounts refreshing — which it
  // could not do at all until this schema carried the word.
  // "failed": this refresh stopped for this mount. The next one tries again.
  // "arriving": a large file is still downloading, and the next one goes on.
  status: z.enum(["updated", "unchanged", "ended", "damaged", "failed", "arriving"]),
  changedPaths: z.number().int().nonnegative(),
  // With "failed": dohc could not read this share's record of the person's
  // files with the same path as a shared file, so it changed nothing.
  errorKind: z.literal("collision-record").optional(),
  // dohc set that record aside because it could not read it.
  collisionRecordQuarantined: z.literal(true).optional(),
  unjournalablePaths: UnjournalableSharePaths.optional(),
});
export type ShareMountStatusRow = z.infer<typeof ShareMountStatusRow>;

export const MountShareResult = z.object({
  workspace: WorkspaceSummary,
  mount: ShareMountStatusRow,
  alreadyAdded: z.literal(true).optional(),
});
export type MountShareResult = z.infer<typeof MountShareResult>;

export const RefreshShareMountsPayload = z.object({
  workspaceId: WORKSPACE_ID,
});
export type RefreshShareMountsPayload = z.infer<typeof RefreshShareMountsPayload>;

export const RefreshShareMountsResult = z.object({
  results: z.array(ShareMountStatusRow).max(200),
  // Why the refresh stopped before every share refreshed, such as an expired
  // session. The rows say what it did up to then.
  abortMessage: z.string().min(1).max(500).optional(),
});
export type RefreshShareMountsResult = z.infer<typeof RefreshShareMountsResult>;

export const UnmountSharePayload = z.object({
  workspaceId: WORKSPACE_ID,
  shareId: OPAQUE_ID,
});
export type UnmountSharePayload = z.infer<typeof UnmountSharePayload>;

export const UnmountShareResult = z.object({
  workspace: WorkspaceSummary,
  // The registry record was removed but its folder was left on disk, because
  // the record's label is not one this app would ever materialize through.
  // Removing a folder named by an unusable label is exactly what the label
  // validator exists to prevent, so the record is cleaned up and the folder
  // is reported instead of touched.
  folderLeft: z.literal(true).optional(),
});
export type UnmountShareResult = z.infer<typeof UnmountShareResult>;

// Local agent integration. An agent run is a LOCAL concept: a small record in
// this installation's file under .dohc/agent-runs. Starting a run sets the
// watcher's active-run slot, so the run's writes are attributed to the agent.
export const AgentRunPayload = z.object({
  workspaceId: WORKSPACE_ID,
});
export type AgentRunPayload = z.infer<typeof AgentRunPayload>;

// A run a person starts in Settings for one agent they run. Main refuses an
// id that names no agent they run, and the run's writes carry this id.
export const StartAgentRunPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    agentId: AgentId,
  })
  .strict();
export type StartAgentRunPayload = z.infer<typeof StartAgentRunPayload>;

export const EndAgentRunPayload = z.object({
  workspaceId: WORKSPACE_ID,
  runId: OPAQUE_ID,
  status: z.enum(["complete", "failed"]).optional(),
});
export type EndAgentRunPayload = z.infer<typeof EndAgentRunPayload>;

const AgentRunRecordSchema = z.object({
  id: z.string().min(1),
  startedAt: z.number(),
  endedAt: z.number().optional(),
  agentId: z.string(),
  onBehalfOf: z.string(),
  status: z.enum(["running", "complete", "failed", "interrupted"]),
});

export const StartAgentRunResult = AgentRunRecordSchema.extend({
  // Where a damaged run history was set aside so this run could start.
  damagedHistory: z.string().optional(),
});
export type StartAgentRunResult = z.infer<typeof StartAgentRunResult>;

export const AgentRunStatusResult = z.object({
  activeRun: AgentRunRecordSchema.nullable(),
  lastRun: AgentRunRecordSchema.nullable(),
});
export type AgentRunStatusResult = z.infer<typeof AgentRunStatusResult>;

// The copyable MCP config the user pastes into their AI tool. Main owns the
// real command/args (the renderer never invents a path or argv).
export const McpConfigResult = z.union([
  z.object({
    unavailable: z.literal(true),
    message: z.string(),
  }),
  z.object({
    command: z.string(),
    args: z.array(z.string()),
    workspacePath: z.string(),
    home: z.string(),
  }),
]);
export type McpConfigResult = z.infer<typeof McpConfigResult>;

const PrivateAskSource = z.strictObject({
  workspaceId: WORKSPACE_ID,
  canvasFolder: CanvasFolder,
  origin: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("message"), threadId: OPAQUE_ID, messageId: OPAQUE_ID }),
    z.strictObject({ kind: z.literal("history"), momentIds: z.array(OPAQUE_ID).min(1) }),
  ]),
});
export type PrivateAskSource = z.infer<typeof PrivateAskSource>;
const PrivateAskDraft = z.strictObject({
  writableRoomShareId: OPAQUE_ID.optional(),
  draftKey: z.string().min(1),
  preview: z.string(),
  evidence: z.string(),
  work: z.array(
    z.strictObject({ name: z.string(), kind: z.enum(["page", "list"]), canEdit: z.boolean() }),
  ),
  canEdit: z.boolean(),
  revision: z.string(),
  agents: z.array(
    z.strictObject({ id: z.string(), name: z.string(), reason: z.string().optional() }),
  ),
});
export type PrivateAskDraft = z.infer<typeof PrivateAskDraft>;
const privateAskGuard = {
  guard: "active-workspace",
  scope: "workspace",
  inactiveMessage: "The private request stopped because this window changed workspaces.",
} as const;
export const privateAskOperations = {
  preparePrivateAsk: {
    ...privateAskGuard,
    capabilityId: "agent.ask.prepare",
    channel: "desktop:prepare-private-ask",
    reads: true,
    payload: PrivateAskSource,
    result: PrivateAskDraft,
  },
  askPrivately: {
    ...privateAskGuard,
    capabilityId: "agent.ask.send",
    channel: "desktop:ask-privately",
    payload: PrivateAskSource.extend({
      revision: z.string().min(1),
      requestId: z.uuid(),
      agentId: OPAQUE_ID,
      allowEdits: z.boolean(),
      question: z.string().trim().min(1, "Enter a question for your agent."),
    }),
    result: z.strictObject({ answer: z.string().min(1) }),
  },
  stopPrivateAsk: {
    ...privateAskGuard,
    capabilityId: "agent.ask.stop",
    channel: "desktop:stop-private-ask",
    payload: z.strictObject({ workspaceId: WORKSPACE_ID, requestId: z.uuid() }),
  },
} as const satisfies OperationTable;

export const RunnerSelfTestPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    agentId: AgentId,
  })
  .strict();
export type RunnerSelfTestPayload = z.infer<typeof RunnerSelfTestPayload>;

export const StopAgentRunPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    runId: OPAQUE_ID,
  })
  .strict();
export type StopAgentRunPayload = z.infer<typeof StopAgentRunPayload>;

export const ResumeThreadDispatchPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    threadId: OPAQUE_ID,
  })
  .strict();
export type ResumeThreadDispatchPayload = z.infer<typeof ResumeThreadDispatchPayload>;

// The most earlier posts of an agent's chat one dispatch read covers.
export const CHAT_DISPATCH_POST_THREADS_MAX = 1_000;
export const ChatDispatchStateForThreadPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    // The conversation. An agent's chat with only earlier posts has none.
    threadId: OPAQUE_ID.nullable(),
    // An agent's chat's earlier posts, where a reply can wait for the agent too.
    postThreadIds: z.array(OPAQUE_ID).max(CHAT_DISPATCH_POST_THREADS_MAX).optional(),
    // The conversation's other threads, when two devices started it before
    // they synced. A run there is the conversation's too.
    laneThreadIds: z.array(OPAQUE_ID).max(CHAT_DISPATCH_POST_THREADS_MAX).optional(),
  })
  .strict();
export type ChatDispatchStateForThreadPayload = z.infer<typeof ChatDispatchStateForThreadPayload>;

// A run that ended without the agent's reply, for the line under its
// message. Its notice says the same words.
export const ChatDispatchFailedRun = z
  .object({
    runId: OPAQUE_ID,
    triggerMessageId: OPAQUE_ID,
    // "Nova didn't reply. Its run ended with an error."
    words: z.string().min(1).max(1_000),
    // When Try again can't run the request, what the person can do instead,
    // on its own line. Its toast and Notices row end with the same sentence.
    nextStep: z
      .discriminatedUnion("kind", [
        // An agent that is set up and on, asked again in a message. The chat
        // words it: "Message Nova to ask again." in the agent's own chat, where
        // any message asks it; elsewhere "Mention @Nova to ask again.", with the
        // handle the composer inserts, or "Message 🦊 in its own chat to ask
        // again." for a name with no handle.
        z
          .object({
            kind: z.literal("message"),
            agentId: AgentId,
            name: z.string().min(1).max(1_000),
            handle: z.string().min(1).max(200).optional(),
          })
          .strict(),
        // For an agent the @ menu can't offer, a step in Settings: "Add an agent
        // in Settings to ask again." when it's gone, and "Turn Nova on in
        // Settings to ask again." when it's an agent dohc starts that's off.
        z.object({ kind: z.literal("add-agent") }).strict(),
        z.object({ kind: z.literal("turn-on"), name: z.string().min(1).max(1_000) }).strict(),
      ])
      .optional(),
    retryable: z.boolean(),
  })
  .strict();
export type ChatDispatchFailedRun = z.infer<typeof ChatDispatchFailedRun>;
export type ChatDispatchNextStep = NonNullable<ChatDispatchFailedRun["nextStep"]>;

export function nextStepSettingsAction(
  step: Exclude<ChatDispatchNextStep, { kind: "message" }>,
): string {
  return step.kind === "add-agent" ? "Add an agent" : `Turn ${step.name} on`;
}

// A failed run's next step as one sentence, for the line under its message,
// its toast and its Notices row. `chatAgentId` is the agent whose own chat
// the run answered in, if any.
export function nextStepWords(step: ChatDispatchNextStep, chatAgentId: string | undefined): string {
  if (step.kind !== "message") return `${nextStepSettingsAction(step)} in Settings to ask again.`;
  return step.agentId === chatAgentId
    ? `Message ${step.name} to ask again.`
    : step.handle
      ? `Mention @${step.handle} to ask again.`
      : `Message ${step.name} in its own chat to ask again.`;
}

export const ChatDispatchStateForThreadResult = z
  .object({
    liveRunId: OPAQUE_ID.nullable(),
    // The message the live run answers, so its working line sits under it.
    liveTriggerMessageId: OPAQUE_ID.nullable(),
    liveStartedAtMs: z.number().int().nonnegative().optional(),
    // The agent at work in the live run, so a group's chat can name it.
    liveAgent: z
      .object({ agentId: AgentId, name: z.string().min(1).max(1_000) })
      .strict()
      .optional(),
    pendingCount: z.number().int().nonnegative(),
    postPending: z.boolean().optional(),
    paused: z.boolean(),
    pausedOtherThreadIds: z
      .array(OPAQUE_ID)
      .min(1)
      .max(CHAT_DISPATCH_POST_THREADS_MAX * 2)
      .optional(),
    // The messages here and in the earlier posts asked for that wait for the
    // agent at work, here or in another chat, to end its run, so a line under
    // each says it will reply.
    waiting: z
      .object({
        agentId: AgentId,
        name: z.string().min(1).max(1_000),
        triggerMessageIds: z.array(OPAQUE_ID).min(1),
        roomFolder: PATH_STRING.optional(),
      })
      .strict()
      .optional(),
    // The conversation's run that didn't reply, while it is the one to show.
    failedRun: ChatDispatchFailedRun.optional(),
  })
  .strict();
export type ChatDispatchStateForThreadResult = z.infer<typeof ChatDispatchStateForThreadResult>;

export type RetryStoppedRunResult = Awaited<
  ReturnType<OperationBridge<typeof stoppedRunOperations>["retryStoppedRun"]>
>;

export const RunnerSelfTestResult = z
  .object({
    ok: z.boolean(),
    detail: z.string().min(1).max(2_000),
    // The run's log, when the check started a runner.
    logPath: z.string().min(1).max(4_096).optional(),
    // The runner replied, but not as the check's run, so the check can't pass.
    unconfirmed: z.literal(true).optional(),
    // Another agent or check held the workspace, so the check didn't start.
    busy: z.literal(true).optional(),
  })
  .strict();
export type RunnerSelfTestResult = z.infer<typeof RunnerSelfTestResult>;

export const DesktopUserSettings = DesktopUserSettingsSchema;
export const DesktopUserSettingsResult = DesktopUserSettingsResultSchema;
export type DesktopUserSettings = DesktopUserSettingsType;
export type DesktopUserSettingsResult = DesktopUserSettingsResultType;

// `base` is the settings the caller changed. Main writes only the difference,
// so a caller that has not yet seen an edit made in the file cannot undo it.
// Pins or unpins one app in one workspace's sidebar.
export const SetAppPinnedPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    appRoot: SITE_ROOT_STRING,
    pinned: z.boolean(),
  })
  .strict();
export type SetAppPinnedPayload = z.infer<typeof SetAppPinnedPayload>;

// Moves one chat in this person's sidebar for one workspace: back to its
// list, to Archived, or, for a removed agent's chat, off Archived.
export const SetChatArchivedPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    channelId: OPAQUE_ID,
    state: z.enum(["active", "archived", "hidden"]),
  })
  .strict();
export type SetChatArchivedPayload = z.infer<typeof SetChatArchivedPayload>;

// Ids of entries in the settings file, broken ones included, so Undo can put
// back an order with an entry dohc could not use.
export const OrderAgentsPayload = z
  .object({
    order: z.array(z.string().min(1).max(256)).max(256),
  })
  .strict();
export type OrderAgentsPayload = z.infer<typeof OrderAgentsPayload>;

export const SetUserSettingsPayload = z
  .object({
    settings: DesktopUserSettingsSchema,
    base: DesktopUserSettingsSchema,
  })
  .strict();
export type SetUserSettingsPayload = z.infer<typeof SetUserSettingsPayload>;

export const WorkspaceSettings = WorkspaceSettingsSchema;
export const WorkspaceSettingsPatch = WorkspaceSettingsPatchSchema;
export const WorkspaceSettingsResult = WorkspaceSettingsResultSchema;
export type WorkspaceSettings = WorkspaceSettingsType;
export type WorkspaceSettingsPatch = WorkspaceSettingsPatchType;
export type WorkspaceSettingsResult = WorkspaceSettingsResultType;

export const WorkspaceSettingsPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
  })
  .strict();
export type WorkspaceSettingsPayload = z.infer<typeof WorkspaceSettingsPayload>;

export const SetWorkspaceSettingsPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    patch: WorkspaceSettingsPatchSchema,
  })
  .strict();
export type SetWorkspaceSettingsPayload = z.infer<typeof SetWorkspaceSettingsPayload>;

// Native window chrome. The renderer mirrors its theme flip to
// main so the OS titleBarOverlay (Windows/Linux) re-tints with the app; main
// feature-detects overlay support and no-ops where it doesn't exist.
export const SetTitlebarThemePayload = z.object({
  theme: z.enum(["light", "dark"]),
});
export type SetTitlebarThemePayload = z.infer<typeof SetTitlebarThemePayload>;

// Main sends a window's full-screen state to its renderer on every load and
// every change. macOS hides the traffic lights in full screen.
export const WindowFullScreenEvent = z.object({ fullScreen: z.boolean() });
export type WindowFullScreenEvent = z.infer<typeof WindowFullScreenEvent>;

// Main sends whether a window has focus to its renderer on every load and every
// change. Focus that moves into an app's webview leaves the window focused.
export const WindowFocusedEvent = z.object({ focused: z.boolean() });
export type WindowFocusedEvent = z.infer<typeof WindowFocusedEvent>;

export const EditHistoryCommand = z.enum(EDIT_HISTORY_COMMANDS);

// Application-menu commands. The menu sends these names and the shell routes
// them through the same command registry the palette uses — menu items never
// grow their own action definitions.
export const MenuCommand = z.enum(MENU_COMMANDS);
export type MenuCommand = z.infer<typeof MenuCommand>;

// One exit round message from main. `request` asks this window whether a
// quit or update may lose its set-aside drafts; `proceed` and `cancelled`
// close the round.
export const ExitRoundMessage = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("request"),
    roundId: z.number().int().positive(),
    exit: z.enum(["quit", "update"]),
  }),
  z.object({ kind: z.literal("proceed"), roundId: z.number().int().positive() }),
  z.object({ kind: z.literal("cancelled"), roundId: z.number().int().positive() }),
]);
export type ExitRoundMessage = z.infer<typeof ExitRoundMessage>;
export const ExitRoundAnswerPayload = z.object({
  roundId: z.number().int().positive(),
  decision: z.enum(["clear", "hold", "cancel"]),
});
export type ExitRoundAnswerPayload = z.infer<typeof ExitRoundAnswerPayload>;

// One version round message from main. Before the CLI or MCP changes a
// workspace's versions, `begin` asks each window showing it to save its open
// edits and hold new Collection writes, as the window does before its own
// version change. `end` closes the round. With `changed`, the change ran, and
// the window moves its editors and history to `activeVersionId`, or asks
// which version is active when it is absent.
export const VersionRoundMessage = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("begin"),
    roundId: z.number().int().positive(),
    workspaceId: z.string().min(1),
  }),
  z.object({
    kind: z.literal("end"),
    roundId: z.number().int().positive(),
    changed: z.boolean(),
    activeVersionId: z.string().min(1).optional(),
  }),
]);
export type VersionRoundMessage = z.infer<typeof VersionRoundMessage>;
// Ready once the window saved its edits and holds new ones, or the reason it
// couldn't, in a person's words.
export const VersionRoundAnswerPayload = z.discriminatedUnion("ready", [
  z.object({ roundId: z.number().int().positive(), ready: z.literal(true) }),
  z.object({
    roundId: z.number().int().positive(),
    ready: z.literal(false),
    reason: z.string().min(1).max(1000),
  }),
]);
export type VersionRoundAnswerPayload = z.infer<typeof VersionRoundAnswerPayload>;
// The workspace whose canvas this window now shows, or null once it left.
export const JoinVersionRoundsPayload = z.object({ workspaceId: WORKSPACE_ID.nullable() });
export type JoinVersionRoundsPayload = z.infer<typeof JoinVersionRoundsPayload>;

export const updateOperations = {
  checkForUpdates: {
    capabilityId: "device.update.check",
    scope: "device",
    channel: "desktop:check-for-updates",
    payload: z.void(),
    result: UpdateCheckResult,
    guard: "trusted-sender",
  },
  downloadUpdate: {
    capabilityId: "device.update.download",
    scope: "device",
    channel: "desktop:download-update",
    payload: z.object({}),
    result: UpdateActionResult,
    guard: "trusted-sender",
  },
  installUpdate: {
    capabilityId: "device.update.install",
    scope: "device",
    channel: "desktop:install-update",
    payload: z.void(),
    result: UpdateActionResult,
    guard: "trusted-sender",
  },
} as const satisfies OperationTable;

// Workspace content search. The renderer mints a bounded
// searchId per search; main spawns ripgrep rooted at the real workspace root
// and STREAMS batches back over the desktop:search-results event channel.
// SearchResultsEvent is parsed before send and again in the preload.
const SEARCH_ID = z.string().min(1).max(SEARCH_EVENT_MAX_ID_CHARS);

export const SearchResultsEventEntry = z
  .object({
    path: SAFE_RELATIVE_PATH,
    line: z.number().int().min(1),
    column: z.number().int().min(1),
    preview: z.string().max(SEARCH_EVENT_MAX_PREVIEW_CHARS),
    matchStart: z.number().int().nonnegative(),
    matchEnd: z.number().int().nonnegative(),
    surface: z.enum(["file", "chat"]).optional(),
    threadId: OPAQUE_ID.optional(),
    objectId: OPAQUE_ID.optional(),
    title: z.string().min(1).max(500).optional(),
  })
  .refine(
    (entry) => entry.matchEnd >= entry.matchStart && entry.matchEnd <= entry.preview.length,
    "match offsets must be ordered and inside the preview",
  );
export type SearchResultsEventEntry = z.infer<typeof SearchResultsEventEntry>;

export const SearchResultsEvent = z.object({
  searchId: SEARCH_ID,
  entries: z.array(SearchResultsEventEntry).max(SEARCH_EVENT_MAX_ENTRIES),
  done: z.boolean(),
  limitHit: z.boolean(),
  // A search that is fail-closed by a broken policy file (or otherwise paused)
  // carries a short notice so the panel can explain the empty result.
  notice: z.string().min(1).max(SEARCH_EVENT_MAX_NOTICE_CHARS).optional(),
});
export type SearchResultsEvent = z.infer<typeof SearchResultsEvent>;

export const WorkspaceSearchPayload = z.object({
  workspaceId: WORKSPACE_ID,
  searchId: SEARCH_ID,
  // Bounded like every IPC string: a pattern is a line of text, never a blob.
  query: z.string().min(1).max(1000),
  caseSensitive: z.boolean().optional(),
  wholeWord: z.boolean().optional(),
  regex: z.boolean().optional(),
  includeGlob: z.string().min(1).max(256).optional(),
  excludeGlob: z.string().min(1).max(256).optional(),
});
export type WorkspaceSearchPayload = z.infer<typeof WorkspaceSearchPayload>;

// Main classifies the daemon's typed refusal before Electron turns a rejected
// invoke into a message-only Error. The renderer receives this closed result,
// so retry behavior never depends on user-facing daemon copy.
export const WorkspaceSearchStartResult = z.discriminatedUnion("status", [
  z.object({ status: z.literal("accepted") }).strict(),
  z
    .object({
      status: z.literal("refused"),
      code: z.literal("workspace-updating"),
    })
    .strict(),
]);
export type WorkspaceSearchStartResult = z.infer<typeof WorkspaceSearchStartResult>;

export const CancelWorkspaceSearchPayload = z.object({
  searchId: SEARCH_ID,
});
export type CancelWorkspaceSearchPayload = z.infer<typeof CancelWorkspaceSearchPayload>;

// Workspace content search answers accepted once the rg child spawns, or a
// typed refusal while initial capture runs. Results stream separately through
// onSearchResults, and a new search cancels the previous one in main. The
// search's workspace operation outlives the answer, so the start handler holds
// that operation itself instead of taking the active-workspace guard.
export const workspaceSearchOperations = {
  searchWorkspace: {
    capabilityId: "search.start",
    scope: "workspace",
    handlerCheck: {
      check: "workspaceSearchHandlers.withWorkspaceOperation",
      reason: "The streaming operation outlives the initial reply.",
    },
    channel: "desktop:search-workspace",
    payload: WorkspaceSearchPayload,
    result: WorkspaceSearchStartResult,
    guard: "trusted-sender",
  },
  cancelWorkspaceSearch: {
    capabilityId: "search.cancel",
    scope: "workspace",
    handlerCheck: {
      check: "workspaceSearchHandlers.authorizeCancel + owner.cancel",
      reason: "Cancellation is bound to the sender and its search id.",
    },
    channel: "desktop:cancel-workspace-search",
    payload: CancelWorkspaceSearchPayload,
    guard: "trusted-sender",
  },
} satisfies OperationTable;

// Offline copies of Collections that an account change could not remove, by
// the workspaces that hold them; whether dohc could not read its record of
// them; and whether it still owes a look in every workspace for them. Remove
// tries again and answers what is still left.
export const CollectionCopiesLeft = z.object({
  workspaces: z.array(z.string().min(1).max(4096)).max(1000),
  recordUnreadable: z.boolean(),
  sweepPending: z.boolean(),
});
export type CollectionCopiesLeft = z.infer<typeof CollectionCopiesLeft>;
export const CollectionCopiesLeftChangedEvent = z.undefined();
export const collectionCopiesLeftOperations = {
  readCollectionCopiesLeft: {
    capabilityId: "collection.copies.left.read",
    scope: "device",
    channel: "desktop:read-collection-copies-left",
    payload: z.object({}),
    result: CollectionCopiesLeft,
    guard: "trusted-sender",
  },
  removeCollectionCopiesLeft: {
    capabilityId: "collection.copies.left.remove",
    scope: "device",
    channel: "desktop:remove-collection-copies-left",
    payload: z.object({}),
    result: CollectionCopiesLeft,
    guard: "trusted-sender",
  },
} satisfies OperationTable;

// Crash reports. Main keeps each crash on this computer as plain text and
// sends nothing on its own. A report leaves only after the person confirms
// in main's own dialog, which names where it goes and can show the exact
// text. One report holds the problems recorded since the last send or
// dismiss.
export const CrashReportSource = z.enum(["main", "window", "gpu", "utility", "engine"]);
export type CrashReportSource = z.infer<typeof CrashReportSource>;
// Five problems of at most 6,000 characters each, with the header.
export const CRASH_REPORT_MAX_CHARS = 32_768;
export const CrashReportView = z.object({
  // Changes whenever the text does.
  revision: z.number().int().positive(),
  // The last problem in this text. Dismiss removes up to it, so a newer
  // problem stays.
  through: z.number().int().positive(),
  // The person read every problem in it, so its toast does not show again.
  // The row stays in Notices until Dismiss or Send.
  read: z.boolean(),
  // Where the newest problem happened. The notice names it.
  source: CrashReportSource,
  problems: z.number().int().positive(),
  atMs: z.number().int().nonnegative(),
  text: z.string().min(1).max(CRASH_REPORT_MAX_CHARS),
});
export type CrashReportView = z.infer<typeof CrashReportView>;
export const ReadCrashReportResult = z.object({
  report: CrashReportView.nullable(),
  // The host a sent report goes to. Null when this build has no report
  // server, so the notice offers only Copy report.
  sendTo: z.string().min(1).max(255).nullable(),
});
export type ReadCrashReportResult = z.infer<typeof ReadCrashReportResult>;
export const CrashReportChangedEvent = z.undefined();

export const crashReportOperations = {
  readCrashReport: {
    capabilityId: "crash.read",
    scope: "device",
    channel: "desktop:read-crash-report",
    payload: z.object({}),
    result: ReadCrashReportResult,
    guard: "trusted-sender",
  },
  dismissCrashReport: {
    capabilityId: "crash.dismiss",
    scope: "device",
    channel: "desktop:dismiss-crash-report",
    payload: z.object({ through: z.number().int().positive() }),
    guard: "trusted-sender",
  },
  // Closing the toast or reading the row. Main saves it, so the toast does
  // not show again after a restart.
  markCrashReportRead: {
    capabilityId: "crash.mark",
    scope: "device",
    channel: "desktop:mark-crash-report-read",
    payload: z.object({ through: z.number().int().positive() }),
    guard: "trusted-sender",
  },
  // Opens main's dialog. Sent is true only when the person confirmed there
  // and the server took the report.
  sendCrashReport: {
    capabilityId: "crash.send",
    scope: "device",
    channel: "desktop:send-crash-report",
    payload: z.object({}),
    result: z.object({ sent: z.boolean() }),
    guard: "trusted-sender",
  },
} satisfies OperationTable;

// A window left showing a workspace after Forget can no longer edit it.
// OpenElsewhere: another window shows that workspace now. Null for a window
// that shows its workspace as it is open now. Both rows read only the sending
// window's own session; the renderer names no workspace or window.
export const OldWindowState = z
  .strictObject({ workspaceId: WORKSPACE_ID, openElsewhere: z.boolean() })
  .nullable();
export type OldWindowState = z.infer<typeof OldWindowState>;
// A window's old window state may have changed: read it again.
export const OldWindowStateChangedEvent = z.undefined();
export const oldWindowOperations = {
  readOldWindowState: {
    capabilityId: "window.old.read",
    scope: "workspace",
    channel: "desktop:read-old-window-state",
    payload: z.strictObject({}),
    result: OldWindowState,
    guard: "trusted-sender",
    handlerCheck: {
      check: "rendererWorkspaceSessions.current(event.sender)",
      reason: "The handler reads only the sending window's own session.",
    },
  },
  // Brings the other window that shows the sending window's workspace to the
  // front. Opens no window, and does nothing when no other window shows it.
  goToWorkspaceWindow: {
    capabilityId: "window.old.go",
    scope: "workspace",
    channel: "desktop:go-to-workspace-window",
    payload: z.strictObject({}),
    guard: "trusted-sender",
    handlerCheck: {
      check: "rendererWorkspaceSessions.current(event.sender)",
      reason: "The handler finds the window from the sending window's own session.",
    },
  },
} as const satisfies OperationTable;

// Work links: <server origin>/l/<work reference>. The renderer names only the
// message; main finds the workspace's server and mints the reference. A
// workspace that does not sync has no server and gives no link.
export const MakeMessageLinkPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    messageId: OPAQUE_ID,
  })
  .strict();
export type MakeMessageLinkPayload = z.infer<typeof MakeMessageLinkPayload>;
export const MakeMessageLinkResult = z
  .object({ url: z.string().min(1).max(2_048) })
  .strict()
  .nullable();
export type MakeMessageLinkResult = z.infer<typeof MakeMessageLinkResult>;
// Only the window's open workspace may ask. Main tries it first, then the
// other workspaces on the link's server, because main owns which workspace a
// window switches to.
export const ResolveWorkLinkPayload = z
  .object({
    workspaceId: WORKSPACE_ID,
    url: z.string().min(1).max(2_048),
  })
  .strict();
export type ResolveWorkLinkPayload = z.infer<typeof ResolveWorkLinkPayload>;
// The message a work link names, in a workspace on this computer. Null when no
// workspace on this computer that syncs with the link's server holds it.
export const WorkLinkPlace = WorkspaceActivatedMessage.extend({
  workspaceId: WORKSPACE_ID,
}).strict();
export type WorkLinkPlace = z.infer<typeof WorkLinkPlace>;
export function encodeTransactionalRecordKey(recordId: unknown): string | undefined {
  const id = WorkRecordId.safeParse(recordId);
  return id.success ? JSON.stringify(id.data) : undefined;
}

export const CurrentWorkTarget = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("file"), path: SAFE_RELATIVE_PATH }).strict(),
  z.object({ kind: z.literal("app"), path: SAFE_RELATIVE_PATH }).strict(),
  z
    .object({
      kind: z.literal("data"),
      datasetPath: SAFE_RELATIVE_PATH,
      expectedDatasetId: OPAQUE_ID,
      tableId: OPAQUE_ID,
      recordId: WorkRecordId.optional(),
    })
    .strict(),
]);
export type CurrentWorkTarget = z.infer<typeof CurrentWorkTarget>;
export const workLinkOperations = {
  makeMessageLink: {
    capabilityId: "chat.message.link",
    scope: "workspace",
    channel: "desktop:make-message-link",
    payload: MakeMessageLinkPayload,
    result: MakeMessageLinkResult,
    guard: "active-workspace",
    inactiveMessage: "Chats stopped because this window changed workspaces.",
  },
  resolveWorkLink: {
    capabilityId: "work.link.resolve",
    scope: "workspace",
    channel: "desktop:resolve-work-link",
    payload: ResolveWorkLinkPayload,
    result: WorkLinkPlace.nullable(),
    guard: "active-workspace",
    inactiveMessage: "This window changed workspaces.",
  },
  makeWorkReference: {
    capabilityId: "work.reference.make",
    scope: "workspace",
    channel: "desktop:make-work-reference",
    payload: z.object({ workspaceId: WORKSPACE_ID, target: CurrentWorkTarget }).strict(),
    result: WorkReference,
    guard: "active-workspace",
    inactiveMessage: "This window changed workspaces.",
  },
  // The files too large to sync, which stay on this computer.
  listLargeFiles: {
    capabilityId: "file.list",
    reads: true,
    scope: "workspace",
    channel: "desktop:list-large-files",
    payload: z.object({ workspaceId: WORKSPACE_ID }).strict(),
    result: z.object({ paths: z.array(PATH_STRING) }).strict(),
    guard: "active-workspace",
    inactiveMessage: "This window changed workspaces.",
  },
} as const satisfies OperationTable;

// Reports and diagnostics. Only main sends usage and error reports, and
// only when this build names a report service and the person's switches in
// Privacy allow it. Diagnostics stay on this computer unless the person
// copies them or saves them to a file.
export const DIAGNOSTICS_MAX_CHARS = 40_000;
export const ReportKinds = z.object({ usage: z.boolean(), errors: z.boolean() });
export type ReportKinds = z.infer<typeof ReportKinds>;
export const ReadDiagnosticsResult = z.object({
  text: z.string().min(1).max(DIAGNOSTICS_MAX_CHARS),
  // The report services this launch can send to.
  available: ReportKinds,
});
export type ReadDiagnosticsResult = z.infer<typeof ReadDiagnosticsResult>;
// An error a dohc window caught or did not catch. Main keeps the class only
// when it is on a known list and a frame only inside dohc's own code; the
// message never leaves the window.
export const RendererThrown = z.union([
  z.object({ name: z.string().max(100), stack: z.string().max(16_000) }),
  // A thrown value that is not an Error.
  z.object({
    type: z.enum([
      "string",
      "number",
      "bigint",
      "boolean",
      "symbol",
      "undefined",
      "object",
      "function",
    ]),
  }),
]);
export type RendererThrown = z.infer<typeof RendererThrown>;
export const RendererErrorPayload = z.object({
  origin: z.enum(["boundary", "uncaught", "rejection"]),
  error: RendererThrown,
});
export type RendererErrorPayload = z.infer<typeof RendererErrorPayload>;

export const reportingOperations = {
  readDiagnostics: {
    capabilityId: "diagnostics.read",
    scope: "device",
    channel: "desktop:read-diagnostics",
    payload: z.object({}),
    result: ReadDiagnosticsResult,
    guard: "trusted-sender",
  },
  // Main asks where to save, then writes the text it builds itself.
  saveDiagnostics: {
    capabilityId: "diagnostics.save",
    scope: "device",
    channel: "desktop:save-diagnostics",
    payload: z.object({}),
    result: z.object({ saved: z.boolean() }),
    guard: "trusted-sender",
  },
  // The reports a window must name in the notice before any leaves. None
  // means no notice is due. Asking changes nothing.
  readReportsNotice: {
    capabilityId: "reports.notice.read",
    scope: "device",
    channel: "desktop:read-reports-notice",
    payload: z.object({}),
    result: ReportKinds,
    guard: "trusted-sender",
  },
  // The window shows a notice that names these reports, so they may leave
  // from now on.
  acknowledgeReportsNotice: {
    capabilityId: "reports.notice.acknowledge",
    scope: "device",
    channel: "desktop:acknowledge-reports-notice",
    payload: ReportKinds,
    guard: "trusted-sender",
  },
  reportRendererError: {
    capabilityId: "reports.error.send",
    scope: "device",
    channel: "desktop:report-renderer-error",
    payload: RendererErrorPayload,
    guard: "trusted-sender",
  },
} satisfies OperationTable;

// The usage record: counts dohc keeps on this computer and never sends. Only
// Privacy reads or changes it; no CLI, MCP or share-link door does. `counted`
// is false where this build does not count that door, so a zero there means
// nothing. `file` is for this computer's screen only, never for a copy.
// `setAside` names the newest record set aside in the same folder.
export const INVALID_USAGE_RECORD = "INVALID_USAGE_RECORD";
const UsageRecordSetAside = z.string().max(255).nullable();
const UsageRecordCell = z.strictObject({
  count: z.number().int().nonnegative(),
  counted: z.boolean(),
});
export const UsageRecordRow = z.strictObject({
  capabilityId: z.string().max(128),
  label: z.string().max(200),
  doors: z.strictObject({
    renderer: UsageRecordCell,
    cli: UsageRecordCell,
    mcp: UsageRecordCell,
    automation: UsageRecordCell,
  }),
  lastUsed: z.iso.date().nullable(),
});
export type UsageRecordRow = z.infer<typeof UsageRecordRow>;
export const UsageRecordResult = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("readable"),
    enabled: z.boolean(),
    file: z.string().max(4096),
    since: z.iso.date().nullable(),
    incompleteDays: z.number().int().nonnegative(),
    rows: z.array(UsageRecordRow).max(500),
    setAside: UsageRecordSetAside,
  }),
  // dohc leaves a record it cannot read as it is, and counts nothing.
  z.strictObject({
    status: z.literal("unreadable"),
    file: z.string().max(4096),
    code: z.string().max(64),
    setAside: UsageRecordSetAside,
  }),
]);
export type UsageRecordResult = z.infer<typeof UsageRecordResult>;

export const UsageRecordStoppedEvent = z.undefined();

// Disconnect removed this sign-in from this computer, but its server did not
// confirm that it ended there. Null when dohc could not read whose it was.
export const SignInNotEndedEvent = z
  .object({
    serverUrl: z.string().min(1).max(2048),
    email: z.string().min(1).max(320),
  })
  .nullable();
export type SignInNotEndedEvent = z.infer<typeof SignInNotEndedEvent>;

export const usageRecordOperations = {
  readUsageRecord: {
    capabilityId: "usage.read",
    scope: "device",
    channel: "desktop:read-usage-record",
    payload: z.strictObject({}),
    result: UsageRecordResult,
    guard: "trusted-sender",
  },
  clearUsageRecord: {
    capabilityId: "usage.clear",
    scope: "device",
    channel: "desktop:clear-usage-record",
    payload: z.strictObject({}),
    guard: "trusted-sender",
  },
  setUsageRecordEnabled: {
    capabilityId: "usage.switch",
    scope: "device",
    channel: "desktop:set-usage-record-enabled",
    payload: z.strictObject({ enabled: z.boolean() }),
    guard: "trusted-sender",
  },
  startUsageRecord: {
    capabilityId: "usage.start",
    scope: "device",
    channel: "desktop:start-usage-record",
    payload: z.strictObject({}),
    guard: "trusted-sender",
  },
  restoreUsageRecord: {
    capabilityId: "usage.restore",
    scope: "device",
    channel: "desktop:restore-usage-record",
    payload: z.strictObject({}),
    guard: "trusted-sender",
  },
} satisfies OperationTable;

// Notices sent to a person. "account" rows come from the signed-in account's
// notice list on the relay and reach all of that person's computers. "local"
// rows stay on this computer: nobody is signed in, the workspace does not sync
// through the signed-in server, or the server has no notice list. Dismissed
// rows are not listed. Lengths count code points, as the relay does.
export const NoticeStoreName = z.enum(["local", "account"]);
const codePoints = (min: number, max: number) =>
  z.string().refine((value) => {
    const length = [...value].length;
    return length >= min && length <= max;
  });
const NOTICE_TARGET_FIELD = codePoints(1, NOTICE_TARGET_FIELD_MAX_CHARS).optional();
export const NoticeTargetShape = z
  .object({
    path: NOTICE_TARGET_FIELD,
    record: NOTICE_TARGET_FIELD,
    thread: NOTICE_TARGET_FIELD,
    message: NOTICE_TARGET_FIELD,
    share: NOTICE_TARGET_FIELD,
    automation: NOTICE_TARGET_FIELD,
    run: NOTICE_TARGET_FIELD,
    recovery: z.literal("automation-controls").optional(),
    settings: z.literal("agents").optional(),
    agent: NOTICE_TARGET_FIELD,
  })
  .refine(isNoticeTarget);
export const AutomationControlsTargetShape = z
  .object({
    recovery: z.literal("automation-controls"),
    automation: codePoints(1, NOTICE_TARGET_FIELD_MAX_CHARS),
    path: codePoints(1, NOTICE_TARGET_FIELD_MAX_CHARS),
    run: NOTICE_TARGET_FIELD,
  })
  .refine(isNoticeTarget);
export const RefusalCoordinate = z.union([
  z.object({
    originId: z.string(),
    originSeq: z.number().int(),
    reasonSha256: z.string().regex(/^[0-9a-f]{64}$/u),
  }),
  z.object({
    obligationOrder: z.number().int().positive(),
    checkpointSha256: z.string(),
    headSha256: z.string().nullable(),
  }),
]);
export type RefusalCoordinate = z.infer<typeof RefusalCoordinate>;
// An app that waits for Publish app, or with a canvas for Manage apps. `live` is what people had when the agent asked.
export const SharedAppWait = z.object({
  // The only account that sees it.
  account: z.string().min(1).max(8_192),
  grantId: z.string().max(128).nullable(),
  live: z.string().max(128).nullable(),
  reference: z.string().max(128).optional(),
  canvas: z.string().max(128).optional(),
});
export type SharedAppWait = z.infer<typeof SharedAppWait>;
export const NoticeRow = z.object({
  store: NoticeStoreName,
  refusalCoordinates: z.array(RefusalCoordinate).optional(),
  noticeId: codePoints(1, NOTICE_ID_MAX_CHARS),
  kind: z.string().min(1).max(64),
  // A local row names this computer's workspace. An account row names the
  // workspace, or the share the person reads it through when it is not theirs.
  workspaceId: z.string().min(1).max(1_024).nullable(),
  recipientShareId: z.string().min(1).max(128).nullable(),
  senderKind: z.enum(["person", "agent", "automation"]).nullable(),
  senderLabel: codePoints(1, NOTICE_SENDER_LABEL_MAX_CHARS).nullable(),
  title: codePoints(1, NOTICE_TITLE_MAX_CHARS),
  body: codePoints(0, NOTICE_BODY_MAX_CHARS),
  detail: z.string().max(262_144).optional(),
  // Null once the person can no longer open what the notice pointed at.
  target: NoticeTargetShape.nullable(),
  sharedApp: SharedAppWait.optional(),
  createdAtMs: z.number().int().nonnegative(),
  readAtMs: z.number().int().nonnegative().nullable(),
  // This person posted it from this computer. Try again on a failed run
  // works only here, where the run's claim is.
  postedHere: z.boolean(),
});
export type NoticeRow = z.infer<typeof NoticeRow>;
export const NoticeRef = z.object({
  store: NoticeStoreName,
  refusalCoordinates: NoticeRow.shape.refusalCoordinates,
  noticeId: codePoints(1, NOTICE_ID_MAX_CHARS),
});
export type NoticeRef = z.infer<typeof NoticeRef>;
// The signed-in account a list shows, the same key cloudSessionChanged
// carries, or null when nobody is signed in.
const NoticeAccountKey = z.string().min(1).max(8_192).nullable();
export const ListNoticesResult = z.object({
  account: NoticeAccountKey,
  notices: z.array(NoticeRow),
});
export const NOTICE_MARK_BATCH_MAX = 500;
// One notice as it opens or is dismissed, or every unread one for "Mark all
// read", in batches. Account rows are marked only while the account the
// list showed is still signed in.
export const MarkNoticesPayload = z.object({
  account: NoticeAccountKey,
  mark: z.enum(["read", "dismissed"]),
  notices: z.array(NoticeRef).min(1).max(NOTICE_MARK_BATCH_MAX),
});
export type MarkNoticesPayload = z.infer<typeof MarkNoticesPayload>;
export const NoticesChangedEvent = z.undefined();
// Run now on a skipped schedule's notice, from the list for `account`.
export const RunSkippedScheduleNowPayload = z.object({
  account: NoticeAccountKey,
  notice: NoticeRef,
});
// `note` is null once the run started on this computer, or says why not.
export const RunSkippedScheduleNowResult = z.object({ note: z.string().max(500).nullable() });
// Try again on a failed run's notice, from the list for `account`.
// `startOver` confirms running a changed automation from the beginning.
export const RetryAutomationNoticePayload = z.object({
  account: NoticeAccountKey,
  notice: NoticeRef,
  startOver: z.boolean(),
});
export const RetryAutomationNoticeResult = z.union([
  z.object({ status: z.literal("queued"), press: z.boolean() }),
  z.object({
    status: z.literal("definition-changed"),
    repeatsMessages: z.boolean(),
    repeatsWebhooks: z.boolean().optional(),
  }),
  z.object({ status: z.literal("switched-off"), target: AutomationControlsTargetShape }),
  z.object({ status: z.literal("refused"), reason: z.string().min(1).max(2_000) }),
]);

// Which of the owner's computers runs a workspace's schedules.
const ScheduleHostWorkspace = z.object({ workspaceId: z.string().min(1).max(256) });
// The workspace whose schedule host changed.
export const ScheduleHostChangedEvent = z.string().min(1).max(256);
export const ChatDispatchNotice = z.object({
  id: z.string().min(1),
  // The wake reasons are about a message from your phone this computer won or
  // saved and can't finish: the saved file is unreadable, the server no longer
  // lists its claim, its workspace stopped syncing here, or the server no
  // longer knows its queued request.
  // wake-runners-refused: the server can't take this computer's agents as they are, so none of them is declared.
  // wake-runners-unreadable: the file naming where they are declared can't be read, so nothing is declared or
  // withdrawn until it can.
  reason: z.enum([
    "no-runner",
    "budget-paused",
    "wake-unreadable",
    "wake-dropped",
    "wake-parked",
    "wake-unconfirmed",
    "wake-runners-refused",
    "wake-runners-unreadable",
    // A message waits because dohc could not give it to an agent's own thread. dohc tries again by itself.
    "forward-stuck",
  ]),
  // Absent only for wake-unreadable, which is about a file rather than a thread.
  threadId: z.string().min(1).optional(),
  wakeId: z.string().min(1).optional(),
  messageId: z.string().min(1).optional(),
  // The saved file wake-unreadable or wake-runners-unreadable names.
  file: z.string().min(1).optional(),
  // The agent wake-runners-refused names, when it names one.
  agentId: z.string().min(1).optional(),
  // The paused thread's group, so Open lands on the thread itself.
  channelId: z.string().min(1).optional(),
  runId: z.string().min(1).optional(),
  logPath: z.string().min(1).optional(),
  message: z.string().min(1),
});
export type ChatDispatchNotice = z.infer<typeof ChatDispatchNotice>;
// One notice for each of the other reasons, and one for each paused chat.
export const CHAT_DISPATCH_NOTICES_MAX = 64;
export const ChatDispatchNoticesEvent = z.object({
  workspaceId: z.string().min(1),
  revision: z.number().int().nonnegative(),
  notices: z.array(ChatDispatchNotice).max(CHAT_DISPATCH_NOTICES_MAX),
});
export type ChatDispatchNoticesEvent = z.infer<typeof ChatDispatchNoticesEvent>;
export const chatDispatchNoticeOperations = {
  registerChatDispatchNotices: {
    capabilityId: "chat.dispatch.notices.read",
    scope: "workspace",
    channel: "desktop:register-chat-dispatch-notices",
    payload: WorkspaceIdPayload,
    result: ChatDispatchNoticesEvent,
    guard: "active-workspace",
    inactiveMessage: "Open this workspace to read its notices about agent replies.",
  },
  dismissChatDispatchNotice: {
    capabilityId: "chat.dispatch.notice.dismiss",
    scope: "workspace",
    channel: "desktop:dismiss-chat-dispatch-notice",
    payload: WorkspaceIdPayload.extend({ id: z.string().min(1) }),
    guard: "active-workspace",
    inactiveMessage: "Open this workspace to dismiss its notice about agent replies.",
  },
  retryChatWakes: {
    capabilityId: "chat.wakes.retry",
    scope: "workspace",
    channel: "desktop:retry-chat-wakes",
    payload: WorkspaceIdPayload,
    guard: "active-workspace",
    inactiveMessage: "Open this workspace to try its agent requests again.",
  },
} as const satisfies OperationTable;

export const phoneAppOperations = {
  retryPhoneApp: {
    capabilityId: "app.phone.retry",
    scope: "workspace",
    channel: "desktop:retry-phone-app",
    payload: WorkspaceIdPayload.extend({ appRoot: z.string().min(1).nullable() }),
    guard: "active-workspace",
    inactiveMessage: "Open this workspace to send its apps to your phones again.",
  },
} as const satisfies OperationTable;

// Whether agent dispatch is paused on this computer, in every workspace. Requests
// wait while it is paused. The pause lasts until it is resumed or dohc quits.
export const ChatDispatchPausedEvent = z.strictObject({ paused: z.boolean() });
export type ChatDispatchPausedEvent = z.infer<typeof ChatDispatchPausedEvent>;
const AgentRunFinishedEvent = z.strictObject({
  workspaceId: z.string().min(1),
  channelId: z.string().min(1),
});
export const chatDispatchPauseOperations = {
  readChatDispatchPaused: {
    capabilityId: "chat.dispatch.pause.read",
    scope: "device",
    channel: "desktop:read-chat-dispatch-paused",
    payload: z.strictObject({}),
    result: ChatDispatchPausedEvent,
    guard: "trusted-sender",
  },
  setChatDispatchPaused: {
    capabilityId: "chat.dispatch.pause.switch",
    scope: "device",
    channel: "desktop:set-chat-dispatch-paused",
    payload: ChatDispatchPausedEvent,
    guard: "trusted-sender",
  },
} as const satisfies OperationTable;

// What dohc may do in T3 Code, in T3 Code's words for a thread's mode. dohc
// can message a thread that runs with this mode or less.
export const T3CodeAccess = z.enum([
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);
export type T3CodeAccess = z.infer<typeof T3CodeAccess>;
// dohc's sign-in to T3 Code on this computer.
export const T3CodeConnectionState = z.strictObject({
  available: z.boolean().optional(),
  // False when this computer cannot encrypt the sign-in, so dohc does not connect.
  canKeep: z.boolean(),
  // When the sign-in runs out, or null when dohc has none.
  signedInUntilMs: z.number().nullable(),
  // What the person allowed in dohc: the mode of the threads dohc can message.
  // Null when dohc has no sign-in, or the person chose on T3 Code's own page.
  access: T3CodeAccess.nullable(),
  // True when dohc can make its own sign-in code here, so one click in dohc
  // allows it. False when the person must allow dohc on T3 Code's page.
  canAllowHere: z.boolean(),
});
export type T3CodeConnectionState = z.infer<typeof T3CodeConnectionState>;
export const T3CodeProjectList = z.strictObject({
  projects: z.array(z.strictObject({ id: z.string(), title: z.string() })),
});
export type T3CodeProjectList = z.infer<typeof T3CodeProjectList>;
export const T3CodeModelList = z.strictObject({
  providers: z.array(
    z.strictObject({
      instanceId: z.string(),
      name: z.string(),
      models: z.array(
        z.strictObject({
          id: z.string(),
          name: z.string(),
          effort: z.strictObject({ id: z.string(), values: z.array(z.string()) }).optional(),
        }),
      ),
    }),
  ),
});
export type T3CodeModelList = z.infer<typeof T3CodeModelList>;
export const T3CodeModelChoice = z.strictObject({
  instanceId: z.string().min(1).max(512),
  model: z.string().min(1).max(512),
});
export type T3CodeModelChoice = z.infer<typeof T3CodeModelChoice>;
export const T3CodeThreadPage = z.strictObject({
  threads: z.array(
    z.strictObject({
      id: z.string(),
      title: z.string(),
      // T3 Code's word for the thread's newest run, such as "running".
      status: z.string().nullable(),
      updatedAt: z.string(),
    }),
  ),
  nextCursor: z.number().nullable(),
});
export type T3CodeThreadPage = z.infer<typeof T3CodeThreadPage>;
export const AgentToolThreadTool = z.enum(PROFILE_TOOLS);
export const AgentToolThreadEntry = z.strictObject({
  id: ToolSessionId,
  title: z.string(),
  updatedAt: z.string(),
});
export type AgentToolThreadEntry = z.infer<typeof AgentToolThreadEntry>;
// What an agent thread is doing with the last message dohc forwarded to it
// from one chat thread, for the line at the foot of that chat.
export const AgentThreadLine = z.strictObject({
  agentId: z.string().min(1),
  chatThreadId: z.string().min(1),
  // in-line: the tool took the message and other work is ahead of it.
  // waiting-in-tool: something waits on the person there, such as the thread's own question or an approval.
  // silent: its work ended, dohc reminded it once, and it posted nothing.
  state: z.enum(["in-line", "working", "waiting-in-tool", "silent"]),
  // When this state began.
  sinceMs: z.number(),
  // When the message went to the thread. A chat that shows several chat
  // threads shows the line of the newest.
  forwardedAtMs: z.number(),
  // The tool's id for the question the thread waits on, when it waits on a
  // question. The question itself travels only when the person asks to answer it.
  questionId: z.string().min(1).max(512).nullable(),
  // The thread waits on its person: this message's own work, or the work it is in line behind.
  threadWaiting: z.boolean(),
  // Present while dohc's status reads of the tool keep failing: when one last answered.
  uncheckedSinceMs: z.number().int().nonnegative().optional(),
});
export type AgentThreadLine = z.infer<typeof AgentThreadLine>;
// A question an agent asks the person in its tool's own question box.
export const AgentThreadQuestion = z.strictObject({
  // Some tools name a question by its own words.
  id: z.string().min(1).max(20_000),
  header: z.string(),
  question: z.string(),
  // What an answer carries for an option is its value.
  options: z.array(
    z.strictObject({ label: z.string(), description: z.string(), value: z.string() }),
  ),
  multiSelect: z.boolean(),
  // The person may write an answer of their own.
  allowCustomAnswer: z.boolean(),
  required: z.boolean(),
});
export type AgentThreadQuestion = z.infer<typeof AgentThreadQuestion>;
export const AgentThreadQuestionBox = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("open"),
    requestId: z.string().min(1).max(512),
    questions: z.array(AgentThreadQuestion),
  }),
  // Someone answered it first, in the tool or here.
  z.strictObject({ status: z.literal("already-answered") }),
  // It no longer waits for an answer.
  z.strictObject({ status: z.literal("closed") }),
]);
export type AgentThreadQuestionBox = z.infer<typeof AgentThreadQuestionBox>;
// Answers by question id: the person's own text, or the values of the options they picked.
export const AgentThreadAnswers = z
  .record(
    z.string().min(1).max(20_000),
    // Every option of the largest question dohc shows, and the person's own text.
    z.union([z.string().max(20_000), z.array(z.string().max(2_000)).max(51)]),
  )
  .refine((answers) => Object.keys(answers).length <= 20);
export type AgentThreadAnswers = z.infer<typeof AgentThreadAnswers>;
const AgentThreadQuestionTarget = {
  workspaceId: z.string().min(1),
  agentId: AgentId,
  requestId: z.string().min(1).max(512),
};
export const AgentThreadLinesEvent = z.strictObject({
  workspaceId: z.string().min(1),
  revision: z.number().int().nonnegative(),
  lines: z.array(AgentThreadLine).max(2_000),
});
export type AgentThreadLinesEvent = z.infer<typeof AgentThreadLinesEvent>;
const CanvasThreadScope = {
  workspaceId: z.string().min(1),
  canvasId: z.uuid(),
};
const CanvasThreadBounds = z.strictObject({
  x: z.number(),
  y: z.number(),
  width: z.number().positive(),
  height: z.number().positive(),
});
export const CanvasThreadLink = z.strictObject({
  id: z.uuid(),
  title: z.string(),
  bounds: CanvasThreadBounds,
});
export type CanvasThreadLink = z.infer<typeof CanvasThreadLink>;
const CanvasThreadTarget = {
  ...CanvasThreadScope,
  linkId: z.uuid(),
  childId: AgentThread.shape.id.optional(),
};
export const CanvasThreadView = z.strictObject({
  title: z.string(),
  model: z.string(),
  status: z.string(),
  readOnly: z.boolean(),
  questionId: z.string().nullable(),
  waiting: z.boolean(),
  messages: z.array(
    z.strictObject({
      id: z.string(),
      author: z.enum(["user", "agent"]),
      text: z.string(),
      truncated: z.boolean(),
    }),
  ),
  children: z.array(
    z.strictObject({ id: z.string(), title: z.string(), status: z.string(), waiting: z.boolean() }),
  ),
  more: z.boolean(),
  // When each recent run of the main thread, and of the child shown, did what it was asked.
  finishedAtMs: z.strictObject({ main: z.array(z.number()), child: z.array(z.number()) }),
});
export type CanvasThreadView = z.infer<typeof CanvasThreadView>;
// What agents do in a linked thread, and in the subagents under it.
export const CanvasThreadWork = z.strictObject({
  linkId: z.uuid(),
  canvasId: z.uuid(),
  working: z.boolean(),
  // One of them waits on the person, for an answer or an approval.
  waiting: z.literal(true).optional(),
  runIds: z.array(z.string()),
  // The newest run seen to end since dohc began to look.
  lastRun: z
    .strictObject({ id: z.string(), finished: z.boolean(), endedAtMs: z.number() })
    .optional(),
});
export type CanvasThreadWork = z.infer<typeof CanvasThreadWork>;
// One thing in T3 Code that waits on this computer's person, with where to answer it.
// The question itself travels only when the person asks to see it.
export const WaitingAgentQuestion = z.strictObject({
  // The same for as long as this wait lasts, also after a restart. Another wait gets another.
  id: z.string().min(1),
  source: z.discriminatedUnion("from", [
    // A thread linked to a canvas, settled or not. A thread linked to several is given once.
    z.strictObject({
      from: z.literal("widget"),
      canvasId: z.uuid(),
      linkId: z.uuid(),
      // The child thread that asks, when it is one the widget can show.
      childId: AgentThread.shape.id.optional(),
    }),
    // An agent dohc forwards a Room's messages to.
    z.strictObject({
      from: z.literal("room"),
      chatThreadId: z.string().min(1),
      agentId: z.string().min(1),
    }),
  ]),
  // The thread's title, or the Room agent's name.
  title: z.string(),
  // Null when it can only be handled in T3 Code, such as an approval or a private prompt.
  requestId: AgentThreadQuestionTarget.requestId.nullable(),
  // When dohc first saw it wait.
  sinceMs: z.number().int().nonnegative(),
});
export type WaitingAgentQuestion = z.infer<typeof WaitingAgentQuestion>;
// Everything in T3 Code that waits on the person in one home, longest wait first.
export const WaitingAgentQuestions = z.strictObject({
  workspaceId: z.string().min(1),
  // A later answer has a higher number, whether it was read or sent.
  revision: z.number().int().nonnegative(),
  waiting: z.array(WaitingAgentQuestion),
  // False while dohc has not heard from T3 Code about every thread, so more may wait than is listed.
  complete: z.boolean(),
});
export type WaitingAgentQuestions = z.infer<typeof WaitingAgentQuestions>;
export const canvasThreadOperations = {
  listCanvasThreads: {
    capabilityId: "agent.thread.canvas.read",
    scope: "workspace",
    channel: "desktop:list-canvas-threads",
    payload: z.strictObject(CanvasThreadScope),
    // null means this account cannot use private threads here. An owner with none gets [].
    result: z.array(CanvasThreadLink).nullable(),
    guard: "active-workspace",
    inactiveMessage: "Open this home to use its agent threads.",
  },
  readCanvasThreadWork: {
    capabilityId: "agent.thread.canvas.read",
    scope: "workspace",
    channel: "desktop:read-canvas-thread-work",
    // `fresh` shares no answer that another read got just before.
    payload: z.strictObject({ workspaceId: z.string().min(1), fresh: z.boolean().optional() }),
    // Every thread linked to a canvas of this home.
    result: z.array(CanvasThreadWork),
    guard: "active-workspace",
    inactiveMessage: "Open this home to use its agent threads.",
  },
  linkCanvasThread: {
    capabilityId: "agent.thread.canvas.manage",
    scope: "workspace",
    channel: "desktop:link-canvas-thread",
    payload: z.strictObject({
      ...CanvasThreadScope,
      source: z.discriminatedUnion("kind", [
        z.strictObject({ kind: z.literal("existing"), threadId: AgentThread.shape.id }),
        z.strictObject({ kind: z.literal("undo"), linkId: z.uuid() }),
        z.strictObject({
          kind: z.literal("new"),
          title: z.string().trim().min(1).max(200),
          projectId: z.string().min(1),
          model: T3CodeModelChoice.optional(),
          requestId: z.uuid(),
          message: z.string().trim().min(1),
          effort: z
            .strictObject({
              id: z.enum(["effort", "reasoningEffort", "reasoning_effort", "thought_level"]),
              value: z.string().min(1).max(64),
            })
            .optional(),
        }),
      ]),
      bounds: CanvasThreadBounds,
    }),
    result: CanvasThreadLink,
    guard: "active-workspace",
    inactiveMessage: "Open this home to use its agent threads.",
  },
  moveCanvasThread: {
    capabilityId: "agent.thread.canvas.manage",
    scope: "workspace",
    channel: "desktop:move-canvas-thread",
    payload: z.strictObject({
      ...CanvasThreadScope,
      linkId: z.uuid(),
      bounds: CanvasThreadBounds,
      // With this, the thread moves only while it is still here where that move left it.
      from: CanvasThreadBounds.optional(),
    }),
    // False when `from` no longer holds.
    result: z.boolean(),

    guard: "active-workspace",
    inactiveMessage: "Open this home to use its agent threads.",
  },
  unlinkCanvasThread: {
    capabilityId: "agent.thread.canvas.manage",
    scope: "workspace",
    channel: "desktop:unlink-canvas-thread",
    // Null when `from` no longer holds.
    result: z.strictObject({ undoUntil: z.number() }).nullable(),
    payload: z.strictObject({
      ...CanvasThreadScope,
      linkId: z.uuid(),
      // With this, the thread goes only while it still lies here.
      from: CanvasThreadBounds.optional(),
    }),

    guard: "active-workspace",
    inactiveMessage: "Open this home to use its agent threads.",
  },
  readCanvasThread: {
    capabilityId: "agent.thread.canvas.read",
    scope: "workspace",
    channel: "desktop:read-canvas-thread",
    payload: z.strictObject(CanvasThreadTarget),
    result: z.union([CanvasThreadView, z.strictObject({ accessProblem: z.string() })]),
    guard: "active-workspace",
    inactiveMessage: "Open this home to use its agent threads.",
  },
  sendCanvasThread: {
    capabilityId: "agent.thread.canvas.send",
    scope: "workspace",
    channel: "desktop:send-canvas-thread",
    payload: z.strictObject({
      ...CanvasThreadTarget,
      message: z.string().trim().min(1),
      requestId: z.uuid(),
    }),

    guard: "active-workspace",
    inactiveMessage: "Open this home to use its agent threads.",
  },
  openCanvasThread: {
    capabilityId: "agent.thread.canvas.open",
    scope: "workspace",
    channel: "desktop:open-canvas-thread",
    payload: z.strictObject(CanvasThreadTarget),

    guard: "active-workspace",
    inactiveMessage: "Open this home to use its agent threads.",
  },
  readCanvasThreadQuestion: {
    capabilityId: "agent.thread.canvas.read",
    scope: "workspace",
    channel: "desktop:read-canvas-thread-question",
    payload: z.strictObject({
      ...CanvasThreadTarget,
      requestId: AgentThreadQuestionTarget.requestId,
    }),
    result: AgentThreadQuestionBox,
    guard: "active-workspace",
    inactiveMessage: "Open this home to use its agent threads.",
  },
  answerCanvasThreadQuestion: {
    capabilityId: "agent.thread.canvas.send",
    scope: "workspace",
    channel: "desktop:answer-canvas-thread-question",
    payload: z.strictObject({
      ...CanvasThreadTarget,
      requestId: AgentThreadQuestionTarget.requestId,
      answers: AgentThreadAnswers,
    }),
    result: z.strictObject({ status: z.enum(["answered", "already-answered", "closed"]) }),
    guard: "active-workspace",
    inactiveMessage: "Open this home to use its agent threads.",
  },
} as const;
export const agentThreadOperations = {
  ...canvasThreadOperations,
  readAgentThreadLines: {
    capabilityId: "agent.thread.lines.read",
    scope: "workspace",
    channel: "desktop:read-agent-thread-lines",
    payload: z.strictObject({ workspaceId: z.string().min(1) }),
    result: AgentThreadLinesEvent,
    guard: "active-workspace",
    inactiveMessage: "Open this workspace to see what its agents' threads are doing.",
  },
  readWaitingAgentQuestions: {
    capabilityId: "agent.thread.canvas.read",
    scope: "workspace",
    channel: "desktop:read-waiting-agent-questions",
    payload: z.strictObject({ workspaceId: z.string().min(1) }),
    // A received share or a joined workspace has none, and is complete.
    result: WaitingAgentQuestions,
    guard: "active-workspace",
    inactiveMessage: "Open this home to see which agents wait for you.",
  },
  readT3CodeConnection: {
    capabilityId: "agent.thread.t3code.read",
    scope: "device",
    channel: "desktop:read-t3-code-connection",
    payload: z.strictObject({}),
    result: T3CodeConnectionState,
    guard: "trusted-sender",
  },
  // Gets dohc its sign-in to T3 Code. With an access, the person said yes in
  // dohc: main makes dohc's own sign-in code and approves with it, for that
  // access and no more. With null, main opens T3 Code's own page, where the
  // person allows dohc. Settles when the sign-in is kept, when the wait is
  // cancelled, or when time runs out.
  allowDohcInT3Code: {
    capabilityId: "agent.thread.t3code.allow",
    scope: "device",
    channel: "desktop:allow-dohc-in-t3-code",
    payload: z.strictObject({ access: T3CodeAccess.nullable() }),
    result: T3CodeConnectionState,
    guard: "trusted-sender",
  },
  cancelAllowDohcInT3Code: {
    capabilityId: "agent.thread.t3code.allow",
    scope: "device",
    channel: "desktop:cancel-allow-dohc-in-t3-code",
    payload: z.strictObject({}),
    guard: "trusted-sender",
  },
  listT3CodeProjects: {
    capabilityId: "agent.thread.t3code.list",
    scope: "device",
    channel: "desktop:list-t3-code-projects",
    payload: z.strictObject({}),
    result: T3CodeProjectList,
    guard: "trusted-sender",
  },
  listT3CodeModels: {
    capabilityId: "agent.thread.t3code.list",
    scope: "device",
    channel: "desktop:list-t3-code-models",
    payload: z.strictObject({}),
    result: T3CodeModelList,
    guard: "trusted-sender",
  },
  listT3CodeThreads: {
    capabilityId: "agent.thread.t3code.list",
    scope: "device",
    channel: "desktop:list-t3-code-threads",
    payload: z.strictObject({
      projectId: z.string().min(1).max(512),
      titleContains: z.string().max(200).optional(),
      cursor: z.number().int().nonnegative().optional(),
    }),
    result: T3CodeThreadPage,
    guard: "trusted-sender",
  },
  startT3CodeThread: {
    capabilityId: "agent.thread.t3code.start",
    scope: "device",
    channel: "desktop:start-t3-code-thread",
    payload: z.strictObject({
      projectId: z.string().min(1).max(512),
      title: z.string().trim().min(1).max(200),
      requestId: z.string().min(1).max(128),
      model: T3CodeModelChoice.optional(),
    }),
    result: z.strictObject({ threadId: AgentThread.shape.id }),
    guard: "trusted-sender",
  },
  // Opens the agent's thread in its tool's own window. Main builds the link
  // from the agent's saved thread, so a window names an agent and never a link.
  openAgentThread: {
    capabilityId: "agent.thread.open",
    scope: "workspace",
    channel: "desktop:open-agent-thread",
    payload: z.strictObject({ workspaceId: z.string().min(1), agentId: AgentId }),
    guard: "active-workspace",
    inactiveMessage: "The thread was not opened because this window changed workspaces.",
  },
  // Reads the thread an agent is connected to, for the agent's page. The
  // agent may be off. Main finds the thread from the agent's saved settings.
  readAgentThread: {
    capabilityId: "agent.thread.read",
    scope: "workspace",
    channel: "desktop:read-agent-thread",
    payload: z.strictObject({ workspaceId: z.string().min(1), agentId: AgentId }),
    // Each answer names the thread the agent is saved with, which it is
    // about. A window shows a save before it lands, so it checks that against
    // the thread it shows, for a title and for a failure alike.
    result: z.union([
      z.strictObject({
        threadId: AgentThread.shape.id,
        title: z.string(),
        // The thread was archived or settled in its tool.
        closed: z.boolean(),
      }),
      // The tool could not be asked about that thread, or no longer has it.
      z.strictObject({ threadId: AgentThread.shape.id, problem: z.string().min(1) }),
    ]),
    guard: "active-workspace",
    inactiveMessage: "The thread was not read because this window changed workspaces.",
  },
  // Readies another thread for an agent that already has one, before the
  // agent is saved with it: tells the thread what dohc will send it.
  changeAgentThread: {
    capabilityId: "agent.thread.connect",
    scope: "workspace",
    channel: "desktop:change-agent-thread",
    payload: z.strictObject({
      workspaceId: z.string().min(1),
      agentId: AgentId,
      threadId: AgentThread.shape.id,
    }),
    guard: "active-workspace",
    inactiveMessage: "The thread was not changed because this window changed workspaces.",
    // Main saves the agent with the thread once the thread is ready.
  },
  // Reads the question the agent's thread waits on. Main finds the thread from
  // the agent's saved settings, and keeps no copy of the question.
  readAgentThreadQuestion: {
    capabilityId: "agent.thread.question.read",
    scope: "workspace",
    channel: "desktop:read-agent-thread-question",
    payload: z.strictObject(AgentThreadQuestionTarget),
    result: AgentThreadQuestionBox,
    guard: "active-workspace",
    inactiveMessage: "The question was not read because this window changed workspaces.",
  },
  // Sends the person's answer to the agent's thread. The tool takes the first
  // answer, so one that comes second is told so.
  answerAgentThreadQuestion: {
    capabilityId: "agent.thread.question.answer",
    scope: "workspace",
    channel: "desktop:answer-agent-thread-question",
    payload: z.strictObject({ ...AgentThreadQuestionTarget, answers: AgentThreadAnswers }),
    result: z.strictObject({ status: z.enum(["answered", "already-answered", "closed"]) }),
    guard: "active-workspace",
    inactiveMessage: "The answer was not sent because this window changed workspaces.",
  },
  // Readies a thread to serve this workspace as an agent, before the agent is
  // saved as on: sets aside what the agent has unread, then tells the thread
  // what dohc will send it.
  readyAgentThread: {
    capabilityId: "agent.thread.connect",
    scope: "workspace",
    channel: "desktop:ready-agent-thread",
    payload: z.strictObject({
      workspaceId: z.string().min(1),
      agentId: AgentId,
      name: z.string().min(1).max(200),
      threadId: AgentThread.shape.id,
    }),
    guard: "active-workspace",
    inactiveMessage: "The thread was not connected because this window changed workspaces.",
  },
  // Turns this workspace on or off for an agent's thread, and saves the agent
  // with the change. On: sets aside what the agent has unread here, tells the
  // thread, then saves. Main finds the thread from the agent, so a window
  // cannot name one, and makes the change from the settings as they are then,
  // so two windows cannot write over each other.
  setAgentThreadWorkspace: {
    capabilityId: "agent.thread.connect",
    scope: "workspace",
    channel: "desktop:set-agent-thread-workspace",
    payload: z.strictObject({
      workspaceId: z.string().min(1),
      agentId: AgentId,
      on: z.boolean(),
    }),
    guard: "active-workspace",
    inactiveMessage: "Nothing was changed because this window changed workspaces.",
  },
  // The conversations a person started in Claude Code, Codex, or OpenCode in this
  // workspace's folder, newest first. Main reads the folder from the workspace.
  listAgentToolThreads: {
    capabilityId: "agent.thread.tool.list",
    scope: "workspace",
    channel: "desktop:list-agent-tool-threads",
    payload: z.strictObject({
      workspaceId: z.string().min(1),
      tool: AgentToolThreadTool,
      titleContains: z.string().max(200).optional(),
    }),
    result: z.strictObject({
      threads: z.array(AgentToolThreadEntry),
      limit: z.number().int().positive().nullable(),
    }),
    guard: "active-workspace",
    inactiveMessage: "The conversations were not listed because this window changed workspaces.",
  },
  // The Claude Code, Codex, or OpenCode conversation an agent continues in this
  // workspace: none until its next message starts one, or why dohc can't find it.
  readAgentToolThread: {
    capabilityId: "agent.thread.read",
    scope: "workspace",
    channel: "desktop:read-agent-tool-thread",
    payload: z.strictObject({ workspaceId: z.string().min(1), agentId: AgentId }),
    result: z.union([
      z.strictObject({ threadId: z.null() }),
      z.strictObject({ threadId: ToolSessionId, title: z.string() }),
      z.strictObject({ threadId: ToolSessionId, problem: z.string().min(1) }),
    ]),
    guard: "active-workspace",
    inactiveMessage: "The thread was not read because this window changed workspaces.",
  },
  // Gives an agent a Claude Code, Codex, or OpenCode conversation to continue in this
  // workspace, or with null none, so its next message starts one. Add agent
  // calls it before it saves the agent, with the tool and memory id it will
  // save. For a saved agent, main reads both from its settings.
  chooseAgentToolThread: {
    capabilityId: "agent.thread.connect",
    scope: "workspace",
    channel: "desktop:choose-agent-tool-thread",
    payload: z.strictObject({
      workspaceId: z.string().min(1),
      agentId: AgentId,
      tool: AgentToolThreadTool,
      memory: z.uuid().optional(),
      threadId: ToolSessionId.nullable(),
    }),
    guard: "active-workspace",
    inactiveMessage: "The thread was not changed because this window changed workspaces.",
  },
} as const satisfies OperationTable;

// The agents you run that hold a chat wait on this computer now, by id.
export const AgentsListeningEvent = z.strictObject({ agentIds: z.array(z.string().min(1)) });
export type AgentsListeningEvent = z.infer<typeof AgentsListeningEvent>;
export const agentsListeningOperations = {
  readAgentsListening: {
    capabilityId: "agent.listening.read",
    scope: "device",
    channel: "desktop:read-agents-listening",
    payload: z.strictObject({}),
    result: AgentsListeningEvent,
    guard: "trusted-sender",
  },
} as const satisfies OperationTable;

// The personal agents of the server account this computer is signed in to,
// as main caches them from the relay. A removed agent is left out.
export const PERSONAL_AGENT_REACH_LIMIT = 20;
export const PersonalAgentLevel = z.enum(["view", "comment", "edit"]);
export type PersonalAgentLevel = z.infer<typeof PersonalAgentLevel>;
const RelayWorkspaceId = z.string().min(1).max(256);
export const PersonalAgentReach = z.strictObject({
  workspaceId: RelayWorkspaceId,
  level: PersonalAgentLevel,
});
export type PersonalAgentReach = z.infer<typeof PersonalAgentReach>;
export const PersonalAgent = z.strictObject({
  agentId: z.string().regex(PERSONAL_AGENT_ID),
  name: z.string().min(1).max(256),
  hue: z.enum(AGENT_HUES),
  // What the agent's program says it is, and its version. dohc can't check either.
  reportedProduct: z.string().min(1).max(256).nullable(),
  reportedVersion: z.string().min(1).max(256).nullable(),
  status: z.enum(["active", "signed_out"]),
  createdAtMs: z.number().int().nonnegative(),
  // When it last signed in, or null when the relay has no record of it.
  signedInAtMs: z.number().int().nonnegative().nullable(),
  lastActionAtMs: z.number().int().nonnegative().nullable(),
  reach: z.array(PersonalAgentReach).max(PERSONAL_AGENT_REACH_LIMIT),
});
export type PersonalAgent = z.infer<typeof PersonalAgent>;
export const PersonalAgentRoster = z.strictObject({
  revision: z.number().int().nonnegative(),
  agents: z.array(PersonalAgent),
  // The workspaces a reach can name: those the account owns on the server,
  // then those it joined as a member or admin. Last come workspaces an agent
  // still reaches whose membership ended, which a reach can only drop.
  workspaces: z.array(
    z.strictObject({
      workspaceId: RelayWorkspaceId,
      name: z.string().min(1).max(1_024).nullable(),
      role: z.enum(["owner", "admin", "member", "ended"]),
    }),
  ),
});
export type PersonalAgentRoster = z.infer<typeof PersonalAgentRoster>;
export const PersonalAgentsAccount = z.strictObject({
  accountKey: z.string().min(1),
  host: z.string().min(1),
  // Where a personal agent link starts: `${agentLinkOrigin}/mcp/agent/w/<workspaceId>`.
  agentLinkOrigin: z.string().url(),
  // Null until the first read answers.
  roster: PersonalAgentRoster.nullable(),
  // Why the last read failed. The roster above stays as it was.
  failure: z.string().min(1).nullable(),
});
export type PersonalAgentsAccount = z.infer<typeof PersonalAgentsAccount>;
export const PersonalAgentsEvent = z.strictObject({ accounts: z.array(PersonalAgentsAccount) });
export type PersonalAgentsEvent = z.infer<typeof PersonalAgentsEvent>;
export const PersonalAgentChange = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("name"), name: z.string().min(1).max(256) }),
  z.strictObject({ kind: z.literal("hue"), hue: z.enum(AGENT_HUES) }),
  z.strictObject({
    kind: z.literal("reach"),
    reach: z.array(PersonalAgentReach).max(PERSONAL_AGENT_REACH_LIMIT),
    // The roster revision the choice was made from. The relay refuses a stale one.
    revision: z.number().int().nonnegative(),
  }),
  z.strictObject({ kind: z.literal("sign-out") }),
  z.strictObject({ kind: z.literal("remove") }),
  z.strictObject({ kind: z.literal("restore") }),
]);
export type PersonalAgentChange = z.infer<typeof PersonalAgentChange>;
export const PersonalAgentChangeResult = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), personalAgents: PersonalAgentsEvent }),
  z.strictObject({ ok: z.literal(false), error: z.string().min(1) }),
]);
export type PersonalAgentChangeResult = z.infer<typeof PersonalAgentChangeResult>;
// A new secret for an agent you run, which its config carries. Main keeps
// only its hash, so the renderer shows it once. Its earlier ones keep working,
// up to the last 20 (settings/agentSecrets.ts).
export const agentSecretOperations = {
  issueAgentSecret: {
    capabilityId: "agent.secret.issue",
    scope: "device",
    channel: "desktop:issue-agent-secret",
    payload: z.strictObject({ agentId: AgentId }),
    result: z.strictObject({ secret: z.string().regex(/^[a-f0-9]{64}$/) }),
    guard: "trusted-sender",
  },
  // The agents you run with a secret. One without must be reconnected.
  readAgentSecrets: {
    capabilityId: "agent.secret.read",
    scope: "device",
    channel: "desktop:read-agent-secrets",
    payload: z.strictObject({}),
    result: z.strictObject({ agentIds: z.array(AgentId) }),
    guard: "trusted-sender",
  },
} as const satisfies OperationTable;

export const personalAgentsOperations = {
  // `refresh` asks the relay first, as Settings › Agents does when it opens.
  readPersonalAgents: {
    capabilityId: "agent.personal.read",
    scope: "device",
    channel: "desktop:read-personal-agents",
    payload: z.strictObject({ refresh: z.boolean() }),
    result: PersonalAgentsEvent,
    guard: "trusted-sender",
  },
  changePersonalAgent: {
    capabilityId: "agent.personal.change",
    scope: "device",
    channel: "desktop:change-personal-agent",
    payload: z.strictObject({
      accountKey: z.string().min(1),
      agentId: z.string().regex(PERSONAL_AGENT_ID),
      change: PersonalAgentChange,
      // What the change does, in the words a failure names it by: "rename Sprout".
      what: z.string().min(1).max(2_000),
    }),
    result: PersonalAgentChangeResult,
    guard: "trusted-sender",
  },
} as const satisfies OperationTable;

export const scheduleHostOperations = {
  readScheduleHost: {
    capabilityId: "automation.host.read",
    scope: "workspace",
    handlerCheck: {
      check: "scheduleHostHandlers.currentRendererSession",
      reason: "The sender must show this workspace; relay calls run without a workspace lease.",
    },
    channel: "desktop:read-schedule-host",
    // `localOnly` answers "none" for a workspace that syncs, without asking
    // its relay, for a reader that needs only a workspace that does not.
    payload: ScheduleHostWorkspace.extend({ localOnly: z.boolean().optional() }),
    result: ScheduleHostResult,
    guard: "trusted-sender",
  },
  // Starts a handover to another of the owner's computers or server.
  chooseScheduleHost: {
    capabilityId: "automation.host.choose",
    scope: "workspace",
    handlerCheck: {
      check: "scheduleHostHandlers.currentRendererSession",
      reason: "The sender must show this workspace; relay calls run without a workspace lease.",
    },
    channel: "desktop:choose-schedule-host",
    payload: ScheduleHostWorkspace.extend({
      installId: z.string().min(1).max(256),
      generation: z.number().int().nonnegative(),
    }),
    result: ScheduleHostResult,
    guard: "trusted-sender",
  },
  // Ends a handover without the old computer, or moves a workspace that never
  // synced to this computer, at generation 0. A run can repeat if the old
  // computer is still on.
  takeOverScheduleHost: {
    capabilityId: "automation.host.takeover",
    scope: "workspace",
    handlerCheck: {
      check: "scheduleHostHandlers.currentRendererSession",
      reason: "The sender must show this workspace; relay calls run without a workspace lease.",
    },
    channel: "desktop:take-over-schedule-host",
    payload: ScheduleHostWorkspace.extend({ generation: z.number().int().nonnegative() }),
    result: ScheduleHostResult,
    guard: "trusted-sender",
  },
} satisfies OperationTable;

// A folder the command line or the OS asked dohc to open did not open. Main
// keeps the error itself in its log; `cause` is its one-line form for Copy.
// `workspaceId` is the workspace the window showed when the request came,
// or null for none: the renderer drops a failure meant for another one.
// `attemptId` lets that window ask once for the same folder again.
//
// Past WORKSPACE_PATH_OPEN_FAILURES_MAX waiting for one window, main
// combines the rest into one failure: `count` folders, the first
// WORKSPACE_PATH_OPEN_MORE_PATHS_MAX of them listed for Copy. Main's log
// names every one.
export const WORKSPACE_PATH_OPEN_FAILURES_MAX = 32;
export const WORKSPACE_PATH_OPEN_MORE_PATHS_MAX = 256;
export const WorkspacePathOpenFailure = z.union([
  z.object({
    attemptId: OPAQUE_ID,
    path: z.string().min(1),
    cause: z.string(),
    workspaceId: z.string().min(1).nullable(),
  }),
  z.object({
    attemptId: OPAQUE_ID,
    paths: z.array(z.string().min(1)).min(1).max(WORKSPACE_PATH_OPEN_MORE_PATHS_MAX),
    count: z.number().int().positive(),
    workspaceId: z.string().min(1).nullable(),
  }),
  // The move to Applications the person asked for at launch failed. Its
  // Try again runs the move again.
  z.object({
    attemptId: OPAQUE_ID,
    moveToApplications: z.literal(true),
    cause: z.string(),
    workspaceId: z.string().min(1).nullable(),
  }),
]);
export type WorkspacePathOpenFailure = z.infer<typeof WorkspacePathOpenFailure>;
// Main holds each failure for its window until the renderer takes it. This
// push only says there is one to take, so a push the renderer misses while
// it loads loses nothing.
export const WorkspacePathOpenFailedEvent = z.undefined();

// Typing kept for a workspace no longer in the list, such as one whose join
// failed. It stays until the person dismisses it.
export const KeptTyping = z
  .object({
    workspaceId: WORKSPACE_ID,
    recordId: LiveDraftRecoveryRecord.shape.recordId,
    path: LiveDraftRecoveryRecord.shape.path,
    text: z.string(),
  })
  .strict();
export type KeptTyping = z.infer<typeof KeptTyping>;

export const noticeOperations = {
  listKeptTyping: {
    capabilityId: "document.typing.kept.list",
    scope: "device",
    channel: "desktop:list-kept-typing",
    payload: z.object({}),
    result: z.array(KeptTyping),
    guard: "trusted-sender",
  },
  dismissKeptTyping: {
    capabilityId: "document.typing.kept.dismiss",
    channel: "desktop:dismiss-kept-typing",
    payload: KeptTyping.pick({ workspaceId: true, recordId: true }).strict(),
    guard: "trusted-sender",
    scope: "workspace",
    handlerCheck: {
      check: "findWorkspace === null + removeKeptTyping",
      reason:
        "Main deletes kept typing only for a workspace no longer in the list, and only the record that names that workspace.",
    },
  },
  listNotices: {
    capabilityId: "notice.list",
    scope: "device",
    channel: "desktop:list-notices",
    payload: z.object({}),
    result: ListNoticesResult,
    guard: "trusted-sender",
  },
  markNotices: {
    capabilityId: "notice.mark",
    scope: "device",
    channel: "desktop:mark-notices",
    payload: MarkNoticesPayload,
    guard: "trusted-sender",
  },
  runSkippedScheduleNow: {
    capabilityId: "automation.schedule.run",
    scope: "device",
    channel: "desktop:run-skipped-schedule-now",
    payload: RunSkippedScheduleNowPayload,
    result: RunSkippedScheduleNowResult,
    guard: "trusted-sender",
  },
  retryAutomationNotice: {
    capabilityId: "automation.notice.retry",
    scope: "device",
    channel: "desktop:retry-automation-notice",
    payload: RetryAutomationNoticePayload,
    result: RetryAutomationNoticeResult,
    guard: "trusted-sender",
  },
  retryShareMove: {
    capabilityId: "share.move.retry",
    scope: "workspace",
    handlerCheck: {
      check: "main.retryShareMove",
      reason:
        "The handler only replays this workspace's own pending link moves. A received share view records none.",
    },
    channel: "desktop:retry-share-move",
    payload: z.object({ workspaceId: RelayWorkspaceId }),
    guard: "trusted-sender",
  },
  // The failures main holds for the sending window. Each is given once.
  // Main bounds the list as it holds it; a bound here could refuse a reply
  // whose failures were already given, and lose them.
  takeWorkspacePathOpenFailures: {
    capabilityId: "workspace.open.failures.take",
    scope: "device",
    channel: "desktop:take-workspace-path-open-failures",
    payload: z.object({}),
    result: z.array(WorkspacePathOpenFailure),
    guard: "trusted-sender",
  },
  // Opens the folder a launch failure names again. The renderer names the
  // attempt, never a path, and main honors it once, for the window it holds
  // it for. A failure comes back as a new one to take.
  retryWorkspacePathOpen: {
    capabilityId: "workspace.open.retry",
    scope: "device",
    channel: "desktop:retry-workspace-path-open",
    payload: z.object({ attemptId: OPAQUE_ID }),
    guard: "trusted-sender",
  },
} satisfies OperationTable;

// Engine Y.Doc binding IPC. The renderer mints a bounded sessionId
// per open; main constructs the node-only live session (through the workspace's
// engine capture, reusing its store) and streams remote CRDT deltas back over
// the desktop:engine-ydoc-remote-update event channel. Updates cross IPC as raw
// Uint8Array (structured clone).
const ENGINE_YDOC_SESSION_ID = z.string().min(1).max(ENGINE_YDOC_SESSION_ID_MAX_CHARS);
// z.custom (not z.instanceof) so the inferred type is a plain `Uint8Array`
// (ArrayBufferLike) — matching yjs's update type and the transport — rather than
// the ArrayBuffer-narrowed shape z.instanceof yields.
const ENGINE_YDOC_UPDATE = z
  .custom<Uint8Array>((value) => value instanceof Uint8Array, "Y.Doc update must be a Uint8Array.")
  .superRefine((value, context) => {
    if (value.byteLength === 0) {
      context.addIssue({
        code: "custom",
        message: "Y.Doc update must not be empty.",
      });
    }
    if (value.byteLength > ENGINE_YDOC_UPDATE_MAX_BYTES) {
      context.addIssue({
        code: "custom",
        message:
          `ENGINE_YDOC_UPDATE_MAX_BYTES is ${ENGINE_YDOC_UPDATE_MAX_BYTES} bytes; ` +
          `the update is ${value.byteLength} bytes.`,
      });
    }
  });
// The file head an update's state was read with. `committed` marks the head
// of this session's own save. A head with no `sha256` installs state whose
// head is unknown. An update without a head came with none.
const ENGINE_YDOC_HEAD = z.union([
  z.object({ sha256: z.string().min(1).nullable().optional() }).strict(),
  // A save's receipt names the head it wrote.
  z.object({ sha256: z.string().min(1), committed: z.literal(true) }).strict(),
]);
const ENGINE_YDOC_DELIVERY = z.object({
  update: ENGINE_YDOC_UPDATE,
  head: ENGINE_YDOC_HEAD.optional(),
});
const ENGINE_YDOC_INITIAL_UPDATE = z.custom<Uint8Array>(
  (value) => value instanceof Uint8Array && value.byteLength <= ENGINE_YDOC_UPDATE_MAX_BYTES,
  "Y.Doc initial update is not a Uint8Array within the IPC byte bound.",
);

const ARTIFACT_ASSET_DESCRIPTOR: z.ZodType<ArtifactAssetDescriptor> = z.object({
  id: z.string().min(1),
  mimeType: z.string().min(1),
  created: z.number().int().nonnegative(),
  ref: SAFE_RELATIVE_PATH,
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  lastRetrieved: z.number().int().nonnegative().optional(),
  version: z.number().int().nonnegative().optional(),
});

export const OpenEngineYDocSessionPayload = z.object({
  allowLossySourceSha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/u)
    .optional(),
  workspaceId: WORKSPACE_ID,
  sessionId: ENGINE_YDOC_SESSION_ID,
  path: PATH_STRING,
});
export type OpenEngineYDocSessionPayload = z.infer<typeof OpenEngineYDocSessionPayload>;

export const engineYDocAdmissionOperations = {
  waitForEngineYDocAdmission: {
    capabilityId: "document.shared.admission.wait",
    scope: "workspace",
    handlerCheck: {
      check: "engineYDocSessionIpc.waitForAdmission",
      reason:
        "Owns the shared admission wait and checks the renderer generation and workspace attachment before and after readiness.",
    },
    channel: "desktop:engine-ydoc-wait-admission",
    payload: OpenEngineYDocSessionPayload,
    result: z.boolean(),
    guard: "trusted-sender",
  },
} satisfies OperationTable;

export const RetryEngineYDocSavePayload = z.object({
  allowLossySourceSha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/u)
    .optional(),
  workspaceId: WORKSPACE_ID,
  path: PATH_STRING,
  // Save it again, on a document whose file was deleted outside dohc: main
  // first puts the file back. Only that action sends it.
  recreateFile: z.literal(true).optional(),
});
export type RetryEngineYDocSavePayload = z.infer<typeof RetryEngineYDocSavePayload>;

// Try again on a document that couldn't save. Main settles the session open
// for that document when asked. "settled" means the settle ran; its outcome
// arrives as the session's next save state. "closed" means no session is
// open, so nothing settled. A settle that could not
// start or that failed rejects. With `recreateFile`, the session can be one
// whose tab has closed: its close was refused, so it still holds the text.
export const RetryEngineYDocSaveResult = z.enum(["settled", "closed"]);
export type RetryEngineYDocSaveResult = z.infer<typeof RetryEngineYDocSaveResult>;
export const engineYDocSaveOperations = {
  retryEngineYDocSave: {
    capabilityId: "document.save.retry",
    scope: "workspace",
    handlerCheck: {
      check: "engineYDocSessionIpc.retrySave",
      reason: "Settles only a document open in the workspace this window shows.",
    },
    channel: "desktop:engine-ydoc-retry-save",
    payload: RetryEngineYDocSavePayload,
    result: RetryEngineYDocSaveResult,
    guard: "trusted-sender",
  },
} satisfies OperationTable;

export const OpenEngineYDocSessionResult = z.object({
  headSha256: z.string().nullable().optional(),
  available: z.boolean(),
  captureHeld: z.boolean().optional(),
  // A close released the file, but capture has not recorded the version
  // changed outside dohc yet. Opening again waits for it.
  outsideWriteWaiting: z.boolean().optional(),
  initialUpdate: ENGINE_YDOC_INITIAL_UPDATE.optional(),
  objectId: z.string().min(1).optional(),
  versionId: z.string().min(1).optional(),
  artifactAssets: z.array(ARTIFACT_ASSET_DESCRIPTOR).optional(),
  lineageGeneration: z.number().int().positive().optional(),
  keptEditsPath: z.string().min(1).optional(),
  // The path is not in the version the workspace is on — a version switch
  // removed it while this open was queued behind that switch.
  // This reason must not downgrade to the writable plain editor, because that
  // editor would autosave the path back into the version as a phantom file.
  notInVersion: z.boolean().optional(),
  // Main could no longer resolve the live file at the path the renderer read.
  // The caller must not recreate it through the writable plain editor.
  documentUnavailable: z.boolean().optional(),
  liveHostUnavailable: z.boolean().optional(),
  sharedWaiting: SharedDocumentOpenState.optional(),
  // The open did not land, and a session for this document may still be the
  // engine's. It is raised by an open that hit its retry deadline while the
  // engine was unreachable, an open whose refusal could not release its
  // own session, and a session main holds whose close failed. Like
  // notInVersion, it must not downgrade to the writable plain editor: a plain
  // autosave beside a session the engine still binds is a second writer to
  // the file. The caller stays read-only, states the reason, and offers a retry —
  // which is also what discharges what the failure left behind.
  engineMayHoldDocument: z.boolean().optional(),
  engineRefusedOpen: z
    .object({
      detail: z.string().min(1).max(500),
      message: z.string().min(1).max(500).optional(),
    })
    .optional(),
  // The engine committed the drawing, but its image records conflict with
  // authoritative storage. The drawing stays read-only. Retrying cannot
  // repair this terminal state.
  artifactAssetsInvalid: z.boolean().optional(),
  // A delete or move owns this path for an interval. The renderer must stay
  // read-only and offer a retry, without claiming that the operation finished.
  removalInProgress: z
    .object({
      operation: z.enum(["delete", "move"]),
      message: z.string().min(1),
    })
    .optional(),
});
export type OpenEngineYDocSessionResult = z.infer<typeof OpenEngineYDocSessionResult>;

export const ReadEngineYDocArtifactAssetPayload = z.object({
  sessionId: ENGINE_YDOC_SESSION_ID,
  // The full descriptor, not just the id: after a lineage replacement one id
  // can name both the winner's asset and a retired lineage's. The descriptor
  // selects among the descriptors main has pinned for this session — main
  // hydrates from its own pinned copy, never from these fields.
  descriptor: ARTIFACT_ASSET_DESCRIPTOR,
});
export type ReadEngineYDocArtifactAssetPayload = z.infer<typeof ReadEngineYDocArtifactAssetPayload>;

export const ReadEngineYDocArtifactAssetResult = z.object({
  descriptor: ARTIFACT_ASSET_DESCRIPTOR,
  bytes: z.custom<Uint8Array>(
    (value) => value instanceof Uint8Array && value.byteLength <= MAX_VERSIONED_BINARY_FILE_BYTES,
    `Artifact asset bytes must fit the engine's MAX_VERSIONED_BINARY_FILE_BYTES limit of ${MAX_VERSIONED_BINARY_FILE_BYTES} bytes.`,
  ),
});
export type ReadEngineYDocArtifactAssetResult = z.infer<typeof ReadEngineYDocArtifactAssetResult>;

export const AddEngineYDocImagePayload = z.object({
  workspaceId: WORKSPACE_ID,
  sessionId: ENGINE_YDOC_SESSION_ID,
  id: z.string().min(1).max(256),
  mimeType: z.string().min(1).max(100),
  created: z.number().int().nonnegative(),
  bytes: z.custom<Uint8Array>(
    (value) =>
      value instanceof Uint8Array &&
      value.byteLength > 0 &&
      value.byteLength <= MAX_VERSIONED_BINARY_FILE_BYTES,
    `An image must hold 1 to ${MAX_VERSIONED_BINARY_FILE_BYTES} bytes.`,
  ),
  // The saved size of images stored earlier that the Sketch does not show yet.
  reservedBytes: z.number().int().nonnegative(),
});
export type AddEngineYDocImagePayload = z.infer<typeof AddEngineYDocImagePayload>;

// "stored" carries the record the editor writes into the Sketch beside the
// image. "too-large" gives the size the saved Sketch would reach.
export const AddEngineYDocImageResult = z.discriminatedUnion("status", [
  z.object({ status: z.literal("stored"), asset: ARTIFACT_ASSET_DESCRIPTOR }),
  z.object({
    status: z.literal("too-large"),
    actualBytes: z.number().int().positive(),
    limitBytes: z.number().int().positive(),
  }),
  // The session closed, or its Sketch no longer takes edits.
  z.object({ status: z.literal("unavailable") }),
]);
export type AddEngineYDocImageResult = z.infer<typeof AddEngineYDocImageResult>;

export const engineYDocImageOperations = {
  addEngineYDocImage: {
    capabilityId: "document.image.add",
    scope: "workspace",
    handlerCheck: {
      check: "engineYDocSessionIpc.addImage",
      reason: "Stores only into the document session this window opened.",
    },
    channel: "desktop:engine-ydoc-add-image",
    payload: AddEngineYDocImagePayload,
    result: AddEngineYDocImageResult,
    guard: "trusted-sender",
  },
} satisfies OperationTable;

export const ApplyEngineYDocUpdatePayload = z.object({
  sessionId: ENGINE_YDOC_SESSION_ID,
  requestId: z.string().uuid(),
  update: ENGINE_YDOC_UPDATE,
  lineageGeneration: z.number().int().positive(),
  // Monotonic per-session local-edit counter. Main echoes the seq a settle
  // started at back on the save-state channel so the renderer never shows
  // "Saved" for a settle that predates the user's latest keystroke.
  //
  // Defaulted, never required: this handler is a hardened boundary whose
  // contract is an inert no-op for an unknown/foreign/read-only session — it
  // must never throw. A required field would reject at the schema, before the
  // session lookup, converting that silent refusal into an exception.
  seq: z.number().int().nonnegative().default(0),
});
export type ApplyEngineYDocUpdatePayload = z.infer<typeof ApplyEngineYDocUpdatePayload>;

export const ApplyEngineYDocUpdateResult = z.discriminatedUnion("accepted", [
  z.object({
    accepted: z.literal(true),
    // How long the editor may gather later typing into its next update.
    batchDelayMs: z.number().int().nonnegative().max(10_000).optional(),
  }),
  z.object({
    accepted: z.literal(false),
    reason: z.enum([
      "session-unavailable",
      "lineage-transition",
      "deleted",
      "object-changed",
      "read-only",
    ]),
  }),
]);
export type ApplyEngineYDocUpdateResult = z.infer<typeof ApplyEngineYDocUpdateResult>;

export const AcknowledgeEngineYDocLineageReplacementPayload = z.object({
  sessionId: ENGINE_YDOC_SESSION_ID,
  lineageGeneration: z.number().int().positive(),
});
export type AcknowledgeEngineYDocLineageReplacementPayload = z.infer<
  typeof AcknowledgeEngineYDocLineageReplacementPayload
>;
export const AcknowledgeEngineYDocLineageReplacementResult = z.discriminatedUnion("accepted", [
  z.object({
    accepted: z.literal(true),
    updates: z.array(ENGINE_YDOC_DELIVERY),
  }),
  z.object({
    accepted: z.literal(false),
    reason: z.enum(["session-unavailable", "lineage-transition"]),
  }),
]);
export type AcknowledgeEngineYDocLineageReplacementResult = z.infer<
  typeof AcknowledgeEngineYDocLineageReplacementResult
>;

export const CloseEngineYDocSessionPayload = z.object({
  sessionId: ENGINE_YDOC_SESSION_ID,
});
export const EngineYDocOwnerHandoff = z
  .object({
    sessionId: ENGINE_YDOC_SESSION_ID,
    lineageGeneration: z.number().int().positive(),
  })
  .strict();
export type EngineYDocOwnerHandoff = z.infer<typeof EngineYDocOwnerHandoff>;
export type CloseEngineYDocSessionPayload = z.infer<typeof CloseEngineYDocSessionPayload>;

export const EngineYDocRemoteUpdateEvent = ENGINE_YDOC_DELIVERY.extend({
  sessionId: ENGINE_YDOC_SESSION_ID,
  lineageGeneration: z.number().int().positive(),
});
export type EngineYDocRemoteUpdateEvent = z.infer<typeof EngineYDocRemoteUpdateEvent>;

export const EngineYDocLineageReplacementEvent = z.object({
  sessionId: ENGINE_YDOC_SESSION_ID,
  update: ENGINE_YDOC_UPDATE,
  recoveredPaths: z.array(SAFE_RELATIVE_PATH),
  artifactAssets: z.array(ARTIFACT_ASSET_DESCRIPTOR),
  head: ENGINE_YDOC_HEAD.optional(),
  lineageGeneration: z.number().int().positive(),
});
export type EngineYDocLineageReplacementEvent = z.infer<typeof EngineYDocLineageReplacementEvent>;

// seq is the highest applyLocalUpdate seq main had journaled when this settle
// STARTED. The renderer clears to "saved" only once this covers its latest
// local edit — otherwise an in-flight settle's success would claim edits it
// never carried.
export const ReadOnlyTransitionCause = z.enum([
  "access-ended",
  "reconnecting",
  "live-stopped",
  "lineage-failure",
]);
export type ReadOnlyTransitionCause = z.infer<typeof ReadOnlyTransitionCause>;

export const SaveFailureReason = z
  .enum(["deleted", "read-only", "privacy-denied", "volume-shares-new-files", "document-too-dense"])
  .nullable();
export type SaveFailureReason = z.infer<typeof SaveFailureReason>;

export const EngineYDocSaveStateEvent = z.object({
  typingUnresolved: z.boolean().optional(),
  readOnlyCause: ReadOnlyTransitionCause.optional(),
  authorCapacity: z.boolean().optional(),
  editRefusal: z
    .object({
      workspaceId: WORKSPACE_ID,
      path: z.string(),
      requestId: z.string(),
      message: z.string(),
    })
    .optional(),
  sessionId: ENGINE_YDOC_SESSION_ID,
  // The document this session edits, so a listener outside its editor can
  // tell documents apart.
  workspaceId: WORKSPACE_ID,
  path: z.string(),
  state: SaveStateSchema,
  // The likely secret token kind the settled file holds, null for none.
  // Absent when this event did not write the file.
  secret: z.enum(SECRET_PREFIXES).nullable().optional(),
  access: z.enum(["read-only", "deleted", "object-changed"]).optional(),
  // The file changed outside dohc while this session held it. `unsaved` is
  // whether the document had edits no save carried.
  changedOutside: z.object({ unsaved: z.boolean() }).strict().optional(),
  // Text this device typed that someone else's change removed without having
  // seen it. It says nothing about the save state, which the event repeats.
  textRemoved: z
    .object({ text: z.string().min(1) })
    .strict()
    .optional(),
  // A settle failed to write the file, and why when a check can tell. Absent
  // for an edit refusal, an author-capacity refusal, and an error no settle
  // reported.
  // `unanswered` when nothing refused it: the engine stopped or ran out of time.
  saveFailure: z
    .object({ reason: SaveFailureReason, unanswered: z.literal(true).optional() })
    .optional(),
  // Sent while the session closes, after its editor has gone.
  closing: z.literal(true).optional(),
  seq: z.number().int().nonnegative(),
});
export type EngineYDocSaveStateEvent = z.infer<typeof EngineYDocSaveStateEvent>;

// Test-only snapshot of the main-process mark/measure recorder:
// named marks as wall-clock epochs, measures as durations between marks.
export const DesktopMarksResult = z.object({
  marks: z.record(z.string(), z.number()),
  measures: z.record(z.string(), z.number()),
});
export type DesktopMarksResult = z.infer<typeof DesktopMarksResult>;

export const LaunchMarksResult = z.object({
  appReadyMs: z.number().positive(),
  // The daemon handshake and the renderer's first paint race each other, so a
  // snapshot taken after paint may not have the daemon mark yet.
  daemonReadyMs: z.number().positive().optional(),
  firstWindowMs: z.number().positive(),
  firstPaintMs: z.number().positive(),
  shellVisibleMs: z.number().positive().optional(),
});
export type LaunchMarksResult = z.infer<typeof LaunchMarksResult>;

// New workspace's name for its folder in a location dohc handed out: the
// name, or "name 2", "name 3" when a folder there already has it.
const FOLDER_NAME = z
  .string()
  .min(1)
  .max(255)
  .refine(
    (name) => name !== "." && name !== ".." && !/[\\/]/.test(name),
    "Expected one folder name.",
  );

export const DEFAULT_WORKSPACE_FOLDER_NAME = "Personal";
export const workspaceFolderNameOperations = {
  suggestWorkspaceFolderName: {
    capabilityId: "workspace.name.suggest",
    scope: "device",
    channel: "desktop:suggest-workspace-folder-name",
    payload: z.object({ rootPath: PATH_STRING, name: FOLDER_NAME }).strict(),
    result: FOLDER_NAME,
    guard: "trusted-sender",
  },
} as const satisfies OperationTable;

export const SystemReducedMotionResult = z.boolean();

export const systemMotionOperations = {
  getSystemReducedMotion: {
    capabilityId: "device.motion.read",
    scope: "device",
    channel: "desktop:get-system-reduced-motion",
    payload: z.object({}),
    result: SystemReducedMotionResult,
    guard: "trusted-sender",
  },
} as const satisfies OperationTable;

// macOS only. Main opens Privacy & Security at Files & Folders; the window
// names no URL.
export const systemPrivacySettingsOperations = {
  openSystemPrivacySettings: {
    capabilityId: "device.privacy.open",
    scope: "device",
    channel: "desktop:open-system-privacy-settings",
    payload: z.object({}),
    guard: "trusted-sender",
  },
} as const satisfies OperationTable;

export const connectServerOperations = {
  takeConnectServerRequest: {
    capabilityId: "cloud.connect.link.take",
    scope: "device",
    channel: "desktop:take-connect-server-request",
    payload: z.void(),
    result: z.string().nullable(),
    guard: "trusted-sender",
  },
} as const satisfies OperationTable;

// The server account this computer is connected to. Main sends both requests
// with its own session; the window never sees the session.
export const serverAccountOperations = {
  previewServerAccountDeletion: {
    capabilityId: "account.delete.preview",
    scope: "device",
    channel: "desktop:preview-server-account-deletion",
    payload: z.object({}).strict(),
    result: ServerAccountDeletionPreview,
    guard: "trusted-sender",
  },
  deleteServerAccount: {
    capabilityId: "account.delete",
    scope: "device",
    channel: "desktop:delete-server-account",
    payload: ServerAccountDeleteRequest,
    result: ServerAccountDeleteResult,
    guard: "trusted-sender",
  },
  // What the account stores on its server against its plan.
  readServerAccountUsage: {
    capabilityId: "account.usage.read",
    scope: "device",
    channel: "desktop:cloud-account-usage",
    payload: z.object({}).strict(),
    result: CloudAccountUsageResult,
    guard: "trusted-sender",
  },
  // Where the account is signed in, and ending one of those sign-ins.
  listAccountDevices: {
    capabilityId: "account.devices.list",
    scope: "device",
    channel: "desktop:list-account-devices",
    payload: AccountDevicesRequest,
    result: AccountDevicesResult,
    guard: "trusted-sender",
  },
  removeAccountDevice: {
    capabilityId: "account.devices.remove",
    scope: "device",
    channel: "desktop:remove-account-device",
    payload: AccountDeviceRemoveRequest,
    result: AccountDeviceRemoveResult,
    guard: "trusted-sender",
  },
  // Homes this account owns on its server that this computer hasn't opened.
  listCloudSyncedHomes: {
    capabilityId: "account.homes.list",
    scope: "device",
    channel: "desktop:cloud-synced-homes",
    payload: z.object({}).strict(),
    result: CloudSyncedHomesResult,
    guard: "trusted-sender",
  },
  // Runs a disconnect that failed after a deletion again.
  retryServerAccountDisconnect: {
    capabilityId: "account.delete",
    scope: "device",
    channel: "desktop:retry-server-account-disconnect",
    payload: z.object({}).strict(),
    result: z.null(),
    guard: "trusted-sender",
  },
} as const satisfies OperationTable;

// A copy whose share or membership ended: what it still holds, then moving it
// to the trash or keeping its files. Both need the preview's token. Manage
// workspaces names a copy no window has open, so main finds and checks it.
export const endedCopyOperations = {
  previewEndedCopy: {
    capabilityId: "device.ended.copy.preview",
    scope: "device",
    channel: "desktop:preview-ended-copy",
    payload: EndedCopyInput,
    result: EndedCopyPreviewResult,
    guard: "trusted-sender",
  },
  trashEndedCopy: {
    capabilityId: "device.ended.copy.trash",
    scope: "device",
    channel: "desktop:trash-ended-copy",
    payload: EndedCopyActionInput,
    result: EndedCopyActionResult,
    guard: "trusted-sender",
  },
  keepEndedCopy: {
    capabilityId: "device.ended.copy.keep",
    scope: "device",
    channel: "desktop:keep-ended-copy",
    payload: EndedCopyActionInput,
    result: EndedCopyActionResult,
    guard: "trusted-sender",
  },
} as const satisfies OperationTable;

// A cloud session transition: login, logout, account switch, or a relay
// proving the session dead. Account-scoped renderer caches (the relay-backed
// share rows) refresh on it; the generic activity ping deliberately reaches
// only cheap local refreshes. sessionKey is the new session's (null when
// signed out), so a same-account token rotation invalidates nothing. "changing"
// starts the transition (keep same-session state and ask for nothing: the
// credential cache is mid-transition); "ready" ends it (run the one
// revalidation against the settled session). Never dropped: a malformed field
// degrades to the value that takes no action on its own.
export const CloudSessionChangedEvent = z
  .object({
    sessionKey: z.string().nullable().catch(null),
    phase: z.enum(["changing", "ready"]).catch("changing"),
    settled: z.boolean().catch(false),
    account: WindowAccountAnswer.optional().catch(undefined),
  })
  .catch({ sessionKey: null, phase: "changing", settled: false });
export type CloudSessionChangedEvent = z.infer<typeof CloudSessionChangedEvent>;

// How many files a home's first download has written so far, sent after each
// page. The join screen names it.
export const HomeDownloadProgressEvent = z.object({
  workspaceId: WORKSPACE_ID,
  files: z.number().int().nonnegative(),
});
export type HomeDownloadProgressEvent = z.infer<typeof HomeDownloadProgressEvent>;

// Main's pushes to windows. Each is a poke unless its payload says otherwise:
// the subscriber reads again, guarded by its own workspace.
export const windowEvents = {
  // The notices listNotices returns changed.
  noticesChanged: {
    channel: "desktop:notices-changed",
    payload: NoticesChangedEvent,
    audience: "every-window",
  },
  cloudSessionChanged: {
    channel: "desktop:cloud-session-changed",
    payload: CloudSessionChangedEvent,
    audience: "every-window",
  },
  updateState: {
    channel: "desktop:update-state",
    payload: UpdateStateEvent,
    audience: "every-window",
  },
  // Every window hears it: a shared view's window listens before it shows the
  // incoming workspace.
  sharedViewPullProgress: {
    channel: "desktop:shared-view-pull-progress",
    payload: SharedViewPullProgressEvent,
    audience: "every-window",
  },
  // Every window hears it: the joined home is not open anywhere yet.
  homeDownloadProgress: {
    channel: "desktop:home-download-progress",
    payload: HomeDownloadProgressEvent,
    audience: "every-window",
  },
  // Which computer runs a workspace's schedules changed, as when a handover
  // finished in the background. The payload is the workspace id.
  scheduleHostChanged: {
    channel: "desktop:schedule-host-changed",
    payload: ScheduleHostChangedEvent,
    audience: "every-window",
  },
  // A timed save stopped counting, because the usage record changed outside
  // dohc. readUsageRecord reads the file again.
  usageRecordStopped: {
    channel: "desktop:usage-record-stopped",
    payload: UsageRecordStoppedEvent,
    audience: "every-window",
  },
  signInNotEnded: {
    channel: "desktop:sign-in-not-ended",
    payload: SignInNotEndedEvent,
    audience: "every-window",
  },
  crashReportChanged: {
    channel: "desktop:crash-report-changed",
    payload: CrashReportChangedEvent,
    audience: "every-window",
  },
  // The offline copies an account change left changed.
  collectionCopiesLeftChanged: {
    channel: "desktop:collection-copies-left-changed",
    payload: CollectionCopiesLeftChangedEvent,
    audience: "every-window",
  },
  // Main's cached personal agents changed: a read, a change, or another account.
  personalAgents: {
    channel: "desktop:personal-agents",
    payload: PersonalAgentsEvent,
    audience: "every-window",
  },
  // Agent dispatch was paused or resumed on this computer, from any window or the tray.
  chatDispatchPaused: {
    channel: "desktop:chat-dispatch-paused",
    payload: ChatDispatchPausedEvent,
    audience: "every-window",
  },
  // An agent's run in this chat did its work and replied.
  agentRunFinished: {
    channel: "desktop:agent-run-finished",
    payload: AgentRunFinishedEvent,
    audience: "workspace",
  },
  // An agent you run started or stopped waiting for messages on this computer.
  agentsListening: {
    channel: "desktop:agents-listening",
    payload: AgentsListeningEvent,
    audience: "every-window",
  },
  // Automation runs finished, an Undo put records back, a claim failed, or a
  // retry queued one, so run history and dataset records may have changed.
  automationRunsChanged: {
    channel: "desktop:automation-runs-changed",
    payload: WorkspaceIdPayload,
    audience: "workspace",
  },
  // A step started or stopped waiting for a current editor, or a share
  // stopped a step: re-list holds and stops.
  automationHoldsChanged: {
    channel: "desktop:automation-holds-changed",
    payload: WorkspaceIdPayload,
    audience: "workspace",
  },
  // The automations main read from the workspace changed, or a shared view's
  // host answered a Button check: re-read field marks and Button states.
  collectionAutomationsChanged: {
    channel: "desktop:collection-automations-changed",
    payload: WorkspaceIdPayload,
    audience: "workspace",
  },
  // An agent's edit reached an open page or drawing, before History has it.
  agentEditShown: {
    channel: "desktop:agent-edit-shown",
    payload: z.strictObject({ workspaceId: WORKSPACE_ID, path: PATH_STRING }),
    audience: "workspace",
  },
  // A change to a Collection's fields or rules applied, from any window or
  // the CLI: a page that shows that Collection reads it again.
  collectionRulesChanged: {
    channel: "desktop:collection-rules-changed",
    payload: CollectionRulesChangedEvent,
    audience: "workspace",
  },
  // Records in a Collection on this computer changed, as through an app, the
  // CLI, or an agent: a page that shows that Collection reads its records
  // again. Main sends it at most once each 150 ms per Collection.
  collectionRecordsChanged: {
    channel: "desktop:collection-records-changed",
    payload: CollectionRecordsChangedEvent,
    audience: "workspace",
  },
  // This computer's copy of a syncing workspace's Collection, or its saved
  // Collections list, came up to date from the server: what shows it reads again.
  collectionCopyChanged: {
    channel: "desktop:collection-copy-changed",
    payload: CollectionCopyChangedEvent,
    audience: "workspace",
  },
  // An action started or stopped waiting for a person's yes.
  actionRequestsChanged: {
    channel: "desktop:action-requests-changed",
    payload: WorkspaceIdPayload,
    audience: "workspace",
  },
  // A private copy's merge started or stopped waiting for a person's answer.
  privateCopyReviewsChanged: {
    channel: "desktop:private-copy-reviews-changed",
    payload: WorkspaceIdPayload,
    audience: "workspace",
  },
  localAppsChanged: {
    channel: "desktop:local-apps-changed",
    payload: WorkspaceIdPayload,
    audience: "workspace",
  },
  chatDispatchNotices: {
    channel: "desktop:chat-dispatch-notices",
    payload: ChatDispatchNoticesEvent,
    audience: "workspace",
  },
  agentThreadLines: {
    channel: "desktop:agent-thread-lines",
    payload: AgentThreadLinesEvent,
    audience: "workspace",
  },
  // What waits on the person in T3 Code changed, or whether dohc knows all of it.
  waitingAgentQuestions: {
    channel: "desktop:waiting-agent-questions",
    payload: WaitingAgentQuestions,
    audience: "workspace",
  },
  // Main wrote or removed a draft it set aside for this workspace, so
  // listLiveDraftRecovery answers differently.
  liveDraftRecoveryChanged: {
    channel: "desktop:live-draft-recovery-changed",
    payload: LiveDraftRecoveryChangedEvent,
    audience: "workspace",
  },
  captureHolds: {
    channel: "desktop:capture-holds",
    payload: CaptureHoldsEvent,
    audience: "workspace",
  },
  // Main is about to move a file. Each window on the workspace answers with answerEditorDrafts.
  editorDraftsAsked: {
    channel: "desktop:editor-drafts-asked",
    payload: EditorDraftsAskedEvent,
    audience: "workspace",
  },
} as const satisfies WindowEventTable;

export interface DohcDesktopBridge
  extends WindowEventBridge<typeof windowEvents>, OperationTablesBridge {
  publishOwnerApp(payload: OwnerAppPublicationRequest): Promise<OwnerAppPublicationResult>;
  onAppViewEvent(listener: (event: AppViewEvent) => void): () => void;
  onBrowserViewEvent(listener: (event: BrowserViewEvent) => void): () => void;
  ownerAppResponses(payload: OwnerAppResponsesRequest): Promise<OwnerAppResponsesResult>;
  // Constant, not a call: the titlebar lays out around macOS traffic lights
  // on darwin vs the window-controls overlay everywhere else.
  platform: NodeJS.Platform;
  // Constant: which surface this window renders. "manager" is the workspace
  // manager window; "workspace" is an ordinary window. Read from the load
  // URL by the preload, never from the renderer.
  windowRole: "workspace" | "manager";
  // Constant: whether this packaged build is an alpha (0.x), read by main
  // from the app version. The titlebar marks alpha builds beside the mark.
  isAlpha: boolean;
  // Constant: main's read of this computer when the window opened. "lite"
  // holds looping motion and costly paint effects still; it drops no content.
  renderTier: "full" | "lite";
  // Constant: how many shown apps this window keeps loaded, at most
  // APP_VIEWS_PER_WINDOW. Fewer on a computer with little memory.
  keptAppViews: number;
  // Constant: the e2e switch that lets sign-in use a plain http server on
  // this machine. The address field checks with it; main decides again.
  insecureLoopbackServersForTests: boolean;
  reloadRenderer(): Promise<void>;
  pickWorkspaceRoot(): Promise<PickWorkspaceRootResult>;
  getWorkspaceRegistry(): Promise<WorkspaceRegistryResult>;
  getDefaultWorkspaceRoot(): Promise<string>;
  getDefaultShareRoot(payload: DefaultShareRootPayload): Promise<string>;
  createLocalWorkspace(payload: CreateLocalWorkspacePayload): Promise<WorkspaceSummary>;
  attachWorkspaceFolder(payload: AttachWorkspaceFolderPayload): Promise<WorkspaceSummary>;
  forgetWorkspace(payload: WorkspaceIdPayload): Promise<void>;
  revealWorkspaceFolder(payload: RevealWorkspaceFolderPayload): Promise<void>;
  // Opens (or focuses) a window for the workspace and leaves this window as
  // it is. The manager window closes itself after.
  openWorkspaceWindow(payload: WorkspaceIdPayload): Promise<void>;
  openWorkspaceManager(): Promise<void>;
  closeThisWindow(): Promise<void>;
  createCollectionRecord(payload: CreateCollectionRecordPayload): Promise<
    | {
        path: string;
        recordId: string;
        kept?: Record<string, unknown>;
        delivery?: "pending" | "accepted" | "refused";
        reason?: string;
      }
    | import("@dohc/cli/creation").CreationPartial
  >;
  // OS drag-in: maps dropped File objects to absolute paths via
  // webUtils.getPathForFile in the PRELOAD (sandboxed renderers have no
  // File.path since Electron 32). The paths feed importWorkspaceFiles'
  // droppedPaths — see the trust-delta note on that payload.
  getDroppedFilePaths(files: File[]): string[];
  listWorkspaceHeadings(
    payload: ListWorkspaceHeadingsPayload,
  ): Promise<ListWorkspaceHeadingsResult>;
  // Collections: the engine's collection index, read-only.
  // Writes ride the live document's frontmatter map, not a bridge method.
  listCollections(payload: ListCollectionsPayload): Promise<ListCollectionsResult>;
  getCollection(payload: GetCollectionPayload): Promise<GetCollectionResult>;
  queryCollectionRecords(
    payload: QueryCollectionRecordsPayload,
  ): Promise<QueryCollectionRecordsResult>;
  getCollectionRecordHistory(
    payload: GetCollectionRecordHistoryPayload,
  ): Promise<GetCollectionRecordHistoryResult>;
  readWorkspaceDatabase(payload: ReadWorkspaceDatabasePayload): Promise<DatabaseSnapshotResult>;
  readWorkspaceDatabasePage(payload: ReadWorkspaceDatabasePagePayload): Promise<DatabasePageResult>;
  applyDatabaseEdit(payload: ApplyDatabaseEditPayload): Promise<DatabaseEditResult>;
  listSites(payload: ListSitesPayload): Promise<ListSitesResult>;
  getSitePackage(payload: SitePackagePayload): Promise<SitePackageResult>;
  openExternalUrl(payload: OpenExternalUrlPayload): Promise<void>;
  cloudLoginStart(payload: CloudLoginStartPayload): Promise<CloudLoginStartResult>;
  cloudLoginPoll(payload?: CloudLoginPollPayload): Promise<CloudLoginPollResult>;
  cloudStatus(payload?: CloudStatusPayload): Promise<CloudStatusResult>;
  cloudLogout(): Promise<void>;
  onShareHandoffStatus(listener: (status: ShareHandoffStatus) => void): () => void;
  onConnectServerRequest(listener: () => void): () => void;
  cloudEnableSync(payload: CloudEnableSyncPayload): Promise<SyncStatusResult>;
  cloudJoinWorkspace(payload: CloudJoinWorkspacePayload): Promise<CloudJoinWorkspaceResult>;
  // Collection automations, for the ⚡ panel.
  listCollectionAutomations(
    payload: ListCollectionAutomationsPayload,
  ): Promise<ListCollectionAutomationsResult>;
  switchCollectionAutomation(
    payload: SwitchCollectionAutomationPayload,
  ): Promise<SwitchCollectionAutomationResult>;
  listCollectionAutomationRuns(
    payload: ListCollectionAutomationRunsPayload,
  ): Promise<ListCollectionAutomationRunsResult>;
  getCollectionAutomationRun(
    payload: GetCollectionAutomationRunPayload,
  ): Promise<GetCollectionAutomationRunResult>;
  listServerAutomationRuns(
    payload: ListServerAutomationRunsPayload,
  ): Promise<ListServerAutomationRunsResult>;
  retryCollectionAutomation(
    payload: RetryCollectionAutomationPayload,
  ): Promise<RetryCollectionAutomationResult>;
  undoCollectionAutomationRun(
    payload: UndoCollectionAutomationRunPayload,
  ): Promise<UndoCollectionAutomationRunResult>;
  listAutomationTargets(
    payload: ListAutomationTargetsPayload,
  ): Promise<ListAutomationTargetsResult>;
  listAutomationGroups(payload: ListAutomationGroupsPayload): Promise<ListAutomationGroupsResult>;
  listAutomationPeople(payload: ListAutomationPeoplePayload): Promise<ListAutomationPeopleResult>;
  checkCollectionAutomation(
    payload: CheckCollectionAutomationPayload,
  ): Promise<CheckCollectionAutomationResult>;
  stopAndRestore(payload: StopAndRestorePayload): Promise<StopAndRestoreResult>;
  undoStopAndRestore(payload: UndoStopAndRestorePayload): Promise<UndoStopAndRestoreResult>;
  confirmCollectionAutomationStep(
    payload: ConfirmCollectionAutomationStepPayload,
  ): Promise<ConfirmCollectionAutomationStepResult>;
  listAutomationHolds(payload: ListAutomationHoldsPayload): Promise<ListAutomationHoldsResult>;
  listServerAutomationHolds(
    payload: ListServerAutomationHoldsPayload,
  ): Promise<ListServerAutomationHoldsResult>;
  resetAutomationHolds(payload: ResetAutomationHoldsPayload): Promise<ResetAutomationHoldsResult>;
  revealAutomationHolds(payload: RevealAutomationHoldsPayload): Promise<void>;
  dismissAutomationStops(payload: DismissAutomationStopsPayload): Promise<void>;
  automationShareImpact(
    payload: AutomationShareImpactPayload,
  ): Promise<AutomationShareImpactResult>;
  listCollectionFieldMarks(
    payload: ListCollectionFieldMarksPayload,
  ): Promise<ListCollectionFieldMarksResult>;
  findDatasetCollection(
    payload: FindDatasetCollectionPayload,
  ): Promise<FindDatasetCollectionResult>;
  writeCollectionAutomations(
    payload: WriteCollectionAutomationsPayload,
  ): Promise<WriteCollectionAutomationsResult>;
  listAutomationButtons(
    payload: ListAutomationButtonsPayload,
  ): Promise<ListAutomationButtonsResult>;
  listRecordButtons(payload: ListRecordButtonsPayload): Promise<ListRecordButtonsResult>;
  pressAutomationButton(
    payload: PressAutomationButtonPayload,
  ): Promise<PressAutomationButtonResult>;
  onShareDirectWritesPushed(
    listener: (
      event: ShareDirectWritesPushedEvent,
      delivery: ShareDirectWriteAnswerDelivery,
    ) => void,
    workspaceId: string,
  ): () => void;
  openWorkspace(payload: OpenWorkspacePayload): Promise<SyncStatusResult>;
  // Engine history + linked Chats. Gated in main on the workspace's engine
  // capture.
  listEngineMoments(payload: ListEngineMomentsPayload): Promise<ListEngineMomentsResponse>;
  readEngineMoment(payload: ReadEngineMomentPayload): Promise<ReadEngineMomentResult>;
  restoreEngineMomentFile(
    payload: RestoreEngineMomentFilePayload,
  ): Promise<RestoreEngineMomentFileResult>;
  chatRunRecordsForThread(
    payload: ChatRunRecordsForThreadPayload,
  ): Promise<ChatRunRecordsForThreadResult>;
  // Ephemeral presence: IPC-proxied so the relay bearer token stays in
  // main. publish (or leave) a presence state and long-poll for peer changes;
  // presenceCancel aborts an in-flight poll on unmount / workspace switch.
  presencePublish(payload: PresencePublishPayload): Promise<PresenceResult>;
  presencePoll(payload: PresencePollPayload): Promise<PresenceResult>;
  presenceCancel(payload: PresenceCancelPayload): Promise<void>;
  getSyncStatus(payload: WorkspaceIdPayload): Promise<SyncStatusResult>;
  retryOwnerLiveDelivery(payload: WorkspaceIdPayload): Promise<void>;
  retryFileRecovery(payload: WorkspaceIdPayload): Promise<void>;
  // Runs a cloud sync pass now and answers with the status after it.
  retryCloudSync(payload: RetryCloudSyncPayload): Promise<SyncStatusResult>;
  rebuildEngineStore(payload: RebuildEngineStorePayload): Promise<RebuildEngineStoreResult>;
  startAgentRun(payload: StartAgentRunPayload): Promise<StartAgentRunResult>;
  endAgentRun(payload: EndAgentRunPayload): Promise<void>;
  getAgentRunStatus(payload: AgentRunPayload): Promise<AgentRunStatusResult>;
  getMcpConfig(payload: AgentRunPayload): Promise<McpConfigResult>;
  stopAgentRun(payload: StopAgentRunPayload): Promise<void>;
  resumeThreadDispatch(payload: ResumeThreadDispatchPayload): Promise<void>;
  chatDispatchStateForThread(
    payload: ChatDispatchStateForThreadPayload,
  ): Promise<ChatDispatchStateForThreadResult>;
  runnerSelfTest(payload: RunnerSelfTestPayload): Promise<RunnerSelfTestResult>;
  detectAgentTools(payload: AgentRunPayload): Promise<AgentToolsResult>;
  setTitlebarTheme(payload: SetTitlebarThemePayload): Promise<void>;
  onWindowFullScreen(listener: (event: WindowFullScreenEvent) => void): () => void;
  onWindowFocused(listener: (event: WindowFocusedEvent) => void): () => void;
  onAgentColorChanged(listener: (event: AgentColorChangedEvent) => void): () => void;
  onUserSettingsChanged(listener: (result: DesktopUserSettingsResult) => void): () => void;
  // Cached History names changed. Subscribers re-read with workspace/request guards.
  onHistoryNamesChanged(listener: (event: WorkspaceIdPayload) => void): () => void;
  // Live push: main signals the renderer when the active workspace's files
  // or history changed (settled filesystem batch recorded). Main filters by
  // each window's active workspace, so a window only hears about its own
  // workspace plus global events. The payload is additive context — a
  // subscriber may ignore it. Returns an unsubscribe function.
  onWorkspaceActivity(listener: (event: WorkspaceActivityEvent) => void): () => void;
  onSetAsideDraftChanged(listener: (change: SetAsideDraftChange) => void): () => void;
  // A press this window made settled, or waits. Each event names its
  // workspace; a window on another workspace drops it.
  onAutomationRunSettled(listener: (event: AutomationRunSettledEvent) => void): () => void;
  onAutomationRunWaiting(listener: (event: AutomationRunWaitingEvent) => void): () => void;
  // Application-menu clicks, validated against MenuCommand in the preload
  // before they reach renderer code. Returns an unsubscribe function.
  onMenuCommand(listener: (command: MenuCommand) => void): () => void;
  // Native Open Recent / OS "Open with dohc" activation. Main sends a full
  // workspace summary, with the file or the work link's message to open once
  // this window shows that workspace. The preload strips and validates them.
  onWorkspaceActivated(
    listener: (
      workspace: WorkspaceSummary,
      file?: string,
      message?: WorkspaceActivatedMessage,
    ) => void,
  ): () => void;
  // A folder failure is waiting: take it with takeWorkspacePathOpenFailures.
  onWorkspacePathOpenFailed(listener: () => void): () => void;
  // This window's old window state may have changed: read it with readOldWindowState.
  onOldWindowStateChanged(listener: () => void): () => void;
  getUpdateState(): Promise<UpdateStateEvent>;
  // Exit rounds: before a quit proceeds or an update installs, main asks
  // every workspace window whether set-aside drafts would be lost.
  // electron-updater's quitAndInstall is one-shot, so the decision comes
  // before any destructive call. Each window answers clear, hold (its
  // dialog owns the decision), or cancel (the user went back) with the
  // round id it was asked under.
  onExitRound(listener: (message: ExitRoundMessage) => void): () => void;
  answerExitRound(payload: ExitRoundAnswerPayload): Promise<void>;
  // Version rounds: before the CLI or MCP changes this workspace's versions,
  // main asks the window to save its open edits, then says what changed.
  onVersionRound(listener: (message: VersionRoundMessage) => void): () => void;
  answerVersionRound(payload: VersionRoundAnswerPayload): Promise<void>;
  // Main asks only the windows that joined: the ones whose canvas can answer.
  joinVersionRounds(payload: JoinVersionRoundsPayload): Promise<void>;
  // A late draft vetoes an approved exit's unload; the renderer tells main
  // the approval is off, and resumes the quit once the user confirms.
  holdQuit(): Promise<void>;
  resumeQuit(): Promise<void>;
  // Streamed result batches, validated batch-by-batch in the preload. Returns
  // an unsubscribe function. The searchId round-trips so the renderer drops
  // batches that belong to a superseded search.
  onSearchResults(listener: (batch: SearchResultsEvent) => void): () => void;
  // Engine Y.Doc editor binding. The renderer mints a sessionId and
  // opens a live engine Y.Doc session for a supported live file; main constructs the
  // node-only session through the workspace's engine capture (reusing its
  // store). available:false => not engine-backed
  // (shared view, secret path, missing file, or already live) — the
  // caller falls back to the plain local autosave editor. On success
  // initialUpdate seeds the renderer's mirror doc.
  openEngineYDocSession(
    payload: OpenEngineYDocSessionPayload,
  ): Promise<OpenEngineYDocSessionResult>;
  readEngineYDocArtifactAsset(
    payload: ReadEngineYDocArtifactAssetPayload,
  ): Promise<ReadEngineYDocArtifactAssetResult>;
  // Ship a local editor CRDT update to main (journaled via recordUpdate +
  // debounced settle). A refusal is explicit so the renderer can preserve the
  // mirror instead of treating a dropped update as durable.
  applyEngineYDocUpdate(
    payload: ApplyEngineYDocUpdatePayload,
  ): Promise<ApplyEngineYDocUpdateResult>;
  // Completes the replacement handoff only after the renderer detached the
  // losing mirror and durably preserved any edit that did not reach main.
  acknowledgeEngineYDocLineageReplacement(
    payload: AcknowledgeEngineYDocLineageReplacementPayload,
  ): Promise<AcknowledgeEngineYDocLineageReplacementResult>;
  prepareEngineYDocOwnerHandoff(payload: EngineYDocOwnerHandoff): Promise<void>;
  onEngineYDocOwnerHandoff(listener: (event: EngineYDocOwnerHandoff) => void): () => void;
  // Settle + close the session in main (releases the single-canonical
  // reservation so the same object can reopen on a version/file switch).
  closeEngineYDocSession(payload: CloseEngineYDocSessionPayload): Promise<void>;
  // Remote CRDT deltas main forwards (a co-editor's edit routed through the
  // engine), validated in the preload. The sessionId round-trips so the
  // renderer applies only deltas for the
  // session currently bound. Returns an unsubscribe function.
  onEngineYDocRemoteUpdate(listener: (event: EngineYDocRemoteUpdateEvent) => void): () => void;
  onEngineYDocLineageReplacement(
    listener: (event: EngineYDocLineageReplacementEvent) => void,
  ): () => void;
  // The document's real save state, pushed on every settle outcome. The editor
  // must never claim "Saved" from anything else: a settle can fail while the
  // renderer's own timer says the doc is safe.
  onEngineYDocSaveState(listener: (event: EngineYDocSaveStateEvent) => void): () => void;
}
