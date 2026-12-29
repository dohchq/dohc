import type { DraftStore } from "../conversation/drafts";
import type { AccountState, SignIn } from "../server/account";
import { isFields } from "../server/api";
import type { Outbox, OutboxState } from "../server/outbox";
import { ownerOf, recoverReply, replyOf, type RecoveredReply } from "./alertReply";

const AGAIN_MS = 5_000;

/** The outbox can't be read, and isn't being read now. */
const shut = (status: OutboxState["status"]) => status !== "ready" && status !== "loading";

export interface TappedRepliesState {
  /** The tapped replies, by ID, of which the phone can't read whose they are, or what it keeps of them. */
  readonly unread: readonly string[];
  /** A tapped reply whose words the phone hasn't saved. Closing one shows the next. */
  readonly unsaved: { readonly id: string; readonly text: string } | null;
}

type Request = Parameters<typeof replyOf>[0];

interface Tapped {
  readonly data: unknown;
  readonly reply: { readonly id: string; readonly text: string };
  /** The sign-in whose answer store is recovering the reply. */
  signIn: SignIn | null;
  recovered: RecoveredReply | null;
  /** A copy has no destination. A dismissed or discarded copy also has no toast. */
  words: string | { readonly copy: string | null } | null | undefined;
  problem: "unread" | "unsaved" | null;
  /** The person closed what said so. It is still tried. */
  dismissed: boolean;
  running: boolean;
  /** No screen needs its words, so it goes once they are on disk. */
  released: boolean;
}

