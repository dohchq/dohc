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
