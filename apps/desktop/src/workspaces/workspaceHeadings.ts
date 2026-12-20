export interface WorkspaceHeading {
  text: string;
  level: number;
  anchor: string;
  occurrence: number;
  line: number;
  startOffset: number;
  contentStartOffset: number;
  endOffset: number;
}

export interface WorkspaceHeadingRecord {
  text: string;
  level: number;
  anchor: string;
  occurrence: number;
  line: number;
}

const MAX_HEADING_RECORDS = 2_000;
const MAX_HEADING_TEXT_LENGTH = 300;
const MAX_HEADING_ANCHOR_LENGTH = 400;

interface PendingHeading extends Omit<WorkspaceHeading, "anchor" | "occurrence" | "endOffset"> {}

export interface WorkspaceHeadingAnchor {
  anchor: string;
  anchorBase: string;
  occurrence: number;
}

interface WorkspaceHeadingAnchorCandidate {
  anchor: string;
  text: string;
  occurrence: number;
}

function visibleHeadingText(value: string): string {
  return value
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[([^\]\n]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]\n]+)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/[*_~]/g, "")
    .replace(/\\([\\`*{}[\]#+\-.!_>~|<])/g, "$1")
    .trim();
}

// Matches GitHub-style heading anchors closely enough for the Markdown forms
// dohc emits: lower-case, punctuation removed, whitespace collapsed to '-'.
// Unicode letters and numbers remain readable instead of being transliterated.
export function headingAnchorBase(text: string): string {
  const visible = visibleHeadingText(text).normalize("NFC").toLocaleLowerCase();
  const slug = visible.replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, "").replace(/\s+/g, "-");
  if (slug) return slug;

  // Emoji- and punctuation-only headings are still valid Markdown headings.
  // Give them a deterministic, non-empty identity instead of the empty anchor;
  // duplicates continue through the normal `-1`, `-2`, ... occurrence path.
  let hash = 0x811c9dc5;
  for (const character of visible) {
    hash ^= character.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 0x01000193);
  }
  return visible ? `section-${(hash >>> 0).toString(36)}` : "section";
}

/** Allocate document-wide unique anchors while preserving each heading's
 * duplicate ordinal within its own base. A literal `foo-1` heading may occupy
 * the suffix that the second `foo` would normally use, so suffix candidates
 * must also be checked against every anchor already allocated. */
export function allocateWorkspaceHeadingAnchors(
  headings: readonly { text: string }[],
): WorkspaceHeadingAnchor[] {
  const baseOccurrences = new Map<string, number>();
  const usedAnchors = new Set<string>();

  return headings.map((heading) => {
    const anchorBase = headingAnchorBase(heading.text);
    const occurrence = baseOccurrences.get(anchorBase) ?? 0;
    baseOccurrences.set(anchorBase, occurrence + 1);

    let suffix = occurrence;
    let anchor = suffix === 0 ? anchorBase : `${anchorBase}-${suffix}`;
    while (usedAnchors.has(anchor)) {
      suffix += 1;
      anchor = `${anchorBase}-${suffix}`;
    }
    usedAnchors.add(anchor);
    return { anchor, anchorBase, occurrence };
  });
}

/** Resolve a heading anchor to its heading. A literal-base occurrence takes
 * priority over reading a trailing `-${occurrence}` as an allocated suffix, so
 * a real repeated `foo-1` heading is never remapped to a repeated `foo`. */
export function resolveWorkspaceHeadingAnchorTarget<
  Heading extends WorkspaceHeadingAnchorCandidate,
>(headings: readonly Heading[], target: { anchor: string; occurrence?: number }): Heading | null {
  let anchor = target.anchor;
  try {
    anchor = decodeURIComponent(anchor);
  } catch {
    // Keep malformed percent escapes literal.
  }

  const occurrence = target.occurrence;
  const canonical = headings.find(
    (heading) =>
      heading.anchor === anchor && (occurrence === undefined || heading.occurrence === occurrence),
  );
  if (canonical) return canonical;
  // A link written with the heading's own words, as `[[Roadmap#Next steps]]`, names its anchor.
  if (occurrence === undefined) {
    const words = anchor.trim();
    if (!words) return null;
    const base = headingAnchorBase(words);
    return (
      headings.find((heading) => heading.text === words) ??
      headings.find((heading) => headingAnchorBase(heading.text) === base) ??
      headings.find((heading) => heading.anchor === base) ??
      null
    );
  }

  const literalBase = headings.find(
    (heading) => headingAnchorBase(heading.text) === anchor && heading.occurrence === occurrence,
  );
  if (literalBase) return literalBase;

  // Anchors are allocated globally unique: the Nth repeat of a heading gets
  // `<base>-N` unless a literal heading already holds that anchor, in which
  // case the repeat is pushed to the next free suffix. A link minted from the
  // repeat's own occurrence therefore still names `<base>-<occurrence>`, and
  // resolves to the heading whose text base matches at that occurrence.
  if (occurrence <= 0) return null;
  const allocatedSuffix = `-${occurrence}`;
  if (!anchor.endsWith(allocatedSuffix)) return null;
  const allocatedBase = anchor.slice(0, -allocatedSuffix.length);
  if (!allocatedBase) return null;
  return (
    headings.find(
      (heading) =>
        headingAnchorBase(heading.text) === allocatedBase && heading.occurrence === occurrence,
    ) ?? null
  );
}

function lineRecords(
  markdown: string,
): Array<{ text: string; line: number; offset: number; end: number }> {
  const records: Array<{ text: string; line: number; offset: number; end: number }> = [];
  let offset = 0;
  const lines = markdown.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const text = lines[index] ?? "";
    const newlineLength = markdown.startsWith("\r\n", offset + text.length)
      ? 2
      : markdown.startsWith("\n", offset + text.length)
        ? 1
        : 0;
    records.push({ text, line: index + 1, offset, end: offset + text.length + newlineLength });
    offset += text.length + newlineLength;
  }
  return records;
}

function canBeSetextHeadingText(value: string): boolean {
  // A setext underline can only promote paragraph text. Lines that already
  // open another block (a quote or list item) are not paragraph text at this
  // level, so treating them as headings would invent headings for common
  // `- item\n---` and `> quote\n---` sequences.
  return !/^[ \t]{0,3}(?:>|[-+*](?:[ \t]+|$)|\d{1,9}[.)](?:[ \t]+|$))/u.test(value);
}

export function extractWorkspaceHeadings(markdown: string): WorkspaceHeading[] {
  const lines = lineRecords(markdown);
  const pending: PendingHeading[] = [];
  let fence: { marker: "`" | "~"; length: number } | null = null;

  for (let index = 0; index < lines.length; index += 1) {
    const row = lines[index]!;
    const fenceMatch = row.text.match(/^[ \t]{0,3}(`{3,}|~{3,})(.*)$/);
    if (fenceMatch?.[1]) {
      const marker = fenceMatch[1][0] as "`" | "~";
      const remainder = fenceMatch[2] ?? "";
      // CommonMark forbids a backtick anywhere in a backtick fence's info
      // string. A tilde fence may contain backticks. This restriction applies
      // only to OPENERS; while inside a fence, marker-looking content remains
      // inert and only a whitespace-only matching run can close it.
      const validOpener = marker === "~" || !remainder.includes("`");
      if (fence || validOpener) {
        if (!fence) fence = { marker, length: fenceMatch[1].length };
        else if (
          marker === fence.marker &&
          fenceMatch[1].length >= fence.length &&
          /^[ \t]*$/.test(remainder)
        ) {
          fence = null;
        }
        continue;
      }
    }
    if (fence || /^(?: {4}|\t)/.test(row.text)) continue;

    const atx = row.text.match(/^[ \t]{0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/);
    if (atx?.[1] && atx[2]) {
      const text = visibleHeadingText(atx[2]);
      if (text) {
        pending.push({
          text,
          level: atx[1].length,
          line: row.line,
          startOffset: row.offset,
          contentStartOffset: row.end,
        });
      }
      continue;
    }

    const underline = lines[index + 1];
    if (!underline || row.text.trim().length === 0 || !canBeSetextHeadingText(row.text)) continue;
    const setext = underline.text.match(/^[ \t]{0,3}(=+|-+)[ \t]*$/);
    if (!setext?.[1]) continue;
    const text = visibleHeadingText(row.text.trim());
    if (!text) continue;
    pending.push({
      text,
      level: setext[1][0] === "=" ? 1 : 2,
      line: row.line,
      startOffset: row.offset,
      contentStartOffset: underline.end,
    });
    index += 1;
  }

  const anchors = allocateWorkspaceHeadingAnchors(pending);
  return pending.map((heading, index) => {
    const identity = anchors[index]!;
    const nextBoundary = pending
      .slice(index + 1)
      .find((candidate) => candidate.level <= heading.level)?.startOffset;
    return {
      ...heading,
      anchor: identity.anchor,
      occurrence: identity.occurrence,
      endOffset: nextBoundary ?? markdown.length,
    };
  });
}

export function workspaceHeadingRecords(
  headings: readonly WorkspaceHeading[],
): WorkspaceHeadingRecord[] {
  const records: WorkspaceHeadingRecord[] = [];
  for (const heading of headings) {
    if (records.length >= MAX_HEADING_RECORDS) break;
    // An altered anchor would no longer navigate to the real Markdown
    // heading, so omit unrepresentable anchors instead of returning a broken
    // mention target. Display text can be safely bounded independently.
    if (heading.anchor.length > MAX_HEADING_ANCHOR_LENGTH) continue;
    const text = heading.text.slice(0, MAX_HEADING_TEXT_LENGTH).trimEnd();
    if (!text) continue;
    records.push({
      text,
      level: heading.level,
      anchor: heading.anchor,
      occurrence: heading.occurrence,
      line: heading.line,
    });
  }
  return records;
}

export function findWorkspaceHeading(
  headings: readonly WorkspaceHeading[],
  input: { anchor?: string; text?: string; occurrence?: number },
): WorkspaceHeading | null {
  if (input.anchor) {
    const anchorMatch = resolveWorkspaceHeadingAnchorTarget(headings, {
      anchor: input.anchor,
      occurrence: input.occurrence,
    });
    if (anchorMatch) return anchorMatch;
  }
  if (input.text) {
    const normalized = input.text.trim().toLocaleLowerCase();
    const matches = headings.filter(
      (heading) => heading.text.trim().toLocaleLowerCase() === normalized,
    );
    return matches[input.occurrence ?? 0] ?? null;
  }
  return null;
}
