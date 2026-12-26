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

export const COMMAND_ROWS = {
  "new-file": { label: "New page" },
  "new-folder": { label: "New folder" },
  "new-collection": { label: "New Collection" },
  "quick-capture": { label: "Add to Incoming" },
  "quick-open": { label: "Go to" },
  "open-workspace": { label: "Open workspace folder…" },
  "import-files": { label: "Import files" },
  "export-workspace": { label: "Export workspace as ZIP" },
  "toggle-sidebar": { label: "Show or hide sidebar" },
  "close-tab": { label: "Close tab" },
  "reopen-closed-tab": { label: "Reopen closed tab" },
  "next-tab": { label: "Show next tab" },
  "previous-tab": { label: "Show previous tab" },
  "new-editor-group-right": { label: "Split right" },
  "toggle-markdown-source": { label: "Show or hide source" },
  "toggle-about": { label: "Show or hide About" },
  "show-explorer": { label: "Show Files" },
  "show-chats": { label: "Open Chats" },
  "show-search": { label: "Search in workspace" },
  "show-graph": { label: "Open Graph" },
  "show-history": { label: "Open History" },
  "open-home": { label: "Open Home" },
  settings: { label: "Settings" },
  "check-updates": { label: "Check for updates" },
  "install-update": { label: "Restart to update" },
  "toggle-theme": { label: "Switch between light and dark" },
  "zoom-in": { label: "Zoom in" },
  "zoom-out": { label: "Zoom out" },
  "zoom-reset": { label: "Reset zoom" },
} as const;

export type StaticCommandId = keyof typeof COMMAND_ROWS;
export type CommandId = StaticCommandId;

export function isStaticCommandId(id: string): id is StaticCommandId {
  return Object.hasOwn(COMMAND_ROWS, id);
}
