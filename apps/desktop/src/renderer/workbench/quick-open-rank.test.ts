import { describe, expect, it } from "vitest";
import {
  prepareQuickOpenPaths,
  queryMatcher,
  rankPreparedQuickOpenPaths,
  type QuickOpenContext,
} from "./quick-open-rank";

const noContext = { recent: [], pinned: [] };
// QuickOpenPalette ranks with MAX_COMMAND_PALETTE_MATCHES.
const PALETTE_LIMIT = 50;

function rank(
  query: string,
  paths: readonly string[],
  context: QuickOpenContext = noContext,
): string[] {
  return rankPreparedQuickOpenPaths(query, prepareQuickOpenPaths(paths, context), PALETTE_LIMIT);
}

describe("quick-open match tiers", () => {
  it("matches case-insensitively and treats /-_. and space as word boundaries", () => {
    expect(rank("NOTE", ["x/keynotes.md", "docs/Notes-and-more.md"])).toEqual([
      "docs/Notes-and-more.md",
      "x/keynotes.md",
    ]);
    for (const path of [
      "a/x-note.md",
      "a/x_note.md",
      "a/x.note.md",
      "a/x note.md",
      "a/note/y.md",
    ]) {
      expect(rank("note", ["a/xnote.md", path, "long/dir/note.md"]), path).toEqual([
        "long/dir/note.md",
        path,
        "a/xnote.md",
      ]);
    }
  });
});

describe("rankPreparedQuickOpenPaths", () => {
  it("ranks prefix over word-boundary over substring over fuzzy", () => {
    const ranked = rank("note", [
      "docs/keynotes.md",
      "docs/meeting-notes.md",
      "docs/notes.md",
      "nat/omega-thing-e.md",
    ]);
    expect(ranked).toEqual([
      "docs/notes.md",
      "docs/meeting-notes.md",
      "docs/keynotes.md",
      "nat/omega-thing-e.md",
    ]);
  });

  it("ranks an exact name above a pinned weaker match, and pinned paths first within a tier", () => {
    const context = { recent: [], pinned: ["old/keynotes.md", "z/notes-pinned.md"] };
    expect(rank("note", ["notes.md", "old/keynotes.md", "z/notes-pinned.md"], context)).toEqual([
      "z/notes-pinned.md",
      "notes.md",
      "old/keynotes.md",
    ]);
  });
});

describe("forgiving quick-open matches", () => {
  const paths = ["reports/q3-budget.md", "reports/q3-plan.md", "notes/meeting.md"];

  it("forgives one swapped, missing, extra, or wrong letter in a word of five or more", () => {
    for (const query of ["bugdet", "budgt", "budgett", "nudget", "q3 bugdet"]) {
      expect(rank(query, paths), query).toEqual(["reports/q3-budget.md"]);
    }
    expect(rank("bdu", ["budget.md"])).toEqual([]);
    expect(rank("nute", ["note.md"])).toEqual([]);
  });
});

function legacyBasenameOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? path : path.slice(slash + 1);
}

function legacyRankQuickOpenPaths(
  query: string,
  paths: readonly string[],
  context: QuickOpenContext,
): string[] {
  const pinned = new Set(context.pinned);
  const recentRank = new Map(context.recent.map((path, index) => [path, index]));
  const scored: Array<{ path: string; pinned: number; tier: number; recent: number }> = [];
  for (const path of paths) {
    const lowercasePath = path.toLowerCase();
    const tier = queryMatcher(query)(lowercasePath, legacyBasenameOf(lowercasePath));
    if (tier === null) continue;
    scored.push({
      path,
      pinned: pinned.has(path) ? 0 : 1,
      tier,
      recent: recentRank.get(path) ?? Number.MAX_SAFE_INTEGER,
    });
  }
  scored.sort(
    (a, b) =>
      a.tier - b.tier ||
      a.pinned - b.pinned ||
      a.recent - b.recent ||
      a.path.length - b.path.length ||
      (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
  );
  return scored.map((score) => score.path);
}

function seededRandom(seed: number): () => number {
  let value = seed >>> 0;
  return () => {
    value += 0x6d2b79f5;
    let mixed = value;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function randomItem<T>(random: () => number, values: readonly T[]): T {
  return values[Math.floor(random() * values.length)]!;
}

function generatedPath(random: () => number, index: number): string {
  const words = ["alpha", "Beta", "notes", "meeting", "Report", "delta", "xray"];
  const separators = ["-", "_", ".", " "];
  const directories = Array.from({ length: Math.floor(random() * 4) }, () =>
    randomItem(random, words),
  );
  const basename = `${randomItem(random, words)}${randomItem(random, separators)}${randomItem(
    random,
    words,
  )}-${index}.${randomItem(random, ["md", "txt", "json"])}`;
  return [...directories, basename].join("/");
}

describe("incremental quick-open ranking", () => {
  it("matches the legacy full sort across generated workspaces and queries", () => {
    const random = seededRandom(0x51a7c0de);
    for (let workspaceIndex = 0; workspaceIndex < 200; workspaceIndex += 1) {
      const paths: string[] = [];
      const fileCount = Math.floor(random() * 121);
      for (let fileIndex = 0; fileIndex < fileCount; fileIndex += 1) {
        const duplicate = paths.length > 0 && random() < 0.1;
        paths.push(
          duplicate
            ? randomItem(random, paths)
            : generatedPath(random, workspaceIndex * 1_000 + fileIndex),
        );
      }

      const historyEntry = () =>
        paths.length > 0 && random() < 0.9
          ? randomItem(random, paths)
          : generatedPath(random, workspaceIndex + 1_000_000);
      const context = {
        pinned: Array.from({ length: Math.floor(random() * 12) }, historyEntry),
        recent: Array.from({ length: Math.floor(random() * 24) }, historyEntry),
      };
      const sample = paths.length > 0 ? randomItem(random, paths) : "notes.md";
      const lowercaseSample = sample.toLowerCase();
      const name = legacyBasenameOf(lowercaseSample);
      const queries = [
        `${name.slice(0, 2)}${name.slice(3, 4)}${name.slice(2, 3)}${name.slice(4, 7)}`,
        `q${name.slice(1, 7)} note`,
        "",
        randomItem(random, ["note", "REPORT", "beta", "x_r", "a p"]),
        lowercaseSample.slice(0, Math.min(5, lowercaseSample.length)),
        [...lowercaseSample]
          .filter((_, index) => index % 3 === 0)
          .slice(0, 5)
          .join(""),
        `missing-${workspaceIndex}`,
      ];
      const prepared = prepareQuickOpenPaths(paths, context);

      for (const query of queries) {
        const legacy = legacyRankQuickOpenPaths(query, paths, context);
        for (const limit of [1, 7, PALETTE_LIMIT, paths.length]) {
          const message = `workspace ${workspaceIndex}, query ${JSON.stringify(query)}, limit ${limit}`;
          expect(rankPreparedQuickOpenPaths(query, prepared, limit), message).toEqual(
            legacy.slice(0, limit),
          );
        }
      }
    }
  });
});
