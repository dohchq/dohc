// Matches the desktop's heading anchor allocation (apps/desktop/src/workspaces/workspaceHeadings.ts):
// NFC-normalized, lower-cased, keeping Unicode letters/numbers/combining marks plus `_` and `-`, with a deterministic
// FNV-1a `section-<hash>` fallback for symbol/emoji-only headings and `-1`, `-2`, ... suffixes on repeated headings.

const headingText = (text: string) => text.trim().normalize("NFC").toLowerCase();

/** A heading's base anchor: `my_var notes!` is `my_var-notes`; symbol/emoji-only headings hash to `section-<fnv1a>`. */
export function headingSlug(text: string): string {
  const visible = headingText(text);
  const slug = visible.replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, "").replace(/\s+/g, "-");
  if (slug) return slug;
  if (!visible) return "section";
  let hash = 0x811c9dc5;
  for (const character of visible) {
    hash ^= character.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 0x01000193);
  }
  return `section-${(hash >>> 0).toString(36)}`;
}

/** Index of the heading matching `rawHeading` (desktop anchor including `-1`/`-2` duplicates, or plain text), or -1. */
export function matchHeadingIndex(headings: readonly string[], rawHeading: string): number {
  const wanted = headingText(rawHeading.replace(/^#/, ""));
  if (!wanted) return -1;
  // The desktop strips Markdown punctuation and tag-like text before allocating duplicate suffixes.
  const desktop = headings.map((text) => text.replace(/<[^>]+>/g, "").replace(/[*_~]/g, ""));
  const byDesktop = anchorsFor(desktop).indexOf(wanted);
  if (byDesktop >= 0) return byDesktop;
  const anchors = anchorsFor(headings);
  const byAnchor = anchors.indexOf(wanted);
  if (byAnchor >= 0) return byAnchor;
  const byText = headings.findIndex((text) => headingText(text) === wanted);
  return byText >= 0 ? byText : anchors.indexOf(headingSlug(wanted));
}

function anchorsFor(headings: readonly string[]) {
  const counts = new Map<string, number>();
  const used = new Set<string>();
  return headings.map((text) => {
    const base = headingSlug(text);
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    let suffix = seen;
    let anchor = suffix === 0 ? base : `${base}-${suffix}`;
    while (used.has(anchor)) {
      suffix += 1;
      anchor = `${base}-${suffix}`;
    }
    used.add(anchor);
    return anchor;
  });
}
