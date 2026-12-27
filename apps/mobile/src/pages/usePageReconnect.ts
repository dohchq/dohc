import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { FeedState } from "../server/workspaceData";
import type { PageLive, PageLiveState } from "./pageLive";

// A page in front reconnects by itself after its live connection drops. It stops after a few connections in a row
// without a moment when the page had been live a while and every edit was confirmed: each may send the same edit again,
// and the provider refuses the page for good after too many sends. A server that closes a connection over its limit
// also reads as a drop here.

const FIRST_WAIT_MS = 1_000;
const LONGEST_WAIT_MS = 30_000;
/** A page live this long with every edit confirmed starts over, even if a newer edit is on its way when it drops. */
export const STEADY_MS = 10_000;
/** This many drops in a row without that leave the page to Try again. */
export const SHORT_CONNECTIONS = 3;
const DROPS: ReadonlySet<string | null> = new Set(["connection", "offline", "server-busy"]);

export function createPageReconnect(
  live: Pick<PageLive, "state" | "subscribe" | "retry" | "giveUp">,
) {
  const listeners = new Set<() => void>();
  let inFront = false;
  let tries = 0;
  let short = 0;
  let opened = false;
  /** The page was live with every edit confirmed at its last change. */
  let clean = false;
  let liveAt: number | null = null;
  /** What the page had lost when it last asked by itself, until that try goes live or ends. */
  let trying: PageLiveState | null = null;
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
    trying = live.state();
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
  // Someone is here again. A page that stopped asking gets one more connection, so the sends left last as long as they can.
  const again = () => {
    cancel();
    tries = 0;
    short = Math.min(short, SHORT_CONNECTIONS - 1);
  };
  const notify = () => listeners.forEach((listener) => listener());
  const changed = () => {
    const { phase, facts, unsent } = live.state();
    const isLive = phase === "open" && facts?.status === "live";
    const worked = clean && Date.now() - liveAt! >= STEADY_MS;
    if (worked) tries = short = 0;
    clean = isLive && !unsent;
    if (isLive) liveAt ??= Date.now();
    if (phase === "open") opened = true;
    else if (opened) {
      if (!worked) short += 1;
      opened = false;
      liveAt = null;
    }
    if (isLive || (phase !== "opening" && phase !== "open")) trying = null;
    plan();
    notify();
  };

  return {
    /** The page's state to show: its own tries look like the loss they follow, so nothing flickers. */
    state: () => trying ?? live.state(),
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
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
      else if (trying) live.giveUp(trying.reason ?? "connection");
      plan();
    },
    /** The server answers again: asks at once, unless the page already stopped asking. */
    answering() {
      tries = 0;
      if (mayAsk()) ask();
    },
    tryAgain() {
      again();
      // A try already on its way becomes the person's.
      trying = null;
      live.retry();
      notify();
    },
  };
}

const noSession = () => () => undefined;

/** Reconnects a page that lost its connection while `visible`. Returns the state to show, and Try again. */
export function usePageReconnect(
  live: PageLive | null,
  visible: boolean,
  reach: FeedState["reach"],
): { readonly state: PageLiveState | null; tryAgain(): void } {
  const reconnect = useMemo(() => live && createPageReconnect(live), [live]);
  useEffect(() => reconnect?.start(), [reconnect]);
  useEffect(() => reconnect?.front(visible), [reconnect, visible]);
  const lastReach = useRef(reach);
  useEffect(() => {
    const last = lastReach.current;
    lastReach.current = reach;
    if (last !== "answering" && reach === "answering") reconnect?.answering();
  }, [reconnect, reach]);
  const state = useSyncExternalStore(
    reconnect?.subscribe ?? noSession,
    reconnect?.state ?? (() => null),
  );
  return { state, tryAgain: useCallback(() => reconnect?.tryAgain(), [reconnect]) };
}
