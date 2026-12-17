import { compareMessageOrder } from "@dohc/workspace-contracts/chat-order";
import { useCallback, useRef, useState } from "react";
import type {
  ChatFeedItemRecord,
  ListPersonalChatFeedResult,
} from "../../../../desktop/src/ipc/bridgeContract";
import { bridge } from "../../../../desktop/src/renderer/bridge";
import { ipcErrorMessage } from "../../../../desktop/src/renderer/ipcError";
import type {
  ChatViewCache,
  PersonalFeed,
} from "../../../../desktop/src/renderer/workbench/chatViewCache";
import type { ReactionStore } from "../../../../desktop/src/renderer/workbench/reactionStore";

const NO_ITEMS: ChatFeedItemRecord[] = [];

const olderThan = (a: ChatFeedItemRecord, b: ChatFeedItemRecord) =>
  compareMessageOrder(a.message, b.message) < 0;

export function mergeHead(shown: PersonalFeed | null, page: PersonalFeed): PersonalFeed {
  const top = shown?.items[0];
  const last = page.items.at(-1);
  if (!shown || !top || !last || !page.nextCursor || olderThan(top, last)) return page;
  const tail = shown.items.filter((item) => olderThan(item, last));
  if (tail.length === 0) return page;
  return { items: [...page.items, ...tail], nextCursor: shown.nextCursor };
}

export function usePersonalChatFeed({
  workspaceId,
  liveToken,
  reactions,
  viewCache,
  onError,
}: {
  workspaceId: string;
  liveToken: Readonly<{ current: number }>;
  reactions: ReactionStore;
  viewCache: ChatViewCache | null;
  onError: (message: string, cause: unknown, retry: () => void) => void;
}) {
  const [feed, setFeed] = useState<PersonalFeed | null>(null);
  const [olderLoading, setOlderLoading] = useState(false);
  const [failed, setFailed] = useState<{ retry: () => void } | null>(null);
  const reported = useRef(false);
  const shown = useRef<PersonalFeed | null>(null);
  const headSeq = useRef(0);
  const pageSeq = useRef(0);
  const held = useRef(false);

  const show = useCallback((next: PersonalFeed | null) => {
    shown.current = next;
    setFeed(next);
  }, []);

  const letGoOfOlder = useCallback(() => {
    pageSeq.current += 1;
    setOlderLoading(false);
  }, []);

  const reset = useCallback(
    (next: PersonalFeed | null) => {
      headSeq.current += 1;
      letGoOfOlder();
      show(next);
      setFailed(null);
      reported.current = false;
    },
    [letGoOfOlder, show],
  );
  const resetForWorkspace = useCallback(() => reset(null), [reset]);
  const prepareOpen = useCallback(() => reset(viewCache?.home ?? null), [reset, viewCache]);
  const holdForSession = useCallback(
    (on: boolean) => {
      held.current = on;
      reset(shown.current);
    },
    [reset],
  );

  const read = useCallback(
    async (cursor?: string): Promise<ListPersonalChatFeedResult> => {
      const ticket = reactions.ticket();
      const page = await bridge().listPersonalChatFeed({
        workspaceId,
        ...(cursor ? { cursor } : {}),
        limit: 30,
      });
      reactions.ingest(
        page.items.map((item) => ({
          threadId: item.thread.id,
          messageIds: [item.message.id],
          reactions: item.reactions,
          ...(item.viewerAuthorId ? { viewerAuthorId: item.viewerAuthorId } : {}),
          ticket,
        })),
      );
      return page;
    },
    [reactions, workspaceId],
  );

  const refreshPersonalFeed = useCallback(
    async function refresh(): Promise<void> {
      if (held.current) return;
      const token = liveToken.current;
      const seq = ++headSeq.current;
      const current = () => token === liveToken.current && seq === headSeq.current;
      try {
        const page = await read();
        if (!current()) return;
        const head = { items: page.items, nextCursor: page.nextCursor };
        const next = mergeHead(shown.current, head);
        if (next.nextCursor !== shown.current?.nextCursor) letGoOfOlder();
        show(next);
        setFailed(null);
        reported.current = false;
        if (viewCache) viewCache.home = head;
        if (page.headCursor) {
          void bridge()
            .markPersonalChatFeedSeen({ workspaceId, headCursor: page.headCursor })
            .catch(() => {
              // Best-effort cursor: the next Feed open can retry.
            });
        }
      } catch (error) {
        if (!current()) return;
        if (!shown.current) show({ items: NO_ITEMS });
        const retry = () => {
          if (token !== liveToken.current || !reported.current) return;
          reported.current = false;
          void refresh();
        };
        setFailed({ retry });
        if (reported.current) return;
        reported.current = true;
        onError(ipcErrorMessage(error, "dohc could not load Posts."), error, retry);
      }
    },
    [letGoOfOlder, liveToken, onError, read, show, viewCache, workspaceId],
  );

  const loadOlderPersonalFeed = useCallback(
    async function loadOlder(): Promise<void> {
      const cursor = shown.current?.nextCursor;
      if (!cursor || held.current) return;
      const token = liveToken.current;
      const seq = ++pageSeq.current;
      const owned = () => seq === pageSeq.current;
      const current = () => owned() && token === liveToken.current;
      setOlderLoading(true);
      try {
        const page = await read(cursor);
        if (!current()) return;
        const items = shown.current!.items;
        const ids = new Set(items.map((item) => item.message.id));
        show({
          items: [...items, ...page.items.filter((item) => !ids.has(item.message.id))],
          nextCursor: page.nextCursor,
        });
      } catch (error) {
        if (!current()) return;
        onError(ipcErrorMessage(error, "dohc could not load Posts."), error, () => {
          if (current()) void loadOlder();
        });
      } finally {
        if (owned()) setOlderLoading(false);
      }
    },
    [liveToken, onError, read, show],
  );

  return {
    personalFeed: feed?.items ?? NO_ITEMS,
    personalFeedLoading: feed === null,
    personalFeedNextCursor: feed?.nextCursor,
    personalFeedOlderLoading: olderLoading,
    personalFeedFailed: failed,
    refreshPersonalFeed,
    loadOlderPersonalFeed,
    resetForWorkspace,
    prepareOpen,
    holdForSession,
  };
}
