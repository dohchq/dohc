import { z } from "zod";
import type { ThreadAnswerDrafts } from "../../workbench/AgentThreadAnswerDialog";

// Answers the person has begun, kept on this computer until they're sent, so a skip, a closed list or a restart
// loses none. A draft holds the person's own words and marks, never the question.

const ChatDraft = z.object({
  option: z.string().optional(),
  text: z.string(),
  // A reply that saved while its question stayed open. Trying again marks the question answered with this reply and
  // never posts another.
  posted: z
    .object({ messageId: z.string(), body: z.string(), chosenOption: z.string().optional() })
    .optional(),
});
export type ChatDraft = z.infer<typeof ChatDraft>;
const ThreadDraft = z.object({ picked: z.array(z.number()), own: z.boolean(), text: z.string() });
const Saved = z.object({
  chats: z.array(z.tuple([z.string(), ChatDraft])),
  threads: z.array(z.tuple([z.string(), z.array(z.tuple([z.number(), ThreadDraft]))])),
});

const NO_CHAT: ChatDraft = { text: "" };
const NO_THREAD: ThreadAnswerDrafts = new Map();

export interface NeedsYouDrafts {
  chat(id: string): ChatDraft;
  thread(id: string): ThreadAnswerDrafts;
  setChat(id: string, draft: ChatDraft): void;
  setThread(id: string, change: (current: ThreadAnswerDrafts) => ThreadAnswerDrafts): void;
  /** Whether the draft holds words of the person's that weren't sent. Marks alone are quick to make again. */
  written(id: string): boolean;
  clear(id: string): void;
  /** Drops what was begun for questions that stopped waiting while dohc was closed. */
  keepOnly(kind: "chats" | "threads", waits: (id: string) => boolean): void;
  /** Takes in what another window saved, as this home may have been open there since. */
  refresh(): void;
  subscribe(listener: () => void): () => void;
}

export function createNeedsYouDrafts(options: {
  storageKey: string;
  storage: () => Pick<Storage, "getItem" | "setItem" | "removeItem">;
  /** This computer couldn't keep the drafts, which stay until the window closes. */
  onUnsaved(cause: unknown): void;
}): NeedsYouDrafts {
  const chats = new Map<string, ChatDraft>();
  const threads = new Map<string, ThreadAnswerDrafts>();
  const listeners = new Set<() => void>();
  let told = false;
  /** Drafts changed or dropped here that this computer couldn't save. Only this window has them. */
  const unsaved = new Set<string>();
  /** The saved text these drafts match. */
  let known: string | null = null;
  // Every change starts from what's saved, so a window that had this home before never writes over newer words.
  const load = () => {
    try {
      const text = options.storage().getItem(options.storageKey);
      if (text === known) return false;
      const saved = text === null ? { chats: [], threads: [] } : Saved.parse(JSON.parse(text));
      known = text;
      for (const id of chats.keys()) if (!unsaved.has(id)) chats.delete(id);
      for (const id of threads.keys()) if (!unsaved.has(id)) threads.delete(id);
      for (const [id, draft] of saved.chats) if (!unsaved.has(id)) chats.set(id, draft);
      for (const [id, draft] of saved.threads)
        if (!unsaved.has(id)) threads.set(id, new Map(draft));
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
  const changed = (...ids: string[]) => {
    for (const id of ids) unsaved.add(id);
    const text =
      chats.size === 0 && threads.size === 0
        ? null
        : JSON.stringify({
            chats: [...chats],
            threads: [...threads].map(([id, draft]) => [id, [...draft]]),
          });
    try {
      if (text === null) options.storage().removeItem(options.storageKey);
      else options.storage().setItem(options.storageKey, text);
      known = text;
      unsaved.clear();
      told = false;
    } catch (cause) {
      // Said once, not on each letter.
      if (!told) options.onUnsaved(cause);
      told = true;
    }
    tell();
  };
  return {
    chat: (id) => chats.get(id) ?? NO_CHAT,
    thread: (id) => threads.get(id) ?? NO_THREAD,
    setChat(id, draft) {
      load();
      if (draft.option === undefined && !draft.text && !draft.posted) chats.delete(id);
      else chats.set(id, draft);
      changed(id);
    },
    setThread(id, change) {
      load();
      threads.set(id, change(threads.get(id) ?? NO_THREAD));
      changed(id);
    },
    written: (id) =>
      (!chats.get(id)?.posted && !!chats.get(id)?.text.trim()) ||
      [...(threads.get(id)?.values() ?? [])].some(({ text }) => !!text.trim()),
    clear(id) {
      const loaded = load();
      const had = chats.delete(id);
      if (threads.delete(id) || had) changed(id);
      else if (loaded) tell();
    },
    keepOnly(kind, waits) {
      const loaded = load();
      const drafts: Map<string, unknown> = kind === "chats" ? chats : threads;
      const over = [...drafts.keys()].filter((id) => !waits(id));
      for (const id of over) drafts.delete(id);
      if (over.length > 0) changed(...over);
      else if (loaded) tell();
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
