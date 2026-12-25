import { Lexer } from "marked";
import { describe, expect, it } from "vitest";
import { lexesAsH1, opensWithH1 } from "./firstBlock";

const BODIES: [string, string, boolean][] = [
  ["ATX H1", "# Plan\n\nBody\n", true],
  ["#word", "#word\n", false],
  ["##", "## Plan\n", false],
  ["setext H1", "Plan\n===\n", true],
  ["setext H2", "Plan\n---\n", false],
  ["a fence holding ===", "```text\nPlan\n===\n```\n", false],
  ["a thematic break", "***\n# Plan\n", false],
  ["a link definition, then # Title", "[a]: https://example.com\n# Title\n", false],
];

describe("opensWithH1", () => {
  it.each(BODIES)("agrees with the lexer: %s", (_, body, expected) => {
    expect(lexesAsH1(Lexer, body)).toBe(expected);
    const decided = opensWithH1(body);
    expect(typeof decided === "string" ? lexesAsH1(Lexer, decided) : decided).toBe(expected);
  });
});
