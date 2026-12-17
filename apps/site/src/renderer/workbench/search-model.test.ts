import { describe, expect, it } from "vitest";
import type {
  SearchResultsEvent,
  SearchResultsEventEntry,
} from "../../../../desktop/src/ipc/bridgeContract";
import {
  applyBatch,
  beginSearch,
  GROUP_PREVIEW_ROWS,
  groupVisibleEntries,
  idleSearchModel,
  moveSearchSelection,
  visibleFlatEntries,
  previewForRow,
} from "./search-model";

function entry(path: string, line = 1): SearchResultsEventEntry {
  return { path, line, column: 1, preview: `match in ${path}:${line}`, matchStart: 0, matchEnd: 5 };
}

function batch(overrides: Partial<SearchResultsEvent>): SearchResultsEvent {
  return { searchId: "s1", entries: [], done: false, limitHit: false, ...overrides };
}

describe("applyBatch", () => {
  it("groups streamed entries by file in arrival order", () => {
    let model = beginSearch("s1", "needle");
    model = applyBatch(model, batch({ entries: [entry("a.md", 1), entry("b.md", 2)] }));
    model = applyBatch(model, batch({ entries: [entry("a.md", 9)], done: true }));
    expect(model.groups.map((g) => g.path)).toEqual(["a.md", "b.md"]);
    expect(model.groups[0].entries.map((e) => e.line)).toEqual([1, 9]);
    expect(model.totalMatches).toBe(3);
    expect(model.status).toBe("complete");
  });

  it("Drops stale batches: a superseded search's stragglers never corrupt results", () => {
    let model = beginSearch("s2", "needle");
    const stale = applyBatch(model, batch({ searchId: "s1", entries: [entry("old.md")] }));
    expect(stale).toBe(model); // same reference — identity says "ignored"
    model = applyBatch(model, batch({ searchId: "s2", entries: [entry("new.md")] }));
    expect(model.groups.map((g) => g.path)).toEqual(["new.md"]);
    expect(applyBatch(model, batch({ searchId: "s1", done: true })).status).toBe("searching");
  });

  it("ignores batches while idle and after completion", () => {
    const idle = idleSearchModel();
    expect(applyBatch(idle, batch({ entries: [entry("a.md")] }))).toBe(idle);
    let model = beginSearch("s1", "needle");
    model = applyBatch(model, batch({ done: true }));
    expect(applyBatch(model, batch({ entries: [entry("late.md")] }))).toBe(model);
  });

  it("carries a fail-closed notice and keeps it once set", () => {
    let model = beginSearch("s1", "needle");
    expect(model.notice).toBeNull();
    model = applyBatch(
      model,
      batch({ entries: [], done: true, notice: "Search paused: policy error" }),
    );
    expect(model.notice).toBe("Search paused: policy error");
    expect(beginSearch("s2", "needle").notice).toBeNull();
  });
});

describe("visibleFlatEntries", () => {
  const none = new Set<string>();
  const groups = [
    { path: "a.md", entries: [entry("a.md", 1), entry("a.md", 2)] },
    { path: "b.md", entries: [entry("b.md", 3)] },
  ];

  it("truncates large groups to the preview window until shown-all (long-task bound)", () => {
    const big = {
      path: "big.md",
      entries: Array.from({ length: GROUP_PREVIEW_ROWS + 30 }, (_, i) => entry("big.md", i + 1)),
    };
    expect(groupVisibleEntries(big, false)).toHaveLength(GROUP_PREVIEW_ROWS);
    expect(groupVisibleEntries(big, true)).toHaveLength(GROUP_PREVIEW_ROWS + 30);
    expect(groupVisibleEntries(groups[0], false)).toHaveLength(2);
    expect(visibleFlatEntries([big], none, none)).toHaveLength(GROUP_PREVIEW_ROWS);
    expect(visibleFlatEntries([big], none, new Set(["big.md"]))).toHaveLength(
      GROUP_PREVIEW_ROWS + 30,
    );
  });
});

describe("previewForRow", () => {
  it("drops a leading Markdown block marker before the match", () => {
    const cases = [
      ["## Budget notes", "Budget"],
      ["  - [x] Book the ryokan", "Book"],
      ["> Joy: if it rains", "Joy"],
      ["12. Ask Ana", "Ask"],
    ] as const;
    for (const [preview, word] of cases) {
      const at = preview.indexOf(word);
      const entry = { path: "notes.md", preview, matchStart: at, matchEnd: at + word.length };
      expect(previewForRow(entry)).toEqual({
        lead: "",
        match: word,
        tail: preview.slice(at + word.length),
      });
    }
  });

  it("shows a Markdown line as plain text with the match where it lands", () => {
    const cases = [
      ["Pack **Kyoto** maps", "Kyoto", ["Pack ", "Kyoto", " maps"]],
      ["**Pack** for Kyoto", "Kyoto", ["Pack for ", "Kyoto", ""]],
      ["Run `pnpm dev` now", "pnpm", ["Run ", "pnpm", " dev now"]],
      ["See [Kyoto guide](https://example.com/guide)", "Kyoto", ["See ", "Kyoto", " guide"]],
      ["![Kyoto map](map.png) here", "Kyoto", ["", "Kyoto", " map here"]],
      ["See [[Trip to Kyoto]] first", "Kyoto", ["See Trip to ", "Kyoto", " first"]],
      ["See [[trip|Kyoto plan]] and [[Osaka]]", "Kyoto", ["See ", "Kyoto", " plan and Osaka"]],
      ["[[Osaka]] then Kyoto", "Kyoto", ["Osaka then ", "Kyoto", ""]],
      ["See [[notes/plan|Plan \\]\\] Kyoto]] here", "Kyoto", ["See Plan ]] ", "Kyoto", " here"]],
      ["Type `[[trip|Kyoto plan]]` to link", "Kyoto", ["Type [[trip|", "Kyoto", " plan]] to link"]],
      ["Use \\` then `[[trip|Kyoto plan]]`.", "Kyoto", ["Use ` then [[trip|", "Kyoto", " plan]]."]],
      ["Use \\` by [[trip|Kyoto plan]] and \\`", "Kyoto", ["Use ` by ", "Kyoto", " plan and `"]],
      ["Use \\``[[trip|Kyoto plan]]` here.", "Kyoto", ["Use `[[trip|", "Kyoto", " plan]] here."]],
      ["See \\[[Kyoto]] as typed", "Kyoto", ["See [[", "Kyoto", "]] as typed"]],
      ["| Fri | Kyoto | $180 |", "Kyoto", ["Fri · ", "Kyoto", " · $180 "]],
      ["- **Kyoto** day", "Kyoto", ["", "Kyoto", " day"]],
    ] as const;
    for (const [preview, word, [lead, match, tail]] of cases) {
      const at = preview.indexOf(word);
      const entry = { path: "notes.md", preview, matchStart: at, matchEnd: at + word.length };
      expect(previewForRow(entry), preview).toEqual({ lead, match, tail });
    }
  });
});

describe("moveSearchSelection", () => {
  it("wraps both directions and handles empty lists", () => {
    expect(moveSearchSelection(4, 1, 5)).toBe(0);
    expect(moveSearchSelection(0, -1, 5)).toBe(4);
    expect(moveSearchSelection(2, 1, 5)).toBe(3);
    expect(moveSearchSelection(0, 1, 0)).toBe(-1);
  });
});
