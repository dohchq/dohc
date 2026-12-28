import { z } from "zod";
import { SetAgentColorPayload } from "./contracts/history";
import {
  DesktopUserSettingsResult,
  OrderAgentsPayload,
  SetAppPinnedPayload,
  SetChatArchivedPayload,
  SetUserSettingsPayload,
  SetWorkspaceSettingsPayload,
  WorkspaceSettingsPayload,
  WorkspaceSettingsResult,
} from "./contracts/settings";
import type { OperationTable } from "./operationTable";

export const settingsOperations = {
  getUserSettings: {
    capabilityId: "settings.user.read",
    channel: "desktop:get-user-settings",
    scope: "device",
    guard: "trusted-sender",
    payload: z.void(),
    result: DesktopUserSettingsResult,
  },
  reloadUserSettings: {
    capabilityId: "settings.user.reload",
    channel: "desktop:reload-user-settings",
    scope: "device",
    guard: "trusted-sender",
    payload: z.void(),
    result: DesktopUserSettingsResult,
  },
  setUserSettings: {
    capabilityId: "settings.user.write",
    channel: "desktop:set-user-settings",
    scope: "device",
    guard: "trusted-sender",
    payload: SetUserSettingsPayload,
    result: DesktopUserSettingsResult,
  },
  // Its workspaceId selects a pin in the device's user settings, not workspace access.
  setAppPinned: {
    capabilityId: "app.pin.set",
    channel: "desktop:set-app-pinned",
    scope: "device",
    guard: "trusted-sender",
    payload: SetAppPinnedPayload,
    result: DesktopUserSettingsResult,
  },
  setChatArchived: {
    capabilityId: "chat.archive.set",
    channel: "desktop:set-chat-archived",
    scope: "workspace",
    guard: "active-workspace",
    inactiveMessage: "Archive stopped because this window changed workspaces.",
    payload: SetChatArchivedPayload,
    result: DesktopUserSettingsResult,
  },
  orderAgents: {
    capabilityId: "settings.agents.order",
    channel: "desktop:order-agents",
    scope: "device",
    guard: "trusted-sender",
    payload: OrderAgentsPayload,
    result: DesktopUserSettingsResult,
  },
  setAgentColor: {
    capabilityId: "agent.color.set",
    channel: "desktop:set-agent-color",
    scope: "workspace",
    guard: "active-workspace",
    inactiveMessage: "Agent color save stopped because this window changed workspaces.",
    payload: SetAgentColorPayload,
  },
  openUserSettingsFile: {
    capabilityId: "settings.user.file.open",
    channel: "desktop:open-user-settings-file",
    scope: "device",
    guard: "trusted-sender",
    payload: z.void(),
  },
  openWorkspaceSettingsFile: {
    capabilityId: "settings.workspace.file.open",
    channel: "desktop:open-workspace-settings-file",
    scope: "workspace",
    guard: "trusted-sender",
    handlerCheck: {
      check: "withRendererWorkspaceOperation",
      reason:
        "Only path resolution holds the workspace operation; the system editor opens after it ends.",
    },
    payload: WorkspaceSettingsPayload,
  },
  getWorkspaceSettings: {
    capabilityId: "settings.workspace.read",
    channel: "desktop:get-workspace-settings",
    reads: true,
    scope: "workspace",
    guard: "active-workspace",
    inactiveMessage: "Workspace settings read stopped because this window changed workspaces.",
    payload: WorkspaceSettingsPayload,
    result: WorkspaceSettingsResult,
  },
  setWorkspaceSettings: {
    capabilityId: "settings.workspace.update",
    channel: "desktop:set-workspace-settings",
    scope: "workspace",
    guard: "active-workspace",
    inactiveMessage: "Workspace settings save stopped because this window changed workspaces.",
    payload: SetWorkspaceSettingsPayload,
    result: WorkspaceSettingsResult,
  },
} satisfies OperationTable;
