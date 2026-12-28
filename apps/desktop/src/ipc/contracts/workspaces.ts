import { MAX_CANVAS_SHARE_LISTS } from "@dohc/security-contract/share-selector";
import { WORKSPACE_KINDS, WORKSPACE_MODES } from "@dohc/workspace-core";
import { z } from "zod";
import { OPAQUE_ID, PATH_STRING, SHARE_ACCESS, WORKSPACE_ID, WorkspaceIdPayload } from "./fields";

// Enums derive from the workspace-core tuples (single source of truth) so a
// new kind/mode cannot make the type and the runtime validator disagree.
const KIND_ENUM = z.enum(WORKSPACE_KINDS);
const MODE_ENUM = z.enum(WORKSPACE_MODES);

export const PickWorkspaceRootResult = PATH_STRING.nullable();
export type PickWorkspaceRootResult = z.infer<typeof PickWorkspaceRootResult>;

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

export const RevealWorkspaceFolderPayload = WorkspaceIdPayload.extend({
  recoveryCopies: z.boolean().optional(),
  // The recovery folder an update of access saved into.
  accessSaved: z.literal(true).optional(),
});
export type RevealWorkspaceFolderPayload = z.infer<typeof RevealWorkspaceFolderPayload>;

// Who asked for a sync pass now. A person's retry counts toward the attempts
// a failure's notice weighs; a retry on reconnecting or waking does not.
export const RetryCloudSyncPayload = WorkspaceIdPayload.extend({
  reason: z.enum(["person", "reconnect"]),
});
export type RetryCloudSyncPayload = z.infer<typeof RetryCloudSyncPayload>;

// Preload adds one identity for its renderer document. It is intentionally not
// part of DohcDesktopBridge: renderer code cannot choose or reuse it across a
// reload, while main can distinguish a late invoke from the outgoing document.
export const OpenWorkspaceRequestPayload = WorkspaceIdPayload.extend({
  rendererDocumentId: z.uuid(),
});
export const ReloadRendererRequestPayload = z.object({
  rendererDocumentId: z.uuid(),
});
