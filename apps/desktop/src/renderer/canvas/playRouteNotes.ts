import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
import { linkResolver, type LinkResolver } from "@dohc/workspace-contracts/link-resolution";
import { parseRichdocMarkdown, serializeRichdocBody } from "@dohc/ydoc-projection";
import type { JSONContent } from "@tiptap/core";
import { wikilinkTargets } from "../editor/wikilinkTarget";
import { workspaceLinkTarget } from "../linkActivation";
import { basenameOf, dirnameOf } from "../path";
import { takenSteps, type PlayPath, type PlayStep } from "./canvasPlayPaths";
import { maxTakeParseLength } from "./canvasTakeLinks";
import { NoteUnavailable, readTakeNotes, sections, type Snapshot } from "./canvasTakeNotes";
import { canTakeNotes } from "./canvasTakesModel";
import { verifyStoryFiles } from "./prepareStory";
import type { StoryFile } from "./storyFiles";
import type { CanvasContext } from "./types";

// As in the editor picker, the engine indexes at most this many UTF-16 units
// inside the brackets, including any alias.
const maxWikilinkLength = 500;

function checkLength(text: string, label: string) {
  if (text.length > maxTakeParseLength)
    throw new NoteUnavailable(
      `Play reads up to ${maxTakeParseLength.toLocaleString()} UTF-16 units per note. “${label}” has ${text.length.toLocaleString()}.`,
    );
}

function routeBody(note: Snapshot) {
  checkLength(note.text, note.label);
  try {
    return parseRichdocMarkdown(sections(note).body).content ?? [];
  } catch {
    throw new NoteUnavailable(`Couldn’t read the lists in “${note.label}”. Check its Markdown.`);
  }
}

function plainText(node?: JSONContent): string | undefined {
  if (node?.marks?.length) return;
  if (node?.type === "escapedPunctuation" && typeof node.attrs?.value === "string")
    return node.attrs.value;
  return node?.type === "text" ? node.text : undefined;
}

function linkMark(node?: JSONContent) {
  return node?.marks?.find((mark) => mark.type === "link");
}

