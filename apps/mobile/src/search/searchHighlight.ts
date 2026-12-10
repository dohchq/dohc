/** A run of a search hit's text, and whether it matches a word of the query. */
export interface MatchSegment {
  readonly text: string;
  readonly match: boolean;
}

const escapeRegExp = (term: string) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const MAX_TERMS = 16;

/**
 * Splits `text` into the runs that match a word of `query`, case-insensitively, and the runs between them. A blank query
 * matches nothing.
 */
export function splitMatchSegments(text: string, query: string): readonly MatchSegment[] {
  const unique = new Set<string>();
  for (const term of query.trim().split(/\s+/)) {
    if (!term) continue;
    unique.add(term.toLowerCase());
    if (unique.size >= MAX_TERMS) break;
  }
  if (unique.size === 0) return [{ text, match: false }];
  // Longer words first, so a word that starts another doesn't cut its match short.
  const words = [...unique].sort((a, b) => b.length - a.length).map(escapeRegExp);
  // Splitting on a capture group keeps each match, at the odd indices.
  return text
    .split(new RegExp(`(${words.join("|")})`, "iu"))
    .flatMap((part, index) => (part ? [{ text: part, match: index % 2 === 1 }] : []));
}
