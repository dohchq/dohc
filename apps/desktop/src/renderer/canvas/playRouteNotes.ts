import { workspaceLinkTarget } from "../linkActivation";
import { dirnameOf } from "../path";
import type { PlayEdge } from "./canvasPlayModel";
import { maxTakeParseLength, takeMarkdown } from "./canvasTakeLinks";
import { NoteUnavailable, readTakeNotes, sections, type Snapshot } from "./canvasTakeNotes";
import { canTakeNotes } from "./canvasTakesModel";
import { verifyStoryFiles } from "./prepareStory";
import type { StoryFile } from "./storyFiles";
import type { CanvasContext } from "./types";

// A proposal is one top-level bullet with two explicit links. A link is
// only a lookup in the cards already here. Never open, resolve or read it.
function routeLinks(note: Snapshot, cards: readonly StoryFile[]) {
  const byPath = Map.groupBy(cards, (card) => card.source.path);
  const folder = dirnameOf(note.path);
  function cardId(url: string) {
    const target = workspaceLinkTarget(url);
    if (!target?.path.startsWith("./") || /[?#\\]/.test(url)) return;
    const relative = target.path.slice(2);
    const matches = byPath.get(folder ? folder + "/" + relative : relative);
    return matches?.length === 1 ? matches[0]!.id : undefined;
  }

  if (note.text.length > maxTakeParseLength)
    throw new NoteUnavailable(
      `Play reads up to ${maxTakeParseLength.toLocaleString()} UTF-16 units per note. “${note.label}” has ${note.text.length.toLocaleString()}.`,
    );
  const edges: PlayEdge[] = [];
  let skipped = 0;
  for (const block of takeMarkdown.parse(sections(note).body).children) {
    if (block.type !== "list") continue;
    for (const item of block.children) {
      const [row] = item.children;
      if (item.children.length !== 1 || row?.type !== "paragraph") continue;
      const [a, arrow, b, reason, extra] = row.children;
      if (
        a?.type !== "link" ||
        arrow?.type !== "text" ||
        !/^(?:→|->)$/.test(arrow.value.trim()) ||
        b?.type !== "link"
      )
        continue;
      const from = cardId(a.url);
      const to = cardId(b.url);
      if (!from || !to || from === to || extra || (reason && reason.type !== "text")) {
        skipped++;
        continue;
      }
      const why = reason?.value
        .trim()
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
  const first = routeLinks(snapshots[0]!, stops);
  const second = routeLinks(snapshots[1]!, stops);
  const used = new Set([...first.edges, ...second.edges].flatMap((e) => [e.from, e.to]));
  const linked = stops.filter((p) => used.has(p.id));
  // A warm card may have kept its old path through a failed lookup.
  if (linked.length) await verifyStoryFiles(ctx, linked, signal, "play");
  return { first, second, linked };
}
