import type { ChannelSnapshot } from "./ChatsView";
import type { ChatThreadShown } from "./chatThreadView";
import type { PersonalFeed } from "./usePersonalChatFeed";

export type GroupLane = "posts" | "chat";

// What each chat tab last showed. Inactive chat tabs unmount, so the shell
// keeps this for the open workspace, and a tab switched back to shows it
// while it reads again.
export interface ChatViewCache {
  workspaceId: string;
  // By channel id.
  posts: Map<string, ChannelSnapshot>;
  // By thread id.
  threads: Map<string, ChatThreadShown>;
  // By channel id.
  lanes: Map<string, ChatThreadShown>;
  // By channel id.
  groupLanes: Map<string, GroupLane>;
  linkedRecords: Map<string, { key: string; version: number }>;
  // Unsent replies by channel, then by the message that started the thread.
  replies: Map<string, ReadonlyMap<string, string>>;
  home: PersonalFeed | null;
}

const KEPT = 20;

export function emptyChatViewCache(workspaceId: string): ChatViewCache {
  return {
    workspaceId,
    posts: new Map(),
    threads: new Map(),
    lanes: new Map(),
    groupLanes: new Map(),
    linkedRecords: new Map(),
    replies: new Map(),
    home: null,
  };
}

export function clearChatViewCache(cache: ChatViewCache): void {
  cache.posts.clear();
  cache.threads.clear();
  cache.lanes.clear();
  cache.groupLanes.clear();
  cache.linkedRecords.clear();
  cache.replies.clear();
  cache.home = null;
}

// The cache's views when it holds this workspace's.
export function chatViews(
  cache: ChatViewCache | null | undefined,
  workspaceId: string,
): ChatViewCache | null {
  return cache?.workspaceId === workspaceId ? cache : null;
}

// Keeps the most recently shown views.
export function keepChatView<V>(views: Map<string, V>, key: string, view: V, limit = KEPT): void {
  views.delete(key);
  views.set(key, view);
  for (const oldest of views.keys()) {
    if (views.size <= limit) break;
    views.delete(oldest);
  }
}
