import {
  ExplorerMenuEntries,
  ReadExplorerMenuPayload,
  RevealExplorerPathPayload,
} from "./contracts/files";
import type { OperationTable } from "./operationTable";

// The Explorer's menu: main answers with the entries it offers for what was
// right-clicked, and the renderer draws exactly those. Every entry's own
// operation keeps its own admission.
export const explorerMenuOperations = {
  readExplorerMenu: {
    capabilityId: "explorer.menu.read",
    channel: "desktop:read-explorer-menu",
    scope: "workspace",
    guard: "active-workspace",
    inactiveMessage: "The menu didn't open because this window changed workspaces.",
    payload: ReadExplorerMenuPayload,
    result: ExplorerMenuEntries,
  },
  revealExplorerPath: {
    capabilityId: "file.reveal",
    channel: "desktop:reveal-explorer-path",
    scope: "workspace",
    guard: "active-workspace",
    inactiveMessage: "The file wasn't shown because this window changed workspaces.",
    payload: RevealExplorerPathPayload,
  },
} satisfies OperationTable;
