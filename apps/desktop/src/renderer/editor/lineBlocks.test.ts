import { describe, expect, it } from "vitest";
import { blockForLine } from "./lineBlocks";

describe("blockForLine", () => {
  it("spans a fenced block, blank lines and closing fence included", () => {
    // 1 "```"  2 "a"  3 ""  4 "b"  5 "```"  6 ""  7 "After"
    // Line 6 is the gap, and the span runs to the line before the next block
    // opens — the same rule the index has, where a gap line resolves to the
    // block above it.
    const body = "```\na\n\nb\n```\n\nAfter";
    expect(blockForLine(body, 4)).toEqual({ index: 0, startLine: 1, endLine: 6 });
  });
});

describe("blockForLine — the index", () => {
  it("reads a quoted fence by the contract of the quote it is in", () => {
    // A backtick in the info string is the whole difference: the callout
    // tokenizer opens a fence on it and stops absorbing, while an ordinary
    // blockquote leaves it as text and goes on absorbing.
    const bad = "> ```js`bad\n> body\nMatched\n\nAfter";
    expect(blockForLine(`> [!note]\n${bad}`, 4).index).toBe(1);
    expect(blockForLine(`> a\n${bad}`, 4).index).toBe(0);
    const good = "> ```js\n> code\n> ```\nMatched\n\nAfter";
    expect(blockForLine(`> [!note]\n${good}`, 5).index).toBe(1);
    expect(blockForLine(`> a\n${good}`, 5).index).toBe(1);
    // The restriction is a backtick fence's; a tilde fence takes the same
    // info string, so the two contracts agree there.
    const tilde = "> ~~~js`ok\n> code\n> ~~~\nMatched\n\nAfter";
    expect(blockForLine(`> [!note]\n${tilde}`, 5).index).toBe(1);
    expect(blockForLine(`> a\n${tilde}`, 5).index).toBe(1);
  });
});
