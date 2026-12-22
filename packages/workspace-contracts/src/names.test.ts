import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import {
  accountAuthorName,
  cutText,
  isSingleEmoji,
  nameSlug,
  nameByteLength,
  isAppSourcePath,
  isPortableNamePath,
  truncateName,
} from "./names";
import { scanMentionTokens, normalizeHandle, activeMentionQuery } from "./chatMentions";

it("cuts text to its limit with no space before the …", () => {
  expect(cutText("Pack the tent", 13)).toBe("Pack the tent");
  expect(cutText("Pack the tent", 8)).toBe("Pack th…");
  expect(cutText("Pack the tent", 10)).toBe("Pack the…");
});

const cases: Array<{ name: string; input: string; slug: string }> = JSON.parse(
  readFileSync(
    new URL("../../../crates/dohc-engine-domain/tests/shared/names.json", import.meta.url),
    "utf8",
  ),
);
it.each(cases)("shares the engine slug: $name", ({ input, slug }) => {
  expect(nameSlug(input)).toBe(slug);
  expect(nameByteLength(nameSlug(input))).toBeLessThanOrEqual(200);
  expect(nameSlug(slug)).toBe(slug);
  if (slug) {
    expect(isPortableNamePath(slug)).toBe(true);
    expect(scanMentionTokens("@" + slug).map((token) => normalizeHandle(token.handle))).toEqual([
      slug,
    ]);
    expect(activeMentionQuery("@" + slug, slug.length + 1)?.query).toBe(slug);
  }
});
it("rejects unsafe source paths", () => {
  for (const path of [
    "CON",
    "aux.txt",
    "COM¹.js",
    "a/NUL.txt",
    "a/../b",
    "a//b",
    ".hidden",
    "a.",
    "a ",
    "a:b",
    "a\\b",
    "a/" + "界".repeat(86),
  ]) {
    expect(isPortableNamePath(path)).toBe(false);
    expect(isAppSourcePath(path)).toBe(false);
  }
});
it("lets an app source name hold a space, but not at its start or end, nor a folder name dohc makes", () => {
  expect(isAppSourcePath("Stock board/tide styles.css")).toBe(true);
  for (const path of ["Stock board /a.js", " Stock board/a.js", "a/b ", "Q&A board/a.js"])
    expect(isAppSourcePath(path)).toBe(false);
  expect(isPortableNamePath("My Form")).toBe(false);
});
it("keeps complete mention offsets and normalizes lookup keys", () => {
  const body = "Hi @हिन्दी @Cafe\u0301 @𐐀𐐁.";
  const tokens = scanMentionTokens(body);
  expect(tokens.map((token) => normalizeHandle(token.handle))).toEqual(["हिन्दी", "café", "𐐨𐐩"]);
  for (const token of tokens) expect(body.slice(token.start, token.end)).toBe("@" + token.handle);
  expect(scanMentionTokens("@" + "界".repeat(67))).toEqual([]);
  expect(
    scanMentionTokens("@CON @nul @aux.txt").map((token) => normalizeHandle(token.handle)),
  ).toEqual(["con", "nul", "aux.txt"]);
  expect(scanMentionTokens("@\u0345abc")).toEqual([]);
});

const boundaries: {
  unicodeVersion: string;
  cases: Array<{ name: string; input: string; maxBytes: number; expected: string }>;
} = JSON.parse(
  readFileSync(
    new URL(
      "../../../crates/dohc-engine-domain/tests/shared/name-boundaries.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
it("uses the Unicode version checked by the shared boundary fixtures", () => {
  expect(
    `${process.versions.unicode}.0`,
    "Re-check the shared boundary fixtures in TypeScript and Rust before updating unicodeVersion.",
  ).toBe(boundaries.unicodeVersion);
});
it.each(boundaries.cases)(
  "shares the engine byte boundary: $name",
  ({ input, maxBytes, expected }) => {
    expect(truncateName(input, maxBytes)).toBe(expected);
    expect(nameByteLength(truncateName(input, maxBytes))).toBeLessThanOrEqual(maxBytes);
  },
);
it("loads and truncates at code points when Intl.Segmenter is unavailable", async () => {
  vi.stubGlobal("Intl", { Segmenter: undefined });
  vi.resetModules();
  try {
    const fallback = await import("./names");
    expect(fallback.truncateName("😀😀", 5)).toBe("😀");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("names an account's phone writes by its name as the engine shows it, or Unnamed", () => {
  expect(accountAuthorName("  Ice​ ")).toBe("Ice");
  expect(accountAuthorName("A".repeat(50))).toBe(`${"A".repeat(39)}…`);
  expect(accountAuthorName("​")).toBe("Unnamed");
  expect(accountAuthorName(null)).toBe("Unnamed");
});

it("accepts only single emoji graphemes and rejects URLs, markup, multi-emoji, and Zalgo spoofs", () => {
  for (const valid of ["🚀", "🎟️", "✈️", "🧾", "1️⃣", "🇯🇵", "🏴󠁧󠁢󠁥󠁮󠁧󠁿", "👨‍👩‍👧‍👦"]) {
    expect(isSingleEmoji(valid), valid).toBe(true);
  }
  for (const invalid of [
    "",
    " ",
    "plane",
    "https://evil.example/icon.png",
    "javascript:alert(1)",
    "data:image/svg+xml,<svg onload=alert(1)/>",
    "<svg></svg>",
    "../icon.svg",
    "🚀🔥",
    "🚀 launch",
    "🚀\u0301",
    "Д\u20E3",
    "🇺",
    "\u202E🚀",
    "🚀\n",
    "🚀".repeat(33),
  ]) {
    expect(isSingleEmoji(invalid), JSON.stringify(invalid)).toBe(false);
  }
});
