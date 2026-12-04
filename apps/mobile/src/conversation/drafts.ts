import type { SubmitOutcome } from "./conversationWrites";

/** Composer drafts in memory by key. `clear` moves `epoch` on, so a `set` made for an earlier epoch is skipped. */
export function createDraftStore() {
  const drafts = new Map<string, string>();
  const store = {
    epoch: 0,
    take(key: string) {
      const text = drafts.get(key) ?? "";
      drafts.delete(key);
      return text;
    },
    set(key: string, text: string, epoch: number) {
      if (epoch === store.epoch) drafts.set(key, text);
    },
    clear() {
      store.epoch += 1;
      drafts.clear();
    },
  };
  return store;
}

export type DraftStore = ReturnType<typeof createDraftStore>;

/** A lane's field: its text, its edits, the edits at its last Send, and whether it holds a reply's context. */
export type LaneDraft = { text: string; edits: number; sentAt: number | null; marked: boolean };

export const savesOnLeave = (lane: LaneDraft) =>
  !lane.marked && lane.text !== "" && (lane.sentAt === null || lane.edits > lane.sentAt);

type Lane = LaneDraft & { picked: boolean };
type Submit = (...args: ["send" | "post" | "reply", string, string]) => Promise<SubmitOutcome>;

/** A screen's composers by lane: each takes its draft as it first shows, and gives it back on leave (`savesOnLeave`). */
export function createDraftLanes(store: DraftStore, keyOf: (lane: string) => string) {
  const epoch = store.epoch;
  const lanes = new Map<string, Lane>();
  return {
    composer(lane: string | null, picked: boolean, onSubmit: Submit, onCancelReply: () => void) {
      if (lane === null) return { onSubmit, onCancelReply };
      const text = lanes.has(lane) || picked ? "" : store.take(keyOf(lane));
      const fresh = { text, edits: text ? 1 : 0, sentAt: null, marked: picked, picked };
      const own: Lane = lanes.get(lane) ?? fresh;
      lanes.set(lane, own);
      const submit: Submit = async (...args) => {
        const at = (own.sentAt = own.edits);
        const plain = !own.picked;
        const outcome = await onSubmit(...args);
        const failed = outcome.kind === "not-kept" || outcome.kind === "blocked";
        if (plain && failed && own.sentAt === at) own.sentAt = null;
        return outcome;
      };
      return {
        initialText: own.text,
        onText(next: string) {
          own.text = next;
          own.edits += 1;
          if (next === "" && !own.picked) own.marked = false;
        },
        onCleared: () => void (own.marked = false),
        onCancelReply: () => [(own.marked = false), onCancelReply()],
        onSubmit: submit,
      };
    },
    /** The lane with a reply or answer chosen, or null. */
    choose(chosen: string | null) {
      for (const [lane, own] of lanes) {
        own.picked = lane === chosen;
        if (own.picked) own.marked = true;
        else if (own.text === "") own.marked = false;
      }
    },
    leave() {
      for (const [lane, own] of lanes)
        if (savesOnLeave(own)) store.set(keyOf(lane), own.text, epoch);
    },
  };
}
