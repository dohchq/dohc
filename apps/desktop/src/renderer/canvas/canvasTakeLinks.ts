import { isCanvasFolder } from "@dohc/workspace-contracts/canvas";
import { isReservedPath, isSafeRelativePath } from "@dohc/workspace-contracts/workspace-paths";
import { leadingFrontmatter } from "@dohc/ydoc-projection/frontmatter";
import type { Nodes } from "mdast";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { workspaceLinkTarget } from "../linkActivation";
import { dirnameOf } from "../path";
import type { composeNote } from "./canvasTakeDiff";
import type { CanvasContext } from "./types";

// A reference to a page in another canvas doesn't tell us who would be
// able to see a new file there. Stay in this canvas unless the home is
// local, its current Room is private and the source is in ordinary Files.
export function canSaveSibling(
  ctx: Pick<CanvasContext, "folder" | "canvasTitles" | "directOpen">,
  originalPath: string,
  privateRoom: boolean,
) {
  if (
    !ctx.directOpen ||
    !privateRoom ||
    !isSafeRelativePath(originalPath) ||
    isReservedPath(originalPath)
  )
    return false;
  const root = dirnameOf(originalPath).split("/", 1)[0]!;
  return root !== ctx.folder && !isCanvasFolder(root) && !ctx.canvasTitles?.has(root);
}

export const takeMarkdown = unified().use(remarkParse).freeze();
export const maxTakeParseLength = 50_000;
const possibleLink = /\]\(|\]:|\[\[|<(?:a|img)\s/i;

type Source = { moved: boolean; text: string };

export function checkTakeLinks(snapshots: readonly Source[], mix?: ReturnType<typeof composeNote>) {
  return linkedSources(snapshots, mix).some((note) => note.moved);
}

// Keep destinations exactly as written. Parse the assembled note, since a
// definition or a code fence can come from a different choice than its use.
export function linkedSources<T extends Source>(
  snapshots: readonly T[],
  mix?: ReturnType<typeof composeNote>,
): readonly T[] {
  const text = mix?.text ?? snapshots[0]!.text;
  if (!snapshots.some((note) => note.moved) || !possibleLink.test(text)) return [];

  const ranges: { from: number; to: number; note: T }[] = [];
  if (mix) {
    let offset = 0;
    for (const piece of mix.pieces) {
      const side = piece.origin?.side ?? mix.base;
      const end = offset + piece.text.length;
      ranges.push({ from: offset, to: end, note: snapshots[side === "A" ? 0 : 1]! });
      offset = end;
    }
    if (!ranges.some(({ note }) => note.moved)) return [];
  } else ranges.push({ from: 0, to: text.length, note: snapshots[0]! });

  // Avoid building a large syntax tree on the UI thread. If uncertain,
  // show the caution and leave the Markdown alone.
  if (text.length > maxTakeParseLength) return snapshots;
  try {
    const sources = new Set<T>();
    const header = leadingFrontmatter(text)?.text.length ?? 0;
    let range = 0;
    function visit(node: Nodes) {
      // A bare wikilink looks beside the note first. CommonMark treats it as text.
      if (
        ("url" in node && workspaceLinkTarget(node.url)?.path.startsWith(".")) ||
        (node.type === "text" && node.value.includes("[[")) ||
        (node.type === "html" && possibleLink.test(node.value))
      ) {
        // Both ranges and node starts arrive in document order.
        const start = header + node.position!.start.offset!;
        const end = header + node.position!.end.offset!;
        while (range < ranges.length && ranges[range]!.to <= start) range++;
        for (let i = range; i < ranges.length && ranges[i]!.from < end; i++)
          sources.add(ranges[i]!.note);
      }
      if ("children" in node && sources.size < snapshots.length) node.children.forEach(visit);
    }
    visit(takeMarkdown.parse(text.slice(header)));
    return [...sources];
  } catch {
    return snapshots;
  }
}
