import {
  InboxAddInput,
  InboxAddResult,
  InboxAddSocketResult,
  InboxArchiveInput,
  InboxArchiveResult,
  InboxArchiveSocketResult,
  InboxMoveInput,
  InboxMoveResult,
  InboxMoveSocketResult,
} from "./inbox";
import type { WriteFamily } from "./writeDeclaration";

const OWNER_ONLY_REASON =
  "Incoming belongs to the owning workspace. Shared profiles omit this write; socket read-only and received-share admission remain the gates.";

export const INBOX_WRITE_DECLARATIONS = {
  inboxAdd: {
    access: "write",
    capabilityId: "inbox.add",
    ipc: {
      channel: "desktop:inbox-add",
      input: InboxAddInput,
      result: InboxAddResult,
      inactiveMessage: "Adding to Incoming stopped because this window changed workspaces.",
    },
    socket: {
      verb: "inboxAdd",
      input: InboxAddInput,
      result: InboxAddSocketResult,
      admission: {
        receivedShare: "owner",
        readOnlyWorkspace: "refuse-file",
        run: "may-name-its-run",
        paths: "none",
      },
    },
    cli: {
      command: ["incoming", "add"],
      summary: "Add a note or link to the workspace's Incoming folder.",
      operands: "[body]",
      flags: [
        { name: "--title", value: "<text>", text: "Title for the item." },
        { name: "--url", value: "<https://...>", text: "Optional http or https link to capture." },
        {
          name: "--kind",
          value: "<note|file|image|link|webhook>",
          text: "Item kind (defaults to link when --url is set, otherwise note).",
        },
      ],
      notes: ["Creates Incoming/ on first use."],
      example: ["--title", "Follow up", "Remember to send receipt"],
    },
    mcp: {
      tool: "dohc_incoming_add",
      description:
        "Add a note or link to the owning workspace's Incoming Collection (Incoming/), where agents and other tools leave things that have not been put anywhere yet. Creates Incoming/collection.yaml on first use and writes a Markdown record with safe YAML frontmatter.",
      levels: ["owner"],
      hints: "add",
      group: "core-building",
      reason: OWNER_ONLY_REASON,
    },
  },
  inboxArchive: {
    access: "write",
    capabilityId: "inbox.archive",
    ipc: {
      channel: "desktop:inbox-archive",
      input: InboxArchiveInput,
      result: InboxArchiveResult,
      inactiveMessage: "Archiving stopped because this window changed workspaces.",
    },
    socket: {
      verb: "inboxArchive",
      input: InboxArchiveInput,
      result: InboxArchiveSocketResult,
      admission: {
        receivedShare: "owner",
        readOnlyWorkspace: "refuse-file",
        run: "may-name-its-run",
        paths: "none",
      },
    },
    cli: {
      command: ["incoming", "archive"],
      summary: "Mark an item in Incoming as Archived.",
      operands: "<path>",
      notes: ["Updates Status to Archived through the item's live document session."],
      example: ["Incoming/item.md"],
    },
    mcp: {
      tool: "dohc_incoming_archive",
      description:
        "Mark a record in Incoming/ as Archived by updating its Status field through its live document session. Returns the previous Status so the change can be reversed.",
      levels: ["owner"],
      hints: "change",
      group: "core-building",
      reason: OWNER_ONLY_REASON,
    },
  },
  inboxMove: {
    access: "write",
    capabilityId: "inbox.move",
    ipc: {
      channel: "desktop:inbox-move",
      input: InboxMoveInput,
      result: InboxMoveResult,
      inactiveMessage: "Moving stopped because this window changed workspaces.",
    },
    socket: {
      verb: "inboxMove",
      input: InboxMoveInput,
      result: InboxMoveSocketResult,
      admission: {
        receivedShare: "owner",
        readOnlyWorkspace: "refuse-file",
        run: "may-name-its-run",
        paths: "none",
      },
    },
    cli: {
      command: ["incoming", "move"],
      summary:
        "Move an item in Incoming (and any attachments it links in Incoming) into an owned folder.",
      operands: "<path> <folder>",
      notes: [
        "Rewrites workspace links and returns History operation id(s) for Undo.",
        'Use "" or "." as <folder> to move into the workspace root.',
      ],
      example: ["Incoming/item.md", "Projects"],
    },
    mcp: {
      tool: "dohc_incoming_move",
      description:
        "Move a Markdown record in Incoming/ (and any linked attachments under Incoming/files/) into an owned workspace folder outside Incoming/. Rewrites workspace links and returns History operation id(s) that can be undone.",
      levels: ["owner"],
      hints: "change",
      group: "core-building",
      reason: OWNER_ONLY_REASON,
    },
  },
} as const satisfies WriteFamily;
