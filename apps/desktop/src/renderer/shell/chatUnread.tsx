import { useEffect, useRef, type MutableRefObject } from "react";
import { bridge } from "../bridge";
import type { ChatUnreadRow } from "../../ipc/bridgeContract";
import { chatReadHeld, chatReadHolds, useChatReadHolds } from "../workbench/chatReadHolds";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";

export const NO_CHAT_UNREAD: readonly ChatUnreadRow[] = [];
export type ChatUnreadSnapshot = { workspaceId: string; chats: readonly ChatUnreadRow[] };

const sameRows = (a: readonly ChatUnreadRow[], b: readonly ChatUnreadRow[]) =>
  a.length === b.length &&
  a.every(
    (r, i) =>
      r.channelId === b[i]?.channelId &&
      r.kind === b[i]?.kind &&
      r.agentId === b[i]?.agentId &&
      r.unreadCount === b[i]?.unreadCount &&
      r.title === b[i]?.title &&
      r.folderPath === b[i]?.folderPath &&
      r.activeRun === b[i]?.activeRun,
  );

function createGate(
  session: unknown,
  workspaceId: string,
  retry: () => Promise<void>,
  last: readonly ChatUnreadRow[] | null = null,
) {
  return { session, workspaceId, enabled: false, retry, running: false, again: false, last };
}

export function ChatUnreadWatcher(props: {
  workspaceId: string;
  enabled: boolean;
  triggerRef: MutableRefObject<() => void>;
  onUnread: (state: ChatUnreadSnapshot) => void;
  runRevision?: number;
  localSidebarOpen?: boolean;
  onError?: (message: string, cause: unknown, retry: () => void) => void;
}) {
  const { workspaceId, enabled, triggerRef, onUnread, runRevision } = props;
  const session = useWorkspaceSession();
  const holds = useChatReadHolds();
  const query = useWorkspaceQuery(session, {
    key: enabled ? `chat-unread:${workspaceId}` : `chat-unread:off:${workspaceId}`,
    manual: true,
    load: async () => {
      const readAt = chatReadHolds().nextRead();
      return { readAt, chats: (await bridge().listChatUnread({ workspaceId })).chats };
    },
  });
  const gateRef = useRef<ReturnType<typeof createGate> | null>(null);
  if (gateRef.current?.session !== session || gateRef.current.workspaceId !== workspaceId)
    gateRef.current = createGate(session, workspaceId, query.retry);
  const gate = gateRef.current;
  gate.enabled = enabled;
  gate.retry = query.retry;

  useEffect(() => {
    if (!enabled) return;
    const drain = async () => {
      gate.running = true;
      try {
        do {
          gate.again = false;
          await gate.retry();
        } while (gate.again && gate.enabled && gateRef.current === gate);
      } finally {
        gate.running = false;
      }
    };
    const request = () => {
      if (!gate.enabled || gateRef.current !== gate) return;
      if (gate.running) gate.again = true;
      else void drain();
    };
    triggerRef.current = request;
    const stopSettled = chatReadHolds().onSettled(workspaceId, request);
    request();
    return () => {
      stopSettled();
      if (triggerRef.current === request) triggerRef.current = () => undefined;
    };
  }, [enabled, gate, runRevision, triggerRef, workspaceId]);

  useEffect(() => {
    if (!enabled || query.value === undefined) return;
    const { readAt } = query.value;
    const chats = query.value.chats.map((row) =>
      chatReadHeld(holds, workspaceId, row.channelId, readAt) ? { ...row, unreadCount: 0 } : row,
    );
    if (gate.last && sameRows(gate.last, chats)) return;
    gate.last = chats;
    onUnread({ workspaceId, chats });
  }, [enabled, gate, holds, onUnread, query.value, workspaceId]);

  // Passive badges never create General. Opening the local Chats sidebar is
  // first use, just like visiting the full directory.
  const firstUse =
    enabled &&
    props.localSidebarOpen &&
    query.value &&
    !query.value.chats.some((c) => c.kind === "channel");
  const groups = useWorkspaceQuery(session, {
    key: firstUse ? `chat-groups:${workspaceId}` : "chat-groups:off",
    manual: !firstUse,
    load: async () => {
      await bridge().listChatChannels({ workspaceId, localOnly: true });
      return true;
    },
  });
  const { onError } = props;
  useEffect(() => {
    if (groups.value) triggerRef.current();
  }, [groups.value, triggerRef]);
  const error = groups.error ?? query.error;
  const retry = groups.error ? groups.retryIfFailed : query.retryIfFailed;
  useEffect(() => {
    if (props.localSidebarOpen && error) onError?.("dohc could not load Chats.", error, retry);
  }, [props.localSidebarOpen, error, onError, retry]);

  return null;
}
