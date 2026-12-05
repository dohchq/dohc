import { describe, expect, it, vi } from "vitest";
import {
  countWordsAndCharacters,
  createDebouncer,
  EMPTY_WORD_CHAR_COUNT,
  getDocText,
} from "./wordCount";
import { boldText, doc, hardBreak, heading, paragraph, schema, seededRandom } from "./testDocs";

describe("countWordsAndCharacters", () => {
  it("returns zero for an empty string", () => {
    expect(countWordsAndCharacters("")).toEqual(EMPTY_WORD_CHAR_COUNT);
  });

  it("counts a simple sentence", () => {
    expect(countWordsAndCharacters("Hello world")).toEqual({ words: 2, characters: 11 });
  });

  it("splits words on any run of whitespace, including newlines", () => {
    expect(countWordsAndCharacters("Hello   world\nagain")).toEqual({
      words: 3,
      characters: 18, // "Hello   world\nagain" with the \n dropped = 18 chars
    });
  });

  it("excludes newlines from the character count but not other whitespace", () => {
    const { characters } = countWordsAndCharacters("a\nb");
    expect(characters).toBe(2); // "a" + "b", the \n is dropped
  });

  it("ignores leading/trailing whitespace for word counting", () => {
    expect(countWordsAndCharacters("   padded text   ")).toEqual({
      words: 2,
      characters: 17,
    });
  });

  it("counts unicode text by code point, not UTF-16 code unit", () => {
    // "😀" is a surrogate pair (length 2 in UTF-16) but one code point.
    const { characters, words } = countWordsAndCharacters("😀 café");
    expect(words).toBe(2);
    expect(characters).toBe(6); // 😀, space, c,a,f,é
  });

  it("counts code block text as ordinary text", () => {
    expect(countWordsAndCharacters("const x = 1;")).toEqual({ words: 4, characters: 12 });
  });

  it("treats whitespace-only input as zero words, but still counts non-newline chars", () => {
    expect(countWordsAndCharacters("   \n  ")).toEqual({ words: 0, characters: 5 });
  });

  it.each([
    ["no-break space", "a b"],
    ["tab", "a\tb"],
    ["zero-width space, which is not a space", "a​b"],
    ["ideographic space and byte-order mark", "a　b﻿c"],
    ["emoji", "😀😀 x"],
    ["lone surrogates", "\ud83d a \ude00"],
    ["a pair split by a newline", "\ud83d\n\ude00"],
    ["carriage return", "a\r\nb"],
  ])("matches splitting and spreading the text on %s", (_name, text) => {
    expect(countWordsAndCharacters(text)).toEqual(splitAndSpread(text));
  });

  it("matches splitting and spreading the text on generated text", () => {
    const pieces = ["a", "é", "word", " ", "\t", "\n", " ", " ", "​", "😀"];
    const random = seededRandom(7);
    for (let round = 0; round < 500; round += 1) {
      let text = "";
      for (let index = 0; index < 40; index += 1)
        text += pieces[Math.floor(random() * pieces.length)];
      expect(countWordsAndCharacters(text)).toEqual(splitAndSpread(text));
    }
  });

  it("counts a doc across marks, hard breaks and blocks as the old split did", () => {
    const note = doc(
      heading(1, "Title"),
      paragraph("Hel", boldText("lo"), " world", hardBreak(), "😀 next"),
      ...Array.from({ length: 200 }, (_, index) => paragraph(`Line ${index} of the note.`)),
    );
    const text = getDocText(note);
    expect(countWordsAndCharacters(text)).toEqual(splitAndSpread(text));
    expect(countWordsAndCharacters(getDocText(doc(paragraph("Hel", boldText("lo")))))).toEqual({
      words: 1,
      characters: 5,
    });
  });
});

function splitAndSpread(text: string) {
  const trimmed = text.trim();
  return {
    words: trimmed === "" ? 0 : trimmed.split(/\s+/).length,
    characters: Array.from(text.replace(/\n/g, "")).length,
  };
}

describe("getDocText", () => {
  it("returns empty string for an empty doc (content size 0)", () => {
    // NodeType.create skips content validation, so this is a genuinely
    // empty doc node — the size-0 short-circuit's input.
    expect(getDocText(schema.nodes.doc.create())).toBe("");
  });

  it("separates blocks and non-text leaves with newlines", () => {
    expect(getDocText(doc(heading(1, "Title"), paragraph("Body text")))).toBe("Title\nBody text");
    expect(getDocText(doc(paragraph("Hello", hardBreak(), "World")))).toBe("Hello\nWorld");
  });

  it("composes with countWordsAndCharacters end to end", () => {
    expect(countWordsAndCharacters(getDocText(doc(paragraph("Hello world"))))).toEqual({
      words: 2,
      characters: 11,
    });
  });
});

describe("createDebouncer", () => {
  it("coalesces a burst of schedule() calls into a single trailing run", () => {
    vi.useFakeTimers();
    try {
      const run = vi.fn();
      const debouncer = createDebouncer(run, 300);
      debouncer.schedule();
      vi.advanceTimersByTime(200);
      debouncer.schedule();
      vi.advanceTimersByTime(200);
      debouncer.schedule();
      expect(run).not.toHaveBeenCalled();
      vi.advanceTimersByTime(300);
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancel() drops a pending run", () => {
    vi.useFakeTimers();
    try {
      const run = vi.fn();
      const debouncer = createDebouncer(run, 300);
      debouncer.schedule();
      debouncer.cancel();
      vi.advanceTimersByTime(1000);
      expect(run).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancel() without a pending run is a no-op", () => {
    const run = vi.fn();
    const debouncer = createDebouncer(run, 300);
    expect(() => debouncer.cancel()).not.toThrow();
  });

  it("runs again on a later schedule() after firing once", () => {
    vi.useFakeTimers();
    try {
      const run = vi.fn();
      const debouncer = createDebouncer(run, 100);
      debouncer.schedule();
      vi.advanceTimersByTime(100);
      expect(run).toHaveBeenCalledTimes(1);
      debouncer.schedule();
      vi.advanceTimersByTime(100);
      expect(run).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