/**
 * The unsent replies whose alerts were tapped. iOS takes an alert down on the tap, and with it the only copy of the
 * words, so each is held from then until its answer or read-only copy is on disk. It lives above every screen: a tap can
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
  /** The ones it is done with, by ID, since a tap can be told of twice. */
  const done = new Set<string>();
  const listeners = new Set<() => void>();
  let signIn: SignIn | null = null;
  let signedOut = false;
  /** The outbox couldn't be read when it last tried. Asked to try again, it isn't said until that has failed too. */
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let state: TappedRepliesState = { unread: [], unsaved: null };

  const waiting = () => [...held.values()].filter((each) => each.words === undefined);

  function changed() {
    const left = signIn ? waiting().filter((each) => !each.dismissed) : [];
    const unsaved =
      left.find((each) => each.signIn === signIn && each.problem === "unsaved")?.reply ?? null;
    state = {
      unread: left
        .filter((each) => closed || each.problem === "unread")
        .map((each) => each.reply.id),
      unsaved: unsaved?.id === state.unsaved?.id ? state.unsaved : unsaved,
    };
    for (const listener of listeners) listener();
  }

  function drop(each: Tapped) {
    if (!each.released || each.words === undefined) return;
    held.delete(each.reply.id);
    done.add(each.reply.id);
  }

  async function recover(each: Tapped, at: SignIn) {
    if (each.running || each.words !== undefined) return;
    each.running = true;
    // A read or a write that never ends keeps the words from the disk as surely as one that fails. The words show only
    // once they are known to be this account's, so what comes after that has its own time.
    let slow: ReturnType<typeof setTimeout> | undefined;
    const within = (problem: "unread" | "unsaved") => {
      clearTimeout(slow);
      slow = setTimeout(() => {
        each.problem = problem;
        changed();
      }, againMs);
    };
    within(each.recovered ? "unsaved" : "unread");
    try {
      // Added to the draft once, however often it is saved again.
      each.recovered ??= await recoverReply({
        ...each,
        signIn: at,
        outbox,
        drafts,
        generation: () => generation(at),
      });
      within("unsaved");
      const saved = each.recovered === null || (await each.recovered.save());
      if (signIn !== at || !at.isCurrent()) return;
      each.problem = saved ? null : "unsaved";
      if (saved)
        each.words =
          each.recovered?.placement() === "copy"
            ? { copy: each.dismissed ? null : each.recovered.text }
            : (each.recovered?.text ?? null);
      drop(each);
    } catch {
      each.problem = "unread";
    } finally {
      clearTimeout(slow);
      each.running = false;
      changed();
      again();
    }
  }

  /** Tries again by itself, for as long as something waits. */
  function again() {
    clearTimeout(timer);
    if (!signIn || waiting().length === 0) return;
    timer = setTimeout(() => {
      const { status } = outbox.state();
      closed = shut(status);
      if (status === "failed" || status === "locked") outbox.wake();
      look();
    }, againMs);
  }

  function look() {
    const at = signIn;
    if (at && outbox.state().status === "ready") {
      for (const each of held.values()) {
        if (each.signIn !== at && !each.running)
          Object.assign(each, { signIn: at, recovered: null, words: undefined, problem: null });
        void recover(each, at);
      }
    }
    changed();
    again();
  }

  return {
    state: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /** Holds a reply once. Only a tap that can still open its chat may replace the screen's current tap. */
    hold(request: Request, at: SignIn | null = signIn): boolean {
      if (signedOut) return false;
      if (isFields(request.trigger) && request.trigger.type === "push") return true;
      const reply = replyOf(request);
      const { data } = request.content;
      // A local alert can name its owner even when the outbox already has the words.
      if (at && isFields(data) && data.owner !== undefined && data.owner !== ownerOf(at)) {
        if (reply) {
          done.add(reply.id);
          if (held.delete(reply.id)) changed();
        }
        return false;
      }
      if (!reply) return true;
      // The launch listener can hold it before the screen sees it. A released one is a repeat.
      const previous = held.get(reply.id);
      if (previous) return !previous.released;
      if (done.has(reply.id)) return false;
      // Only the last tap opens a chat, also when no screen has seen the others.
      for (const each of held.values()) {
        each.released = true;
        drop(each);
      }
      held.set(reply.id, {
        data,
        reply,
        signIn: null,
        recovered: null,
        words: undefined,
        problem: null,
        dismissed: false,
        running: false,
        released: false,
      });
      look();
      return true;
    },
    /**
     * A string continues in the question's field. A copy stays in draft recovery. Null means
     * there are no words to restore, and undefined means that hasn't settled yet.
     */
    words(id: string, of: SignIn): Tapped["words"] {
      if (done.has(id)) return null;
      const each = held.get(id);
      return each?.signIn === of ? each.words : undefined;
    },
    /** Whether a held reply's words aren't in a draft yet, so nothing else says whether Sign out would lose them. */
    unplaced: () => waiting().some((each) => !each.recovered?.placement()),
    /** Whether something keeps the reply's words from the disk, whether or not the person closed what said so. */
    stuck(id: string): boolean {
      const each = held.get(id);
      return each !== undefined && each.words === undefined && (closed || each.problem !== null);
    },
    /** The screen that showed the reply's words, or was to, has another to show, or has opened its chat. */
    release(id: string) {
      const each = held.get(id);
      if (!each) return;
      each.released = true;
      drop(each);
    },
    /** Tries these again. The others are tried too, but what the person closed of them stays closed. */
    retry(ids: readonly string[]) {
      closed = false;
      for (const each of waiting())
        if (ids.includes(each.reply.id) && !each.running) each.problem = null;
      outbox.wake();
      look();
    },
    /** Closes what `state` says of these, until the person asks to try them again. */
    dismiss(ids: readonly string[], dismissed = true) {
      for (const each of waiting()) if (ids.includes(each.reply.id)) each.dismissed = dismissed;
      changed();
    },
    follow(account: { state(): AccountState; subscribe(listener: () => void): () => void }) {
      const take = () => {
        const next = account.state();
        signIn = next.status === "signed-in" ? next.signIn : null;
        signedOut = next.status === "signed-out";
        if (signedOut) {
          held.clear();
          done.clear();
        }
        look();
      };
      let { status } = outbox.state();
      closed = shut(status);
      take();
      const stops = [
        account.subscribe(take),
        outbox.subscribe(() => {
          if (status === outbox.state().status) return;
          status = outbox.state().status;
          if (status !== "loading") closed = shut(status);
          look();
        }),
      ];
      return () => {
        for (const stop of stops) stop();
        signIn = null;
        clearTimeout(timer);
      };
    },
  };
}

export type TappedReplies = ReturnType<typeof createTappedReplies>;
