import { useState, useSyncExternalStore, type ReactNode } from "react";
import { joinComposerDraft, splitComposerDraft } from "@dohc/workspace-contracts/chat-draft";
import {
  extractChatWorkReferenceTokens,
  formatChatWorkReferenceToken,
} from "@dohc/workspace-contracts/chat-mentions";

export function withWorkLinks(value: string, references: readonly string[]): string {
  const added = new Set(references);
  for (const token of extractChatWorkReferenceTokens(value)) added.delete(token.reference);
  if (!added.size) return value;
  const { text, files } = splitComposerDraft(value);
  return joinComposerDraft(text, [
    ...files,
    ...Array.from(added, (reference) => ({ text: formatChatWorkReferenceToken(reference) })),
  ]);
}

// A composer's unsent text, held outside the view that sends it. A keystroke
// renders the composer that shows the text, not the whole view around it.
// The view reads the text when it sends or saves drafts.
export type TextDraft = {
  get: () => string;
  set: (value: string) => void;
  subscribe: (listener: () => void) => () => void;
  imports?: { pending: () => boolean; begin: () => () => void };
};

export function createTextDraft(initial = ""): TextDraft {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set: (next) => {
      if (next === value) return;
      value = next;
      for (const listener of [...listeners]) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export function useTextDraft(): TextDraft {
  const [draft] = useState(() => createTextDraft());
  return draft;
}

export function TextDraftValue(props: {
  draft: TextDraft;
  children: (value: string) => ReactNode;
}) {
  const value = useSyncExternalStore(props.draft.subscribe, props.draft.get, props.draft.get);
  return props.children(value);
}
