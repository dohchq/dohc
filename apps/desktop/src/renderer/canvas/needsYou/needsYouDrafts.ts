import { choiceReplyBody } from "@dohc/interface-words/notices";
import { z } from "zod";
import type { ThreadAnswerDrafts } from "../../workbench/AgentThreadAnswerDialog";
import { chatQuestionId, type ChatQuestion } from "./needsYouStack";

// Answers the person has begun, kept on this computer until they're sent, so a skip, a closed list or a restart
// loses none. A draft holds the person's own words and marks, never the question.

const ChatDraft = z.object({
  // Enough to find the Room again if it stops asking while dohc is closed.
  room: z
    .object({
      channelId: z.string(),
      threadId: z.string(),
      messageId: z.string(),
      askedAtMs: z.number().refine((ms) => Number.isFinite(new Date(ms).getTime())),
    })
    .optional(),
  option: z.string().optional(),
  // Which two versions were visible when the person picked this option on the canvas.
  comparison: z.string().optional(),
  // Option labels are arbitrary strings. Keep them as map entries, separate from the custom answer.
  notes: z.array(z.tuple([z.string(), z.string()])).optional(),
  text: z.string(),
  // The window may close before we learn whether this message saved.
  attempt: z.object({ messageId: z.string(), chosenOption: z.string().optional() }).optional(),
  // A reply that saved while its question stayed open. Trying again marks the question answered with this reply and
  // never posts another.
  posted: z
    .object({ messageId: z.string(), body: z.string(), chosenOption: z.string().optional() })
    .optional(),
});
export type ChatDraft = z.infer<typeof ChatDraft>;
const SavedChat = ChatDraft.extend({ note: z.string().optional() }).transform(
  ({ note, ...draft }) => {
    // Older drafts kept only the selected option's note.
    if (note && draft.option !== undefined && !draft.notes) draft.notes = [[draft.option, note]];
    return draft;
  },
);
const ThreadDraft = z.object({ picked: z.array(z.number()), own: z.boolean(), text: z.string() });
const Saved = z.object({
  chats: z.array(z.tuple([z.string(), SavedChat])),
  threads: z.array(z.tuple([z.string(), z.array(z.tuple([z.number(), ThreadDraft]))])),
});

/** Keep hidden alternatives for recovery, excluding the reply that already reached the Room. */
export function unsentChatAnswers({ notes, text, posted }: ChatDraft): string[] {
  const wasSent = (option: string | undefined, body: string) =>
    posted?.chosenOption === option && posted?.body === body;
  const answers: string[] = [];
  for (const [option, note] of notes ?? []) {
    if (!note.trim()) continue;
    const body = choiceReplyBody(option, note);
    if (!wasSent(option, body)) answers.push(body);
  }
  if (text.trim() && !wasSent(undefined, text.trim())) answers.push(text);
  return answers;
}

const readSaved = (text: string | null) => {
  const { chats, threads } =
    text === null ? { chats: [], threads: [] } : Saved.parse(JSON.parse(text));
  return {
    chats: new Map(chats),
    threads: new Map(threads.map(([id, draft]) => [id, new Map(draft)])),
  };
};

/** What another window saved, with what changed here since `base` kept over it. */
function merge<Key, Draft>(
  base: ReadonlyMap<Key, Draft> | undefined,
  mine: ReadonlyMap<Key, Draft> | undefined,
  theirs: ReadonlyMap<Key, Draft> | undefined,
  both: (mine: Draft | undefined, theirs: Draft | undefined) => Draft | undefined = (own) => own,
) {
  const merged = new Map<Key, Draft>();
  const differ = (a?: Draft, b?: Draft) => JSON.stringify(a) !== JSON.stringify(b);
  for (const key of new Set([...(theirs?.keys() ?? []), ...(mine?.keys() ?? [])])) {
    const [was, own, other] = [base?.get(key), mine?.get(key), theirs?.get(key)];
    const draft = !differ(own, was) ? other : differ(other, was) ? both(own, other) : own;
    if (draft !== undefined) merged.set(key, draft);
  }
  return merged;
}

const NO_CHAT: ChatDraft = { text: "" };
const NO_THREAD: ThreadAnswerDrafts = new Map();

export interface NeedsYouDrafts {
  chat(id: string): ChatDraft;
  hasChatDraft(id: string): boolean;
  /** Release a Room draft only after saving it here without overwriting another answer. */
  adoptChat(id: string, draft: ChatDraft): boolean;
  thread(id: string): ThreadAnswerDrafts;
  setChat(id: string, change: ChatDraft | ((current: ChatDraft) => ChatDraft)): void;
  setThread(id: string, change: (current: ThreadAnswerDrafts) => ThreadAnswerDrafts): void;
  /** Whether the draft holds words of the person's that weren't sent. Marks alone are quick to make again. */
  written(id: string): boolean;
  releaseThread(id: string): void;
  clear(id: string): void;
  /** Return ended Room questions with words to recover. Drop other expired drafts. */
  keepOnly(kind: "chats" | "threads", waits: (id: string) => boolean): ChatQuestion[];
  /** Takes in what another window saved, as this home may have been open there since. */
  refresh(): void;
  subscribe(listener: () => void): () => void;
}

