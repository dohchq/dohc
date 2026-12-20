import {
  MemberAppForkInput,
  MemberAppForkResult,
  MemberAppForkSocketResult,
  MemberAppPromoteInput,
  MemberAppPromoteResult,
  MemberAppPromoteSocketResult,
  MemberAppShareInput,
  MemberAppShareResult,
  MemberAppShareSocketResult,
  MemberAppSharingInput,
  MemberAppSharingResult,
  MemberAppSharingSocketResult,
  MemberAppWithdrawInput,
  MemberAppWithdrawResult,
  MemberAppWithdrawSocketResult,
} from "./memberApps";
import { EVERY_MCP_LEVEL } from "./operationDeclaration";
import type { SocketAdmission, WriteFamily } from "./writeDeclaration";

const admission: SocketAdmission = {
  receivedShare: "owner",
  readOnlyWorkspace: "handler-decides",
  run: "never-a-run",
  paths: "none",
};
// Sharing an app with members changes who can open it: for you and agents you run only.
const ownerOnly: SocketAdmission = { ...admission, ownerOnly: true };
const reason =
  "The server decides each change by the signed-in account's role, at every share level.";

export const MEMBER_APPS_WRITE_DECLARATIONS = {
  memberAppShare: {
    access: "write",
    capabilityId: "app.member.share",
    ipc: {
      channel: "desktop:member-app-share",
      input: MemberAppShareInput,
      result: MemberAppShareResult,
      inactiveMessage: "Sharing stopped because this window changed workspaces.",
    },
    socket: {
      verb: "memberAppShare",
      wait: "until-answered",
      input: MemberAppShareInput,
      result: MemberAppShareSocketResult,
      admission: ownerOnly,
    },
    cli: {
      command: ["member-apps", "share"],
      summary: "Share a Personal app with the workspace's members, or update it.",
      operands: "<app-folder>",
      flags: [
        {
          name: "--slug",
          value: "<name>",
          text: "Name the app keeps in the workspace (default: the folder name).",
        },
      ],
      notes: ["Sharing again under the same name updates the app in place."],
      example: ["trip-board"],
    },
    mcp: {
      tool: "dohc_share_member_app",
      description:
        "Share a Personal app (a folder in the Personal app folder) with the members of a workspace you joined, or update the one you shared under the same slug. Members open it directly without a review screen. It can do only what both its author and each viewer can do, and never reaches another person's private rows.",
      levels: EVERY_MCP_LEVEL,
      hints: "change-server",
      group: "sharing-and-agents",
      reason,
    },
  },
  memberAppFork: {
    access: "write",
    capabilityId: "app.member.fork",
    ipc: {
      channel: "desktop:member-app-fork",
      input: MemberAppForkInput,
      result: MemberAppForkResult,
      inactiveMessage: "Copying stopped because this window changed workspaces.",
    },
    socket: {
      verb: "memberAppFork",
      wait: "until-answered",
      input: MemberAppForkInput,
      result: MemberAppForkSocketResult,
      admission,
    },
    cli: {
      command: ["member-apps", "fork"],
      summary: "Copy a Member app's source into a new Personal app folder.",
      operands: "<app-id> <new-folder>",
      example: ["0".repeat(64), "my-trip-board"],
    },
    mcp: {
      tool: "dohc_fork_member_app",
      description:
        "Copy a Member app's source into a new folder in the Personal app folder, to read or change it. The copy is a Personal app that only you use until you approve or share it. Refuses a folder that exists.",
      levels: EVERY_MCP_LEVEL,
      hints: "add",
      group: "sharing-and-agents",
      reason,
    },
  },
  memberAppPromote: {
    access: "write",
    capabilityId: "app.member.promote",
    ipc: {
      channel: "desktop:member-app-promote",
      input: MemberAppPromoteInput,
      result: MemberAppPromoteResult,
      inactiveMessage: "Promoting stopped because this window changed workspaces.",
    },
    socket: {
      verb: "memberAppPromote",
      wait: "until-answered",
      input: MemberAppPromoteInput,
      result: MemberAppPromoteSocketResult,
      admission,
    },
    cli: {
      command: ["member-apps", "promote"],
      summary: "Copy a Member app's source into a new folder of the workspace you own.",
      operands: "<app-id> <new-folder>",
      notes: [
        "Only the owner can promote, on Main of a synced workspace. Publish the copy with Review app, which shows what it can reach.",
      ],
      example: ["0".repeat(64), "apps/trip-board"],
    },
    mcp: {
      tool: "dohc_promote_member_app",
      description:
        "Copy a Member app's source into a new folder of a synced workspace the person you work for owns, on Main, so its owner can review and publish it as an official app. Refuses a folder that exists and apps that call outside services. The copy runs for no one until the owner publishes it. Ask the person you work for first.",
      levels: ["owner"],
      hints: "add",
      group: "sharing-and-agents",
      reason:
        "Writes workspace files the owner later publishes, so shared profiles omit it. The handler refuses a workspace the caller doesn't own.",
    },
  },
  memberAppWithdraw: {
    access: "write",
    capabilityId: "app.member.withdraw",
    ipc: {
      channel: "desktop:member-app-withdraw",
      input: MemberAppWithdrawInput,
      result: MemberAppWithdrawResult,
      inactiveMessage: "Withdrawing stopped because this window changed workspaces.",
    },
    socket: {
      verb: "memberAppWithdraw",
      input: MemberAppWithdrawInput,
      result: MemberAppWithdrawSocketResult,
      admission: ownerOnly,
    },
    cli: {
      command: ["member-apps", "withdraw"],
      summary: "Stop sharing a Member app with the workspace.",
      operands: "<app-id>",
      notes: [
        "Authors withdraw their own apps. The owner and admins can withdraw any. Sharing it again brings it back.",
      ],
      example: ["0".repeat(64)],
    },
    mcp: {
      tool: "dohc_withdraw_member_app",
      description:
        "Stop sharing a Member app. Authors withdraw their own; the workspace owner and admins can withdraw any member's app. Members can no longer open it. The author can share it again. Ask the person you work for before you withdraw someone else's app.",
      levels: EVERY_MCP_LEVEL,
      hints: "change-server",
      group: "sharing-and-agents",
      reason,
    },
  },
  memberAppSharing: {
    access: "write",
    capabilityId: "app.member.sharing",
    ipc: {
      channel: "desktop:member-app-sharing",
      input: MemberAppSharingInput,
      result: MemberAppSharingResult,
      inactiveMessage: "The change stopped because this window changed workspaces.",
    },
    socket: {
      verb: "memberAppSharing",
      input: MemberAppSharingInput,
      result: MemberAppSharingSocketResult,
      admission: ownerOnly,
    },
    cli: {
      command: ["member-apps", "sharing"],
      summary: "Turn members' app sharing on or off.",
      operands: "<on|off>",
      notes: [
        "Only the owner and admins can change it. Off stops members from sharing new apps; existing Member apps keep working until withdrawn.",
      ],
      example: ["on"],
    },
    mcp: {
      tool: "dohc_set_member_app_sharing",
      description:
        "Turn on or off whether members of a workspace can share new apps. Only its owner and admins can change it. Off stops new shares from members while existing Member apps keep working until withdrawn; admins can still share apps. Ask the person you work for first.",
      levels: EVERY_MCP_LEVEL,
      hints: "change-server",
      group: "sharing-and-agents",
      reason,
    },
  },
} as const satisfies WriteFamily;
