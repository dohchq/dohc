import { exceedsLiveMarkdownLimit } from "@dohc/live-session-contract/limits";
import { digest } from "lib0/hash/sha256";
import { Marked } from "marked";
import * as Y from "yjs";
import { readBodySequence } from "./bodySequenceYjs.js";
import {
  getDohcProseMirrorSchema,
  MARKDOWN_READINGS,
  markdownToYDoc,
  NoteDoesNotFitError,
  yDocToMarkdown,
} from "./import-export.js";

const reader = new Marked();

// CommonMark strips a paragraph's and a heading's final whitespace, but marked
// keeps it at the end of a note, where dohc's save trims it. A numeric
// character reference shows as its character, so dohc's `&#160;` for a
// non-breaking space means what the character does. References to the
// characters HTML itself reads stay as written.
function rendered(markdown: string): string {
  return (reader.parse(markdown, { async: false }) as string)
    .replace(/&#(?:[xX]([0-9a-fA-F]{1,6})|([0-9]{1,7}));/gu, (reference, hex, decimal) => {
      const code = hex === undefined ? Number(decimal) : parseInt(hex, 16);
      if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return reference;
      const character = String.fromCodePoint(code);
      return /[<>&"'\0]/u.test(character) ? reference : character;
    })
    .replace(/\s+/gu, " ")
    .replace(/ (<\/(?:p|h[1-6])>)/gu, "$1")
    .trim();
}

/** Whether marked, the desktop's reader, renders the two the same. */
export function sameMarkdownMeaning(left: string, right: string): boolean {
  return rendered(left) === rendered(right);
}

/**
 * Whether `markdown` is a lossy note: one whose meaning would change if dohc
 * wrote it back from its editor document.
 *
 * A note dohc wrote is its own canonical Markdown, so it skips the render. A
 * note the editor cannot import at all is lossy too, and so is one larger
 * than the engine checks.
 */
export function isLossyMarkdown(markdown: string): boolean {
  return markdownVerdict(markdown) !== "clear";
}

/**
 * "unfit" is Markdown a note cannot hold at all, so it is edited as its file. "lossy" is a note
 * whose save from the editor would change its meaning.
 */
export type NoteVerdict = "clear" | "lossy" | "unfit";

export function markdownVerdict(markdown: string): NoteVerdict {
  if (exceedsLiveMarkdownLimit(markdown)) return "lossy";
  let canonical: string;
  try {
    // Read as dohc opens a file, so a note it saved reads as itself.
    const doc = markdownToYDoc(markdown, { linkSpelling: true, literalPunctuation: true });
    try {
      canonical = yDocToMarkdown(doc);
    } finally {
      doc.destroy();
    }
  } catch (error) {
    return error instanceof NoteDoesNotFitError ? "unfit" : "lossy";
  }
  if (canonical === markdown) return "clear";
  return sameMarkdownMeaning(markdown, canonical) ? "clear" : "lossy";
}

const VERDICT_LIMIT = 256;
const verdicts = new Map<string, boolean>();

/**
 * isLossyMarkdown, remembered in this thread by the caller's digest of the
 * same bytes, so checking unchanged text again is free.
 */
export function isLossyMarkdownCached(digest: string, markdown: string): boolean {
  let lossy = verdicts.get(digest);
  if (lossy === undefined) {
    lossy = isLossyMarkdown(markdown);
    if (verdicts.size >= VERDICT_LIMIT) verdicts.delete(verdicts.keys().next().value!);
    verdicts.set(digest, lossy);
  }
  return lossy;
}

/** What an agent, the CLI or an automation is told when it changes a lossy note. */
export function lossyNoteRefusal(path: string): string {
  return `dohc can't change ${path} without also changing parts it can't show. Edit the file directly instead.`;
}

const utf8 = new TextEncoder();
const sha256 = (text: string) =>
  Array.from(digest(utf8.encode(text)), (byte) => byte.toString(16).padStart(2, "0")).join("");

/** Whether saving needs consent for the source the current head still holds. */
export function isLossyDocument(doc: Y.Doc, headSha256: string | null): boolean {
  return (
    !witnessKeepsMeaning(doc) &&
    (headSha256 === null || headSha256 === doc.getMap("meta").get("dohcMarkdownSourceSha256"))
  );
}

/** isLossyDocument for a document's encoded state, as a session holds it. */
export function isLossyDocumentState(state: Uint8Array, headSha256: string | null): boolean {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, state);
    return isLossyDocument(doc, headSha256);
  } finally {
    doc.destroy();
  }
}

/**
 * Whether a note's witness alone shows it is not a lossy note. Its source
 * keeps its meaning in today's projection of it, so no document holding that
 * witness, edited or not, can be one. False for a witness that is partial, or
 * whose source is larger than the engine checks or doesn't match its
 * recorded digest.
 */
export function witnessKeepsMeaning(doc: Y.Doc): boolean {
  const meta = doc.getMap("meta");
  const source = meta.get("dohcMarkdownSource");
  const sourceSha = meta.get("dohcMarkdownSourceSha256");
  const projectionSha = meta.get("dohcMarkdownSourceProjectionSha256");
  if (source === undefined && sourceSha === undefined && projectionSha === undefined) return true;
  return checkMarkdownWitness(source, sourceSha, projectionSha);
}

/** Check the saved source, independently of the document's later edits. */
export function checkMarkdownWitness(
  source: unknown,
  sourceSha: unknown,
  projectionSha: unknown,
): boolean {
  if (
    typeof source !== "string" ||
    exceedsLiveMarkdownLimit(source) ||
    sourceSha !== sha256(source) ||
    typeof projectionSha !== "string" ||
    !/^[a-f0-9]{64}$/.test(projectionSha)
  )
    return false;
  // A witness saved under a reading later than the first proves only when it recorded that
  // reading's projection.
  return MARKDOWN_READINGS.some((reading, since) => {
    let canonical: string;
    let sealed: boolean;
    try {
      const imported = markdownToYDoc(source, reading);
      try {
        canonical = yDocToMarkdown(imported);
        sealed = holdsSealedPieces(imported);
      } finally {
        imported.destroy();
      }
    } catch {
      return false;
    }
    // Today's projection decides, not the recorded one: an update that changes
    // how dohc writes a note changes its projection but not its meaning.
    return (
      sameMarkdownMeaning(source, canonical) &&
      ((!sealed && since === 0) || projectionSha === sha256(canonical))
    );
  });
}

function holdsSealedPieces(doc: Y.Doc): boolean {
  let sealed = false;
  readBodySequence(getDohcProseMirrorSchema(), doc).descendants((node) => {
    if (node.type.name === "rawBlock" || node.type.name === "rawInline") sealed = true;
    return !sealed;
  });
  return sealed;
}

/** What an agent, the CLI or an automation is told when dohc can't read a note to check it. */
export function unreadNoteRefusal(path: string): string {
  return `dohc couldn't read ${path} to check it, so nothing changed. Try again.`;
}
