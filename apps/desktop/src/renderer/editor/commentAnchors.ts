import type { Node as ProseMirrorNode } from "@tiptap/pm/model";

type TextIndex = {
  text: string;
  runs: { start: number; pos: number; length: number }[];
};

function textIndex(doc: ProseMirrorNode): TextIndex {
  const chunks: string[] = [];
  const runs: TextIndex["runs"] = [];
  let length = 0;
  let spaced = true;
  const append = (value: string, pos: number) => {
    if (!value) return;
    chunks.push(value);
    runs.push({ start: length, pos, length: value.length });
    length += value.length;
    spaced = value.endsWith(" ");
  };
  // A single space preserves offsets. Only split runs where whitespace collapses.
  const spaces = / {2,}/g;
  doc.descendants((node, pos) => {
    if (node.isText) {
      const value = (node.text ?? "").replace(/[^\S ]/g, " ");
      let start = spaced ? value.length - value.trimStart().length : 0;
      spaces.lastIndex = start;
      for (let match; (match = spaces.exec(value));) {
        // The collapsed space keeps the position of the first whitespace character.
        append(value.slice(start, match.index + 1), pos + start);
        start = spaces.lastIndex;
      }
      append(value.slice(start), pos + start);
      return false;
    }
    // Synthetic spaces separate words but stop selection widening at the boundary.
    if (!spaced && (node.isBlock || node.isLeaf)) append(" ", -1);
    return true;
  });
  return { text: chunks.join(""), runs };
}

export function normalizeQuote(quote: string): string {
  return quote.replace(/\s+/g, " ").trim();
}

// Within a run, ProseMirror positions and string offsets advance in UTF-16 units.
function positionAt({ runs }: TextIndex, offset: number) {
  let lo = 0;
  let hi = runs.length;
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (runs[mid]!.start <= offset) lo = mid;
    else hi = mid;
  }
  const run = runs[lo]!;
  return run.pos + (offset - run.start);
}

function offsetAt({ runs, text }: TextIndex, pos: number) {
  for (const run of runs) {
    if (run.pos !== -1 && pos < run.pos + run.length) {
      return run.start + Math.max(0, pos - run.pos);
    }
  }
  return text.length;
}

function rangeOf(index: TextIndex, start: number, end: number) {
  return { from: positionAt(index, start), to: positionAt(index, end - 1) + 1 };
}

// An agent that read the Markdown file may quote it with its marks: a heading's
// `##`, a list item's `-`, `**bold**`, a link's `[words](target)`. The Page
// shows only the words. A marker leads its line and emphasis comes in pairs, so
// a sentence's own `2024.`, `3 * 4` or `_id` stays.
export function withoutMarkdownMarks(quote: string): string {
  return normalizeQuote(
    quote
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/^\s*(?:(?:#{1,6}|[-*+]|\d+[.)]|>|\[[ xX]\])\s+)+/gm, "")
      .replace(/(\*\*|__|~~|`|\*|_)(?=\S)(.+?)(?<=\S)\1(?!\w)/g, "$2"),
  );
}

export function quoteFinder(doc: ProseMirrorNode) {
  const index = textIndex(doc);
  // The engine joins a quote's lines, so a later line's marker sits mid-line.
  const joined = /(^|\s)(?:#{1,6}|[-*+]|\d+[.)]|>|\[[ xX]\])(?=\s)/g;
  const spellings = [
    normalizeQuote,
    withoutMarkdownMarks,
    (quote: string) => withoutMarkdownMarks(quote.replace(joined, "$1")),
  ];
  return (quote: string): { from: number; to: number } | null => {
    // Try looser spellings only when the previous one was absent. An
    // ambiguous quote carries no hint about which copy the author meant.
    for (const spelling of spellings) {
      const wanted = spelling(quote);
      if (!wanted) continue;
      const at = index.text.indexOf(wanted);
      if (at < 0) continue;
      if (index.text.indexOf(wanted, at + 1) !== -1) return null;
      return rangeOf(index, at, at + wanted.length);
    }
    return null;
  };
}

export function findQuote(doc: ProseMirrorNode, quote: string) {
  return quoteFinder(doc)(quote);
}

const MAX_WIDEN_STEPS = 12;

export function quoteForSelection(
  doc: ProseMirrorNode,
  from: number,
  to: number,
): { quote: string; from: number; to: number } | null {
  const index = textIndex(doc);
  const { text } = index;
  let start = offsetAt(index, from);
  let end = offsetAt(index, to);
  while (start < end && text[start] === " ") start += 1;
  while (end > start && text[end - 1] === " ") end -= 1;
  if (end <= start) return null;
  for (let step = 0; step < MAX_WIDEN_STEPS; step += 1) {
    const quote = text.slice(start, end);
    if (text.indexOf(quote) === start && text.indexOf(quote, start + 1) === -1) break;
    const before = start;
    const after = end;
    if (start > 0 && positionAt(index, start - 1) !== -1) {
      while (start > 0 && text[start - 1] === " ") start -= 1;
      while (start > 0 && text[start - 1] !== " ") start -= 1;
    }
    if (end < text.length && positionAt(index, end) !== -1) {
      while (end < text.length && text[end] === " ") end += 1;
      while (end < text.length && text[end] !== " ") end += 1;
    }
    if (start === before && end === after) break;
  }
  return { quote: text.slice(start, end), ...rangeOf(index, start, end) };
}

const QUOTE_MAX_CHARS = 1_000;

export function quotedCommentBody(quote: string, comment: string): string {
  const text = Array.from(normalizeQuote(quote)).slice(0, QUOTE_MAX_CHARS).join("").trimEnd();
  return `> ${text.replace(/[!-/:-@[-`{-~]/g, "\\$&")}\n\n${comment}`;
}
