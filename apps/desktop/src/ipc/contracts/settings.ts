import { UpdateActionResult, UpdateCheckResult } from "@dohc/workspace-contracts/desktop-update";
import { z } from "zod";
import {
  DesktopUserSettingsResult as DesktopUserSettingsResultSchema,
  type DesktopUserSettingsResult as DesktopUserSettingsResultType,
  DesktopUserSettings as DesktopUserSettingsSchema,
} from "../../settings/userSettings";
import {
  WorkspaceSettingsPatch as WorkspaceSettingsPatchSchema,
  WorkspaceSettingsResult as WorkspaceSettingsResultSchema,
  type WorkspaceSettingsResult as WorkspaceSettingsResultType,
} from "../../workspaces/workspaceSettings";
import { EDIT_HISTORY_COMMANDS, MENU_COMMANDS } from "../channels";
import type { OperationTable } from "../operationTable";
import { OPAQUE_ID, SITE_ROOT_STRING, WORKSPACE_ID } from "./fields";

export const DesktopUserSettingsResult = DesktopUserSettingsResultSchema;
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

export const WorkspaceSettingsResult = WorkspaceSettingsResultSchema;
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
