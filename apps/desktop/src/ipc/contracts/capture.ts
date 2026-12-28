import { OutsideChange } from "@dohc/workspace-contracts/outside-changes";
import { WorkspaceSyncPauseStatus } from "@dohc/workspace-contracts/workspace-sync";
import type { EngineStoreRefusal } from "@dohc/workspace-engine-client";
import { z } from "zod";
import { RESTORE_FENCED_RECOVERY_LIMIT } from "../../workspaces/ownerLiveRecoveryLimits";
import type { OperationTable } from "../operationTable";
import {
  PATH_STRING,
  RetainedCopiesSummary,
  SAFE_RELATIVE_PATH,
  WORKSPACE_ID,
  WorkspaceIdPayload,
} from "./fields";
import { OwnerLiveQuarantine } from "./liveRecovery";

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
  retainedCopies: RetainedCopiesSummary.optional(),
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
        reason: z.enum(["name", "rules", "storage", "waiting"]),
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
    guard: "active-workspace",
    scope: "workspace",
    inactiveMessage: "This workspace is no longer active.",
  },
  getCaptureRecoveryStatus: {
    capabilityId: "capture.recovery.read",
    channel: "desktop:get-capture-recovery-status",
    reads: true,
    payload: WorkspaceIdPayload,
    result: CaptureRecoveryStatusResult,
    guard: "active-workspace",
    scope: "workspace",
    inactiveMessage: "This workspace is no longer active.",
  },
  clearCaptureRecovery: {
    capabilityId: "capture.recovery.clear",
    channel: "desktop:clear-capture-recovery",
    payload: ClearCaptureRecoveryPayload,
    guard: "active-workspace",
    scope: "workspace",
    inactiveMessage: "This workspace is no longer active.",
  },
  // Keep a copy, from a live note's outside change Notices row.
  keepOutsideChange: {
    capabilityId: "capture.outside.keep",
    channel: "desktop:keep-outside-change",
    payload: WorkspaceIdPayload.extend({ path: PATH_STRING }),
    result: z.object({ kept: z.boolean() }),
    guard: "active-workspace",
    scope: "workspace",
    inactiveMessage: "This workspace is no longer active.",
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
    guard: "active-workspace",
    scope: "workspace",
    inactiveMessage: "This workspace is no longer active.",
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

export const RebuildEngineStorePayload = WorkspaceIdPayload;
export type RebuildEngineStorePayload = z.infer<typeof RebuildEngineStorePayload>;

export const RebuildEngineStoreResult = z.object({
  outcome: z.enum(["moved", "backup-exists"]),
  reopenFailed: z.string().min(1).max(2000).optional(),
});
export type RebuildEngineStoreResult = z.infer<typeof RebuildEngineStoreResult>;
