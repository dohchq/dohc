import type { ChatsSidebarSnapshot } from "../workbench/ChatsView";
import type { GraphSidebarSnapshot } from "../workbench/GraphView";
import type { SharingSidebarSnapshot } from "../workbench/SharingView";

export type { ChatsSidebarSnapshot, GraphSidebarSnapshot, SharingSidebarSnapshot };

export interface SidebarPanelCache {
  chats: ChatsSidebarSnapshot | null;
  graph: GraphSidebarSnapshot | null;
  sharing: SharingSidebarSnapshot | null;
}

export function emptySidebarPanelCache(): SidebarPanelCache {
  return { chats: null, graph: null, sharing: null };
}

// Relay-backed rows belong to the signed-in account, not the workspace.
// Clear them on account changes even while their sidebar views are closed.
export function clearAccountScopedSidebarCache(cache: SidebarPanelCache): void {
  cache.sharing = null;
  if (cache.chats) {
    cache.chats = {
      ...cache.chats,
      shares: null,
      shareReadFailure: null,
    };
  }
}
