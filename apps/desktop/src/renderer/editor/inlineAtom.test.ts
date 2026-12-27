import { describe, expect, it } from "vitest";
import { parseInlineAtoms } from "./inlineAtom";

describe("parseInlineAtoms", () => {
  it("keeps earlier matches when a long tail contains only escaped closing braces", () => {
    const text = "📝 {a:1} " + "{b:2\\} ".repeat(1500);
    expect(parseInlineAtoms(text)).toEqual([{ kind: "value", start: 3, end: 8 }]);
  });

  it("distinguishes escaped closing braces from escaped backslashes", () => {
    expect(parseInlineAtoms(String.raw`{path:x\\} {note:x\}y}`)).toEqual([
      { kind: "value", start: 0, end: 10 },
      { kind: "value", start: 11, end: 22 },
    ]);
  });

  it("skips a nested span and still finds the next atom", () => {
    expect(parseInlineAtoms("{outer:{inner:1}} {next:2}")).toEqual([
      { kind: "value", start: 18, end: 26 },
    ]);
  });
});
