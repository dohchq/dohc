import type { DraftStore } from "../conversation/drafts";
import type { AccountState, SignIn } from "../server/account";
import type { Outbox } from "../server/outbox";
import { ownerOf, recoverReply, replyOf, type RecoveredReply } from "./alertReply";

const AGAIN_MS = 5_000;

export interface TappedRepliesState {
  /** The phone can't read what says whose a tapped reply is, or what it keeps. */
  readonly unread: boolean;
  /** The words of a tapped reply the phone can't save. */
  readonly unsaved: string | null;
}

type Request = Parameters<typeof replyOf>[0];

interface Tapped {
  readonly data: unknown;
  readonly reply: { readonly id: string; readonly text: string };
  /** The account whose sign-in it was recovered for, or is being. */
  owner: string | null;
  recovered: RecoveredReply | null;
  /** Its words once they are on disk, or null when they aren't this account's or the outbox keeps them. */
  words: string | null | undefined;
  problem: "unread" | "unsaved" | null;
  running: boolean;
}

/**
 * The unsent replies whose alerts were tapped. iOS takes an alert down on the tap, and with it the only copy of the
 * words, so each is held from then until they are in its chat's draft on disk. It lives above every screen: a tap can
 * come while the phone can't read its sign-in yet, and the next one must not replace it. Sign out forgets them all.
 */
export function createTappedReplies(options: {
  readonly outbox: Outbox;
  readonly drafts: DraftStore;
  /** The registration saved on this phone for the account. */
  readonly generation: (signIn: SignIn) => Promise<number | null>;
  readonly againMs?: number;
}) {
  const { outbox, drafts, generation, againMs = AGAIN_MS } = options;
  const held = new Map<string, Tapped>();
  const listeners = new Set<() => void>();
  let signIn: SignIn | null = null;
  let signedOut = false;
  let dismissed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let state: TappedRepliesState = { unread: false, unsaved: null };

  const waiting = () => [...held.values()].filter((each) => each.words === undefined);

  function changed() {
    const left = signIn && !dismissed ? waiting() : [];
    const { status } = outbox.state();
    const closed = status !== "ready" && status !== "loading";
    state = {
      unread: left.length > 0 && (closed || left.some((each) => each.problem === "unread")),
      unsaved: left.find((each) => each.problem === "unsaved")?.reply.text ?? null,
    };
    for (const listener of listeners) listener();
  }

  async function recover(each: Tapped, at: SignIn) {
    if (each.running || each.words !== undefined) return;
    each.running = true;
    try {
      // Added to the draft once, however often it is saved again.
      each.recovered ??= await recoverReply({
        ...each,
        signIn: at,
        outbox,
        drafts,
        generation: () => generation(at),
      });
      const saved = each.recovered === null || (await each.recovered.save());
      if (signIn !== at || !at.isCurrent()) return;
      each.problem = saved ? null : "unsaved";
      if (saved) each.words = each.recovered?.text ?? null;
    } catch {
      each.problem = "unread";
    } finally {
      each.running = false;
      changed();
      if (each.words === undefined) again();
    }
  }

  /** Tries again by itself, for as long as something waits. */
  function again() {
    clearTimeout(timer);
    timer = setTimeout(look, againMs);
  }

  function look() {
    const at = signIn;
    if (!at || outbox.state().status !== "ready") return changed();
    for (const each of held.values()) {
      const owner = ownerOf(at);
      if (each.owner !== owner && !each.running)
        Object.assign(each, { owner, recovered: null, words: undefined, problem: null });
      void recover(each, at);
    }
    changed();
  }

  return {
    state: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /** Takes the reply a tapped alert gives back, if it does, once however often it is told of the tap. */
    hold(request: Request) {
      const reply = replyOf(request);
      if (!reply || signedOut || held.has(reply.id)) return;
      held.set(reply.id, {
        data: request.content.data,
        reply,
        owner: null,
        recovered: null,
        words: undefined,
        problem: null,
        running: false,
      });
      dismissed = false;
      look();
    },
    /**
     * A held reply's words once they are on disk, null when they aren't this account's or its chat shows the reply
     * itself, and undefined while that isn't settled.
     */
    words(id: string, of: SignIn): string | null | undefined {
      const each = held.get(id);
      return each && each.owner === ownerOf(of) ? each.words : undefined;
    },
    retry() {
      dismissed = false;
      outbox.wake();
      look();
    },
    dismiss() {
      dismissed = true;
      changed();
    },
    follow(account: { state(): AccountState; subscribe(listener: () => void): () => void }) {
      const take = () => {
        const next = account.state();
        signIn = next.status === "signed-in" ? next.signIn : null;
        signedOut = next.status === "signed-out";
        if (signedOut) held.clear();
        look();
      };
      take();
      let { status } = outbox.state();
      const stops = [
        account.subscribe(take),
        outbox.subscribe(() => {
          if (status === outbox.state().status) return;
          status = outbox.state().status;
          look();
        }),
      ];
      return () => {
        for (const stop of stops) stop();
        clearTimeout(timer);
        signIn = null;
      };
    },
  };
}

export type TappedReplies = ReturnType<typeof createTappedReplies>;
