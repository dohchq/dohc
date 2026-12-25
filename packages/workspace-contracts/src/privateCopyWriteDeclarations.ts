import {
  NamedPrivateCopy,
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
  levels: ["owner"],
  group: "versions-and-history",
  reason:
    "A copy holds the owner's files and records. The desktop refuses workspaces others share, Rooms and automations, and only a person in dohc approves a merge.",
  notShared: "Private copies are the workspace owner's, so a shared view does not offer this tool.",
} as const;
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
        "Each Data Collection's records come as a SQLite database, and dohc-dev runs an app in the copy on them. No merge takes them back.",
        "Files attached to records, chats, canvas layouts, automations, access rules, secrets and files dohc doesn't track stay in the workspace. The answer lists the files and records the copy leaves out.",
      ],
      example: [sample],
    },
    mcp: {
      ...mcp,
      tool: "dohc_create_private_copy",
      hints: "add",
      description:
        "Copy this workspace's files, and its Collections' records as this computer has them now, into a folder of their own, to try a change without touching the workspace. Returns the folder. Work there with your own file tools and dohc-dev: dohc's other tools keep working on the workspace, never on the copy. leftOut and recordsLeftOut list what the copy lacks. Set empty to leave the records out. Owner workspace only.",
    },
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
      summary: "List this workspace's private copies.",
      operands: "",
      notes: ["Outside every workspace, it lists all the copies on this computer."],
      example: [],
    },
    mcp: {
      ...mcp,
      tool: "dohc_list_private_copies",
      hints: "read",
      description:
        "List this workspace's private copies, with each one's folder and state. mergeStopped means a merge wrote only some of its files. lastMerge says what a person answered the last time dohc asked them to merge it. Owner workspace only.",
    },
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
      summary: "Bring the workspace's changes and current records into the copy.",
      operands: name,
      notes: [
        "Changes to different lines combine. Where both sides changed the same lines, the copy keeps its file and dohc lists a conflict. Settle it with dohc copy resolve.",
        "The workspace's records replace the copy's. Where the answer says they didn't come, the copy keeps the ones it had. A copy made with --empty stays without them.",
      ],
      example: [sample],
    },
    mcp: {
      ...mcp,
      tool: "dohc_update_private_copy",
      input: NamedPrivateCopy,
      hints: "change",
      description:
        "Bring the workspace's file changes and current records into the private copy called name. Changes to different lines combine. Where both changed the same lines, the copy keeps its file and conflicts lists it: settle each with dohc_resolve_private_copy. The workspace's records replace the copy's, unless it was made empty. recordsLeftOut lists what didn't come, and the copy keeps the records it had there. Owner workspace only.",
    },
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
      notes: [
        "It changes no files. Compare the two folders it names to see each change.",
        "To find new conflicts, run dohc copy update first. A merge does too.",
      ],
      example: [sample],
    },
    mcp: {
      ...mcp,
      tool: "dohc_review_private_copy",
      input: NamedPrivateCopy,
      hints: "read",
      description:
        "List the files the private copy called name changed since its last update, the conflicts that update left open, and the files a merge leaves behind. Compare folder with workspaceFolder to see each change. It changes no files. A merge updates the copy first, so it can still find a new conflict. When the work is ready, say what changed and call dohc_merge_private_copy. That call asks the person, so don't ask for a yes in chat first. Owner workspace only.",
    },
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
    mcp: {
      ...mcp,
      tool: "dohc_resolve_private_copy",
      input: PrivateCopyResolveInput.required({ name: true }),
      hints: "change",
      description:
        "Settle one file that the workspace and the private copy called name both changed. Give file as dohc_update_private_copy lists it. keep copy keeps the copy's file as it is now, so to combine both, edit it there first. keep workspace takes the workspace's. Returns the conflicts that remain. Owner workspace only.",
    },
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
        "It updates the copy, then dohc shows the person at this computer each change. They can leave files out. No command can answer for them. If you stop this command, the question stays open. In a run dohc started, the command ends with exit code 1 once dohc has asked.",
        "If a file changes after they approve, dohc merges nothing, or stops at that file if it had already started. Merge again to review what's left.",
        "To undo a merged file, restore it from History.",
      ],
      example: [sample],
    },
    mcp: {
      ...mcp,
      tool: "dohc_merge_private_copy",
      input: NamedPrivateCopy,
      hints: "change",
      description:
        "Ask the person at this computer to merge the private copy called name into the workspace. Only they can approve, in dohc. This call is how you ask, so say what changed and make it without a yes in chat first. It updates the copy first, then waits for their answer. outcome merged means they approved, and notApproved lists the files they left out, which stay in the copy. outcome nothing means the copy had nothing to merge, so dohc asked nobody. outcome asked means nothing is merged yet: dohc started your run, so it doesn't wait. Say that the merge waits for them in dohc, leave the copy's files alone and finish. If your client stops waiting, the question stays open. lastMerge in dohc_list_private_copies tells the answer later. A Data Collection's records never merge. Owner workspace only.",
    },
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
        "It refuses while the copy has files the workspace doesn't have, even ones a merge leaves behind, or its own Git repository, and lists them. A Data Collection's records don't count, as they never merge.",
        "It doesn't look inside node_modules folders.",
        "Run it from the workspace's folder. The files stay in the trash until you empty it.",
      ],
      example: [sample],
    },
    mcp: {
      ...mcp,
      tool: "dohc_finish_private_copy",
      input: PrivateCopyFinishInput.required({ name: true }),
      hints: "change",
      description:
        "Move the folder of the private copy called name to the trash. It refuses while the copy has files the workspace doesn't have, or its own Git repository, and lists them. It doesn't look inside node_modules folders. A Data Collection's records don't count, as they never merge. Set discard only when the person said to drop that work. Owner workspace only.",
    },
  },
} as const satisfies WriteFamily;
