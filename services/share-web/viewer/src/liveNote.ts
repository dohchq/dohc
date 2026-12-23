import { useCallback, useEffect, useRef, useState } from "react";
import type * as Y from "yjs";
import type { NamedLiveBrowserState } from "@dohc/ydoc-projection/named-live-browser-transport";
import type { NamedDocumentSession } from "./NamedDocumentEditor";

/** How long a page waits for its owner's dohc before it says so. The desktop waits as long. */
export const LIVE_HOST_WAIT_REPORT_MS = 15_000;
/** How long a leave that lets an ordinary save finish waits before it asks. */
export const LEAVE_SAVING_MS = 3_000;
const RETRY_MS = 1_000,
  RETRY_MAX_MS = 30_000;

/** A door's answer to "may this page edit its note?". */
export type Admission =
  | { kind: "open"; session: NamedDocumentSession }
  // Ask again after the backoff.
  | { kind: "preparing" }
  // Ask again once `ready` says so; a `ready` that fails or says no is asked again after the backoff.
  | { kind: "waiting"; ready(signal: AbortSignal): Promise<boolean> }
  // `code` is null when dohc can't name why.
  | { kind: "refused"; code: string | null };

/** How one share-page door asks for its note. */
export interface LiveNoteDoor {
  /** One ask. A throw reads as refused with no code. `later` hears refusals after the note opened. */
  admit(signal: AbortSignal, later: (code: string) => void): Promise<Admission>;
  /** Gets the note of a closing session that holds unsent edits, `discarded` when the person dropped them. */
  keep?(doc: Y.Doc, discarded: boolean): void;
}

export interface LiveNote {
  /** `idle`: no note, or access ended before it opened. */
  phase: "idle" | "opening" | "waiting" | "refused" | "open";
  /** The refusal's code, or null when dohc can't name one. */
  code: string | null;
  /** Counts refusals, so a page shows one again after the person dismissed an earlier one. */
  refusals: number;
  /** Waiting has lasted LIVE_HOST_WAIT_REPORT_MS. */
  waitedLong: boolean;
  /** The open session, or the last one, closed and held once access ended. */
  session: NamedDocumentSession | null;
  state: NamedLiveBrowserState | null;
  /** This session has had the note: live, or holding its host's early state. */
  shown: boolean;
  /** The question a `leave` raised, for `<DiscardDraft>`. */
  leaving: { cancel(): void; confirm(): void } | null;
  /** Closes the session, keeping its unsent edits, and asks the door again. */
  open(): void;
  /** Keeps the unsent edits as discarded, then opens the note again. */
  discard(): void;
  /**
   * Runs `action` now, or asks first while unsent edits (or `dirty()`) would go with it. With `saving`, a live
   * session gets LEAVE_SAVING_MS to send them, and `action` runs once it has.
   */
  leave(action: () => void, saving?: boolean): void;
}

type Held = {
  session: NamedDocumentSession;
  door: LiveNoteDoor;
  closed: boolean;
  discarded: boolean;
};

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * One share page's live note: asks `door` for it, waits and retries, follows the session, and
 * guards leaving while edits the host hasn't taken would go. It opens on mount and when `key`
 * changes, never on a new `door` object alone, so `key` names the note and who reads it.
 * `key: null` closes and drops the note. `door: null` stops asking and closes the session but
 * keeps it to review, and asks again only on `open()` once a door returns.
 */
