// Pure content-search result model. Streamed batches fold into
// grouped-by-file results; everything here is unit-testable without React or
// Electron. The renderer never re-executes the pattern: highlighting comes
// only from each entry's matchStart/matchEnd offsets.

import type {
  SearchResultsEvent,
  SearchResultsEventEntry,
} from "../../../../desktop/src/ipc/bridgeContract";
import { stripMarkdown } from "../../../../desktop/src/renderer/markdown/stripMarkdown";

export interface SearchGroup {
  path: string;
  entries: SearchResultsEventEntry[];
}

export interface SearchModel {
  // The id of the search these results belong to; batches with any other id
  // are stale (a superseded search's stragglers) and must be dropped.
  searchId: string | null;
  // The query these results answer. The input can already hold the next
  // one while its search waits out the debounce, so an empty result names
  // this query, never the input's.
  query: string;
  status: "idle" | "searching" | "updating" | "complete";
  limitHit: boolean;
  groups: SearchGroup[];
  totalMatches: number;
  // Set when a batch carries a fail-closed/degraded notice (e.g. a broken
  // workspace policy file paused search): the panel shows it so an empty
  // result is explained, never silently blank.
  notice: string | null;
}

export function idleSearchModel(): SearchModel {
  return {
    searchId: null,
    query: "",
    status: "idle",
    limitHit: false,
    groups: [],
    totalMatches: 0,
    notice: null,
  };
}

export function beginSearch(searchId: string, query: string): SearchModel {
  return {
    searchId,
    query,
    status: "searching",
    limitHit: false,
    groups: [],
    totalMatches: 0,
    notice: null,
  };
}

// Folds one streamed batch into the model. Stale batches (searchId mismatch,
// including batches arriving while idle) return the same model reference —
// the caller can use identity to skip work. Entries append grouped by file in
// arrival order; only touched groups are cloned so memoized group components
// skip re-rendering on every later batch.
export function applyBatch(model: SearchModel, batch: SearchResultsEvent): SearchModel {
  if (model.searchId === null || batch.searchId !== model.searchId) return model;
  if (model.status === "complete") return model;
  let groups = model.groups;
  if (batch.entries.length > 0) {
    groups = [...model.groups];
    const indexByPath = new Map(groups.map((group, index) => [group.path, index]));
    const touched = new Set<number>();
    for (const entry of batch.entries) {
      let index = indexByPath.get(entry.path);
      if (index === undefined) {
        index = groups.length;
        groups.push({ path: entry.path, entries: [] });
        indexByPath.set(entry.path, index);
        touched.add(index);
      } else if (!touched.has(index)) {
        // First touch this batch: clone so the previous render's array stays
        // immutable (memo identity for untouched groups is preserved).
        groups[index] = { ...groups[index], entries: [...groups[index].entries] };
        touched.add(index);
      }
      groups[index].entries.push(entry);
    }
  }
  return {
    searchId: model.searchId,
    query: model.query,
    status: batch.done ? "complete" : "searching",
    limitHit: model.limitHit || batch.limitHit,
    groups,
    totalMatches: model.totalMatches + batch.entries.length,
    notice: batch.notice ?? model.notice,
  };
}

interface FlatSearchEntry {
  path: string;
  entry: SearchResultsEventEntry;
  groupIndex: number;
  entryIndex: number;
}

// Rendered-row bound per group (performance, not policy): a short query on
// prose can put hundreds of matches in one file, and committing them all in
// one render is a keystroke-budget long task. Groups over the bound render a
// "show more" affordance; expanding is per group.
export const GROUP_PREVIEW_ROWS = 20;

// Rendered-GROUP bound (same budget): a query matching once per file across
// thousands of files would otherwise mount thousands of group headers while
// batches stream in. The view renders the first window of groups and a
// "show more files" tail extends it; the model always holds everything (the
// summary and cap notice count the full result set).
export const GROUP_WINDOW_STEP = 100;

// The entries a group actually shows: all of them when expanded (or small),
// the first GROUP_PREVIEW_ROWS otherwise.
export function groupVisibleEntries(
  group: SearchGroup,
  showAll: boolean,
): SearchResultsEventEntry[] {
  return showAll || group.entries.length <= GROUP_PREVIEW_ROWS
    ? group.entries
    : group.entries.slice(0, GROUP_PREVIEW_ROWS);
}

