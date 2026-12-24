import {
  PrivateCopyCreateInput,
  PrivateCopyCreateResult,
  PrivateCopyFinishInput,
  PrivateCopyFinishResult,
  PrivateCopyInput,
  PrivateCopyListInput,
  PrivateCopyListResult,
  PrivateCopyMergeResult,
  PrivateCopyResolveInput,
  PrivateCopyResolveResult,
  PrivateCopyReviewResult,
  PrivateCopyUpdateResult,
} from "./privateCopy";
import type { SocketAdmission, WriteFamily } from "./writeDeclaration";

const admission: SocketAdmission = {
  receivedShare: "owner",
  readOnlyWorkspace: "handler-decides",
  run: "never-a-run",
  paths: "none",
  ownerOnly: true,
};
const ipc = {
  none: "A copy isn't an open workspace, and a declared row runs in the active one. The window asks before a merge in its own dialog.",
};
const mcp = {
  none: "The MCP server works in one open workspace. An agent works in a copy's folder with its own tools and dohc copy.",
};
const name = "[name]";
const sample = "faster-checkout";
// Reading a large workspace's files for the first time takes minutes.
const LARGE_WORKSPACE_MS = 20 * 60_000;

export const PRIVATE_COPY_WRITE_DECLARATIONS = {
  privateCopyCreate: {
    access: "write",
    capabilityId: "device.private.copy.create",
    ipc,
    socket: {
      verb: "privateCopyCreate",
      wait: LARGE_WORKSPACE_MS,
      input: PrivateCopyCreateInput,
      result: PrivateCopyCreateResult,
      admission,
    },
    cli: {
      command: ["copy", "create"],
      summary: "Copy this workspace's files and records into a folder of their own.",
      operands: "<name>",
      flags: [
        { name: "--empty", text: "Leave the records out, so Collections start empty in the copy." },
      ],
      notes: [
        "Run it in the workspace's folder. It prints the new folder. Work there with any tool.",
        "Each Collection's records come as a SQLite database, and dohc-dev runs an app in the copy on them. No merge takes them back.",
        "Files attached to records, chats, canvas layouts, automations, access rules, secrets and files dohc doesn't track stay in the workspace. The answer lists the files and records the copy leaves out.",
      ],
      example: [sample],
    },
    mcp,
  },
  privateCopyList: {
    access: "write",
    capabilityId: "device.private.copy.list",
    ipc,
    socket: {
      verb: "privateCopyList",
      input: PrivateCopyListInput,
      result: PrivateCopyListResult,
      admission,
    },
    cli: {
      command: ["copy", "list"],
      summary: "List the private copies on this computer.",
      operands: "",
      example: [],
    },
    mcp,
  },
  privateCopyUpdate: {
    access: "write",
    capabilityId: "device.private.copy.update",
    ipc,
    socket: {
      verb: "privateCopyUpdate",
      wait: LARGE_WORKSPACE_MS,
      input: PrivateCopyInput,
      result: PrivateCopyUpdateResult,
      admission,
    },
    cli: {
      command: ["copy", "update"],
      summary: "Bring the workspace's changes and today's records into the copy.",
      operands: name,
      notes: [
        "Changes to different lines combine. Where both sides changed the same lines, the copy keeps its file and dohc lists a conflict. Settle it with dohc copy resolve.",
        "The workspace's records replace the copy's. Where the answer says they didn't come, the copy keeps the ones it had. A copy made with --empty stays without them.",
      ],
      example: [sample],
    },
    mcp,
  },
  privateCopyReview: {
    access: "write",
    capabilityId: "device.private.copy.review",
    ipc,
    socket: {
      verb: "privateCopyReview",
      wait: LARGE_WORKSPACE_MS,
      input: PrivateCopyInput,
      result: PrivateCopyReviewResult,
      admission,
    },
    cli: {
      command: ["copy", "review"],
      summary: "List what the copy changed since its last update.",
      operands: name,
      notes: ["It changes nothing. Compare the two folders it names to see each change."],
      example: [sample],
    },
    mcp,
  },
  privateCopyResolve: {
    access: "write",
    capabilityId: "device.private.copy.resolve",
    ipc,
    socket: {
      verb: "privateCopyResolve",
      wait: LARGE_WORKSPACE_MS,
      input: PrivateCopyResolveInput,
      result: PrivateCopyResolveResult,
      admission,
    },
    cli: {
      command: ["copy", "resolve"],
      summary: "Settle a file the workspace and the copy both changed.",
      operands: "<path>",
      flags: [
        {
          name: "--keep",
          value: "copy|workspace",
          text: "Keep the copy's file as it is now, or take the workspace's. Required.",
        },
        { name: "--copy", value: "name", text: "The copy, when you aren't in its folder." },
      ],
      notes: [
        "To combine both, edit the file in the copy's folder first. Then use --keep copy.",
        "Give the path as dohc copy update lists it.",
      ],
      example: ["notes/plan.md", "--keep", "copy", "--copy", sample],
    },
    mcp,
  },
  privateCopyMerge: {
    access: "write",
    capabilityId: "device.private.copy.merge",
    ipc,
    socket: {
      verb: "privateCopyMerge",
      // A person answers in dohc when they are ready.
      wait: "until-answered",
      input: PrivateCopyInput,
      result: PrivateCopyMergeResult,
      admission,
    },
    cli: {
      command: ["copy", "merge"],
      summary: "Ask to merge the copy's changes into the workspace.",
      operands: name,
      notes: [
        "It updates the copy, then dohc asks the person at this computer. No command can answer for them. If you stop this command, the question stays open.",
        "If a file changes after they approve, dohc merges nothing, or stops at that file if it had already started. Merge again to review what's left.",
        "To undo a merged file, restore it from History.",
      ],
      example: [sample],
    },
    mcp,
  },
  privateCopyFinish: {
    access: "write",
    capabilityId: "device.private.copy.finish",
    ipc,
    socket: {
      verb: "privateCopyFinish",
      wait: LARGE_WORKSPACE_MS,
      input: PrivateCopyFinishInput,
      result: PrivateCopyFinishResult,
      admission,
    },
    cli: {
      command: ["copy", "finish"],
      summary: "Move a copy's folder to the trash.",
      operands: name,
      flags: [{ name: "--discard", text: "Finish it even if the workspace lacks some changes." }],
      notes: [
        "It refuses while the copy has work the workspace doesn't have, even files a merge leaves behind, and lists it.",
        "Run it from another folder. The files stay in the trash until you empty it.",
      ],
      example: [sample],
    },
    mcp,
  },
} as const satisfies WriteFamily;