export function useLiveNote(
  door: LiveNoteDoor | null,
  key: string | null,
  options: { dirty?(): boolean } = {},
): LiveNote {
  const [phase, setPhase] = useState<LiveNote["phase"]>("idle"),
    [code, setCode] = useState<string | null>(null),
    [refusals, setRefusals] = useState(0),
    [waitedLong, setWaitedLong] = useState(false);
  const [session, setSession] = useState<NamedDocumentSession | null>(null),
    [state, setState] = useState<NamedLiveBrowserState | null>(null),
    [shown, setShown] = useState(false),
    [leaving, setLeaving] = useState<(() => void) | null>(null);
  const doorRef = useRef(door),
    dirtyRef = useRef(options.dirty);
  doorRef.current = door;
  dirtyRef.current = options.dirty;
  const held = useRef<Held | null>(null),
    ask = useRef<AbortController | null>(null),
    stopWaiting = useRef<(() => void) | null>(null);

  // Stops asking and closes the session once, handing unsent edits to the door that opened it.
  const close = useCallback(() => {
    stopWaiting.current?.();
    ask.current?.abort();
    ask.current = null;
    const closing = held.current;
    if (!closing || closing.closed) return;
    closing.closed = true;
    if (closing.session.state().unsent && !closing.discarded)
      closing.door.keep?.(closing.session.doc, false);
    closing.session.close();
  }, []);
  const refuse = useCallback((value: string | null) => {
    setPhase("refused");
    setCode(value);
    setRefusals((count) => count + 1);
  }, []);
  const reset = useCallback((next: LiveNote["phase"]) => {
    held.current = null;
    setSession(null);
    setState(null);
    setShown(false);
    setPhase(next);
    setCode(null);
    setWaitedLong(false);
  }, []);
  const open = useCallback(() => {
    const asking = doorRef.current;
    if (!asking) return;
    close();
    reset("opening");
    const controller = new AbortController(),
      { signal } = controller;
    ask.current = controller;
    const later = (value: string) => {
      if (!signal.aborted) refuse(value);
    };
    void (async () => {
      let delay = RETRY_MS;
      const backoff = async () => {
        await wait(delay, signal);
        delay = Math.min(delay * 2, RETRY_MAX_MS);
      };
      for (;;) {
        const admitted: Admission = await asking
          .admit(signal, later)
          .catch(() => ({ kind: "refused", code: null }));
        if (signal.aborted) {
          if (admitted.kind === "open") admitted.session.close();
          return;
        }
        if (admitted.kind === "refused") return refuse(admitted.code);
        if (admitted.kind === "open") {
          const opened: Held = {
            session: admitted.session,
            door: asking,
            closed: false,
            discarded: false,
          };
          const receive = (value: NamedLiveBrowserState) => {
            if (held.current !== opened) return;
            setState(value);
            if (value.status === "live") setPhase("open");
            if (value.status === "live" || value.typingAhead) setShown(true);
          };
          held.current = opened;
          setSession(opened.session);
          setPhase("open");
          receive(opened.session.state());
          opened.session.subscribe(receive);
          void opened.session.reconnect();
          return;
        }
        if (admitted.kind === "preparing") await backoff();
        else {
          setPhase("waiting");
          while (!signal.aborted && !(await admitted.ready(signal).catch(() => false)))
            await backoff();
        }
        if (signal.aborted) return;
      }
    })();
  }, [close, refuse, reset]);

  useEffect(() => {
    if (key === null) reset("idle");
    else open();
    return close;
  }, [key, open, close, reset]);
  const hasDoor = door !== null;
  useEffect(() => {
    if (hasDoor) return;
    close();
    setPhase((value) => (value === "opening" || value === "waiting" ? "idle" : value));
  }, [hasDoor, close]);
  useEffect(() => {
    if (phase !== "waiting") return;
    const timer = setTimeout(() => setWaitedLong(true), LIVE_HOST_WAIT_REPORT_MS);
    return () => clearTimeout(timer);
  }, [phase]);

  const holding = useCallback(
    () => !!held.current?.session.state().unsent || !!dirtyRef.current?.(),
    [],
  );
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (!holding()) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [holding]);
  const leave = useCallback(
    (action: () => void, saving = false) => {
      stopWaiting.current?.();
      if (!holding()) return action();
      const question = () => setLeaving(() => action),
        session = held.current?.session;
      if (!saving || dirtyRef.current?.() || session?.state().status !== "live") return question();
      const stop = () => {
        clearTimeout(timer);
        unsubscribe();
        stopWaiting.current = null;
      };
      const timer = setTimeout(() => {
        stop();
        question();
      }, LEAVE_SAVING_MS);
      const unsubscribe = session.subscribe((value) => {
        if (value.unsent && value.status === "live") return;
        stop();
        if (value.unsent) question();
        else action();
      });
      stopWaiting.current = stop;
    },
    [holding],
  );
  const discard = useCallback(() => {
    const dropped = held.current;
    if (!dropped) return;
    dropped.discarded = true;
    dropped.door.keep?.(dropped.session.doc, true);
    open();
  }, [open]);
  return {
    phase,
    code,
    refusals,
    waitedLong,
    session,
    state,
    shown,
    leaving: leaving && {
      cancel: () => setLeaving(null),
      confirm: () => {
        setLeaving(null);
        if (held.current) held.current.discarded = true;
        leaving();
      },
    },
    open,
    discard,
    leave,
  };
}
