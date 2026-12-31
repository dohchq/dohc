import { liveDocumentKindForPath } from "@dohc/workspace-contracts/live-documents";
import { pathCollisionKey } from "@dohc/workspace-contracts/path-floor";
import { leadingFrontmatter } from "@dohc/ydoc-projection/frontmatter";
import { Lexer, type Token } from "marked";
import type { Nodes } from "mdast";
import { bridge } from "../bridge";
import { editorHoldsDraft } from "../pendingEditorDrafts";
import { maxTakeParseLength, takeMarkdown } from "./canvasTakeLinks";
import { verifyStoryFiles } from "./prepareStory";
import { exactPlaces, type Span, type Wording } from "./rippleWords";
import { canPack, type StoryFile } from "./storyFiles";
import { ownedPage, savedText, type LensPage, type Save } from "./timeLens";
import type { CanvasContext } from "./types";

export type Ripple = {
  source: StoryFile;
  save: Save;
  past: string;
  latest: string;
  oldAt: number;
  newAt: number;
  wording: Wording;
};
export type Note = { page: StoryFile; text: string; hash: string; objectId: string };
export type Match = { at: number; decision?: "changed" | "kept" };
export type MatchedNote = Note & { places: Match[]; manual?: string };

export class ReviewProblem extends Error {}

const excluded = 1;
const uncertain = 2;
const maxTildesPerBlock = 4_096;

// CommonMark has no strike nodes. Let the editor's lexer pair the marks
// within each block, before a bare URL can swallow a closing ~~ and the
// punctuation after it. Only raw token lengths count as file offsets.
function protectStrikes(text: string, from: number, to: number, mask: Uint8Array) {
  const block = text.slice(from, to);
  // Each unmatched opener can make the lexer search the rest of the block
  // again. Allow a run sheet with 1,000 struck phrases in one paragraph.
  const tildes = block.match(/~/g)?.length ?? 0;
  if (!tildes) return;
  if (tildes > maxTildesPerBlock) {
    mask.fill(uncertain, from, to);
    return `One block has ${tildes.toLocaleString()} tildes. Review supports up to ${maxTildesPerBlock.toLocaleString()} per block.`;
  }
  function cover(tokens: Token[], at: number, end: number): boolean {
    for (const token of tokens) {
      const next = at + token.raw.length;
      if (next > end || !text.startsWith(token.raw, at)) return false;
      if (token.type === "del" || token.type === "link" || token.type === "codespan")
        mask.fill(excluded, at, next);
      if (token.type === "em" || token.type === "strong") {
        const width = token.type === "em" ? 1 : 2;
        if (!token.tokens || !cover(token.tokens, at + width, next - width)) return false;
      }
      at = next;
    }
    return at === end;
  }
  if (!cover(Lexer.lexInline(block), from, to)) mask.fill(uncertain, from, to);
}

