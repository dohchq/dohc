import { choiceReplyBody } from "@dohc/interface-words/notices";
import { createContext } from "react";

export type PollSelection =
  | { readonly kind: "option"; readonly option: string }
  | { readonly kind: "other" };

export interface PollDraft {
  readonly selection: PollSelection | null;
  readonly otherText: string;
  /** Switching choices keeps each note with its original label, separate from a custom answer. */
  readonly notes?: readonly { readonly option: string; readonly text: string }[];
}

export function stagedChoice(draft: PollDraft) {
  if (draft.selection?.kind !== "option") return null;
  const { option } = draft.selection;
  const note = draft.notes?.find((entry) => entry.option === option)?.text;
  return { option, note, body: choiceReplyBody(option, note) };
}

export function hasPollDraft(draft: PollDraft) {
  return !!(draft.selection || draft.otherText || draft.notes?.length);
}

export interface PollDraftStore {
  get(key: string): PollDraft | undefined;
  set(key: string, draft: PollDraft | null): void;
  clear(key: string): void;
}

/** Keep picks, notes and custom answers outside virtualized rows so scrolling never drops them. */
export function createPollDraftStore(): PollDraftStore {
  const drafts = new Map<string, PollDraft>();
  return {
    get: (key) => drafts.get(key),
    set(key, draft) {
      if (!draft || !hasPollDraft(draft)) {
        drafts.delete(key);
      } else {
        drafts.set(key, draft);
      }
    },
    clear(key) {
      drafts.delete(key);
    },
  };
}

export const PollDrafts = createContext<PollDraftStore | null>(null);
