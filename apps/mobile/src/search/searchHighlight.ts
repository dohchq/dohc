/** A run of a search hit's text, and whether it matches a word of the query. */
export interface MatchSegment {
  readonly text: string;
  readonly match: boolean;
}

const escapeRegExp = (term: string) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const MAX_TERMS = 16;

/** Compiles a case-insensitive matcher for a query's words, or null when the query is blank. */
export function compileMatchPattern(query: string): RegExp | null {
  const unique = new Set<string>();
  for (const term of query.trim().split(/\s+/)) {
    if (!term) continue;
    unique.add(term.toLowerCase());
    if (unique.size >= MAX_TERMS) break;
  }
  if (unique.size === 0) return null;
  // Longer words first, so a word that starts another doesn't cut its match short.
  const words = [...unique].sort((a, b) => b.length - a.length).map(escapeRegExp);
  return new RegExp(`(${words.join("|")})`, "iu");
}

/**
 * Splits `text` into the runs that match `query` (or a pre-compiled pattern), case-insensitively, and the runs between
 * them. A blank query or null pattern matches nothing.
 */
export function splitMatchSegments(
  text: string,
  query: string | RegExp | null,
): readonly MatchSegment[] {
  const pattern = typeof query === "string" ? compileMatchPattern(query) : query;
  if (!pattern) return [{ text, match: false }];
  // Splitting on a capture group keeps each match, at the odd indices.
  return text
    .split(pattern)
    .flatMap((part, index) => (part ? [{ text: part, match: index % 2 === 1 }] : []));
}