// The keyboard-navigation order: every visible entry in arrival order —
// collapsed groups contribute nothing, truncated groups contribute their
// preview window. What you see is exactly what you step through.
export function visibleFlatEntries(
  groups: SearchGroup[],
  collapsed: ReadonlySet<string>,
  showAllGroups: ReadonlySet<string>,
): FlatSearchEntry[] {
  const flat: FlatSearchEntry[] = [];
  for (let groupIndex = 0; groupIndex < groups.length; groupIndex++) {
    const group = groups[groupIndex];
    if (collapsed.has(group.path)) continue;
    const visible = groupVisibleEntries(group, showAllGroups.has(group.path));
    for (let entryIndex = 0; entryIndex < visible.length; entryIndex++) {
      flat.push({ path: group.path, entry: visible[entryIndex], groupIndex, entryIndex });
    }
  }
  return flat;
}

// A Markdown or chat row shows the line as text: a leading block marker
// (heading, list, to-do, quote) and indentation are dropped when the match
// lies past them. Other files show the line as written. The row splits the rest around the match, so it can shrink the lead
// first and keep the match in view at any width.

const BLOCK_MARKER = /^\s*(?:#{1,6}\s+|>\s?|(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)?/;

const MARKDOWN_PATH = /\.(?:md|markdown)$/i;

export function previewForRow(entry: {
  path: string;
  surface?: "file" | "chat";
  preview: string;
  matchStart: number;
  matchEnd: number;
}): {
  lead: string;
  match: string;
  tail: string;
} {
  const markdown = entry.surface === "chat" || MARKDOWN_PATH.test(entry.path);
  const marker = markdown ? (BLOCK_MARKER.exec(entry.preview)?.[0].length ?? 0) : 0;
  const cut = marker <= entry.matchStart ? marker : 0;
  const raw = {
    lead: entry.preview.slice(cut, entry.matchStart),
    match: entry.preview.slice(entry.matchStart, entry.matchEnd),
    tail: entry.preview.slice(entry.matchEnd),
  };
  if (!markdown) return raw;
  const linked = unwrapPageLinks(
    raw.lead + raw.match + raw.tail,
    raw.lead.length,
    raw.lead.length + raw.match.length,
  );
  const stripped = stripMarkdown(linked.text, [{ start: linked.start, end: linked.end }]);
  const kept = stripped.atoms[0];
  if (!kept) return raw;
  const text = stripped.text.trimStart();
  const shift = stripped.text.length - text.length;
  if (shift > kept.start) return raw;
  return {
    lead: text.slice(0, kept.start - shift),
    match: text.slice(kept.start - shift, kept.end - shift),
    tail: text.slice(kept.end - shift),
  };
}

// micromark reads dohc's page links as plain text. Code spans and escaped
// openers stay as written.
const PAGE_LINK =
  /(?<=(?:^|[^\\])(?:\\\\)*)(?:(?<!(?:^|[^\\])(?:\\\\)*`)(`+)[^`][\s\S]*?(?<!`)\1(?!`)|\[\[((?:\\.|\](?!\])|[^\\\]|])+)(?:\|((?:\\.|\](?!\])|[^\\\]])+))?\]\])/g;

function unwrapPageLinks(
  source: string,
  start: number,
  end: number,
): { text: string; start: number; end: number } {
  let text = "";
  let from = 0;
  let shift = 0;
  let matchShift = 0;
  for (const link of source.matchAll(PAGE_LINK)) {
    if (link[1]) continue;
    const at = link.index;
    const close = at + link[0].length;
    const shown = link[3] ?? link[2];
    const shownAt = close - 2 - shown.length;
    const inside = start >= shownAt && end <= shownAt + shown.length;
    if (start < close && end > at && !inside) continue;
    text += source.slice(from, at) + shown;
    from = close;
    if (inside) matchShift = shift + shownAt - at;
    else if (start >= close) matchShift = shift + link[0].length - shown.length;
    shift += link[0].length - shown.length;
  }
  return { text: text + source.slice(from), start: start - matchShift, end: end - matchShift };
}

// Wrap-around selection move (CommandPalette semantics). -1 means "nothing
// selected": the first ArrowDown lands on 0, the first ArrowUp on the last.
export function moveSearchSelection(current: number, delta: number, count: number): number {
  if (count === 0) return -1;
  if (current < 0) return delta >= 0 ? 0 : count - 1;
  return (current + delta + count) % count;
}
