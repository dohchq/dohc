import type { CapabilityId } from "@dohc/workspace-contracts/capabilities";
import type { UpdateStateEvent } from "../../ipc/bridgeContract";
import { workspaceCreateOffers, type ShareViewWriteScope } from "../../workspaces/shareWriteGate";

export interface CommandContext {
  // The share view this workspace is, or null for an ordinary workspace.
  shareView: ShareViewWriteScope | null;
  // A joined workspace's role, as the relay last named it.
  memberRole?: "admin" | "member";
  activeDocumentKind: string | null;
  activeDocumentShareable: boolean;
  pinnedApps: readonly { root: string; label: string }[];
  updateStatus: UpdateStateEvent["status"] | null;
}

export const COMMAND_AVAILABILITY = {
  always: (_context: CommandContext) => true,
  workspaceWritable: (context: CommandContext) =>
    workspaceCreateOffers(context.shareView, context.memberRole).write,
  folderCreatable: (context: CommandContext) =>
    workspaceCreateOffers(context.shareView, context.memberRole).folder,
  collectionCreatable: (context: CommandContext) =>
    workspaceCreateOffers(context.shareView, context.memberRole).collection,
  activeSourceToggle: (context: CommandContext) =>
    context.activeDocumentKind === "markdown" || context.activeDocumentKind === "html",
  activeShareable: (context: CommandContext) => context.activeDocumentShareable,
  localWorkspace: (context: CommandContext) => context.shareView === null,
  joinedWorkspace: (context: CommandContext) => context.shareView?.membership === true,
  membersWorkspace: (context: CommandContext) =>
    context.shareView === null || context.shareView.membership === true,
  updateAvailable: (context: CommandContext) => context.updateStatus === "available",
  updateReady: (context: CommandContext) => context.updateStatus === "ready",
  pinnedApp: (context: CommandContext, id: PinnedAppCommandId) =>
    context.pinnedApps.some((app) => pinnedAppCommandId(app.root) === id),
};

export type CommandIconId =
  | "file-plus"
  | "pen-tool"
  | "folder-plus"
  | "inbox"
  | "collection"
  | "search"
  | "folder-open"
  | "upload"
  | "download"
  | "panel-left"
  | "x"
  | "arrow-right"
  | "arrow-left"
  | "columns"
  | "code"
  | "share"
  | "panel-right"
  | "files"
  | "message-circle"
  | "waypoints"
  | "history"
  | "home"
  | "layers"
  | "app-window"
  | "cloud"
  | "settings"
  | "palette"
  | "agent"
  | "refresh"
  | "gift"
  | "sun-moon"
  | "zoom-in"
  | "zoom-out"
  | "rotate-ccw";

export type CommandGroup = "Create" | "Files" | "Editor & layout" | "Views" | "Settings & app";

interface StaticRow {
  label: string;
  availability: Exclude<keyof typeof COMMAND_AVAILABILITY, "pinnedApp">;
  capabilityId?: CapabilityId;
  group: CommandGroup;
  icon: CommandIconId;
  keywords?: readonly string[];
}

