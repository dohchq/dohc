import { z } from "zod";
import {
  hasPollDraft,
  stagedChoice,
  type PollDraft,
  type PollDraftStore,
} from "../conversation/pollDrafts";
import type { SignIn } from "../server/account";
import type { KeptStore } from "../server/keptStore";
import type { NoticeAnswerView } from "./phoneNotice";

// Notices counts the Needs you drafts. A key is questionId's [workspace, thread, message],
// never a Notice visit or a chat row. Keep just the person's input, never a copy of the question.
const keyOf = z.tuple([z.string(), z.string(), z.string()]);
const answer = z.strictObject({
  selection: z.union([
    z.null(),
    z.strictObject({ kind: z.literal("other") }),
    z.strictObject({ kind: z.literal("option"), option: z.string() }),
  ]),
  otherText: z.string(),
  notes: z.array(z.strictObject({ option: z.string(), text: z.string() })).optional(),
});

type Status = "loading" | "read-failed" | "ready" | "save-failed";

const plainText = (draft: PollDraft) =>
  draft.selection || draft.notes?.length ? null : draft.otherText;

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
  // A null entry protects an unreadable row from both a new field and an automatic clear.
  const drafts = new Map<string, PollDraft | null>();
  const dirty = new Set<string>();
  const submitting = new Set<string>();
  // A tap can move an answer here before the outbox lets go of its withheld copy.
  const recovered = new Map<string, string>();
  const listeners = new Set<() => void>();
  let status: Status = kept ? "loading" : "ready";
  let reading: Promise<void> | undefined;
  let writing: Promise<void> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  function notify() {
    for (const listener of listeners) listener();
  }
  function report(next: Status) {
    if (status === next || !current()) return;
    status = next;
    notify();
  }
  const loaded = () => status === "ready" || status === "save-failed";
  const available = () => current() && !kept?.held();

  // A failed SELECT blocks all fields. A malformed row blocks only its own field.
  async function load() {
    if (!kept || !current() || loaded()) return;
    if (reading) return reading;
    report("loading");
    reading = kept.store
      .read(
        "SELECT question, draft FROM answer_drafts WHERE origin = ? AND account_id = ? ORDER BY question",
        account,
      )
      .then((rows) => {
        if (!current()) return;
        for (const { question, draft } of rows) {
          const key = String(question);
          try {
            if (JSON.stringify(keyOf.parse(JSON.parse(key))) !== key)
              throw new Error("Invalid answer draft target.");
            drafts.set(key, answer.parse(JSON.parse(String(draft))));
          } catch {
            drafts.set(key, null);
          }
        }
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

  function change(key: string, draft: PollDraft | null) {
    const before = drafts.size;
    recovered.delete(key);
    if (draft && hasPollDraft(draft)) drafts.set(key, draft);
    else if (!drafts.delete(key)) return;
    if (kept) {
      dirty.add(key);
      void save();
    }
    // The list follows membership. Typing in an existing field doesn't redraw it.
    if (drafts.size !== before) notify();
  }
  const set: PollDraftStore["set"] = (key, draft) => {
    if (!available() || !loaded()) return;
    const prior = drafts.get(key);
    if (prior === null) return;
    // The native field reports its initial text as an edit.
    if (prior && draft && plainText(prior) === draft.otherText && plainText(draft) !== null) return;
    change(key, draft);
  };
  return {
    get: (key: string) => (available() ? (drafts.get(key) ?? undefined) : undefined),
    keys: () => (available() ? [...drafts.keys()] : []),
    damaged: (key: string) => available() && drafts.get(key) === null,
    summary: () => (!available() ? 0 : status === "ready" ? drafts.size : status),
    // Only a confirmed discard may remove a damaged row. A later edit supersedes the prompt.
    discard(key: string, expected: PollDraft | undefined) {
      if (available() && loaded() && drafts.get(key) === (expected ?? null)) change(key, null);
    },
    set,
    clear: (key: string) => set(key, null),
    /** Never combine a failed alert with work already staged for this question. */
    recover(key: string, text: string, withheld?: string) {
      if (!available() || !loaded() || submitting.has(key)) return false;
      const prior = drafts.get(key);
      if (prior === null || (prior && plainText(prior) !== text)) return false;
      if (!prior) change(key, { selection: null, otherText: text });
      if (withheld) recovered.set(key, withheld);
      return true;
    },
    saved: (key: string) => available() && loaded() && !dirty.has(key),
    signOutCounts: () =>
      loaded() && available()
        ? { unsent: drafts.size, replies: new Set(recovered.values()) }
        : null,
    // A new screen can open during enqueue, before the outbox shows its record. Only a Send
    // press enters here. The editor still verifies the visit, target and live choices itself.
    async submit(key: string, send: NoticeAnswerView["submit"], body: string, option?: string) {
      if (!available() || !loaded() || submitting.has(key) || drafts.get(key) === null)
        return { kind: "blocked" } as const;
      const draft = drafts.get(key);
      if (option !== undefined) {
        const choice = draft && stagedChoice(draft);
        if (choice?.option !== option || choice.body !== body) return { kind: "blocked" } as const;
      }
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
      return loaded() && available() ? drafts.size : null;
    },
  };
}

export type AnswerDrafts = ReturnType<typeof createAnswerDrafts>;
