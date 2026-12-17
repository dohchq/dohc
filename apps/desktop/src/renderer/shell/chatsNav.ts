import { chatTabPath } from "../workbench/workbenchState";
import type { ChannelThreadRecord, ChatChannelRecord } from "../../ipc/bridgeContract";

// Exported for the shell's expand-to-tab seam: the panel reports where it is
// (onNavChange) and a freshly expanded tab starts there (initialNav).
export type ChatsNav =
  | { level: "channels" }
  | { level: "feed" }
  // A channel, or with `lane` its chat lane, at a message when one is named.
  // An agent DM is always its chat lane.
  | {
      level: "channel";
      channel: ChatChannelRecord;
      lane?: "chat";
      focusMessageId?: string;
      focusThreadId?: string;
    }
  // With `answer`, the post opens with that choice of its poll ready to send.
  | {
      level: "thread";
      channel: ChatChannelRecord;
      thread: ChannelThreadRecord;
      focusMessageId?: string;
      answer?: string;
    };

export function canonicalChatsNav(nav: ChatsNav): ChatsNav {
  if (nav.level !== "thread" || nav.channel.kind !== "agent") return nav;
  const focus = nav.focusMessageId ?? nav.thread.openingMessage?.id;
  return {
    level: "channel",
    channel: nav.channel,
    lane: "chat",
    ...(focus ? { focusMessageId: focus } : {}),
  };
}

function chatsDestinationKey(nav: ChatsNav | null): string {
  if (!nav) return "channels";
  if (nav.level === "channel") return `channel:${nav.channel.id}`;
  if (nav.level === "thread") return `thread:${nav.thread.id}`;
  return nav.level;
}

// Drafts follow the conversation, including jumps between its messages.
export function chatsNavigationLeavesConversation(
  current: ChatsNav | null,
  next: ChatsNav,
): boolean {
  return chatsDestinationKey(current) !== chatsDestinationKey(next);
}

export function chatsNavigationRequiresRemount(current: ChatsNav | null, next: ChatsNav): boolean {
  if (chatsDestinationKey(current) !== chatsDestinationKey(next)) return true;
  // Message backlinks are commands, not durable conversation identity. Even
  // when the destination thread is already live, remount it with the new
  // focus target so ChatsView gets another chance to scroll (and so clicking
  // the same backlink twice remains useful after the user has scrolled away).
  // Naming a channel's chat lane is a command too.
  if (next.level === "channel") return Boolean(next.focusMessageId || next.lane);
  return next.level === "thread" && Boolean(next.focusMessageId || next.answer);
}

// When a Group post's first message is deleted, the engine titles the post
// "New chat" unless someone named it. The post is then named for its Group.
export function threadHeading(nav: Extract<ChatsNav, { level: "thread" }>): string {
  return nav.channel.kind === "channel" &&
    nav.thread.openingMessage?.deletedAtMs !== undefined &&
    nav.thread.title === "New chat"
    ? `Post in #${nav.channel.name}`
    : nav.thread.title;
}

export function chatEditorPath(nav: ChatsNav): string {
  if (nav.level === "channel" || nav.level === "thread") {
    return chatTabPath({ kind: "channel", id: nav.channel.id });
  }
  return chatTabPath({ kind: "home" });
}