export const COMMAND_ROWS = {
  "new-file": {
    label: "New page",
    availability: "workspaceWritable",
    group: "Create",
    icon: "file-plus",
    keywords: ["page", "document", "markdown", "note", "create"],
  },
  "new-file-at-path": {
    label: "New file…",
    availability: "workspaceWritable",
    group: "Create",
    icon: "file-plus",
    keywords: ["path", "create", "document", "page"],
  },
  "new-drawing": {
    label: "New sketch",
    availability: "workspaceWritable",
    group: "Create",
    icon: "pen-tool",
    keywords: ["drawing", "sketch", "canvas", "excalidraw", "diagram"],
  },
  "new-folder": {
    label: "New folder",
    availability: "folderCreatable",
    capabilityId: "folder.create",
    group: "Create",
    icon: "folder-plus",
    keywords: ["directory", "create"],
  },
  "new-collection": {
    label: "New Collection",
    availability: "collectionCreatable",
    group: "Create",
    icon: "collection",
    keywords: ["database", "table", "dataset", "records", "list"],
  },
  "new-app": {
    label: "New app",
    availability: "localWorkspace",
    group: "Create",
    icon: "app-window",
    keywords: ["form", "signup", "list", "blank", "create"],
  },
  "quick-capture": {
    label: "Add to Incoming",
    availability: "localWorkspace",
    group: "Create",
    icon: "inbox",
    keywords: ["incoming", "inbox", "capture", "quick capture", "drop", "triage", "clip"],
  },
  "quick-open": {
    label: "Go to",
    availability: "always",
    group: "Files",
    icon: "search",
    keywords: ["quick open", "find file", "jump", "switch"],
  },
  "open-workspace": {
    label: "Open workspace folder…",
    availability: "always",
    group: "Files",
    icon: "folder-open",
    keywords: ["directory", "folder", "project"],
  },
  "import-files": {
    label: "Import files",
    availability: "workspaceWritable",
    group: "Files",
    icon: "upload",
    keywords: ["add", "upload", "copy"],
  },
  "export-workspace": {
    label: "Export workspace as ZIP",
    availability: "always",
    group: "Files",
    icon: "download",
    keywords: ["backup", "archive", "download"],
  },
  "toggle-sidebar": {
    label: "Show or hide sidebar",
    availability: "always",
    group: "Editor & layout",
    icon: "panel-left",
    keywords: ["toggle", "sidebar", "panel", "explorer", "hide", "show"],
  },
  "close-tab": {
    label: "Close tab",
    availability: "always",
    group: "Editor & layout",
    icon: "x",
    keywords: ["editor", "dismiss"],
  },
  "close-all-tabs": {
    label: "Close all tabs",
    availability: "always",
    group: "Editor & layout",
    icon: "x",
    keywords: ["editor", "editors", "dismiss", "close all"],
  },
  "reopen-closed-tab": {
    label: "Reopen closed tab",
    availability: "always",
    group: "Editor & layout",
    icon: "rotate-ccw",
    keywords: ["editor", "restore", "undo"],
  },
  "next-tab": {
    label: "Show next tab",
    availability: "always",
    group: "Editor & layout",
    icon: "arrow-right",
    keywords: ["switch tab", "cycle"],
  },
  "previous-tab": {
    label: "Show previous tab",
    availability: "always",
    group: "Editor & layout",
    icon: "arrow-left",
    keywords: ["switch tab", "cycle"],
  },
  "new-editor-group-right": {
    label: "Split right",
    availability: "always",
    group: "Editor & layout",
    icon: "columns",
    keywords: ["editor group", "split", "pane", "side by side", "columns"],
  },
  "toggle-markdown-source": {
    label: "Show or hide source",
    availability: "activeSourceToggle",
    group: "Editor & layout",
    icon: "code",
    keywords: ["toggle", "raw", "code", "source", "markdown", "html", "preview"],
  },
  "share-file": {
    label: "Share…",
    availability: "activeShareable",
    group: "Editor & layout",
    icon: "share",
    keywords: ["link", "invite", "collaborate"],
  },
  "toggle-about": {
    label: "Show or hide About",
    availability: "always",
    group: "Editor & layout",
    icon: "panel-right",
    keywords: ["toggle", "inspector", "right sidebar", "info", "details", "sidebar"],
  },
  "show-explorer": {
    label: "Show Files",
    availability: "always",
    group: "Views",
    icon: "files",
    keywords: ["files", "tree", "sidebar"],
  },
  "show-chats": {
    label: "Open Chats",
    availability: "membersWorkspace",
    group: "Views",
    icon: "message-circle",
    keywords: ["messages", "channels", "discussion"],
  },
  "show-search": {
    label: "Search in workspace",
    availability: "always",
    group: "Views",
    icon: "search",
    keywords: ["find", "grep", "text"],
  },
  "show-graph": {
    label: "Open Graph",
    availability: "always",
    group: "Views",
    icon: "waypoints",
    keywords: ["links", "backlinks", "network"],
  },
  "show-history": {
    label: "Open History",
    availability: "always",
    group: "Views",
    icon: "history",
    keywords: ["timeline", "changes", "diff", "restore"],
  },
  "show-sharing": {
    label: "Open Sharing",
    availability: "membersWorkspace",
    group: "Views",
    icon: "share",
    keywords: ["shares", "links", "members"],
  },
  "personal-apps": {
    label: "Personal apps…",
    availability: "joinedWorkspace",
    capabilityId: "app.personal.folder",
    group: "Views",
    icon: "app-window",
    keywords: ["apps", "build", "private", "folder"],
  },
  "workspace-apps": {
    label: "Workspace apps…",
    availability: "membersWorkspace",
    capabilityId: "app.member.list",
    group: "Views",
    icon: "app-window",
    keywords: ["apps", "members", "shared", "review"],
  },
  "open-home": {
    label: "Open Home",
    availability: "always",
    group: "Views",
    icon: "home",
    keywords: ["new tab", "start", "overview", "workspace"],
  },
  "open-versions": {
    label: "Show all versions",
    availability: "localWorkspace",
    group: "Views",
    icon: "layers",
    keywords: ["branches", "versions", "merge"],
  },
  "connect-cloud": {
    label: "Connect server",
    availability: "always",
    group: "Settings & app",
    icon: "cloud",
    keywords: ["sync", "sign in", "login", "account", "relay"],
  },
  settings: {
    label: "Settings",
    availability: "always",
    group: "Settings & app",
    icon: "settings",
    keywords: ["prefs", "preferences", "options", "config"],
  },
  "settings-appearance": {
    label: "Appearance settings",
    availability: "always",
    group: "Settings & app",
    icon: "palette",
    keywords: ["prefs", "preferences", "theme", "dark", "light", "font", "accent", "sidebar"],
  },
  "settings-agents": {
    label: "Agent settings",
    availability: "always",
    group: "Settings & app",
    icon: "agent",
    keywords: ["prefs", "preferences", "mcp", "ai", "claude", "codex", "opencode"],
  },
  "check-updates": {
    label: "Check for updates",
    availability: "always",
    group: "Settings & app",
    icon: "refresh",
    keywords: ["upgrade", "version", "release"],
  },
  "download-update": {
    label: "Update dohc",
    availability: "updateAvailable",
    group: "Settings & app",
    icon: "download",
    keywords: ["upgrade", "install"],
  },
  "install-update": {
    label: "Restart to update",
    availability: "updateReady",
    group: "Settings & app",
    icon: "refresh",
    keywords: ["upgrade", "relaunch"],
  },
  "whats-new": {
    label: "What's new",
    availability: "always",
    group: "Settings & app",
    icon: "gift",
    keywords: ["changelog", "release notes", "updates"],
  },
  "toggle-theme": {
    label: "Switch between light and dark",
    availability: "always",
    group: "Settings & app",
    icon: "sun-moon",
    keywords: ["toggle", "theme", "dark", "light", "appearance", "color scheme"],
  },
  "zoom-in": {
    label: "Zoom in",
    availability: "always",
    group: "Settings & app",
    icon: "zoom-in",
    keywords: ["scale", "bigger", "font size"],
  },
  "zoom-out": {
    label: "Zoom out",
    availability: "always",
    group: "Settings & app",
    icon: "zoom-out",
    keywords: ["scale", "smaller", "font size"],
  },
  "zoom-reset": {
    label: "Reset zoom",
    availability: "always",
    group: "Settings & app",
    icon: "rotate-ccw",
    keywords: ["scale", "default", "100%"],
  },
} as const satisfies Record<string, StaticRow>;

