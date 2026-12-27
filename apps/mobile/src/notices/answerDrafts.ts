import { z } from "zod";
import type { PollDraft, PollDraftStore } from "../conversation/pollDrafts";
import type { SignIn } from "../server/account";
import type { KeptStore } from "../server/keptStore";
import type { NoticeAnswerView } from "./phoneNotice";

// Only the Needs you stack uses this store. A key is questionId's [workspace, thread, message],
// never a Notice visit or a chat row. Keep just the person's input, never a copy of the question.
const keyOf = z.tuple([z.string(), z.string(), z.string()]);
const answer = z.strictObject({
  selection: z.union([
    z.null(),
    z.strictObject({ kind: z.literal("other") }),
    z.strictObject({ kind: z.literal("option"), option: z.string() }),
  ]),
  otherText: z.string(),
});

type Status = "loading" | "read-failed" | "ready" | "save-failed";

/** One sign-in's answers. The sample account keeps them in memory. */
export function createAnswerDrafts(
  kept: {
    readonly store: KeptStore;
    readonly signIn: Pick<SignIn, "origin" | "userId" | "isCurrent">;
    readonly held: () => boolean;
  } | null,
) {
  const account = kept ? [kept.signIn.origin, kept.signIn.userId] : [];
  const current = () => !kept || kept.signIn.isCurrent();
  const drafts = new Map<string, PollDraft>();
  const dirty = new Set<string>();
  const submitting = new Set<string>();
  const listeners = new Set<() => void>();
  let status: Status = kept ? "loading" : "ready";
  let reading: Promise<void> | undefined;
  let writing: Promise<void> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  function report(next: Status) {
    if (status === next || !current()) return;
    status = next;
    for (const listener of listeners) listener();
  }
  const loaded = () => status === "ready" || status === "save-failed";

  // Don't open an empty field over unread work. Validate the whole read before accepting any edits.
  async function load() {
    if (!kept || !current() || loaded()) return;
    if (reading) return reading;
    report("loading");
    reading = kept.store
      .read(
        "SELECT question, draft FROM answer_drafts WHERE origin = ? AND account_id = ?",
        account,
      )
      .then((rows) => {
        if (!current()) return;
        const restored = rows.map(({ question, draft }) => {
          const key = keyOf.parse(JSON.parse(String(question)));
          if (JSON.stringify(key) !== question) throw new Error("Invalid answer draft target.");
          return [question, answer.parse(JSON.parse(String(draft)))] as const;
        });
        for (const [key, draft] of restored) drafts.set(key, draft);
        report("ready");
      })
      .catch(() => report("read-failed"))
      .finally(() => {
        reading = undefined;
      });
    return reading;
  }

  // Start immediately. Edits during a commit join the next transaction, including a clear on Send.
  async function save() {
    if (!kept || !current() || !dirty.size) return;
    if (writing) return writing;
    clearTimeout(retry);
    writing = flush(kept);
    return writing;
  }

  async function flush(disk: NonNullable<typeof kept>) {
    try {
      while (dirty.size && current()) {
        const written = await disk.store.transaction(async (sql) => {
          if (!current() || disk.held()) throw new Error("This sign-in is ending.");
          const changes = [...dirty].map((key) => [key, drafts.get(key)] as const);
          for (const [key, draft] of changes)
            await (draft
              ? sql.run(
                  "INSERT INTO answer_drafts (origin, account_id, question, draft) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET draft = excluded.draft",
                  [...account, key, JSON.stringify(answer.parse(draft))],
                )
              : sql.run(
                  "DELETE FROM answer_drafts WHERE origin = ? AND account_id = ? AND question = ?",
                  [...account, key],
                ));
          return changes;
        });
        for (const [key, draft] of written) if (drafts.get(key) === draft) dirty.delete(key);
      }
    } catch {
      if (current()) retry = setTimeout(() => void save(), 5_000);
    } finally {
      writing = undefined;
      report(dirty.size ? "save-failed" : "ready");
    }
  }

  const set: PollDraftStore["set"] = (key, draft) => {
    if (!current() || !loaded() || kept?.held()) return;
    if (draft && (draft.selection || draft.otherText)) drafts.set(key, draft);
    else if (!drafts.delete(key)) return;
    if (kept) {
      dirty.add(key);
      void save();
    }
  };
  return {
    get: (key: string) => (current() && !kept?.held() ? drafts.get(key) : undefined),
    set,
    clear: (key: string) => set(key, null),
    // A new screen can open during enqueue, before the outbox shows its record. Only a Send
    // press enters here. The editor still verifies the visit, target and live choices itself.
    async submit(key: string, send: NoticeAnswerView["submit"], body: string, option?: string) {
      if (!current() || !loaded() || kept?.held() || submitting.has(key))
        return { kind: "blocked" } as const;
      const draft = drafts.get(key);
      if (
        option !== undefined &&
        (draft?.selection?.kind !== "option" || draft.selection.option !== option)
      )
        return { kind: "blocked" } as const;
      submitting.add(key);
      try {
        const result = await send(body, option);
        if (result.kind === "kept" && drafts.get(key) === draft) set(key, null);
        return result;
      } finally {
        submitting.delete(key);
      }
    },
    load,
    save,
    state: (): Status => status,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    async count() {
      await load();
      return loaded() && current() ? drafts.size : null;
    },
  };
}

export type AnswerDrafts = ReturnType<typeof createAnswerDrafts>;
