import { leadingFrontmatter } from "@dohc/ydoc-projection/frontmatter";
import type { Nodes } from "mdast";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { workspaceLinkTarget } from "../linkActivation";
import type { composeNote } from "./canvasTakeDiff";

export const takeMarkdown = unified().use(remarkParse).freeze();
export const maxTakeParseLength = 50_000;
const possibleLink = /\]\(|\]:|\[\[|<(?:a|img)\s/i;

// Keep destinations exactly as written. Parse the assembled note, since a
// definition or a code fence can come from a different choice than its use.
export function checkTakeLinks(
  snapshots: readonly { moved: boolean; text: string }[],
  mix?: ReturnType<typeof composeNote>,
) {
  const text = mix?.text ?? snapshots[0]!.text;
  if (!snapshots.some((note) => note.moved) || !possibleLink.test(text)) return false;

  const moved: [number, number][] = [];
  if (mix) {
    let offset = 0;
    for (const piece of mix.pieces) {
      const side = piece.origin?.side ?? mix.base;
      const end = offset + piece.text.length;
      if (snapshots[side === "A" ? 0 : 1]!.moved) moved.push([offset, end]);
      offset = end;
    }
    if (!moved.length) return false;
  }

  // Avoid building a large syntax tree on the UI thread. If uncertain,
  // show the caution and leave the Markdown alone.
  if (text.length > maxTakeParseLength) return true;
  try {
    const header = leadingFrontmatter(text)?.text.length ?? 0;
    let range = 0;
    function visit(node: Nodes): boolean {
      if (mix && node.position) {
        // Both ranges and node starts arrive in document order.
        const start = header + node.position.start.offset!;
        const end = header + node.position.end.offset!;
        while (range < moved.length && moved[range]![1] <= start) range++;
        if (range === moved.length || moved[range]![0] >= end) return false;
      }
      if ("url" in node && workspaceLinkTarget(node.url)?.path.startsWith(".")) return true;
      // A bare wikilink looks beside the note first. CommonMark treats it as text.
      if (node.type === "text" && node.value.includes("[[")) return true;
      if (node.type === "html" && possibleLink.test(node.value)) return true;
      return "children" in node && node.children.some(visit);
    }
    return visit(takeMarkdown.parse(text.slice(header)));
  } catch {
    return true;
  }
}