export type StaticCommandId = keyof typeof COMMAND_ROWS;
const PINNED_APP_COMMAND_PREFIX = "show-app-view:";
export type PinnedAppCommandId = `${typeof PINNED_APP_COMMAND_PREFIX}${string}`;
export type CommandId = StaticCommandId | PinnedAppCommandId;
export type CommandHandlers = Record<CommandId, () => void>;

export interface CommandRow {
  id: CommandId;
  label: string;
  availability: keyof typeof COMMAND_AVAILABILITY;
  capabilityId?: CapabilityId;
  group: CommandGroup;
  icon: CommandIconId;
  keywords?: readonly string[];
}

export function pinnedAppCommandId(root: string): PinnedAppCommandId {
  return `${PINNED_APP_COMMAND_PREFIX}${encodeURIComponent(root)}`;
}

export function isStaticCommandId(id: string): id is StaticCommandId {
  return Object.hasOwn(COMMAND_ROWS, id);
}

export function isCommandAvailable(id: CommandId, context: CommandContext): boolean {
  if (isStaticCommandId(id)) return COMMAND_AVAILABILITY[COMMAND_ROWS[id].availability](context);
  if (!id.startsWith(PINNED_APP_COMMAND_PREFIX)) throw new Error(`Unknown command: ${id}`);
  return COMMAND_AVAILABILITY.pinnedApp(context, id);
}

// Pinned app rows keep their position before Connect server.
export function paletteCommandRows(context: CommandContext): CommandRow[] {
  const rows: CommandRow[] = [];
  for (const id of Object.keys(COMMAND_ROWS) as StaticCommandId[]) {
    if (id === "connect-cloud") {
      rows.push(
        ...context.pinnedApps.map((app) => ({
          id: pinnedAppCommandId(app.root),
          label: `Open ${app.label}`,
          availability: "pinnedApp" as const,
          group: "Views" as const,
          icon: "app-window" as const,
          keywords: ["app", "pinned", "sidebar"],
        })),
      );
    }
    const row: StaticRow = COMMAND_ROWS[id];
    if (isCommandAvailable(id, context)) rows.push({ id, ...row });
  }
  return rows;
}
