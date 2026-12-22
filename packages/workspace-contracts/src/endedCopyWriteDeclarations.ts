import {
  EndedCopyActionInput,
  EndedCopyActionResult,
  EndedCopyInput,
  EndedCopyPreviewResult,
} from "./endedCopy";
import type { SocketAdmission, WriteFamily } from "./writeDeclaration";

const admission: SocketAdmission = {
  receivedShare: "owner",
  readOnlyWorkspace: "handler-decides",
  run: "never-a-run",
  paths: "none",
  ownerOnly: true,
};
const ipc = {
  none: "Manage workspaces and an ended copy's window keep their own device rows beside Remove from list, because a declared row runs in the active workspace.",
};
const mcp = {
  none: "It moves a whole folder on this computer to the trash, so a person chooses it in the app or types the command. dohc ended-copy gives agents you run the same steps.",
};
const workspace = "<workspace-id>";
const sample = "ws-7f3a";
const previewToken = {
  name: "--preview-token",
  value: "token",
  text: "Use previewToken from dohc ended-copy preview. Required.",
};

export const ENDED_COPY_WRITE_DECLARATIONS = {
  endedCopyPreview: {
    access: "write",
    capabilityId: "device.endedCopy.preview",
    ipc,
    socket: {
      verb: "endedCopyPreview",
      wait: 60_000,
      input: EndedCopyInput,
      result: EndedCopyPreviewResult,
      admission,
    },
    cli: {
      command: ["ended-copy", "preview"],
      summary: "Show what a copy of an ended share still holds.",
      operands: workspace,
      notes: [
        "It asks the server whether the share or membership really ended, and changes nothing. If the server can't be reached or you are signed out, it refuses unless the server confirmed the end before.",
        "It lists the files that may never have reached the owner, and gives the previewToken that trash and keep need.",
      ],
      example: [sample],
    },
    mcp,
  },
  endedCopyTrash: {
    access: "write",
    capabilityId: "device.endedCopy.trash",
    ipc,
    socket: {
      verb: "endedCopyTrash",
      wait: 180_000,
      input: EndedCopyActionInput,
      result: EndedCopyActionResult,
      admission,
    },
    cli: {
      command: ["ended-copy", "trash"],
      summary: "Move a copy of an ended share to the trash.",
      operands: workspace,
      flags: [previewToken],
      notes: [
        "Run dohc ended-copy preview first. Files it lists may exist nowhere else.",
        "To undo it, restore the folder from the trash and open it with Open folder. It opens as the same ended copy.",
      ],
      example: [sample, "--preview-token", "token-from-preview"],
    },
    mcp,
  },
  endedCopyKeep: {
    access: "write",
    capabilityId: "device.endedCopy.keep",
    ipc,
    socket: {
      verb: "endedCopyKeep",
      wait: 180_000,
      input: EndedCopyActionInput,
      result: EndedCopyActionResult,
      admission,
    },
    cli: {
      command: ["ended-copy", "keep"],
      summary: "Keep a copy's files as your own, with no link to the ended share.",
      operands: workspace,
      flags: [previewToken],
      notes: [
        "Run dohc ended-copy preview first. The files stay in their folder. The copy's History, chats and recovery copies move to the trash, and it leaves the workspace list.",
        "To work on the files in dohc, choose the folder in Open folder. It becomes a new workspace of yours.",
      ],
      example: [sample, "--preview-token", "token-from-preview"],
    },
    mcp,
  },
} as const satisfies WriteFamily;
