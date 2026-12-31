import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
import { linkResolver, type LinkResolver } from "@dohc/workspace-contracts/link-resolution";
import { parseRichdocMarkdown } from "@dohc/ydoc-projection";
import type { JSONContent } from "@tiptap/core";
import { workspaceLinkTarget } from "../linkActivation";
import { basenameOf, dirnameOf } from "../path";
import type { PlayEdge } from "./canvasPlayModel";
import { maxTakeParseLength } from "./canvasTakeLinks";
import { NoteUnavailable, readTakeNotes, sections, type Snapshot } from "./canvasTakeNotes";
import { canTakeNotes } from "./canvasTakesModel";
import { verifyStoryFiles } from "./prepareStory";
import type { StoryFile } from "./storyFiles";
import type { CanvasContext } from "./types";

function routeBody(note: Snapshot) {
  if (note.text.length > maxTakeParseLength)
    throw new NoteUnavailable(
      `Play reads up to ${maxTakeParseLength.toLocaleString()} UTF-16 units per note. “${note.label}” has ${note.text.length.toLocaleString()}.`,
    );
  try {
    return parseRichdocMarkdown(sections(note).body).content ?? [];
  } catch {
    throw new NoteUnavailable(`Couldn’t read the lists in “${note.label}”. Check its Markdown.`);
  }
}

function plainText(node?: JSONContent) {
  return node?.type === "text" && !node.marks?.length ? node.text : undefined;
}

function linkMark(node?: JSONContent) {
  return node?.marks?.find((mark) => mark.type === "link");
}

// The editor stores a wikilink as a node and a Markdown link as a mark.
// Only the target matters. Never look up a caption or open a link.
function routeLinks(note: Snapshot, byPath: Map<string, StoryFile[]>, resolver: LinkResolver) {
  const folder = dirnameOf(note.path);
  function cardId(node?: JSONContent) {
    if (node?.type !== "wikilink" && node?.type !== "text") return;
    const wiki = node.type === "wikilink";
    const link = linkMark(node);
    if (wiki && link) return;
    const literal = wiki ? node.attrs?.target : link?.attrs?.href;
    if (typeof literal !== "string" || /[?#\\]/.test(literal)) return;
    const target = workspaceLinkTarget(literal);
    if (!target) return;
    let path: string | null;
    if (wiki) {
      path = resolver.resolve(note.path, literal, "wikilink");
      // A unique stem on this canvas needn't be unique in the home.
      // The picker writes a path for a page outside the note's folder.
      if (!path || (!literal.includes("/") && dirnameOf(path) !== folder)) return;
      // With only cards in the index, a missing page could fall through
      // to a photo of the same name. Only pages can omit their extension.
      const name = basenameOf(target.path).toLowerCase();
      if (name !== basenameOf(path).toLowerCase() && name !== fileDisplayName(path).toLowerCase())
        return;
    } else {
      if (!target.path.startsWith("./")) return;
      path = (folder ? folder + "/" : "") + target.path.slice(2);
    }
    const matches = byPath.get(path);
    return matches?.length === 1 ? matches[0]!.id : undefined;
  }

  const edges: PlayEdge[] = [];
  let skipped = 0;
  for (const block of routeBody(note)) {
    if (block.type !== "bulletList" && block.type !== "orderedList") continue;
    for (const item of block.content ?? []) {
      const row = item.content?.[0];
      if (row?.type !== "paragraph") continue;
      if (!row.content?.some((part) => /→|->/.test(plainText(part) ?? ""))) continue;
      // Formatting can split one Markdown caption across several text nodes.
      const parts = row.content.filter((node, index, all) => {
        const prev = all[index - 1];
        if (node.type !== "text" || prev?.type !== "text") return true;
        const href = linkMark(node)?.attrs?.href;
        return !href || href !== linkMark(prev)?.attrs?.href;
      });
      const [a, arrow, b, reason, extra] = parts;
      const from = cardId(a);
      const to = cardId(b);
      if (
        item.content?.length !== 1 ||
        !from ||
        !to ||
        from === to ||
        !/^(?:→|->)$/.test(plainText(arrow)?.trim() ?? "") ||
        extra ||
        (reason && plainText(reason) === undefined)
      ) {
        skipped++;
        continue;
      }
      const why = reason?.text
        ?.trim()
        .replace(/^[-–—]\s*/, "")
        .replace(/\s+/g, " ");
      edges.push({ from, to, label: why ? note.label + " · " + why : note.label });
    }
  }
  return { edges, skipped };
}

export async function readPlayPaths(
  ctx: CanvasContext,
  notes: [StoryFile, StoryFile],
  cards: readonly StoryFile[],
  signal: AbortSignal,
) {
  if (!canTakeNotes(notes)) throw new NoteUnavailable("Choose two different notes.");
  await verifyStoryFiles(ctx, notes, signal, "play");
  const { snapshots, direct } = await readTakeNotes(ctx, notes, signal);
  signal.throwIfAborted();
  if (!direct) throw new NoteUnavailable("Find a path needs a private local canvas in Main.");
  const stops = cards.filter((p) => !notes.some((n) => n.source.path === p.source.path));
  // A route note participates in name resolution but cannot be a stop.
  const resolver = linkResolver(cards.map((card) => card.source.path));
  const byPath = Map.groupBy(stops, (card) => card.source.path);
  const first = routeLinks(snapshots[0]!, byPath, resolver);
  const second = routeLinks(snapshots[1]!, byPath, resolver);
  const used = new Set([...first.edges, ...second.edges].flatMap((e) => [e.from, e.to]));
  const linked = stops.filter((p) => used.has(p.id));
  // A warm card may have kept its old path through a failed lookup.
  if (linked.length) await verifyStoryFiles(ctx, linked, signal, "play");
  return { first, second, linked };
}
