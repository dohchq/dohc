// Matches the desktop's heading anchor allocation (apps/desktop/src/workspaces/workspaceHeadings.ts):
// NFC-normalized, lower-cased, keeping Unicode letters/numbers/combining marks plus `_` and `-`, with `-1`, `-2`, ...
// suffixes on repeated headings.

const headingText = (text: string) =>
  text.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();

/** A heading's base anchor: `my_var notes!` is `my_var-notes`. */
export const headingSlug = (text: string): string =>
  headingText(text)
    .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, "")
    .replace(/\s+/g, "-");

/** Index of the heading matching `rawHeading` (desktop anchor including `-1`/`-2` duplicates, or plain text), or -1. */
export function matchHeadingIndex(headings: readonly string[], rawHeading: string): number {
  const wanted = headingText(rawHeading.replace(/^#/, ""));
  if (!wanted) return -1;
  const counts = new Map<string, number>();
  const used = new Set<string>();
  const anchors = headings.map((text) => {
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
  const byAnchor = anchors.indexOf(wanted);
  if (byAnchor >= 0) return byAnchor;
  const byText = headings.findIndex((text) => headingText(text) === wanted);
  if (byText >= 0) return byText;
  const wantedSlug = headingSlug(wanted);
  return wantedSlug ? anchors.indexOf(wantedSlug) : -1;
}
