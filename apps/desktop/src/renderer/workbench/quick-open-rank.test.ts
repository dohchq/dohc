import { describe, expect, it } from "vitest";
import {
  foldWithOrigins,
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

  it("drops a non-match (not even a subsequence)", () => {
    expect(rank("zzz", ["docs/notes.md"])).toEqual([]);
  });

  it("leaves accents out, whether é is one character or two", () => {
    const composed = "cv/Résumé.md";
    const decomposed = "cv/Re\u0301sume\u0301.md";
    expect(rank("resume", [decomposed, "notes.md", composed])).toEqual([composed, decomposed]);
    // An accent ties with its plain letter, and the shorter path leads as in any tie.
    expect(rank("résumé", ["cv/resume-2.md", composed])).toEqual([composed, "cv/resume-2.md"]);
    expect(rank("cafe", ["Café.md"])).toEqual(["Café.md"]);
    // Kana voicing is a different letter, not an accent.
    expect(rank("か", ["が.md"])).toEqual([]);
  });

  it("maps a folded match back to the characters it came from", () => {
    const decomposed = "Re\u0301sume\u0301";
    const { folded, origins } = foldWithOrigins(decomposed);
    expect(folded).toBe("resume");
    // "sum" is 2..5 folded and 3..6 in the name.
    expect(decomposed.slice(origins[2], origins[5])).toBe("sum");
    // The last "e" takes its accent with it.
    expect(decomposed.slice(origins[5], origins[6])).toBe("e\u0301");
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

  it("boosts recent files within a tier, most recent first", () => {
    const paths = ["a/note-c.md", "a/note-b.md", "a/note-a.md"];
    const ranked = rank("note", paths, {
      recent: ["a/note-b.md", "a/note-c.md"],
      pinned: [],
    });
    expect(ranked).toEqual(["a/note-b.md", "a/note-c.md", "a/note-a.md"]);
  });

  it("recency never beats a better tier", () => {
    const ranked = rank("note", ["notes.md", "docs/keynotes.md"], {
      recent: ["docs/keynotes.md"],
      pinned: [],
    });
    expect(ranked).toEqual(["notes.md", "docs/keynotes.md"]);
  });

  it("ties break by shorter path then alphabetical; non-matches drop", () => {
    const ranked = rank("note", [
      "deep/dir/notes.md",
      "notes.md",
      "b-notes.md",
      "a-notes.md",
      "zzz.md",
    ]);
    expect(ranked).toEqual(["notes.md", "deep/dir/notes.md", "a-notes.md", "b-notes.md"]);
  });

  it("empty query keeps everything (pinned, then recent, then the rest)", () => {
    const ranked = rank("", ["c.md", "b.md", "a.md"], {
      recent: ["b.md"],
      pinned: ["c.md"],
    });
    expect(ranked).toEqual(["c.md", "b.md", "a.md"]);
  });
});

describe("forgiving quick-open matches", () => {
  const paths = ["reports/q3-budget.md", "reports/q3-plan.md", "notes/meeting.md"];

  it("matches every word of a query in any order", () => {
    expect(rank("q3 budget", paths)).toEqual(["reports/q3-budget.md"]);
    expect(rank("budget q3", paths)).toEqual(["reports/q3-budget.md"]);
    expect(rank("budget ", paths)).toEqual(rank("budget", paths));
    expect(rank("  ", paths)).toEqual(rank("", paths));
  });

  it("keeps a name that contains the spaced query as a name match", () => {
    expect(rank("meeting notes", ["notes/meeting.md", "meeting notes.md"])).toEqual([
      "meeting notes.md",
      "notes/meeting.md",
    ]);
    const spaced = ["Q3 Budget.md", "Q3  Budget.md"];
    expect(rank("Q3  Budget", spaced, { recent: [], pinned: ["Q3 Budget.md"] })[0]).toBe(
      "Q3  Budget.md",
    );
    expect(rank("Q3 Budget", spaced, { recent: [], pinned: [] })[0]).toBe("Q3 Budget.md");
  });

  it("forgives one swapped, missing, extra, or wrong letter in a word of five or more", () => {
    for (const query of ["bugdet", "budgt", "budgett", "nudget", "q3 bugdet"]) {
      expect(rank(query, paths), query).toEqual(["reports/q3-budget.md"]);
    }
    expect(rank("bdu", ["budget.md"])).toEqual([]);
    expect(rank("nute", ["note.md"])).toEqual([]);
  });

  it("forgives one typo per query, not one per word", () => {
    expect(rank("bugdet roadmap", ["budget-roadmap.md"])).toEqual(["budget-roadmap.md"]);
    expect(rank("bugdet raodmap", ["budget-roadmap.md"])).toEqual([]);
  });

  it("ranks a slip in a name word between real matches and scattered letters", () => {
    expect(
      rank("budgte", ["b-u-d-g-t-e.md", "budget.md", "x/budgte-notes.md"], {
        recent: [],
        pinned: ["b-u-d-g-t-e.md"],
      }),
    ).toEqual(["x/budgte-notes.md", "budget.md", "b-u-d-g-t-e.md"]);
  });

  it("keeps the intended file first among hundreds of scattered-letter decoys", () => {
    const decoys = Array.from({ length: 300 }, (_, index) => `a/g/n/e/t/s/u/d/g/t-${index}.md`);
    expect(rank("agnets", [...decoys, "AGENTS.md"])[0]).toBe("AGENTS.md");
    expect(rank("budgt", [...decoys, "docs/budget.md"])[0]).toBe("docs/budget.md");
  });

  it("matches picker labels, and leaves scattered letters out when asked", () => {
    expect(queryMatcher("tabel")("table")).not.toBeNull();
    expect(queryMatcher("tabel")("toggle")).toBeNull();
    expect(queryMatcher("test")("bulleted list")).not.toBeNull();
    expect(queryMatcher("test", { scattered: false })("bulleted list")).toBeNull();
  });

  it("ranks names alone without scattered letters when asked", () => {
    const prepared = prepareQuickOpenPaths(
      ["budget/notes.md", "b-u-d-g-e-t.md", "docs/budgte.md", "docs/budget.md"],
      noContext,
    );
    expect(rankPreparedQuickOpenPaths("budget", prepared, 10)).toContain("b-u-d-g-e-t.md");
    expect(rankPreparedQuickOpenPaths("budget", prepared, 10, { scattered: false })).toEqual([
      "docs/budget.md",
      "budget/notes.md",
      "docs/budgte.md",
    ]);
    expect(
      rankPreparedQuickOpenPaths("budget", prepared, 10, { scattered: false, nameOnly: true }),
    ).toEqual(["docs/budget.md", "docs/budgte.md"]);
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
