// Splits markdown source into block-safe chunks for incremental rendering
// (a 250KB document parses ~575ms as one tree; the first visible
// window parses in single-digit ms). Chunk boundaries sit only at blank lines
// outside fenced code, and never between a table and its row-height comment,
// so each chunk parses to the same blocks it would inside the full document.
// Reference-style link definitions are collected doc-wide and appended to
// every chunk (definitions render nothing), so links keep resolving across
// chunk boundaries.

import { closesFence, fenceOpener } from "../editor/lineBlocks";
import { TABLE_ROW_HEIGHTS_COMMENT } from "@dohc/ydoc-projection/table-row-heights";

const CHUNK_TARGET_BYTES = 4 * 1024;

const LINK_DEF_RE = /^ {0,3}\[[^\]]+\]:\s+\S/;
const FOOTNOTE_RE = /^ {0,3}\[\^[^\]]+\]:/;
// Indented text can continue a loose item or code block. Consecutive
// items share numbering and list-wide paragraph spacing across blank lines.
const CONTINUATION = /^(?:[ \t]|(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$))/;

type MarkdownBlock = { source: string; lineOffset: number };

export function splitMarkdownBlocks(source: string): MarkdownBlock[] {
  const chunks: MarkdownBlock[] = [];
  let lineOffset = 0;
  const definitions: string[] = [];
  let fence: ReturnType<typeof fenceOpener> = null;
  let afterRowHeights = false;
  let blank = false;
  let start = 0;
  let offset = 0;
  for (const [index, raw] of source.split("\n").entries()) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const pos = offset;
    offset += raw.length + 1;
    if (fence) {
      if (closesFence(line, fence)) fence = null;
      continue;
    }
    if (/^[ \t]*$/.test(line)) {
      blank = true;
      continue;
    }
    // Footnotes have a single numbered section and backreferences for the
    // whole document. Rendering definitions in each chunk duplicates them.
    if (FOOTNOTE_RE.test(line)) return [{ source, lineOffset: 0 }];
    if (
      blank &&
      !afterRowHeights &&
      pos - start >= CHUNK_TARGET_BYTES &&
      !CONTINUATION.test(line)
    ) {
      chunks.push({ source: source.slice(start, pos), lineOffset });
      lineOffset = index;
      start = pos;
    }
    blank = false;
    afterRowHeights = line.includes(TABLE_ROW_HEIGHTS_COMMENT);
    fence = fenceOpener(line);
    if (LINK_DEF_RE.test(line)) definitions.push(line);
  }
  if (start === 0) return [{ source, lineOffset: 0 }];
  chunks.push({ source: source.slice(start), lineOffset });
  if (!definitions.length) return chunks;
  const suffix = "\n\n" + definitions.join("\n");
  for (const chunk of chunks) chunk.source += suffix;
  return chunks;
}

export function initialChunkCount(chunks: MarkdownBlock[], windowBytes: number): number {
  let bytes = 0;
  for (let i = 0; i < chunks.length; i++) {
    bytes += chunks[i].source.length;
    if (bytes >= windowBytes) return i + 1;
  }
  return chunks.length;
}