// The editor stores a wikilink as a node and a Markdown link as a mark.
// Only the target matters. Never look up a caption or open a link.
function routeLinks(
  note: Pick<Snapshot, "path" | "label">,
  body: JSONContent[],
  byPath: Map<string, StoryFile[]>,
  resolver: LinkResolver,
) {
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
      // The picker writes a path for a page outside the note's folder.
      if (!path || (!literal.includes("/") && dirnameOf(path) !== folder)) return;
      // Only pages can omit their extension.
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

  const edges: PlayStep[] = [];
  let skipped = 0;
  for (const block of body) {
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
      const [a, arrow, b, ...advice] = parts;
      const reason = advice.map(plainText);
      const from = cardId(a);
      const to = cardId(b);
      if (
        item.content?.length !== 1 ||
        !from ||
        !to ||
        from === to ||
        !/^(?:→|->)$/.test(plainText(arrow)?.trim() ?? "") ||
        reason.includes(undefined)
      ) {
        skipped++;
        continue;
      }
      const why = reason
        .join("")
        .trim()
        .replace(/^[-–—]\s+/, "")
        .replace(/\s+/g, " ");
      edges.push({
        from,
        to,
        label: why ? note.label + " · " + why : note.label,
        ...(why && { reason: why }),
      });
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
  const { present } = await verifyStoryFiles(ctx, notes, signal, "play");
  const { snapshots, direct } = await readTakeNotes(ctx, notes, signal);
  signal.throwIfAborted();
  if (!direct) throw new NoteUnavailable("Find a path needs a private local canvas in Main.");
  const stops = cards.filter((p) => !notes.some((n) => n.source.path === p.source.path));
  // Resolve as in the editor before looking for a unique card. An unplaced
  // page can take precedence over a namesake on the canvas.
  const resolver = linkResolver(present);
  const byPath = Map.groupBy(stops, (card) => card.source.path);
  const read = (note: Snapshot) => routeLinks(note, routeBody(note), byPath, resolver);
  const first = read(snapshots[0]!);
  const second = read(snapshots[1]!);
  const used = new Set([...first.edges, ...second.edges].flatMap((e) => [e.from, e.to]));
  const linked = stops.filter((p) => used.has(p.id));
  // A warm card may have kept its old path through a failed lookup.
  if (linked.length) await verifyStoryFiles(ctx, linked, signal, "play");
  return { first, second, linked };
}

export type Walk = { cards: readonly StoryFile[]; path: PlayPath; trail: readonly string[] };

// No need to reopen any editor, read the stops or settle either original.
// Keep the advice the reader actually saw, even if the notes have since changed.
export async function checkWalk(
  ctx: CanvasContext,
  { cards, path, trail }: Walk,
  signal: AbortSignal,
) {
  const steps = takenSteps(path, trail);
  const byId = new Map(cards.map((card) => [card.id, card]));
  const files = [...path.sources, ...trail].flatMap((id) => byId.get(id) ?? []);
  if (!steps || files.length !== trail.length + 2)
    throw new NoteUnavailable("A step is missing. Find the path again.");
  const { present, policy, folders } = await verifyStoryFiles(ctx, files, signal, "play");
  // The new page contains advice and filenames. Never turn a restricted
  // source into an ordinary export by copying it through a route.
  const restricted = files.some((file) => policy(file.source.path).export !== "included");
  function pageProblem(path: string) {
    const destination = policy(path);
    if (destination.visibility === "hidden")
      return "This home hides that filename. Choose another title.";
    if (restricted && destination.export !== "excluded")
      return "This path includes a file kept out of exports. Choose a page name this home also leaves out of exports.";
  }
  return {
    steps,
    byId,
    present,
    folders,
    pageProblem,
    byPath: Map.groupBy(cards, (card) => card.source.path),
  };
}

// A quoted link or formatting example in the directions is still plain text.
// Use the editor's escaped punctuation nodes so it stays that way on reopen.
function adviceNodes(reason: string): JSONContent[] {
  const nodes: JSONContent[] = [];
  // Two instructions can form a new ++underline++ when combined. A literal
  // address or URL must also stay plain text when Markdown is read again.
  const literal = /([[\]\\*_~`$<>{}=+@]|:(?=\/\/)|(?<=www)\.)/i;
  for (const [i, text] of (" — " + reason).split(literal).entries()) {
    if (i % 2) nodes.push({ type: "escapedPunctuation", attrs: { value: text } });
    else if (text) nodes.push({ type: "text", text });
  }
  return nodes;
}

export function walkMarkdown(
  { steps, byId, present, folders, byPath }: Awaited<ReturnType<typeof checkWalk>>,
  path: string,
) {
  const files = [...present, path];
  const pick = wikilinkTargets([...files, ...folders]);
  function link(id: string) {
    const file = byId.get(id)!.source.path;
    const target = pick(path, file);
    const name = fileDisplayName(file);
    if (target.length > maxWikilinkLength)
      throw new NoteUnavailable(
        `A link uses ${target.length.toLocaleString()} UTF-16 units. The limit is ${maxWikilinkLength} UTF-16 units. Shorten the path to “${name}” and try again.`,
      );
    const label =
      name !== target &&
      !/[\]\r\n]/.test(name) &&
      target.length + 1 + name.replace(/[|\\]/g, "\\$&").length <= maxWikilinkLength
        ? name
        : null;
    return { type: "wikilink", attrs: { target, label } };
  }
  const content = steps.map(({ from, to, reason }) => ({
    type: "listItem",
    content: [
      {
        type: "paragraph",
        content: [
          link(from),
          { type: "text", text: " → " },
          link(to),
          ...(reason ? adviceNodes(reason) : []),
        ],
      },
    ],
  }));
  const text =
    serializeRichdocBody({ type: "doc", content: [{ type: "bulletList", content }] }) + "\n";
  const label = fileDisplayName(path);
  checkLength(text, label);
  // Read the actual Markdown back as Find a path will, with the new page
  // itself in the resolver. Refuse a skipped, redirected or reformatted step.
  const body = parseRichdocMarkdown(text).content ?? [];
  const { edges, skipped } = routeLinks({ path, label }, body, byPath, linkResolver(files));
  if (
    skipped ||
    edges.length !== steps.length ||
    steps.some(({ from, to, reason }, i) => {
      const edge = edges[i]!;
      return from !== edge.from || to !== edge.to || reason !== edge.reason;
    })
  )
    throw new NoteUnavailable(
      "Couldn’t keep every step. Check for repeated cards or changes to the links.",
    );
  return text;
}
