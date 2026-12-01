import type { ChannelSnapshot, ThreadView } from "./ChatsView";
import type { LaneView } from "./ChatLane";

// What each chat tab last showed. Inactive chat tabs unmount, so the shell
// keeps this for the open workspace, and a tab switched back to shows it
// while it reads again.
export interface ChatViewCache {
  workspaceId: string;
  // By channel id.
  posts: Map<string, ChannelSnapshot>;
  // By thread id.
  threads: Map<string, ThreadView>;
  // By channel id.
  lanes: Map<string, LaneView>;
}

const KEPT = 20;

export function emptyChatViewCache(workspaceId: string): ChatViewCache {
  return { workspaceId, posts: new Map(), threads: new Map(), lanes: new Map() };
}

export function clearChatViewCache(cache: ChatViewCache): void {
  cache.posts.clear();
  cache.threads.clear();
  cache.lanes.clear();
}

// The cache's views when it holds this workspace's.
export function chatViews(
  cache: ChatViewCache | null | undefined,
  workspaceId: string,
): ChatViewCache | null {
  return cache?.workspaceId === workspaceId ? cache : null;
}

// Keeps the most recently shown views.
export function keepChatView<V>(views: Map<string, V>, key: string, view: V): void {
  views.delete(key);
  views.set(key, view);
  for (const oldest of views.keys()) {
    if (views.size <= KEPT) break;
    views.delete(oldest);
  }
}
