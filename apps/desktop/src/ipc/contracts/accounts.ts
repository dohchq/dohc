import { WorkspaceSyncPauseStatus } from "@dohc/workspace-contracts/workspace-sync";
import { z } from "zod";
import type { OperationTable } from "../operationTable";
import { SyncStatusResult } from "./capture";
import { ActorPresentation, PATH_STRING, USAGE_COUNT, WORKSPACE_ID } from "./fields";
import { WorkspaceSummary } from "./workspaces";

export const OpenExternalUrlPayload = z.object({
  url: z.string().min(1).max(2048),
});
export type OpenExternalUrlPayload = z.infer<typeof OpenExternalUrlPayload>;

// Server login (device-authorization flow): the desktop shows a short
// code, the user approves in the system browser, the desktop polls. The
// session token never reaches the renderer — main stores it via safeStorage
// and the renderer only ever sees connection status + email.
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
  /** The account's session ran out. What it left unfinished is still its own. */
  expired: z.boolean(),
  relay: z.string().nullable(),
  /** Rises each time the account changes, so a window that hears A twice knows B came between. */
  changes: z.number().int().nonnegative(),
  /** Rises with each answer, so a window drops one that arrives late. */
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

// The signed-in account's storage, homes and published apps against its plan.
// A null limit is unlimited. billingUrl is where the server operator manages plans.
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