// CommonMark leaves these constructs in the prose. Work in file coordinates:
// a wikilink label or a formula can span several nodes (e.g. **bold** text).
function protectInline(text: string, protectedText: Uint8Array) {
  // Resolve these before looking for dollar signs. The price in a label
  // cannot start a formula that ends somewhere in the surrounding prose.
  const closers = new Map([
    ["[[", "]]"],
    ["{{atom:", "}}"],
    ["<!--", "-->"],
  ]);
  const open = new Map<string, number>();
  const markers = /\\[\s\S]|\[\[|\]\]|\{\{atom:|\}\}|<!--|-->/g;
  for (const { 0: token, index: at } of text.matchAll(markers)) {
    const start = open.get(token);
    const close = closers.get(token);
    if (start !== undefined) {
      protectedText.fill(excluded, start, at + token.length);
      open.delete(token);
    } else if (close && !open.has(close) && protectedText[at] !== excluded) open.set(close, at);
  }

  // Scan prefixes separately. A URL inside [Map](https://a.test) must
  // neither swallow a following ,slack:// link nor hide adjacent prose.
  const url = /(?<![\w+.-])([\d_.+-]*)(?:[a-z][\w+.-]*:\/\/|www\.|mailto:)/gi;
  const tail = /[^\s<>"`]+/y;
  for (const { 0: prefix, 1: lead, index: at } of text.matchAll(url)) {
    const start = at + lead!.length;
    if (protectedText[start] === excluded) continue;
    tail.lastIndex = at + prefix.length;
    if (tail.test(text)) protectedText.fill(excluded, start, tail.lastIndex);
  }
  // Walk each possible mailbox once, including punctuation in the local
  // part and escaped quotes inside a quoted name. Work in file coordinates
  // so IDN conversion cannot move an edit. Require a dotted domain or an
  // address literal so "Doors@4 PM" remains ordinary prose.
  const mailbox =
    /(?<!\\)"(?:[^"\\\r\n]|\\[^\r\n])*"(?=@)|(?:[\p{L}\p{M}\p{N}\p{S}\p{Join_Control}!#%&'*./?_{}-]|\\[!-/:-@[-\x60{-~])+/gu;
  const literal = /\[[^\]\s[]+\]/y;
  const label = /[\p{L}\p{M}\p{N}\p{Join_Control}_·・\u0375\u05f3\u05f4-]+/uy;
  for (const match of text.matchAll(mailbox)) {
    const at = match.index + match[0].length;
    if (text[at] !== "@") continue;
    literal.lastIndex = at + 1;
    if (literal.test(text)) {
      protectedText.fill(excluded, match.index, literal.lastIndex);
      continue;
    }
    label.lastIndex = at + 1;
    if (!label.test(text)) continue;
    const first = label.lastIndex;
    const dot = text[first];
    if (!dot || !".。．｡".includes(dot)) continue;
    // Keep full stops in "help@show.test。Next" outside the address.
    let end = first;
    while (text[end] === dot) {
      label.lastIndex = end + 1;
      if (!label.test(text)) break;
      end = label.lastIndex;
    }
    if (end > first && !/^\d{1,2}\.\d{2}$/.test(text.slice(at + 1, end)))
      protectedText.fill(excluded, match.index, end);
  }

  const delimiters = /\\[\s\S]|\$\$?|\r?\n[ \t]*\r?\n/g;
  for (const { 0: token, index: at } of text.matchAll(delimiters)) {
    if (token.endsWith("\n")) open.delete("$");
    if (protectedText[at] === excluded || token.startsWith("\\")) continue;
    const start = open.get(token);
    if (start !== undefined) {
      open.delete(token);
      // Match the editor's dollar flanking rules. "$10 and $20" is prose.
      if (token !== "$" || (!/\s/.test(text[at - 1]!) && !/\d/.test(text[at + 1] ?? ""))) {
        protectedText.fill(excluded, start, at + token.length);
        continue;
      }
    }
    if (token === "$$") open.set(token, at);
    if (token === "$" && /[^\s$]/.test(text[at + 1] ?? "")) open.set(token, at);
  }
}

