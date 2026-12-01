import { useEffect, useRef, type MutableRefObject } from "react";
import { bridge } from "../bridge";
import type { ChatUnreadRow } from "../workbench/agentChat";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";

export const NO_CHAT_UNREAD: readonly ChatUnreadRow[] = [];
const NOOP = () => undefined;

function sameRows(a: readonly ChatUnreadRow[], b: readonly ChatUnreadRow[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (r, i) =>
        r.channelId === b[i]?.channelId &&
        r.kind === b[i]?.kind &&
        r.agentId === b[i]?.agentId &&
        r.unreadCount === b[i]?.unreadCount,
    )
  );
}

/** Leaf watcher reading workspace chat unreads via `useWorkspaceQuery`, one read in flight. */
export function ChatUnreadWatcher(props: {
  workspaceId: string;
  enabled: boolean;
  triggerRef?: MutableRefObject<() => void>;
  onUnread: (workspaceId: string, chats: readonly ChatUnreadRow[]) => void;
}) {
  const { workspaceId, enabled, triggerRef, onUnread } = props;
  const query = useWorkspaceQuery(useWorkspaceSession(), {
    key: enabled ? `chat-unread:${workspaceId}` : `chat-unread:off:${workspaceId}`,
    manual: true,
    load: async () => (await bridge().listChatUnread({ workspaceId })).chats,
  });
  const lastRef = useRef<{ workspaceId: string; chats: readonly ChatUnreadRow[] } | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let active = true,
      running = false,
      again = false;
    const request = async () => {
      if (!active) return;
      if (running) {
        again = true;
        return;
      }
      running = true;
      try {
        do {
          again = false;
          await query.retry();
        } while (again && active);
      } finally {
        running = false;
      }
    };
    const trigger = () => void request();
    if (triggerRef) triggerRef.current = trigger;
    trigger();
    return () => {
      active = false;
      if (triggerRef && triggerRef.current === trigger) triggerRef.current = NOOP;
    };
  }, [enabled, query.retry, triggerRef]);

  useEffect(() => {
    const next = enabled ? query.value : lastRef.current ? NO_CHAT_UNREAD : undefined;
    if (next === undefined) return;
    const prev = lastRef.current;
    if (prev?.workspaceId === workspaceId && sameRows(prev.chats, next)) {
      if (!enabled) lastRef.current = null;
      return;
    }
    lastRef.current = enabled ? { workspaceId, chats: next } : null;
    onUnread(workspaceId, next);
  }, [enabled, onUnread, query.value, workspaceId]);

  return null;
}
