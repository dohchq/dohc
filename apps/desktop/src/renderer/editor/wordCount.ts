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

const WIDE_SPACES = new Set([0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff]);

function isSpace(code: number): boolean {
  if (code < 160) return code === 32 || (code > 8 && code < 14);
  return (code >= 0x2000 && code <= 0x200a) || WIDE_SPACES.has(code);
}

/** The doc's full text, one block per line (headings/paragraphs/list items
 *  etc. each end a "line" so words don't fuse across block boundaries —
 *  "Hello" + "World" reads as two words, not "HelloWorld"). Code blocks
 *  are not excluded: their text counts too. */
export function getDocText(doc: ProseMirrorNode): string {
  if (doc.content.size === 0) return "";
  return doc.textBetween(0, doc.content.size, "\n", "\n");
}

const WORD_COUNT_DEBOUNCE_MS = 300;

export function useDebouncedWordCount(editor: Editor | null): WordCharCount {
  const [count, setCount] = useState<WordCharCount>(EMPTY_WORD_CHAR_COUNT);
  useEffect(() => {
    if (!editor) {
      setCount(EMPTY_WORD_CHAR_COUNT);
      return;
    }
    const recompute = () => setCount(countWordsAndCharacters(getDocText(editor.state.doc)));
    let timer: ReturnType<typeof setTimeout> | undefined;
    recompute();
    const onUpdate = () => {
      clearTimeout(timer);
      timer = setTimeout(recompute, WORD_COUNT_DEBOUNCE_MS);
    };
    editor.on("update", onUpdate);
    return () => {
      editor.off("update", onUpdate);
      clearTimeout(timer);
    };
  }, [editor]);
  return count;
}
