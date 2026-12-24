import { createContext, useContext, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import type { WindowAccountAnswer } from "../ipc/bridgeContract";
import { bridge } from "./bridge";

/** How long lists wait at start to hear whose they are. The answer comes from this computer. */
const FIRST_ANSWER_MS = 3_000;
const ASK_AGAIN_MS = 500;
const ASK_AGAIN_LATER_MS = 10_000;

export interface ListAccount {
  /** "closing" from when the lists of one account go until those of the next may open. */
  phase: "waiting" | "open" | "closing";
  /** Whose lists the window shows: an account main names, or nobody. */
  account: string | null;
  /** The account's session ran out. Everything here is still its own. */
  expired: boolean;
  /** A sign-in or sign-out is under way. Until it settles, the account stays. */
  changing: boolean;
  relay: string | null;
  /** Rises each time lists open for an account. */
  generation: number;
}

/** What outlives a page: queues, drafts, notices. Each piece carries the account it belongs to. */
export interface AccountWork {
  /** The lists of `account` have closed. Its work is put away until it returns. */
  park?(account: string | null): void;
  /** `account` is about to open. What nobody owned is its own now. */
  claim?(account: string): void;
  /** Its lists may open now, and the work in it may show and go on. */
  opened?(): void;
  /** What is here for accounts that aren't open. `settling`: an answer about it may still come. */
  parked?(): readonly { key: string; settling: boolean }[];
  /** The account stayed, and something else about it changed. */
  changed?(now: ListAccount, before: ListAccount): void;
}

const START: ListAccount = {
  phase: "waiting",
  account: null,
  expired: false,
  changing: false,
  relay: null,
  generation: 0,
};

let state = START;
// Main's count of account changes as last shown. Null until main has answered.
let shownChanges: number | null = null;
let newest = 0;
let next: WindowAccountAnswer | null = null;
let stopStore: (() => void) | null = null;
const listeners = new Set<() => void>();
const work = new Set<AccountWork>();

export const listAccount = (): ListAccount => state;

/** Whether this account's lists are the ones open now, so its work may show, save and send. */
export const accountIsOpen = (account: string | null | undefined): boolean =>
  account === undefined || (state.phase !== "closing" && state.account === account);

/** What is put away for accounts that aren't open. Quitting would lose it. */
export const parkedWork = () => [...work].flatMap((holder) => holder.parked?.() ?? []);

export function holdAccountWork(holder: AccountWork): () => void {
  work.add(holder);
  return () => work.delete(holder);
}

function show(change: Partial<ListAccount>): void {
  state = { ...state, ...change };
  for (const listener of listeners) listener();
}

function changeHands(to: WindowAccountAnswer | null): void {
  if (state.phase === "closing") for (const holder of work) holder.park?.(state.account);
  const account = to?.account ?? null;
  if (account !== null) for (const holder of work) holder.claim?.(account);
  shownChanges = to?.changes ?? null;
  show({
    phase: "open",
    account,
    expired: to?.expired ?? false,
    relay: to?.relay ?? null,
    generation: state.generation + 1,
  });
  for (const holder of work) holder.opened?.();
}

/**
 * Lists of two accounts are never open together, and nothing changes hands while one is open: every list closes,
 * the work changes hands, and only then do lists open again. A change heard meanwhile waits for its turn.
 */
async function reopen(answer: WindowAccountAnswer): Promise<void> {
  // One commit, with the cleanup of its effects, so each editor has handed over what it held.
  flushSync(() => show({ phase: "closing" }));
  flushSync(() => {});
  // The table lets go of its new row one microtask after it closes.
  await Promise.resolve();
  await Promise.resolve();
  if (state.phase !== "closing") return;
  changeHands(answer);
  const waiting = next;
  next = null;
  if (waiting) apply(waiting);
}

function apply(answer: WindowAccountAnswer): void {
  if (state.phase === "closing") {
    next = answer;
    return;
  }
  // Nothing was open yet, so nothing has to close.
  if (state.phase === "waiting") return changeHands(answer);
  if (
    answer.account !== state.account ||
    (shownChanges !== null && answer.changes !== shownChanges)
  ) {
    void reopen(answer);
    return;
  }
  shownChanges = answer.changes;
  const { expired, relay } = answer;
  if (expired === state.expired && relay === state.relay) return;
  const before = state;
  show({ expired, relay });
  for (const holder of work) holder.changed?.(state, before);
}

/** Takes main's answer. One that arrives after a newer one, settled or not, is dropped. */
export function hearListAccount(answer: WindowAccountAnswer, settled: boolean): void {
  if (answer.answer <= newest) return;
  newest = answer.answer;
  if (state.changing === settled) {
    const before = state;
    show({ changing: !settled });
    for (const holder of work) holder.changed?.(state, before);
  }
  if (settled) apply(answer);
}

/** Listens to main and asks it once whose lists to open. Everything in the window shares one. */
export function startListAccount(): void {
  if (stopStore) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const asNobody = () => {
    if (state.phase === "waiting") changeHands(null);
  };
  const ask = async () => {
    try {
      const status = await bridge().cloudStatus({});
      if (stopped) return;
      if (status?.account) hearListAccount(status.account, status.settled);
      else asNobody();
    } catch {
      // A broadcast answered meanwhile.
      if (stopped || newest > 0) return;
      timer = setTimeout(
        () => void ask(),
        state.phase === "waiting" ? ASK_AGAIN_MS : ASK_AGAIN_LATER_MS,
      );
    }
  };
  const stopListening = bridge().onCloudSessionChanged?.((event) => {
    if (event.account) hearListAccount(event.account, event.settled);
  });
  // A sign-in this computer cannot read counts as none. If it is read later, that is the account signing in.
  const limit = setTimeout(asNobody, FIRST_ANSWER_MS);
  stopStore = () => {
    stopped = true;
    clearTimeout(limit);
    clearTimeout(timer);
    stopListening?.();
    stopStore = null;
  };
  void ask();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** What a page shows of its list: one on this computer, one on a server, that one's signed-out copy, or nothing yet. */
export type ListShown = "here" | "server" | "signed-out" | null;

/**
 * Whether a read of a list has to wait for its account to settle. `came`: undefined before the read, null when it
 * failed, or what it answered. A list on a server that is on screen stays as it is while its session is out. A
 * list on this computer never waits.
 */
function waits(shown: ListShown, came: object | null | undefined, shared: boolean): boolean {
  if (shown === "here") return false;
  const { copy, place } = (came ?? {}) as {
    copy?: { signedOut?: boolean };
    place?: { kind: string };
  };
  if (shown === null) {
    if (came === undefined) return false;
    if (came && !shared && !copy && place?.kind !== "server") return false;
  }
  if (state.changing) return true;
  // Main says a session ran out as it answers with the signed-out copy, so the page hears it soon.
  if (copy?.signedOut && state.account !== null && !state.expired) return true;
  return state.expired && shown === "server";
}

/**
 * Reads a list, or something of it, until an answer counts: not while an account signs in or out, and not in
 * place of what is on screen while its session is out. `shared`: the list is someone else's, on a server.
 */
export async function readSettled<T extends object>(
  read: () => Promise<T>,
  shown: () => ListShown,
  { signal, shared = false }: { signal?: AbortSignal; shared?: boolean } = {},
): Promise<T> {
  const change = async () => {
    await new Promise<void>((resolve) => {
      const go = () => {
        stop();
        signal?.removeEventListener("abort", go);
        resolve();
      };
      const stop = subscribe(go);
      signal?.addEventListener("abort", go);
    });
    signal?.throwIfAborted();
  };
  for (;;) {
    while (waits(shown(), undefined, shared)) await change();
    const asked = state;
    try {
      const answer = await read();
      if (!waits(shown(), answer, shared)) return answer;
    } catch (error) {
      if (signal?.aborted || !waits(shown(), null, shared)) throw error;
    }
    // What came is of no use, and asking again would bring the same until something changes.
    if (state === asked) await change();
  }
}

/** The account a gate opened its lists for. It never changes while they are mounted. */
export const ListAccountContext = createContext<string | null | undefined>(undefined);

/** The window's account as it is now, for the gate and for what is mounted below it. */
export function useListAccount(): ListAccount {
  const now = useSyncExternalStore(subscribe, listAccount);
  const opened = useContext(ListAccountContext);
  return opened === undefined || opened === now.account ? now : { ...now, account: opened };
}

export function resetListAccountForTests(): void {
  stopStore?.();
  state = START;
  shownChanges = null;
  newest = 0;
  next = null;
}