export function createNeedsYouDrafts(options: {
  storageKey: string;
  storage: () => Pick<Storage, "getItem" | "setItem" | "removeItem">;
  roomOf?(id: string): ChatDraft["room"];
  /** This computer couldn't keep the drafts, which stay until the window closes. */
  onUnsaved(cause: unknown): void;
}): NeedsYouDrafts {
  const chats = new Map<string, ChatDraft>();
  function saveChat(id: string, draft: ChatDraft) {
    const room = !draft.room && (draft.text || draft.notes?.length) && options.roomOf?.(id);
    chats.set(id, room ? { ...draft, room } : draft);
  }
  const threads = new Map<string, ThreadAnswerDrafts>();
  // A thread widget can show a question before the home list hears about it.
  // An older complete read must not erase what someone is typing there.
  const awaitingList = new Set<string>();
  const listeners = new Set<() => void>();
  let told = false;
  /** The saved text this window last read or wrote. */
  let known: string | null = null;
  const text = () =>
    chats.size === 0 && threads.size === 0
      ? null
      : JSON.stringify({
          chats: [...chats],
          threads: [...threads].map(([id, draft]) => [id, [...draft]]),
        });
  // Every change starts from what's saved, so a window that had this home before never writes over newer words. What
  // this computer couldn't save is only here, so it stays too.
  const load = () => {
    try {
      const saved = options.storage().getItem(options.storageKey);
      if (saved === known) return false;
      const [base, mine, theirs] = [readSaved(known), readSaved(text()), readSaved(saved)];
      known = saved;
      chats.clear();
      threads.clear();
      // A reply another window sent is never sent again.
      const kept = merge(base.chats, mine.chats, theirs.chats, (own, other) =>
        other?.posted ? { ...(own ?? other), posted: other.posted } : own,
      );
      for (const [id, draft] of kept) chats.set(id, draft);
      for (const id of new Set([...theirs.threads.keys(), ...mine.threads.keys()])) {
        const answers = merge(base.threads.get(id), mine.threads.get(id), theirs.threads.get(id));
        if (answers.size > 0) threads.set(id, answers);
      }
      return true;
    } catch {
      // Nothing this version can read.
      return false;
    }
  };
  load();
  const tell = () => {
    for (const listener of listeners) listener();
  };
  const changed = (rollback?: () => void) => {
    const next = text();
    try {
      if (next === null) options.storage().removeItem(options.storageKey);
      else options.storage().setItem(options.storageKey, next);
      known = next;
      told = false;
    } catch (cause) {
      rollback?.();
      // Said once, not on each letter.
      if (!told) options.onUnsaved(cause);
      told = true;
    }
    tell();
    return !told;
  };
  return {
    chat: (id) => chats.get(id) ?? NO_CHAT,
    hasChatDraft: (id) => chats.has(id),
    thread: (id) => threads.get(id) ?? NO_THREAD,
    adoptChat(id, draft) {
      const loaded = load();
      if (chats.has(id)) {
        if (loaded) tell();
        return false;
      }
      saveChat(id, draft);
      return changed(() => chats.delete(id));
    },
    setChat(id, change) {
      load();
      const current = chats.get(id) ?? NO_CHAT;
      const draft = typeof change === "function" ? change(current) : change;
      // It may be written from before another window sent a reply.
      const posted = draft.posted ?? current.posted;
      if (
        draft.option === undefined &&
        !draft.text &&
        !draft.notes?.length &&
        !posted &&
        !draft.attempt
      )
        chats.delete(id);
      else saveChat(id, posted ? { ...draft, posted } : draft);
      changed();
    },
    setThread(id, change) {
      load();
      awaitingList.add(id);
      threads.set(id, change(threads.get(id) ?? NO_THREAD));
      changed();
    },
    written(id) {
      const chat = chats.get(id);
      return (
        (chat !== undefined && unsentChatAnswers(chat).length > 0) ||
        [...(threads.get(id)?.values() ?? [])].some(({ text }) => !!text.trim())
      );
    },
    releaseThread(id) {
      awaitingList.delete(id);
    },
    clear(id) {
      const loaded = load();
      awaitingList.delete(id);
      const had = chats.delete(id);
      if (threads.delete(id) || had) changed();
      else if (loaded) tell();
    },
    keepOnly(kind, waits) {
      const loaded = load();
      const recover: ChatQuestion[] = [];
      const drafts: Map<string, unknown> = kind === "chats" ? chats : threads;
      const before = drafts.size;
      for (const id of drafts.keys()) {
        if (waits(id)) {
          awaitingList.delete(id);
          continue;
        }
        if (kind === "threads" && awaitingList.has(id)) continue;
        const draft = kind === "chats" ? chats.get(id) : undefined;
        if (
          draft?.room &&
          id === chatQuestionId(draft.room.threadId, draft.room.messageId) &&
          unsentChatAnswers(draft).length
        ) {
          recover.push({ ...draft.room, id, kind: "chat", post: false });
        } else drafts.delete(id);
      }
      if (drafts.size !== before) changed();
      else if (loaded) tell();
      return recover;
    },
    refresh() {
      if (load()) tell();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}