function reviewProse(
  text: string,
  phrase: string,
): { places: number[]; partial: boolean; limit?: string } {
  if (!text.includes(phrase)) return { places: [], partial: false };
  const bom = text.startsWith("\uFEFF") ? 1 : 0;
  const header = bom + (leadingFrontmatter(text.slice(bom))?.text.length ?? 0);
  const spans: Span[] = [];
  const protectedText = new Uint8Array(text.length);
  protectedText.fill(excluded, 0, header);
  let partial = false;
  let limit: string | undefined;
  let tag: string | undefined;
  function visit(node: Nodes) {
    if (node.type === "html") {
      // The label between inline HTML tags is a separate text node.
      const match = /^<(\/?)(a|code|del|s|script|style)\b/i.exec(node.value);
      if (match && !node.value.endsWith("/>") && !node.value.slice(1).includes("</")) {
        const name = match[2]!.toLowerCase();
        if (!match[1]) tag ??= name;
        else if (tag === name) tag = undefined;
      }
    }
    if (node.type === "text" && !tag) {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start === undefined || end === undefined) {
        partial = true;
        return;
      }
      const from = start + header;
      const to = end + header;
      const written = text.slice(from, to);
      if (!written.includes(phrase)) return;
      // A decoded entity can change a word boundary (e.g. &#49;4 PM).
      // Exclude it and its two neighbours, retaining original offsets for
      // everything else, even across soft wraps and escaped punctuation.
      if (written !== node.value) {
        const escapes = /\\[!-/:-@[-\x60{-~]|&(?:#\d{1,7}|#x[\da-f]{1,6}|[a-z][a-z\d]{1,31});/gi;
        for (const token of written.matchAll(escapes)) {
          const at = from + token.index;
          const end = Math.min(to, at + token[0].length + 1);
          protectedText.fill(uncertain, Math.max(from, at - 1), end);
        }
      }
      spans.push({ from, to });
    } else if (
      node.type === "root" ||
      node.type === "heading" ||
      node.type === "paragraph" ||
      node.type === "list" ||
      node.type === "listItem" ||
      node.type === "strong" ||
      node.type === "emphasis"
    ) {
      if (node.type === "heading" || node.type === "paragraph") {
        const from = node.position?.start.offset;
        const to = node.position?.end.offset;
        if (from === undefined || to === undefined) {
          partial = true;
          return;
        }
        limit = protectStrikes(text, from + header, to + header, protectedText) ?? limit;
      }
      node.children.forEach(visit);
    } else if (node.position) {
      const { start, end } = node.position;
      protectedText.fill(excluded, header + start.offset!, header + end.offset!);
    }
  }
  visit(takeMarkdown.parse(text.slice(header)));
  protectInline(text, protectedText);
  const places = exactPlaces(text, phrase, spans).filter((at) => {
    const range = protectedText.subarray(at, at + phrase.length);
    if (range.includes(excluded)) return false;
    if (!range.includes(uncertain)) return true;
    partial = true;
    return false;
  });
  return { places, partial: partial || !!tag, limit };
}

// Source offsets, including frontmatter, are the indices in the saved file.
export function prosePlaces(text: string, phrase: string) {
  return reviewProse(text, phrase).places;
}

export function otherNotes(source: StoryFile, pages: readonly LensPage[]) {
  const seen = new Set([pathCollisionKey(source.source.path)]);
  return pages.filter((p): p is StoryFile => {
    if (!canPack(p) || !ownedPage(p.source.path) || p.reference === source.reference) return false;
    const key = pathCollisionKey(p.source.path);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Check the current owner, room, version, file visibility, work references
// and the actual historical text together. Never follow a path after a move.
export async function checkReview(
  ctx: CanvasContext,
  change: Ripple,
  targets: StoryFile[],
  signal: AbortSignal,
) {
  const { source, save } = change;
  const { workspaceId } = ctx;
  const [registry, read] = await Promise.all([
    bridge().getWorkspaceRegistry(),
    bridge().readEngineMoment({ workspaceId, momentId: save.moment.id }),
    verifyStoryFiles(ctx, [source, ...targets], signal, "play"),
  ]);
  signal.throwIfAborted();
  const home = registry.workspaces.find((w) => w.workspaceId === workspaceId);
  if (
    !home ||
    home.kind !== "personal" ||
    home.mode !== "local-first" ||
    home.sync ||
    home.shareView ||
    home.joinBootstrapPending ||
    save.moment.path !== source.source.path ||
    savedText(save, read.moment) !== change.past
  )
    throw new ReviewProblem("The original save or private canvas is unavailable. Check again.");
}

export async function readSaved(workspaceId: string, page: StoryFile, signal: AbortSignal) {
  const { path } = page.source;
  const read = await bridge().readWorkspaceText({
    workspaceId,
    relativePath: path,
    expectedVersionId: "main",
  });
  signal.throwIfAborted();
  if (read.truncated || read.notUtf8) throw new ReviewProblem("No complete UTF-8 text");
  if (read.text.length > maxTakeParseLength)
    throw new ReviewProblem(
      `${read.text.length.toLocaleString()} UTF-16 units exceeds the ${maxTakeParseLength.toLocaleString()} unit review limit`,
    );
  if (await editorHoldsDraft({ workspaceId, path, save: false }))
    throw new ReviewProblem("Unsaved edits or a recovery draft");
  signal.throwIfAborted();
  return { page, text: read.text, hash: read.contentHash };
}

export async function identify(workspaceId: string, page: StoryFile, signal: AbortSignal) {
  const file = await bridge().listFileChats({ workspaceId, path: page.source.path });
  signal.throwIfAborted();
  if (!("fileObjectId" in file) || !file.fileObjectId)
    throw new ReviewProblem("No confirmed file identity");
  return file.fileObjectId;
}

export function editLimit(text: string, { before, after }: Wording) {
  const size = text.length - before.length + after.length;
  if (size > maxTakeParseLength)
    return `This change would use ${size.toLocaleString()} UTF-16 units. Review supports up to ${maxTakeParseLength.toLocaleString()}.`;
}

// Only project matching targets. A file may display correctly yet change
// bullets, spacing or line endings when written back from the editor.
async function manualReason(note: Pick<Note, "page" | "text">, wording: Wording) {
  const { page, text } = note;
  const limit = editLimit(text, wording);
  if (limit) return limit;
  if (liveDocumentKindForPath(page.source.path) !== "richdoc")
    return "This file needs to be edited directly.";
  try {
    const { CURRENT_READING, documentMarkdownOf, markdownToYDoc, yDocToMarkdown } =
      await import("@dohc/ydoc-projection");
    const doc = markdownToYDoc(text, CURRENT_READING);
    try {
      if (documentMarkdownOf(doc) !== text.replaceAll("\r\n", "\n") || yDocToMarkdown(doc) !== text)
        return "Changing this wording here could also change the note’s formatting.";
    } finally {
      doc.destroy();
    }
  } catch {
    return "Couldn’t verify that this note’s formatting would stay the same.";
  }
}

export async function readOriginal(workspaceId: string, change: Ripple, signal: AbortSignal) {
  const source = {
    ...(await readSaved(workspaceId, change.source, signal)),
    objectId: await identify(workspaceId, change.source, signal),
  };
  if (source.objectId !== change.save.moment.objectId || source.text !== change.latest)
    throw new ReviewProblem("The note changed since this save. Go back and check the latest edit.");
  return source;
}

export async function scanNotes(
  ctx: CanvasContext,
  change: Ripple,
  targets: StoryFile[],
  signal: AbortSignal,
) {
  const { workspaceId } = ctx;
  await checkReview(ctx, change, targets, signal);
  const { before, after } = change.wording;
  const source = await readOriginal(workspaceId, change, signal);
  if (change.past.length > maxTakeParseLength)
    throw new ReviewProblem(
      `The earlier save has ${change.past.length.toLocaleString()} UTF-16 units. Review supports up to ${maxTakeParseLength.toLocaleString()}.`,
    );
  // Match the actual changed line on each side, even if both phrases
  // also occur elsewhere. Time lens measures its offsets with LF endings.
  for (const [text, phrase, at] of [
    [change.past, before, change.oldAt],
    [source.text, after, change.newAt],
  ] as const) {
    const { places, limit } = reviewProse(text.replace(/\r\n?/g, "\n"), phrase);
    if (limit) throw new ReviewProblem(limit);
    if (!places.includes(at))
      throw new ReviewProblem("Choose a change in ordinary note text, outside links and code.");
  }

  const matches: MatchedNote[] = [];
  const skipped: { page: StoryFile; reason: string }[] = [];
  let checked = 0;
  // Read only on request. Don't open editors or flush other people's drafts.
  // Keep text only for notes where there's a decision to make.
  for (let i = 0; i < targets.length; i += 4) {
    signal.throwIfAborted();
    const batch = await Promise.all(
      targets.slice(i, i + 4).map(async (page) => {
        try {
          const note = await readSaved(workspaceId, page, signal);
          const { places, partial, limit } = reviewProse(note.text, before);
          let match: MatchedNote | undefined;
          if (places.length) {
            const objectId = await identify(workspaceId, page, signal);
            if (objectId === source.objectId) throw new ReviewProblem("Same as the original note");
            // Projecting even a different match would lex the entire note again.
            const manual = limit ?? (await manualReason(note, change.wording));
            signal.throwIfAborted();
            match = { ...note, objectId, places: places.map((at) => ({ at })), manual };
          }
          if (limit || partial)
            skipped.push({
              page,
              reason: `Partial review. ${limit ?? "Some formatting hid possible matches."}`,
            });
          checked++;
          return match;
        } catch (error) {
          signal.throwIfAborted();
          const reason = error instanceof ReviewProblem ? error.message : "Couldn’t read this note";
          skipped.push({ page, reason });
        }
      }),
    );
    for (const note of batch) if (note) matches.push(note);
  }
  await checkReview(
    ctx,
    change,
    matches.map((m) => m.page),
    signal,
  );
  return { source, matches, skipped, checked };
}
