import { basenameOf } from "../path";
// Quick-open ranking:
// prefix > word-boundary > substring > one typo in a name word > fuzzy
// subsequence; pinned paths lead their tier, recent files are boosted within a
// tier (most recent wins), then shorter paths, then alphabetical.
// Case- and accent-insensitive throughout.

const TIER_BASENAME_PREFIX = 0;
const TIER_WORD_BOUNDARY = 1;
const TIER_SUBSTRING = 2;
const TIER_TYPO = 3;
const TIER_FUZZY = 4;
const TYPO_MIN_LENGTH = 5;

// Lowercase with accents left out, so "resume" finds "Résumé" whether its é is
// one character or e and a combining accent, as macOS often names files.
// Other marks, such as kana voicing, stay.
export function foldCase(text: string): string {
  const lower = text.toLowerCase();
  if (!/[^\x00-\x7f]/.test(lower)) return lower;
  return lower
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .normalize("NFC");
}

// `text` folded, with the letter in `text` each folded character comes from,
// so a match in the folded text marks the whole letters it touches.
const GRAPHEMES = new Intl.Segmenter();
export function foldWithOrigins(text: string): {
  folded: string;
  starts: number[];
  ends: number[];
} {
  let folded = "";
  const starts: number[] = [];
  const ends: number[] = [];
  for (const { segment, index } of GRAPHEMES.segment(text)) {
    const part = foldCase(segment);
    folded += part;
    for (let i = 0; i < part.length; i++) {
      starts.push(index);
      ends.push(index + segment.length);
    }
  }
  return { folded, starts, ends };
}

// Word boundaries: the string start and any position after a separator
// (slash, dash, underscore, dot, space).
function startsAtWordBoundary(haystack: string, needle: string): boolean {
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) {
    if (at === 0 || "/-_. ".includes(haystack[at - 1])) return true;
  }
  return false;
}

function literalTier(query: string, path: string, basename: string): number | null {
  if (query.length === 0) return TIER_SUBSTRING;
  if (basename.startsWith(query)) return TIER_BASENAME_PREFIX;
  if (startsAtWordBoundary(path, query)) return TIER_WORD_BOUNDARY;
  if (path.includes(query)) return TIER_SUBSTRING;
  return null;
}

function lettersLeftOut(needle: string, haystack: string): number {
  let all = 0;
  let allButOne = 1;
  for (let i = 0; i < haystack.length; i++) {
    const char = haystack.charCodeAt(i);
    if (allButOne < needle.length && char === needle.charCodeAt(allButOne)) allButOne += 1;
    if (char === needle.charCodeAt(all) && ++all === needle.length) return 0;
    if (allButOne <= all) allButOne = all + 1;
  }
  return allButOne >= needle.length ? 1 : 2;
}

function sameFrom(text: string, at: number, token: string, from: number): boolean {
  for (let i = from; i < token.length; i++) if (token[i] !== text[at + i - from]) return false;
  return true;
}

function startsWithinOneEdit(text: string, at: number, token: string): boolean {
  let i = 0;
  while (i < token.length && token[i] === text[at + i]) i++;
  if (i === token.length) return true;
  const j = at + i;
  return (
    sameFrom(text, j + 1, token, i + 1) ||
    sameFrom(text, j, token, i + 1) ||
    sameFrom(text, j + 1, token, i) ||
    (token[i] === text[j + 1] && token[i + 1] === text[j] && sameFrom(text, j + 2, token, i + 2))
  );
}

function lacksAtMostOne(token: string, name: string): boolean {
  let lacking = 0;
  for (let i = 0; i < token.length; i++)
    if (!name.includes(token[i]) && ++lacking > 1) return false;
  return true;
}

function nearNameWord(token: string, name: string): boolean {
  if (token.length < TYPO_MIN_LENGTH || !lacksAtMostOne(token, name)) return false;
  for (let at = 0; at < name.length; at++) {
    if ((at === 0 || "/-_. ".includes(name[at - 1])) && startsWithinOneEdit(name, at, token))
      return true;
  }
  return false;
}

function tokensTier(
  tokens: readonly string[],
  text: string,
  name: string,
  cutoff: number,
): number | null {
  let weakest = TIER_BASENAME_PREFIX;
  let typoSpent = false;
  let scattered: string | null = null;
  let scatteredCount = 0;
  for (const token of tokens) {
    const tier = literalTier(token, text, name);
    if (tier !== null) {
      weakest = Math.max(weakest, tier);
      continue;
    }
    const leftOut = cutoff < TIER_FUZZY ? 1 : lettersLeftOut(token, text);
    if (leftOut === 0) {
      scattered = token;
      scatteredCount += 1;
    } else if (leftOut > 1 || typoSpent || cutoff < TIER_TYPO || !nearNameWord(token, name)) {
      return null;
    } else {
      typoSpent = true;
      weakest = Math.max(weakest, TIER_TYPO);
    }
  }
  if (scattered === null) return weakest;
  const slip = scatteredCount === 1 && !typoSpent && nearNameWord(scattered, name);
  return Math.max(weakest, slip ? TIER_TYPO : TIER_FUZZY);
}

