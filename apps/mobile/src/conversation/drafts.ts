import type { SignIn } from "../server/account";
import type { KeptStore } from "../server/keptStore";
import type { SubmitOutcome } from "./conversationWrites";

// The composers' unsent text, each for one lane of one chat in one account's workspace. It's kept in kept.db as it's
// typed, so it outlives the screen and the app. A row goes when its text is kept by the outbox or deleted, or at Sign
// out. A row holds the drafts no composer shows and what each composer holds, so text typed before the phone has read
// its rows never replaces what they held.

/** The account, the workspace, the chat and its lane, as JSON. */
type Place = string;
export const draftPlace = (
  signIn: Pick<SignIn, "origin" | "userId">,
  workspaceId: string,
  chatId: string,
  lane: string,
): Place => JSON.stringify([signIn.origin, signIn.userId, workspaceId, chatId, lane]);
const accountOf = (place: Place) => JSON.stringify((JSON.parse(place) as string[]).slice(0, 2));

const SAVE_MS = 500;
const AGAIN_MS = 5_000;

/** A composer: its place, and the store's epoch when its screen opened. */
interface Holder {
  readonly place: Place;
  readonly epoch: number;
}

/** `kept`: null holds the drafts in memory only, as the sample account does. */
export function createDraftStore(
  kept: {
    readonly store: KeptStore;
    /** Whether a Sign out holds kept.db, so nothing is added after its delete. */
    readonly held: () => boolean;
  } | null = null,
) {
  /** The drafts no composer holds. */
  const drafts = new Map<Place, string>();
  /** What each composer holds, from its first edit. */
  const holding = new Map<Holder, string>();
  /** The places whose row may be out of date. */
  const unsaved = new Set<Place>();
  /** The accounts whose rows are read. Until then nothing writes to them. */
  const read = new Set<string>();
  const reading = new Map<string, Promise<void>>();
  const listeners = new Set<() => void>();
  let version = 0;
  let epoch = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let due = Infinity;

  const join = (...texts: (string | undefined)[]) =>
    [...new Set(texts.filter(Boolean))].join("\n\n");
  const textAt = (place: Place) =>
    join(
      drafts.get(place),
      ...[...holding].map(([holder, text]) => (holder.place === place ? text : "")),
    );

  function saveIn(ms: number) {
    if (!kept || Date.now() + ms >= due) return;
    clearTimeout(timer);
    due = Date.now() + ms;
    timer = setTimeout(() => void save(), ms);
  }

  async function save() {
    clearTimeout(timer);
    due = Infinity;
    if (!kept) return;
    try {
      const places = [...unsaved].filter((place) => read.has(accountOf(place)));
      if (places.length > 0) {
        const written = await kept.store.transaction(async (sql) => {
          if (kept.held()) throw new Error("This account is signing out.");
          const texts: [Place, string][] = places
            .filter((place) => unsaved.has(place))
            .map((place) => [place, textAt(place)]);
          for (const [place, text] of texts)
            await (text
              ? sql.run(
                  "INSERT INTO message_drafts (origin, account_id, workspace_id, chat_id, lane, text) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET text = excluded.text",
                  [...(JSON.parse(place) as string[]), text],
                )
              : sql.run(
                  "DELETE FROM message_drafts WHERE origin = ? AND account_id = ? AND workspace_id = ? AND chat_id = ? AND lane = ?",
                  JSON.parse(place) as string[],
                ));
          return texts;
        });
        for (const [place, text] of written) if (textAt(place) === text) unsaved.delete(place);
      }
    } catch {
      saveIn(AGAIN_MS);
    }
  }

  /** Reads the account's rows, once. Rejects when it can't, and tries again. */
  async function load(signIn: SignIn): Promise<void> {
    if (!kept) return;
    const account = JSON.stringify([signIn.origin, signIn.userId]);
    if (read.has(account)) return;
    const under = reading.get(account);
    if (under) return under;
    const at = epoch;
    const run = kept.store
      .read(
        "SELECT workspace_id, chat_id, lane, text FROM message_drafts WHERE origin = ? AND account_id = ?",
        [signIn.origin, signIn.userId],
      )
      .then(
        (rows) => {
          if (at !== epoch) return;
          for (const row of rows) {
            const place = draftPlace(
              signIn,
              String(row.workspace_id),
              String(row.chat_id),
              String(row.lane),
            );
            drafts.set(place, join(String(row.text), drafts.get(place)));
          }
          read.add(account);
          version += 1;
          for (const listener of listeners) listener();
          void save();
        },
        (error: unknown) => {
          setTimeout(() => {
            if (at === epoch && signIn.isCurrent()) load(signIn).catch(() => undefined);
          }, AGAIN_MS);
          throw error;
        },
      )
      .finally(() => {
        if (reading.get(account) === run) reading.delete(account);
      });
    reading.set(account, run);
    return run;
  }

  return {
    /** Moves on at Sign out, after which a composer from before it keeps nothing. */
    epoch: () => epoch,
    /** Moves on when an account's rows are read, which may bring a composer its text. */
    version: () => version,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    load,
    /** The place's draft, for a composer to show. It stays the store's until the composer's field has it. */
    peek: ({ place, epoch: from }: Holder) => (from === epoch ? (drafts.get(place) ?? "") : ""),
    /** The composer's field shows `text`. If that's still the place's draft, the composer holds it until `leave`. */
    take(holder: Holder, text: string) {
      if (holder.epoch !== epoch || !text || drafts.get(holder.place) !== text) return;
      holding.set(holder, text);
      drafts.delete(holder.place);
    },
    /** What the composer holds now. */
    edit(holder: Holder, text: string) {
      if (holder.epoch !== epoch || (holding.get(holder) ?? "") === text) return;
      holding.set(holder, text);
      unsaved.add(holder.place);
      saveIn(SAVE_MS);
    },
    /** The composer has gone: the next one at its place shows what it held. */
    leave(holder: Holder) {
      const text = holding.get(holder);
      if (text === undefined) return;
      holding.delete(holder);
      if (text) drafts.set(holder.place, join(drafts.get(holder.place), text));
      void save();
    },
    /** Saves what's typed at once, as when the app leaves the front. */
    save,
    /** How many drafts Sign out would delete. */
    async count(signIn: SignIn): Promise<number> {
      await load(signIn);
      const account = JSON.stringify([signIn.origin, signIn.userId]);
      const places = new Set([
        ...drafts.keys(),
        ...[...holding.keys()].map((holder) => holder.place),
      ]);
      return [...places].filter((place) => accountOf(place) === account && textAt(place)).length;
    },
    /** Forgets every draft, once Sign out has deleted the account's rows. Another account's are read again. */
    clear() {
      epoch += 1;
      clearTimeout(timer);
      due = Infinity;
      for (const each of [drafts, holding, unsaved, read, reading]) each.clear();
    },
  };
}

