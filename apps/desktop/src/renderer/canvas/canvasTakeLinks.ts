import { isCanvasFolder } from "@dohc/workspace-contracts/canvas";
import { isReservedPath, isSafeRelativePath } from "@dohc/workspace-contracts/workspace-paths";
import { leadingFrontmatter } from "@dohc/ydoc-projection/frontmatter";
import type { Nodes } from "mdast";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { isWorkspaceRelativeSrc } from "../editor/imageSrc";
import { workspaceLinkTarget } from "../linkActivation";
import { dirnameOf } from "../path";
import type { composeNote } from "./canvasTakeDiff";
import type { CanvasContext } from "./types";

// A reference to a page in another canvas doesn't tell us who would be
// able to see a new file there. Stay in this canvas unless the home is
// local, its current Room is private and the source is in ordinary Files
// or a subfolder of this very canvas.
export function canSaveSibling(
  ctx: Pick<CanvasContext, "folder" | "canvasTitles" | "directOpen" | "openVersion">,
  originalPath: string,
  privateRoom: boolean,
) {
  if (
    !ctx.directOpen ||
    ctx.openVersion ||
    !privateRoom ||
    !isSafeRelativePath(originalPath) ||
    isReservedPath(originalPath)
  )
    return false;
  const folder = dirnameOf(originalPath);
  if (folder.startsWith(ctx.folder + "/")) return true;
  const root = folder.split("/", 1)[0]!;
  return root !== ctx.folder && !isCanvasFolder(root) && !ctx.canvasTitles?.has(root);
}

export const takeMarkdown = unified().use(remarkParse).freeze();
export const maxTakeParseLength = 50_000;
const possibleLink = /\]\(|\]:|\[\[|<(?:a|img)\s/i;

type Source = { moved: boolean; text: string };

export function checkTakeLinks(snapshots: readonly Source[], mix?: ReturnType<typeof composeNote>) {
  return linkedSources(snapshots, mix).notes.some((note) => note.moved);
}

export type LinkSources<T> = { notes: readonly T[]; commonOnly: boolean };

// Keep destinations exactly as written. Parse the assembled note, since a
// definition or a code fence can come from a different choice than its use.
export function linkedSources<T extends Source>(
  snapshots: readonly T[],
  mix?: ReturnType<typeof composeNote>,
): LinkSources<T> {
  const text = mix?.text ?? snapshots[0]!.text;
  const none = { notes: [], commonOnly: false };
  if (!snapshots.some((note) => note.moved) || !possibleLink.test(text)) return none;

  const ranges: { from: number; to: number; note?: T }[] = [];
  if (mix) {
    let offset = 0;
    for (const piece of mix.pieces) {
      // The sheet supplying line endings doesn't own a shared image.
      const side = piece.origin?.side;
      const end = offset + piece.text.length;
      ranges.push({
        from: offset,
        to: end,
        note: side ? snapshots[side === "A" ? 0 : 1]! : undefined,
      });
      offset = end;
    }
    if (ranges.every(({ note }) => note && !note.moved)) return none;
  } else ranges.push({ from: 0, to: text.length, note: snapshots[0]! });

  // Avoid building a large syntax tree on the UI thread. If uncertain,
  // show the caution and leave the Markdown alone.
  const uncertain = { notes: snapshots, commonOnly: false };
  if (text.length > maxTakeParseLength) return uncertain;
  try {
    const sources = new Set<T>();
    const header = leadingFrontmatter(text)?.text.length ?? 0;
    const tree = takeMarkdown.parse(text.slice(header));
    // A definition can precede its use. A fragment on a text link stays
    // local, but the editor reads the same spelling on an image as a file.
    const images = new Set<string>();
    function findImages(node: Nodes) {
      if (node.type === "imageReference") images.add(node.identifier);
      if ("children" in node) node.children.forEach(findImages);
    }
    if (text.includes("![")) findImages(tree);
    let common = false;
    let range = 0;
    function visit(node: Nodes) {
      // A bare wikilink looks beside the note first. CommonMark treats it as text.
      if (
        ("url" in node &&
          (node.type === "image" || (node.type === "definition" && images.has(node.identifier))
            ? isWorkspaceRelativeSrc(node.url)
            : workspaceLinkTarget(node.url)?.path.startsWith("."))) ||
        (node.type === "text" && node.value.includes("[[")) ||
        (node.type === "html" && possibleLink.test(node.value))
      ) {
        // Both ranges and node starts arrive in document order.
        const start = header + node.position!.start.offset!;
        const end = header + node.position!.end.offset!;
        while (range < ranges.length && ranges[range]!.to <= start) range++;
        for (let i = range; i < ranges.length && ranges[i]!.from < end; i++) {
          const note = ranges[i]!.note;
          if (note) sources.add(note);
          else common = true;
        }
      }
      if ("children" in node && sources.size < snapshots.length) node.children.forEach(visit);
    }
    visit(tree);
    // A common link can use either folder. Only links specific to a
    // draft narrow the choice, even if the mix also has common links.
    const commonOnly = common && sources.size === 0;
    return { notes: commonOnly ? snapshots : [...sources], commonOnly };
  } catch {
    return uncertain;
  }
}