export function queryMatcher(
  query: string,
  options: { scattered?: boolean } = {},
): (text: string, name?: string, cutoff?: number) => number | null {
  const whole = query.trim().toLowerCase();
  const tokens = whole.split(/\s+/);
  const loosest = options.scattered === false ? TIER_TYPO : TIER_FUZZY;
  return (text, name = text, cutoff = loosest) => {
    const tier = tokensTier(tokens, text, name, Math.min(cutoff, loosest));
    if (tokens.length === 1 || tier === null || tier === TIER_BASENAME_PREFIX) return tier;
    return Math.min(tier, literalTier(whole, text, name) ?? tier);
  };
}

export interface QuickOpenContext {
  // Most recent first (workbench recentFiles).
  recent: readonly string[];
  pinned: readonly string[];
}

interface PreparedQuickOpenPath {
  path: string;
  lowercasePath: string;
  lowercaseBasename: string;
  pinnedRank: number;
  recentRank: number;
  sourceIndex: number;
}

interface ScoredQuickOpenPath {
  prepared: PreparedQuickOpenPath;
  tier: number;
}

// Build this index only when the file list, pins, or recent files change.
// Queries can then reuse every path-derived value.
export function prepareQuickOpenPaths(
  paths: readonly string[],
  context: QuickOpenContext,
): PreparedQuickOpenPath[] {
  const pinned = new Set(context.pinned);
  const recentRank = new Map(context.recent.map((path, index) => [path, index]));
  return paths.map((path, sourceIndex) => {
    const lowercasePath = foldCase(path);
    return {
      path,
      lowercasePath,
      lowercaseBasename: basenameOf(lowercasePath),
      pinnedRank: pinned.has(path) ? 0 : 1,
      recentRank: recentRank.get(path) ?? Number.MAX_SAFE_INTEGER,
      sourceIndex,
    };
  });
}

function compareCandidate(
  path: PreparedQuickOpenPath,
  tier: number,
  scored: ScoredQuickOpenPath,
): number {
  const other = scored.prepared;
  return (
    tier - scored.tier ||
    path.pinnedRank - other.pinnedRank ||
    path.recentRank - other.recentRank ||
    path.path.length - other.path.length ||
    (path.path < other.path ? -1 : path.path > other.path ? 1 : 0) ||
    // Keep input order for equal paths.
    path.sourceIndex - other.sourceIndex
  );
}

function insertBounded(
  selected: ScoredQuickOpenPath[],
  path: PreparedQuickOpenPath,
  tier: number,
  limit: number,
): void {
  if (selected.length === limit && compareCandidate(path, tier, selected[limit - 1]) >= 0)
    return;
  let low = 0;
  let high = selected.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (compareCandidate(path, tier, selected[middle]) < 0) high = middle;
    else low = middle + 1;
  }
  if (low >= limit) return;
  selected.splice(low, 0, { prepared: path, tier });
  if (selected.length > limit) selected.pop();
}

// Rank a prepared index and retain at most `limit` paths. Non-matching paths
// are excluded. Sort key, in order: match tier → pinned first → recency rank
// (more recent first; the "recent files boosted" rule) → shorter path →
// alphabetical. A finite limit uses bounded insertion, so a query never sorts
// the complete match set.
export function rankPreparedQuickOpenPaths(
  query: string,
  paths: readonly PreparedQuickOpenPath[],
  limit: number,
  options: { scattered?: boolean; nameOnly?: boolean } = {},
): string[] {
  const boundedLimit = Math.max(0, Math.floor(limit));
  if (boundedLimit === 0) return [];

  const match = queryMatcher(foldCase(query), options);
  const selected: ScoredQuickOpenPath[] = [];
  for (const path of paths) {
    const cutoff = selected.length === boundedLimit ? selected[boundedLimit - 1].tier : TIER_FUZZY;
    const text = options.nameOnly ? path.lowercaseBasename : path.lowercasePath;
    const tier = match(text, path.lowercaseBasename, cutoff);
    if (tier === null) continue;
    insertBounded(selected, path, tier, boundedLimit);
  }
  return selected.map((path) => path.prepared.path);
}
