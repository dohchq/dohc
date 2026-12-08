// A link read from a file as a bare URL, a bare email, or an angle-bracket
// autolink keeps that spelling in its `spelling` attribute, so the writer can
// give the file back its short form. A link made any other way has none and is
// written in brackets. `docs/engineering/note-body-sequence.md` names the
// stored values. The engine's `ydoc/link_spelling.rs` writes the same bytes.
import { Link } from "@tiptap/extension-link";
import type { JSONContent } from "@tiptap/core";

export const LINK_SPELLINGS = ["bareUrl", "bareEmail", "angle"] as const;
export type LinkSpelling = (typeof LINK_SPELLINGS)[number];

/** A stored spelling, or null for a missing, unknown, or non-string value. */
export const linkSpelling = (value: unknown): LinkSpelling | null =>
  LINK_SPELLINGS.includes(value as LinkSpelling) ? (value as LinkSpelling) : null;

let readsSpelling = false;

/** Runs `read` with the Markdown reader recording each short link's spelling. */
export function readingLinkSpelling<T>(on: boolean, read: () => T): T {
  const was = readsSpelling;
  readsSpelling = on;
  try {
    return read();
  } finally {
    readsSpelling = was;
  }
}

let probe = "";
let probed = "";

/**
 * Runs `write` with the writer keeping each short link short around `marker`, a character an
 * edit puts in a note, in place of `replaced`, to find where text was written.
 */
export function writingAround<T>(marker: string, write: () => T, replaced = ""): T {
  const was = [probe, probed] as const;
  [probe, probed] = [marker, replaced];
  try {
    return write();
  } finally {
    [probe, probed] = was;
  }
}

// Text as the note holds it, without an edit's marker.
const unprobed = (text: string) => (probe ? text.replaceAll(probe, probed) : text);

/**
 * The Link mark with its `spelling`. It renders and parses no HTML attribute,
 * so a copy, a paste, and every link the editor makes have none.
 */
export const DohcLink = Link.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      spelling: { default: null, rendered: false, parseHTML: () => null },
    };
  },
  parseMarkdown: (token, helpers) => {
    const text = typeof token.text === "string" ? token.text : "";
    const href = typeof token.href === "string" ? token.href : "";
    const spelling = readsSpelling ? spellingOf(token.raw ?? "", text, href) : null;
    return helpers.applyMark("link", helpers.parseInline(token.tokens || []), {
      href: token.href,
      title: token.title || null,
      ...(spelling ? { spelling } : {}),
    });
  },
});

function spellingOf(raw: string, text: string, href: string): LinkSpelling | null {
  if (raw === `<${text}>`) return shortLink("angle", text, href) ? "angle" : null;
  if (raw !== text) return null;
  if (shortLink("bareUrl", text, href)) return "bareUrl";
  return shortLink("bareEmail", text, href) ? "bareEmail" : null;
}

const EMAIL = /^[A-Za-z0-9._+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]*[A-Za-z0-9])+$/u;
const WEB = /^https?:\/\/[A-Za-z0-9]/iu;
// Printable ASCII without what a reader could take as other syntax: a
// backslash, a table pipe, quotes, angle and square brackets, `*`, `~`, and
// backticks, and parentheses, whose balance decides where a bare URL ends.
const PLAIN = /^[!#-'+-;=?-Z^_a-{}]+$/u;
// A character reference the reader would decode.
const REFERENCE = /&[A-Za-z0-9#]+;/u;
// What a bare URL's reader leaves out of the URL at its end.
const TRAILING = /[?!.,:;'_]$/u;
// An underscore a reader could take as emphasis: one not between two ASCII letters or digits.
const LOOSE_UNDERSCORE = /(?:^|[^A-Za-z0-9])_|_(?:[^A-Za-z0-9]|$)/u;

/** The short spelling's bytes for a link with this label and destination, if it has one. */
export function shortLink(spelling: LinkSpelling, text: string, href: string): string | null {
  const label = unprobed(text);
  if (!PLAIN.test(label) || REFERENCE.test(label)) return null;
  const email = EMAIL.test(label) && href === `mailto:${label}`;
  // A bare form must also read back whole: `++` starts an underline inside an email.
  const bare = !LOOSE_UNDERSCORE.test(label);
  switch (spelling) {
    case "angle":
      return email || (href === label && WEB.test(label)) ? `<${text}>` : null;
    case "bareEmail":
      return email && bare && !label.includes("++") ? text : null;
    case "bareUrl":
      if (!bare || TRAILING.test(label)) return null;
      return (href === label && WEB.test(label)) ||
        (/^www\.[A-Za-z0-9]/u.test(label) && href === `http://${label}`)
        ? text
        : null;
  }
}

function opens(content: JSONContent[], at: number): boolean {
  const node = content[at];
  if (node === undefined || node.type === "hardBreak") return true;
  if (node.type !== "text" || node.marks?.length) return false;
  const text = unprobed(node.text ?? "");
  return text ? /[ \t\n]$/u.test(text) : opens(content, at - 1);
}
function closes(content: JSONContent[], at: number): boolean {
  const node = content[at];
  if (node === undefined || node.type === "hardBreak") return true;
  if (node.type !== "text" || node.marks?.length) return false;
  const rest = unprobed(node.text ?? "").replace(/^[.,:!?]+/u, "");
  // Punctuation alone must end the line, or what follows it could join the URL.
  return rest ? /^[ \t\n]/u.test(rest) : [undefined, "hardBreak"].includes(content[at + 1]?.type);
}

/**
 * The bytes a link text node is written as in short form, or null to write it
 * in brackets. Only a link that is the node's sole mark, with no title, a
 * valid spelling that matches its label and destination, and plain text, a
 * hard break, or the block's edge on each side, has them.
 */
export function shortLinkAt(content: JSONContent[], index: number): string | null {
  const node = content[index]!;
  const link = node.marks?.length === 1 ? node.marks[0] : undefined;
  if (node.type !== "text" || link?.type !== "link" || link.attrs?.title) return null;
  const spelling = linkSpelling(link.attrs?.spelling);
  if (!spelling || !opens(content, index - 1) || !closes(content, index + 1)) return null;
  const href = link.attrs?.href;
  return typeof href === "string" ? shortLink(spelling, node.text ?? "", href) : null;
}

/** A mark's attributes as a sequence stores them: a link without a valid spelling has no key. */
export function storedMarkAttrs(name: string, attrs: Record<string, unknown>) {
  const stored = { ...attrs };
  if (name === "link" && !linkSpelling(stored.spelling)) delete stored.spelling;
  return stored;
}
