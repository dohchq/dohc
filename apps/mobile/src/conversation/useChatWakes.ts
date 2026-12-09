import type { PhoneChatWake } from "@dohc/workspace-contracts/chat-wakes";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useAccount } from "../account/AccountProvider";
import type { WakeTarget } from "../server/chatWakes";
import {
  screenWant,
  wakeKey,
  type ChatWakes,
  type WakeRetry,
  type WakeView,
} from "./chatWakeState";
import { useShowing } from "./useVisible";
import { confirmTryElsewhere } from "./wakeRetryAlert";

const noSubscribe = () => () => undefined;
const NO_RETRIES: ReadonlyMap<string, WakeRetry> = new Map();

/** What a screen wants now: the same conversation and threads want nothing new. */
const wantKey = (workspaceId: string, target: WakeTarget, threads: ReadonlySet<string>) =>
  JSON.stringify([workspaceId, wakeKey(target), [...threads].sort()]);

/**
 * A conversation's wakes in the open workspace, wanted only while `visible` and its content read shows it. `content`
 * is that read's value. A new one reads the wakes again only when it shows other threads, or the wakes' last read
 * failed: the wake feed already reads them again when a thread they cover changes. A want of the same wakes keeps a
 * Try again on its way. Returns the last wakes read, or null before any, Try again of the read, and its lines' Try
 * again. `writable` says, when called, whether writes are unblocked for the screen's activation; a line's Try again
 * acts only while it does and the screen still shows the conversation it was pressed in.
 */
export function useChatWakes(
  target: WakeTarget | null,
  threads: ReadonlySet<string> | null,
  visible: boolean,
  content: unknown,
  writable: (() => boolean) | null = null,
): {
  readonly view: WakeView | null;
  retry(): void;
  readonly retries: ReadonlyMap<string, WakeRetry>;
  retryWake(wake: PhoneChatWake): void;
} {
  const { wakes, data } = useAccount();
  const workspaceId = data?.workspaceId ?? null;
  const joined = data?.joined === true;
  const [held] = useState(screenWant);
  const kept = useRef<{ readonly wakes: ChatWakes; readonly key: string } | null>(null);
  useEffect(() => {
    if (
      !wakes ||
      workspaceId === null ||
      joined ||
      target === null ||
      threads === null ||
      !visible
    ) {
      held.release();
      kept.current = null;
      return;
    }
    const key = wantKey(workspaceId, target, threads);
    if (
      kept.current?.wakes === wakes &&
      kept.current.key === key &&
      wakes.view(workspaceId, target)?.failed !== true
    )
      return;
    held.want(wakes, workspaceId, target, threads);
    kept.current = { wakes, key };
  }, [held, wakes, workspaceId, joined, target, threads, visible, content]);
  useEffect(
    () => () => {
      held.release();
      kept.current = null;
    },
    [held],
  );
  const view = useSyncExternalStore(wakes?.subscribe ?? noSubscribe, () =>
    wakes && workspaceId !== null && target !== null ? wakes.view(workspaceId, target) : null,
  );
  const retries = useSyncExternalStore(wakes?.subscribe ?? noSubscribe, () =>
    wakes && workspaceId !== null && target !== null
      ? wakes.retries(workspaceId, target)
      : NO_RETRIES,
  );
  const retry = useCallback(() => {
    if (wakes && workspaceId !== null) wakes.refresh(workspaceId);
  }, [wakes, workspaceId]);
  const showing = useShowing(visible);
  const retryWake = useCallback(
    (wake: PhoneChatWake) => {
      if (!wakes || workspaceId === null || target === null || !writable) return;
      const shown = showing();
      void wakes.retry(workspaceId, target, wake, {
        allowed: () => shown() && writable(),
        confirm: confirmTryElsewhere,
      });
    },
    [wakes, workspaceId, target, writable, showing],
  );
  return { view, retry, retries, retryWake };
}
