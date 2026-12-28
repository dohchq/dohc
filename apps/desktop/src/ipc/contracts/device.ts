import {
  ServerAccountDeleteRequest,
  ServerAccountDeleteResult,
  ServerAccountDeletionPreview,
} from "@dohc/cli/account";
import {
  EndedCopyActionInput,
  EndedCopyActionResult,
  EndedCopyInput,
  EndedCopyPreviewResult,
} from "@dohc/workspace-contracts/ended-copy";
import { z } from "zod";
import type { OperationTable } from "../operationTable";
import {
  AccountDeviceRemoveRequest,
  AccountDeviceRemoveResult,
  AccountDevicesRequest,
  AccountDevicesResult,
  CloudAccountUsageResult,
  CloudSyncedHomesResult,
} from "./accounts";
import { PATH_STRING } from "./fields";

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
