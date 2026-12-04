// Word/character count — a computed view over the doc's text (no schema
// addition), plus a tiny generic debouncer used to throttle recompute
// down from "every keystroke" to something cheap to run on transaction.

import { useEffect, useState } from "react";
import type { Editor } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";

export type WordCharCount = { words: number; characters: number };

export const EMPTY_WORD_CHAR_COUNT: WordCharCount = { words: 0, characters: 0 };

/** Pure: words = whitespace-split tokens, characters = non-newline chars.
 *  Characters are counted by Unicode code point (not UTF-16 code unit) so
 *  a surrogate-pair character like an emoji counts as one, matching what a
 *  person means by "one character". */
export function countWordsAndCharacters(text: string): WordCharCount {
  let words = 0;
  let characters = 0;
  let inWord = false;
  let highSurrogate = false;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (isSpace(code)) inWord = false;
    else if (!inWord) {
      inWord = true;
      words += 1;
    }
    if (code === 10) continue;
    const low = code >= 0xdc00 && code <= 0xdfff;
    if (!(low && highSurrogate)) characters += 1;
    highSurrogate = !low && code >= 0xd800 && code <= 0xdbff;
  }
  return { words, characters };
}

function isSpace(code: number): boolean {
  return (
    code === 32 ||
    (code >= 9 && code <= 13) ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

/** The doc's full text, one block per line (headings/paragraphs/list items
 *  etc. each end a "line" so words don't fuse across block boundaries —
 *  "Hello" + "World" reads as two words, not "HelloWorld"). Code blocks
 *  are not excluded: their text counts too. */
export function getDocText(doc: ProseMirrorNode): string {
  if (doc.content.size === 0) return "";
  return doc.textBetween(0, doc.content.size, "\n", "\n");
}

/** A trailing-edge debouncer for a no-argument callback: `schedule()`
 *  restarts the delay, `cancel()` drops any pending call (used on
 *  unmount). Mirrors windowState.ts's `createDebouncedSaver` shape. */
export function createDebouncer(
  run: () => void,
  delayMs: number,
): { schedule(): void; cancel(): void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return {
    schedule() {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        run();
      }, delayMs);
    },
    cancel() {
      if (!timer) return;
      clearTimeout(timer);
      timer = null;
    },
  };
}

// Spec'd cadence: recompute the counter ~300ms after the last keystroke.
const WORD_COUNT_DEBOUNCE_MS = 300;

/** Recompute word/character counts on mount and (debounced) on every doc
 *  change, cancelling the pending run on unmount. Used by OutlinePanel (the
 *  count lives in its footer) so the timing-sensitive subscribe/debounce/
 *  cleanup dance lives in exactly one place. */
export function useDebouncedWordCount(
  editor: Editor | null,
  debounceMs = WORD_COUNT_DEBOUNCE_MS,
): WordCharCount {
  const [count, setCount] = useState<WordCharCount>(EMPTY_WORD_CHAR_COUNT);
  useEffect(() => {
    if (!editor) {
      setCount(EMPTY_WORD_CHAR_COUNT);
      return;
    }
    const recompute = () => setCount(countWordsAndCharacters(getDocText(editor.state.doc)));
    const debouncer = createDebouncer(recompute, debounceMs);
    recompute();
    const onUpdate = () => debouncer.schedule();
    editor.on("update", onUpdate);
    return () => {
      editor.off("update", onUpdate);
      debouncer.cancel();
    };
  }, [editor, debounceMs]);
  return count;
}
