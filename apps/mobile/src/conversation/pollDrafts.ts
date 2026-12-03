import { createContext } from "react";

export type PollSelection =
  | { readonly kind: "option"; readonly option: string }
  | { readonly kind: "other" };

export interface PollDraft {
  readonly selection: PollSelection | null;
  readonly otherText: string;
}

export interface PollDraftStore {
  get(key: string): PollDraft | undefined;
  set(key: string, draft: PollDraft | null): void;
  clear(key: string): void;
}

/** Keeps staged poll picks and custom-answer text outside virtualized list rows so scrolling never drops them. */
export function createPollDraftStore(): PollDraftStore {
  const drafts = new Map<string, PollDraft>();
  return {
    get: (key) => drafts.get(key),
    set(key, draft) {
      if (!draft || (draft.selection === null && draft.otherText.length === 0)) {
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
