import { useCallback, useEffect, useMemo, useRef } from "react";
import type { FeedState } from "../server/workspaceData";
import type { PageLive } from "./pageLive";

// A page in front reconnects by itself after its live connection drops. It stops after a few short connections in a
// row: each may send an unsent edit again, and the provider refuses the page for good after too many sends. A server
// that closes a connection over its limit also reads as a drop here.

const FIRST_WAIT_MS = 1_000;
const LONGEST_WAIT_MS = 30_000;
/** A connection this long worked: the next drop starts over. */
export const STEADY_MS = 10_000;
/** This many shorter ones in a row leave the page to Try again. */
export const SHORT_CONNECTIONS = 4;
const DROPS: ReadonlySet<string | null> = new Set(["connection", "offline", "server-busy"]);

export function createPageReconnect(live: Pick<PageLive, "state" | "subscribe" | "retry">) {
  let inFront = false;
  let tries = 0;
  let short = 0;
  let openedAt: number | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const cancel = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const mayAsk = () => {
    const { phase, reason } = live.state();
    return inFront && short < SHORT_CONNECTIONS && phase === "lost" && DROPS.has(reason);
  };
  const ask = () => {
    cancel();
    tries += 1;
    live.retry();
  };
  const plan = () => {
    if (!mayAsk()) return cancel();
    // Phones that lost the same server don't all come back at once.
    timer ??= setTimeout(
      ask,
      Math.min(LONGEST_WAIT_MS, FIRST_WAIT_MS * 2 ** tries) * (0.75 + Math.random() / 2),
    );
  };
  // Someone is here again. A page that short connections stopped gets one more, so the sends left last as long as they can.
  const again = () => {
    cancel();
    tries = 0;
    short = Math.min(short, SHORT_CONNECTIONS - 1);
  };
  const changed = () => {
    if (live.state().phase === "open") openedAt ??= Date.now();
    else if (openedAt !== null) {
      if (Date.now() - openedAt >= STEADY_MS) tries = short = 0;
      else short += 1;
      openedAt = null;
    }
    plan();
  };

  return {
    /** Follows the page until the returned end. */
    start() {
      const unsubscribe = live.subscribe(changed);
      changed();
      return () => {
        unsubscribe();
        cancel();
      };
    },
    /** The page came to the front, or left it. */
    front(next: boolean) {
      inFront = next;
      if (next) again();
      plan();
    },
    /** The server answers again: asks at once, unless short connections already stopped it. */
    answering() {
      tries = 0;
      if (mayAsk()) ask();
    },
    tryAgain() {
      again();
      live.retry();
    },
  };
}

/** Reconnects a page that lost its connection while `visible`. Returns Try again. */
export function usePageReconnect(
  live: PageLive | null,
  visible: boolean,
  reach: FeedState["reach"],
): () => void {
  const reconnect = useMemo(() => live && createPageReconnect(live), [live]);
  useEffect(() => reconnect?.start(), [reconnect]);
  useEffect(() => reconnect?.front(visible), [reconnect, visible]);
  const lastReach = useRef(reach);
  useEffect(() => {
    const last = lastReach.current;
    lastReach.current = reach;
    if (last !== "answering" && reach === "answering") reconnect?.answering();
  }, [reconnect, reach]);
  return useCallback(() => reconnect?.tryAgain(), [reconnect]);
}
