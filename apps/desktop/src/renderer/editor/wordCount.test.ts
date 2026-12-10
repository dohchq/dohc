import { describe, expect, it, vi } from "vitest";
import { countWordsAndCharacters, createDebouncer, getDocText } from "./wordCount";
import { boldText, doc, hardBreak, heading, paragraph } from "./testDocs";

describe("countWordsAndCharacters", () => {
  it("splits words on any run of whitespace, including newlines", () => {
    expect(countWordsAndCharacters("Hello   world\nagain")).toEqual({
      words: 3,
      characters: 18, // "Hello   world\nagain" with the \n dropped = 18 chars
    });
  });

  it("counts unicode text by code point, not UTF-16 code unit", () => {
    // "😀" is a surrogate pair (length 2 in UTF-16) but one code point.
    const { characters, words } = countWordsAndCharacters("😀 café");
    expect(words).toBe(2);
    expect(characters).toBe(6); // 😀, space, c,a,f,é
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
  it("separates blocks and non-text leaves with newlines", () => {
    expect(getDocText(doc(heading(1, "Title"), paragraph("Body text")))).toBe("Title\nBody text");
    expect(getDocText(doc(paragraph("Hello", hardBreak(), "World")))).toBe("Hello\nWorld");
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
});