export type DraftStore = ReturnType<typeof createDraftStore>;

/**
 * A lane's field: the draft it was given, its text, its edits, the Sends the outbox hasn't answered, and whether it
 * holds a reply's context.
 */
type Lane = Holder & {
  given: string;
  text: string;
  edits: number;
  sending: number;
  marked: boolean;
  picked: boolean;
};
type Submit = (...args: ["send" | "post" | "reply", string, string]) => Promise<SubmitOutcome>;

/** Whether the outbox keeps the text, or may. */
const tookText = (outcome: SubmitOutcome) =>
  outcome.kind === "kept" ||
  outcome.kind === "withheld" ||
  (outcome.kind === "stale" && !outcome.unsent);

/**
 * A screen's composers by lane. Each is given its draft until its first edit, keeps its text as it's typed, and gives it
 * back on leave. Text typed with a reply's context isn't kept, so it never goes to the chat as a message of its own.
 */
export function createDraftLanes(store: DraftStore, placeOf: (lane: string) => string) {
  const epoch = store.epoch();
  const lanes = new Map<string, Lane>();
  let left = false;
  const keep = (own: Lane) => store.edit(own, own.marked ? "" : own.text);
  return {
    composer(lane: string | null, picked: boolean, onSubmit: Submit, onCancelReply: () => void) {
      if (lane === null) return { onSubmit, onCancelReply };
      const own: Lane = lanes.get(lane) ?? {
        place: placeOf(lane),
        epoch,
        given: "",
        text: "",
        edits: 0,
        sending: 0,
        marked: picked,
        picked,
      };
      lanes.set(lane, own);
      // An untouched field is given its draft, even one the phone reads after the field first showed.
      if (own.edits === 0) own.given = own.marked ? "" : store.peek(own);
      const submit: Submit = async (...args) => {
        const at = own.edits;
        own.sending += 1;
        const outcome = await onSubmit(...args).finally(() => void (own.sending -= 1));
        // The outbox has the text now, so it's no draft. An edit made meanwhile is one.
        if (tookText(outcome) && own.edits === at) {
          store.edit(own, "");
          void store.save();
        }
        if (left && own.sending === 0) store.leave(own);
        return outcome;
      };
      return {
        initialText: own.edits === 0 ? own.given : own.text,
        onText(next: string) {
          // The field reports the draft it shows. One typed in first never shows it, so the store keeps both.
          if (own.edits === 0 && next === own.given) store.take(own, next);
          own.text = next;
          own.edits += 1;
          if (next === "" && !own.picked) own.marked = false;
          keep(own);
        },
        onCleared: () => void (own.marked = own.picked),
        onCancelReply: () => {
          own.marked = false;
          keep(own);
          onCancelReply();
        },
        onSubmit: submit,
      };
    },
    /** The lane with a reply or answer chosen, or null. */
    choose(chosen: string | null) {
      for (const [lane, own] of lanes) {
        own.picked = lane === chosen;
        if (own.picked) own.marked = true;
        else if (own.text === "") own.marked = false;
        keep(own);
      }
    },
    leave() {
      left = true;
      // One the outbox hasn't answered waits, so its text is neither lost nor shown again as unsent.
      for (const own of lanes.values()) if (own.sending === 0) store.leave(own);
    },
  };
}
