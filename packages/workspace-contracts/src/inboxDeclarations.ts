import { InboxListInput, InboxListResult } from "./inbox";
import type { OperationFamily } from "./operationDeclaration";

export const INBOX_DECLARATIONS = {
  inboxList: {
    access: "read",
    admission: { receivedShare: "owner", readOnlyWorkspace: "handler-decides" },
    capabilityId: "inbox.list",
    input: InboxListInput,
    result: InboxListResult,
    ipc: {
      channel: "desktop:inbox-list",
      inactiveMessage: "Listing Incoming stopped because this window changed workspaces.",
    },
    cli: {
      verb: "inboxList",
      command: ["incoming", "list"],
      summary: "List items waiting in the workspace's Incoming folder.",
      operands: "",
      flags: [
        { name: "--status", value: "<New|Filed|Archived>", text: "Filter items by status." },
        {
          name: "--limit",
          value: "<n>",
          text: "Show at most this many items (default 50, max 100).",
        },
      ],
      unavailable: "The workspace's Incoming folder is unavailable.",
      example: [],
    },
    mcp: {
      tool: "dohc_incoming_list",
      levels: ["owner"],
      group: "core-building",
      notShared:
        "The Incoming folder belongs to the owning workspace. Shared profiles do not offer this read.",
      description:
        "List items in the workspace's Incoming Collection (Incoming/), where agents and other tools leave things that have not been put anywhere yet. Returns exists: false without creating Incoming/ when none exists yet. Optionally filter by status (New, Filed, Archived).",
    },
  },
} as const satisfies OperationFamily;
