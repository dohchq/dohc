// The dohc Markdown schema and tokenizers, without the Y.Doc conversions.
// Every surface that builds a dohc schema imports its definitions from here,
// so a fix to a tokenizer reaches the editor and the projection together.
import { Extension, Mark, Node, markInputRule } from "@tiptap/core";
import type { JSONContent, MarkdownRendererHelpers, MarkdownToken } from "@tiptap/core";
import { getDefaults, Lexer, Tokenizer, type Tokens } from "marked";
import {
  preprocessTablePipes,
  renderTableToMarkdown,
  Table,
  TableCell,
  TableHeader,
} from "@tiptap/extension-table";
import { BulletList, ListItem, OrderedList, TaskItem, TaskList } from "@tiptap/extension-list";
import { Paragraph } from "@tiptap/extension-paragraph";
import { sanitizeImageSrc, renderMarkdownImage, escapeMarkdownLineBreaks } from "./image-src.js";
import { TABLE_ROW_HEIGHTS_RE, tableRowHeight, tableRowHeights } from "./table-row-heights.js";

export { DohcLink } from "./linkSpelling.js";

// marked reads inline text in a loop that only drops text from the front of
// the source the loop began with. Before each text token it asks every inline
// start where in the rest of that source a token could begin, and it tries
// each tokenizer where the text stops. A search of the whole rest each time
// reads a long run of punctuation once per character, so the reader records
// each loop and the searches below go forward through its source once.
// marked's text stops before each `[`, `<` and `\`, so a token that opens with
// one needs no start.
type InlineRead = {
  lexer: object;
  tokens: object;
  source: string;
  found: Map<string, { from: number; at: number }>;
};
const inlineReads: InlineRead[] = [];

export function readInline<T>(lexer: object, tokens: object, source: string, read: () => T): T {
  inlineReads.push({ lexer, tokens, source, found: new Map() });
  try {
    return read();
  } finally {
    inlineReads.pop();
  }
}

// The loop asking about `src`, which `src` ends, if the reader recorded it.
function inlineRead(src: string, owner: unknown, key: "lexer" | "tokens"): InlineRead | undefined {
  const read = inlineReads.at(-1);
  return read && read[key] === owner && src.length <= read.source.length ? read : undefined;
}

// What `search` finds from `from` in the read's source. A search must find the
// same place from any earlier point, so the last one holds until `from` passes it.
function searchForward(
  read: InlineRead,
  key: string,
  from: number,
  search: (from: number) => number,
): number {
  let found = read.found.get(key);
  if (!found || found.from > from || (found.at >= 0 && found.at < from)) {
    found = { from, at: search(from) };
    read.found.set(key, found);
  }
  return found.at;
}

// The first `character` in `src` at or after `from`, or -1.
function indexAfter(src: string, tokens: unknown, character: string, from: number): number {
  const read = inlineRead(src, tokens, "tokens");
  if (!read) return src.indexOf(character, from);
  const offset = read.source.length - src.length;
  const at = searchForward(read, character, offset + from, (start) =>
    read.source.indexOf(character, start),
  );
  return at < 0 ? -1 : at - offset;
}

// The first `marker` in `src` that `opens` accepts, given the characters before
// and after it, or -1. Tiptap types a start's `this` as the tokenizer, but
// marked calls it with `{ lexer }`.
function markerStart(
  context: unknown,
  src: string,
  marker: string,
  opens: (before: string | undefined, after: string | undefined) => boolean,
): number {
  const search = (text: string, at: number) => {
    for (at = text.indexOf(marker, at); at >= 0; at = text.indexOf(marker, at + 1)) {
      if (opens(text[at - 1], text[at + marker.length])) return at;
    }
    return -1;
  };
  const read = inlineRead(src, (context as { lexer?: object } | undefined)?.lexer, "lexer");
  if (!read) return search(src, 0);
  const text = read.source;
  const from = text.length - src.length;
  if (text.startsWith(marker, from) && opens(undefined, text[from + marker.length])) return 0;
  // A marker after `from` has the same character before it in each later ask.
  const at = searchForward(read, marker, from + 1, (start) => search(text, start));
  return at < 0 ? -1 : at - from;
}

// marked asks where a block may start only to cut the paragraph it is about
// to read, and that paragraph ends at the first line holding only spaces. A
// search past that line would read the rest of the document per paragraph.
function paragraphRegion(src: string): string {
  let lineEnd = src.indexOf("\n");
  while (lineEnd >= 0) {
    let next = lineEnd + 1;
    while (src[next] === " ") next += 1;
    if (next === src.length || src[next] === "\n") return src.slice(0, lineEnd);
    lineEnd = src.indexOf("\n", next);
  }
  return src;
}

// marked gives the block starts below the paragraph's text less its first
// character, so that text begins mid-line, never at the start of a line. A
// marker may follow up to three spaces, as in the engine.
function lineMarkerStart(source: string, marker: string): number {
  const src = paragraphRegion(source);
  let markerIndex = src.indexOf(marker);
  while (markerIndex >= 0) {
    let lineStart = markerIndex;
    while (lineStart > 0 && markerIndex - lineStart < 3 && src[lineStart - 1] === " ") {
      lineStart -= 1;
    }
    if (lineStart > 0 && src[lineStart - 1] === "\n") {
      return lineStart <= 1 ? 0 : lineStart;
    }
    markerIndex = src.indexOf(marker, markerIndex + marker.length);
  }
  return -1;
}

function calloutStart(source: string): number {
  const src = paragraphRegion(source);
  let markerIndex = src.indexOf("[!");
  while (markerIndex >= 0) {
    let quoteIndex = markerIndex - 1;
    if (quoteIndex >= 0 && /\s/u.test(src[quoteIndex]!)) quoteIndex -= 1;
    if (quoteIndex >= 0 && src[quoteIndex] === ">") {
      let lineStart = quoteIndex;
      while (lineStart > 0 && quoteIndex - lineStart < 3 && src[lineStart - 1] === " ") {
        lineStart -= 1;
      }
      if (lineStart > 0 && src[lineStart - 1] === "\n") {
        return lineStart <= 1 ? 0 : lineStart;
      }
    }
    markerIndex = src.indexOf("[!", markerIndex + 2);
  }
  return -1;
}

function closingWikilinkFrom(text: string, from: number): number {
  for (let index = from; index < text.length - 1; index += 1) {
    if (text[index] === "\\") {
      index += 1;
      continue;
    }
    if (text[index] === "]" && text[index + 1] === "]") return index;
  }
  return -1;
}

// The first unescaped `]]` after the `[[` that opens `src`, or -1.
function findClosingWikilink(src: string, tokens: unknown): number {
  const read = inlineRead(src, tokens, "tokens");
  if (!read) return closingWikilinkFrom(src, 2);
  const text = read.source;
  const offset = text.length - src.length;
  // A backslash run where this search begins pairs up differently from the
  // same run inside an earlier search. Past the first other character, each
  // search reads every character the same way.
  let at = offset + 2;
  while (text[at] === "\\") at += 2;
  if (at >= text.length - 1) return -1;
  if (text[at] === "]" && text[at + 1] === "]") return at - offset;
  const close = searchForward(read, "]]", at + 1, (start) => closingWikilinkFrom(text, start));
  return close < 0 ? -1 : close - offset;
}

// A wikilink's `target`/`label` are delimited by `|` and closed by `]]`, so a
// value that itself contains `\`, `]`, or `|` must be backslash-escaped when
// serialized or it would re-parse as a truncated link (e.g. a mention labeled
// `Plan ]] Draft` would close the wikilink early). escape/unescape are inverses
// applied at renderMarkdown/parse time; the node attrs always hold the raw,
// human-readable value.
function escapeWikilinkPart(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/([\]|])/g, "\\$1");
}

function unescapeWikilinkPart(value: string): string {
  return value.replace(/\\([\\\]|])/g, "$1");
}

function splitWikilinkInner(inner: string): [string, string | null] {
  for (let index = 0; index < inner.length; index += 1) {
    if (inner[index] === "\\") {
      index += 1;
      continue;
    }
    if (inner[index] === "|") {
      return [
        unescapeWikilinkPart(inner.slice(0, index)),
        unescapeWikilinkPart(inner.slice(index + 1)),
      ];
    }
  }
  return [unescapeWikilinkPart(inner), null];
}

function imageAltText(token: MarkdownToken): string {
  if (!token.tokens) return token.text ?? "";
  const reading = markdownParseState.images;
  if (reading === true) return token.tokens.map(imageAltPart).join("");
  // File seeds and earlier witnesses used only the immediate child fields.
  const previous = token.tokens
    .map((child) => String(child.content ?? child.text ?? child.value ?? ""))
    .join("");
  if (!reading) return previous;
  const current = token.tokens.map(imageAltPart).join("");
  if (previous !== current) reading.changed = true;
  return current;
}

function imageAltPart(token: MarkdownToken): string {
  // A mark's final backslash can carry the parser's literal-punctuation
  // marker. An image description has no marks, only the escaped character.
  if (token.type === "escape" && token.raw === "\\\\") return "\\";
  switch (token.type) {
    case "mathInline":
      return String(token.tex ?? "");
    case "inlineAtom":
      return token.raw ?? "";
    case "wikilink":
      return String(token.label ?? token.target ?? "");
    case "highlight":
      return (token.tokens ?? [])
        .map(imageAltPart)
        .join("")
        .replaceAll(HIGHLIGHT_EQUALS_PLACEHOLDER, "=");
    default:
      return String(token.content ?? token.text ?? token.value ?? "");
  }
}

// Tiptap otherwise converts strings such as "001" and "false" to numbers and booleans.
function textAttribute(name: string, fallback: string | null = "") {
  return {
    default: fallback,
    parseHTML: (element: HTMLElement) => element.getAttribute(name) ?? fallback,
  };
}

function delimitedText(open: string, close = open) {
  return {
    default: "",
    parseHTML: (element: HTMLElement) => {
      const text = element.textContent ?? "";
      return text.startsWith(open) && text.endsWith(close)
        ? text.slice(open.length, -close.length)
        : text;
    },
  };
}

export const DohcImage = Node.create({
  name: "image",
  inline: true,
  group: "inline",
  atom: true,
  draggable: true,

  addAttributes() {
    return {
      src: {
        default: "",
        parseHTML: (element: HTMLElement) => sanitizeImageSrc(element.getAttribute("src") ?? ""),
      },
      alt: textAttribute("alt"),
      title: textAttribute("title", null),
    };
  },

  parseHTML() {
    return [{ tag: "img[src]" }];
  },

  renderHTML({ node }) {
    const attrs: Record<string, string> = {
      src: sanitizeImageSrc(String(node.attrs.src ?? "")),
      alt: String(node.attrs.alt ?? ""),
    };
    if (typeof node.attrs.title === "string" && node.attrs.title.length > 0) {
      attrs.title = node.attrs.title;
    }
    return ["img", attrs];
  },

  markdownTokenName: "image",

  parseMarkdown: (token, helpers) =>
    helpers.createNode("image", {
      src: sanitizeImageSrc(String(token.href ?? "")),
      alt: imageAltText(token),
      title: String(token.title ?? "") || null,
    }),

  renderMarkdown: (node) => renderMarkdownImage(node.attrs ?? {}),
});

const DohcEscapedPunctuation = Node.create({
  name: "escapedPunctuation",
  inline: true,
  group: "inline",
  atom: true,

  addAttributes() {
    return {
      value: { default: "" },
    };
  },

  parseHTML() {
    return [
      {
        tag: "span[data-dohc-escaped-punctuation]",
        getAttrs: (dom) => {
          if (typeof dom === "string") return false;
          const value = dom.getAttribute("data-dohc-escaped-punctuation");
          return value != null ? { value } : false;
        },
      },
    ];
  },

  renderHTML({ node }) {
    return [
      "span",
      { "data-dohc-escaped-punctuation": node.attrs.value },
      String(node.attrs.value ?? ""),
    ];
  },

  markdownTokenName: "dohcEscape",

  markdownTokenizer: {
    name: "dohcEscape",
    level: "inline",
    // Without a start, Tiptap would run the tokenizer as one.
    start: () => -1,
    tokenize(src) {
      const match = /^\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/.exec(src);
      if (!match) return undefined;
      return { type: "dohcEscape", raw: match[0], value: match[1] };
    },
  },

  parseMarkdown: (token, helpers) =>
    helpers.createNode("escapedPunctuation", {
      value: token.value,
    }),

  renderMarkdown: (node) => `\\${escapeMarkdownLineBreaks(String(node.attrs?.value ?? ""))}`,
});

const DohcWikilink = Node.create({
  name: "wikilink",
  priority: 1000,
  inline: true,
  group: "inline",
  atom: true,

  addAttributes() {
    return {
      target: textAttribute("data-dohc-wikilink"),
      label: textAttribute("data-dohc-wikilink-label", null),
    };
  },

  parseHTML() {
    return [{ tag: "span[data-dohc-wikilink]" }];
  },

  renderHTML({ node }) {
    return [
      "span",
      {
        class: "dohc-wikilink-pill",
        contenteditable: "false",
        "data-wikilink-target": node.attrs.target,
        "data-dohc-wikilink": node.attrs.target,
        "data-dohc-wikilink-label": node.attrs.label,
      },
      node.attrs.label || node.attrs.target,
    ];
  },

  markdownTokenizer: {
    name: "wikilink",
    level: "inline",
    start: () => -1,
    tokenize(src, tokens) {
      if (!src.startsWith("[[")) return undefined;
      const closingIndex = findClosingWikilink(src, tokens);
      if (closingIndex === -1) return undefined;
      const raw = src.slice(0, closingIndex + 2);
      const [target, label] = splitWikilinkInner(raw.slice(2, -2));
      return { type: "wikilink", raw, target, label };
    },
  },

  parseMarkdown: (token, helpers) =>
    helpers.createNode("wikilink", {
      target: token.target,
      label: token.label ?? null,
    }),

  renderMarkdown: (node) => {
    const target = escapeWikilinkPart(String(node.attrs?.target ?? ""));
    const label = node.attrs?.label;
    return label ? `[[${target}|${escapeWikilinkPart(String(label))}]]` : `[[${target}]]`;
  },
});

const DohcInlineAtom = Node.create({
  name: "inlineAtom",
  priority: 1000,
  inline: true,
  group: "inline",
  atom: true,

  addAttributes() {
    return {
      atomId: textAttribute("data-dohc-inline-atom"),
      params: textAttribute("data-dohc-inline-atom-params"),
      source: delimitedText("{{", "}}"),
    };
  },

  parseHTML() {
    return [{ tag: "span[data-dohc-inline-atom]" }];
  },

  renderHTML({ node }) {
    return [
      "span",
      {
        "data-dohc-inline-atom": node.attrs.atomId,
        "data-dohc-inline-atom-params": node.attrs.params,
      },
      `{{${node.attrs.source || `atom:${node.attrs.atomId ?? ""}`}}}`,
    ];
  },

  markdownTokenizer: {
    name: "inlineAtom",
    level: "inline",
    start(src) {
      return markerStart(this, src, "{{atom:", () => true);
    },
    tokenize(src, tokens) {
      if (!src.startsWith("{{atom:")) return undefined;
      // Neither the id nor the params may hold `}`, so the first one ends the atom.
      const close = indexAfter(src, tokens, "}", 7);
      if (close < 0 || src[close + 1] !== "}") return undefined;
      const match = /^(\S+)([\s\S]*)$/.exec(src.slice(7, close));
      if (!match) return undefined;
      const raw = src.slice(0, close + 2);
      const [, atomId = "", params = ""] = match;
      return {
        type: "inlineAtom",
        raw,
        atomId,
        params: params.trim(),
        source: raw.slice(2, -2),
      };
    },
  },

  parseMarkdown: (token, helpers) =>
    helpers.createNode("inlineAtom", {
      atomId: token.atomId,
      params: token.params,
      source: token.source,
    }),

  renderMarkdown: (node) => `{{${node.attrs?.source || `atom:${node.attrs?.atomId ?? ""}`}}}`,
});

// Obsidian callout syntax: a blockquote whose first line is `[!type]` with an
// optional fold flag (`-` folded, `+` open) and an optional title, e.g.
// `> [!note]- My title`. Unknown callout types are preserved verbatim (styled
// like a note but keeping the original type string) so nothing is ever dropped.
// The callout and display math are block nodes. One below the paragraph's
// priority of 1000 keeps the paragraph the block an empty document fills with:
// a callout holds `block+`, so filling with one would recurse without end, as
// a browser's HTML parse of `<!-- note -->` does. It stays above every
// default-priority tokenizer, so the block tokenizers register in the same order.
const CUSTOM_BLOCK_PRIORITY = 999;

const DEFAULT_CALLOUT_TYPE = "note";
const CALLOUT_HEADER_RE = /^\[!([^\]\n]+)\]([+-]?)[ \t]*(.*)$/;
const CALLOUT_LINE_RE = /^ {0,3}>/;

function stripBlockquotePrefix(line: string): string {
  return line.replace(/^ {0,3}> ?/, "");
}

function normalizeCalloutFold(value: unknown): "" | "-" | "+" {
  return value === "-" || value === "+" ? value : "";
}

function calloutTitleForMarkdown(value: unknown): string {
  return String(value ?? "")
    .replace(/[\r\n]+/g, " ")
    .trim();
}

function findClosingHighlight(src: string): number {
  for (let index = 2; index < src.length - 1; index += 1) {
    if (src[index] === "\\") {
      index += 1;
      continue;
    }
    if (src[index] === "=" && src[index + 1] === "=") return index;
  }
  return -1;
}

// Every `=` inside highlighted text is backslash-escaped so the inline
// tokenizer's `\`-skipping in findClosingHighlight never mistakes it for a
// closing delimiter. Escaping only runs of `==` is not enough: a single `=`
// sitting next to the closing `==` (e.g. the highlight body `a=`) would
// serialize to `==a===`, whose first `==` scanned from the left closes the mark
// one char early. The base markdown manager renders a mark's inner text
// verbatim (only its opening/closing `==` delimiters come from renderMarkdown),
// so this escaping has to be applied to the highlight-marked text nodes before
// serialization. Return a fresh tree to keep the original text intact.
export function escapeHighlightMarkdown(node: JSONContent): JSONContent {
  const next: JSONContent = { ...node };
  if (typeof node.text === "string" && node.marks?.some((mark) => mark.type === "highlight")) {
    next.text = node.text.replace(/=/g, "\\=");
  }
  if (Array.isArray(node.content)) {
    next.content = node.content.map(escapeHighlightMarkdown);
  }
  return next;
}

// A `\=` inside a highlight must round-trip as a literal `=` in a plain text
// node — not as an escapedPunctuation atom, because the base manager closes and
// reopens marks around every inline atom, which would split the `==...==` span.
// We therefore decode `\=` to this private-use placeholder before tokenizing
// (so marked sees ordinary text, and no bare `==` can re-fire the highlight
// rule), then restore it to `=` in the parsed text nodes.
const HIGHLIGHT_EQUALS_PLACEHOLDER = "\uE010";

function restoreHighlightPlaceholders(nodes: JSONContent[]): JSONContent[] {
  return nodes.map((node) => {
    const next: JSONContent = { ...node };
    if (typeof node.text === "string" && node.text.includes(HIGHLIGHT_EQUALS_PLACEHOLDER)) {
      next.text = node.text.split(HIGHLIGHT_EQUALS_PLACEHOLDER).join("=");
    }
    if (Array.isArray(node.content)) {
      next.content = restoreHighlightPlaceholders(node.content);
    }
    return next;
  });
}

// Inline (non-block) node types this pipeline can emit. Loose inline children
// under a `block+` callout (e.g. a callout nested in a tight list item, where
// marked yields inline text tokens instead of a paragraph) must be wrapped in a
// paragraph or the projection drops them.
const INLINE_CALLOUT_CHILD_TYPES = new Set([
  "text",
  "hardBreak",
  "image",
  "escapedPunctuation",
  "wikilink",
  "inlineAtom",
]);

type CalloutParseHelpers = {
  createNode: (
    type: string,
    attrs?: Record<string, unknown>,
    content?: JSONContent[],
  ) => JSONContent;
};

function wrapLooseCalloutChildren(
  children: JSONContent[],
  helpers: CalloutParseHelpers,
): JSONContent[] {
  const result: JSONContent[] = [];
  let run: JSONContent[] = [];
  const flush = () => {
    if (run.length > 0) {
      result.push(helpers.createNode("paragraph", {}, run));
      run = [];
    }
  };
  for (const child of children) {
    if (typeof child?.type === "string" && INLINE_CALLOUT_CHILD_TYPES.has(child.type)) {
      run.push(child);
    } else {
      flush();
      result.push(child);
    }
  }
  flush();
  return result;
}

// A line that begins a new block construct, so it must not be absorbed as a
// blockquote-style lazy-continuation line of the callout's trailing paragraph.
const CALLOUT_LAZY_BREAK_RE =
  /^ {0,3}(?:>|#{1,6}(?:[ \t]|$)|(?:```|~~~)|[-*+](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$)|(?:-[ \t]*){3,}$|(?:_[ \t]*){3,}$|(?:\*[ \t]*){3,}$|<[a-zA-Z!/])/;

// A code fence opener (```/~~~, up to 3 leading spaces, optional info string).
// Returns the fence run so the closer can be length/char-matched.
function calloutFenceOpener(line: string): string | null {
  const match = /^ {0,3}(`{3,}|~{3,})/.exec(line);
  return match ? (match[1] ?? null) : null;
}

// A fence closer: same character as the opener, at least as long, nothing but
// trailing whitespace after it.
function isCalloutFenceCloser(line: string, opener: string): boolean {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  if (!match) return false;
  const fence = match[1] ?? "";
  return fence[0] === opener[0] && fence.length >= opener.length;
}

const DohcCallout = Node.create({
  name: "callout",
  priority: CUSTOM_BLOCK_PRIORITY,
  group: "block",
  content: "block+",
  defining: true,

  addAttributes() {
    return {
      calloutType: textAttribute("data-callout-type", DEFAULT_CALLOUT_TYPE),
      title: textAttribute("data-callout-title"),
      fold: {
        default: "",
        parseHTML: (element: HTMLElement) =>
          normalizeCalloutFold(element.getAttribute("data-fold")),
      },
    };
  },

  parseHTML() {
    return [{ tag: "div[data-dohc-callout]" }];
  },

  renderHTML({ node }) {
    return [
      "div",
      {
        class: "dohc-callout",
        "data-dohc-callout": "",
        "data-callout-type": String(node.attrs.calloutType ?? DEFAULT_CALLOUT_TYPE),
        "data-fold": normalizeCalloutFold(node.attrs.fold),
        "data-callout-title": String(node.attrs.title ?? ""),
      },
      ["div", { class: "dohc-callout-body" }, 0],
    ];
  },

  // Block-level tokenizer so plain blockquotes (no `[!type]` first line) fall
  // through to the built-in blockquote tokenizer untouched — we only claim the
  // block when the header line matches, otherwise we return undefined.
  markdownTokenizer: {
    name: "callout",
    level: "block",
    start: calloutStart,
    tokenize(src, _tokens, helpers) {
      const newline = src.indexOf("\n");
      const first = newline < 0 ? src : src.slice(0, newline);
      if (!CALLOUT_LINE_RE.test(first)) return undefined;
      const header = CALLOUT_HEADER_RE.exec(stripBlockquotePrefix(first));
      if (!header) return undefined;
      // Track whether an open paragraph is currently continuable, so we only
      // absorb blockquote-style lazy-continuation lines (mirroring CommonMark).
      // A blank inner line, a heading/list/hr/html/nested-quote, or a fenced
      // code block all close the paragraph — only then must an unquoted line not
      // be pulled in. Tracking just "was the last line blank" wrongly absorbed
      // text after a fence/heading whose (non-blank) line left no paragraph open.
      // The header itself can take a lazy continuation.
      let paragraphOpen = true;
      // Non-null while inside a `>`-quoted fenced code block (holds the opener
      // run) so its content lines aren't mistaken for paragraph text.
      let openFence: string | null = null;
      const applyInnerLine = (inner: string) => {
        if (openFence !== null) {
          if (isCalloutFenceCloser(inner, openFence)) openFence = null;
          paragraphOpen = false;
          return;
        }
        const opener = calloutFenceOpener(inner);
        if (opener !== null) {
          openFence = opener;
          paragraphOpen = false;
        } else if (inner.trim() === "" || CALLOUT_LAZY_BREAK_RE.test(inner)) {
          paragraphOpen = false;
        } else {
          paragraphOpen = true;
        }
      };
      // Splitting the remaining document for each callout is quadratic. Keep
      // end just before the newline after the last line we accepted.
      let end = first.length;
      const bodyLines: string[] = [];
      while (end < src.length) {
        const start = end + 1;
        const next = src.indexOf("\n", start);
        const lineEnd = next < 0 ? src.length : next;
        const line = src.slice(start, lineEnd);
        if (CALLOUT_LINE_RE.test(line)) {
          const inner = stripBlockquotePrefix(line);
          applyInnerLine(inner);
          bodyLines.push(inner);
        } else {
          if (!paragraphOpen || line.trim() === "" || CALLOUT_LAZY_BREAK_RE.test(line)) break;
          bodyLines.push(line);
        }
        end = lineEnd;
      }
      const [, calloutType = "", fold = "", title = ""] = header;
      const body = bodyLines.join("\n");
      return {
        type: "callout",
        raw: src.slice(0, end),
        calloutType: calloutType.trim() || DEFAULT_CALLOUT_TYPE,
        fold: normalizeCalloutFold(fold),
        title: title.trim(),
        tokens: body.trim() ? helpers.blockTokens(body) : [],
      };
    },
  },

  parseMarkdown: (token, helpers) => {
    const parsed = token.tokens?.length ? helpers.parseChildren(token.tokens) : [];
    const children = wrapLooseCalloutChildren(parsed, helpers);
    return helpers.createNode(
      "callout",
      {
        calloutType: token.calloutType ?? DEFAULT_CALLOUT_TYPE,
        title: token.title ?? "",
        fold: normalizeCalloutFold(token.fold),
      },
      children.length > 0 ? children : [helpers.createNode("paragraph", {}, [])],
    );
  },

  renderMarkdown: (node, helpers) => {
    const calloutType = String(node.attrs?.calloutType ?? DEFAULT_CALLOUT_TYPE);
    const fold = normalizeCalloutFold(node.attrs?.fold);
    const title = calloutTitleForMarkdown(node.attrs?.title);
    const header = `[!${calloutType}]${fold}${title ? ` ${title}` : ""}`;
    const prefix = ">";
    const content = node.content ?? [];
    const rendered = content.map((child, index) =>
      helpers.renderChild ? helpers.renderChild(child, index) : helpers.renderChildren([child]),
    );
    // A callout whose only content is an empty paragraph (e.g. a title-only
    // callout) has no body: emit just the header instead of a stray `>` line.
    if (!rendered.some((block) => block.trim() !== "")) {
      return `${prefix} ${header}`;
    }
    const blocks = rendered.map((block) =>
      block
        .split("\n")
        .map((line) => (line.trim() === "" ? prefix : `${prefix} ${line}`))
        .join("\n"),
    );
    return `${prefix} ${header}\n${blocks.join(`\n${prefix}\n`)}`;
  },
});

// Obsidian/extended-CommonMark `==highlight==`. The base parser has no `==`
// rule, so we register a custom inline tokenizer (mirroring the wikilink hook)
// that requires flanking non-space characters so stray `=` and `a == b` never
// fire, and round-trips nested marks like `**==x==**`.
const DohcHighlight = Mark.create({
  name: "highlight",

  parseHTML() {
    return [{ tag: "mark" }, { tag: "span[data-dohc-highlight]" }];
  },

  renderHTML() {
    return ["mark", { class: "dohc-highlight", "data-dohc-highlight": "" }, 0];
  },

  addInputRules() {
    return [
      markInputRule({
        find: /(?:^|\s)(==(?!\s)((?:[^=]+))==)$/,
        type: this.type,
      }),
    ];
  },

  addKeyboardShortcuts() {
    return {
      "Mod-Shift-h": () => this.editor.commands.toggleMark(this.name),
    };
  },

  markdownTokenizer: {
    name: "highlight",
    level: "inline",
    start(src) {
      return markerStart(
        this,
        src,
        "==",
        (before, after) =>
          before !== "\\" && before !== "=" && (after === undefined || /[^\s=]/.test(after)),
      );
    },
    tokenize(src, _tokens, helpers) {
      if (!src.startsWith("==")) return undefined;
      if (/\s/.test(src[2] ?? "")) return undefined;
      const closing = findClosingHighlight(src);
      if (closing === -1) return undefined;
      if (/\s/.test(src[closing - 1] ?? "")) return undefined;
      const raw = src.slice(0, closing + 2);
      const inner = raw.slice(2, -2);
      if (!inner) return undefined;
      const decoded = inner.replace(/\\=/g, HIGHLIGHT_EQUALS_PLACEHOLDER);
      return { type: "highlight", raw, tokens: helpers.inlineTokens(decoded) };
    },
  },

  parseMarkdown: (token, helpers) =>
    helpers.applyMark(
      "highlight",
      restoreHighlightPlaceholders(helpers.parseInline(token.tokens ?? [])),
    ),

  renderMarkdown: (node, helpers) => `==${helpers.renderChildren(node.content ?? [])}==`,
});

/**
 * Marks a `*`, `_`, backtick, or backslash typed as text, so the writers keep
 * it text. A span preserves the mark on copy and paste. Code drops it.
 */
export const LITERAL_PUNCTUATION = "literalPunctuation";
const DohcLiteralPunctuation = Mark.create({
  name: LITERAL_PUNCTUATION,
  inclusive: false,
  // Copied text carries the mark in its HTML, so pasting it keeps the punctuation as text.
  parseHTML: () => [{ tag: "span[data-literal-punctuation]" }],
  renderHTML: () => ["span", { "data-literal-punctuation": "" }, 0],
});

// Obsidian/Pandoc TeX math. Inline `$...$` and block `$$...$$` (single- or
// multi-line). Both are atom nodes carrying the raw TeX in a `tex` attr; the
// original `$`/`$$` delimiters are re-emitted verbatim so the round-trip is
// byte-identical. Rendering the TeX to KaTeX is a desktop-only concern
// (mathRender.ts) — these nodes stay pure so the projection package, which
// never paints a screen, has no KaTeX dependency.
//
// Inline flanking rules mirror Pandoc's `tex_math_dollars` so ordinary prose
// with dollar signs never turns into math:
//   - the opening `$` must be followed by a non-space, non-`$` character,
//   - the closing `$` must be preceded by a non-space character,
//   - the closing `$` must not be immediately followed by a digit.
// So `$5 and $6` and `a $ b` never fire, while `$x$` does. A backslash-escaped
// `\$` is left to the `dohcEscape` token (an escapedPunctuation node), so it
// stays a literal dollar and never opens or closes math — findClosingInlineMath
// skips `\`-escaped characters for the same reason.
function findClosingInlineMath(src: string): number {
  for (let index = 1; index < src.length; index += 1) {
    if (src[index] === "\\") {
      index += 1;
      continue;
    }
    if (src[index] === "$") return index;
  }
  return -1;
}

export const DohcMathInline = Node.create({
  name: "mathInline",
  priority: 1000,
  inline: true,
  group: "inline",
  atom: true,

  addAttributes() {
    return {
      tex: delimitedText("$"),
    };
  },

  parseHTML() {
    return [{ tag: "span[data-dohc-math-inline]" }];
  },

  renderHTML({ node }) {
    return [
      "span",
      { class: "dohc-math dohc-math-inline", "data-dohc-math-inline": "" },
      `$${String(node.attrs.tex ?? "")}$`,
    ];
  },

  markdownTokenizer: {
    name: "mathInline",
    level: "inline",
    start(src) {
      // Opening `$` must not be preceded by `\` (escaped) or another `$` (that
      // is block/display `$$`), and must be followed by a non-space, non-`$`.
      return markerStart(
        this,
        src,
        "$",
        (before, after) => before !== "\\" && before !== "$" && /[^\s$]/.test(after ?? "$"),
      );
    },
    tokenize(src) {
      if (!src.startsWith("$")) return undefined;
      const opening = src[1] ?? "";
      // Opening `$` must be followed by a non-space, non-`$` char (a leading
      // `$$` is block/display math, handled by the block tokenizer).
      if (opening === "" || opening === "$" || /\s/.test(opening)) return undefined;
      const closing = findClosingInlineMath(src);
      if (closing === -1) return undefined;
      // Closing `$` preceded by non-space, and not immediately followed by a
      // digit — so `$20 and $30` stays literal.
      if (/\s/.test(src[closing - 1] ?? "")) return undefined;
      if (/\d/.test(src[closing + 1] ?? "")) return undefined;
      const raw = src.slice(0, closing + 1);
      const tex = raw.slice(1, -1);
      return { type: "mathInline", raw, tex };
    },
  },

  parseMarkdown: (token, helpers) => helpers.createNode("mathInline", { tex: token.tex }),

  renderMarkdown: (node) => `$${String(node.attrs?.tex ?? "")}$`,
});

export const DohcMathBlock = Node.create({
  name: "mathBlock",
  priority: CUSTOM_BLOCK_PRIORITY,
  group: "block",
  atom: true,

  addAttributes() {
    return {
      tex: delimitedText("$$"),
    };
  },

  parseHTML() {
    return [{ tag: "div[data-dohc-math-block]" }];
  },

  renderHTML({ node }) {
    return [
      "div",
      { class: "dohc-math dohc-math-block", "data-dohc-math-block": "" },
      `$$${String(node.attrs.tex ?? "")}$$`,
    ];
  },

  // Block-level tokenizer so a standalone `$$...$$` (single- or multi-line) is
  // its own block. The `tex` attr stores the exact text between the delimiters
  // — including any surrounding newlines — so `$$\nx\n$$` and `$$x$$` each
  // re-serialize byte-for-byte.
  markdownTokenizer: {
    name: "mathBlock",
    level: "block",
    start: (src) => lineMarkerStart(src, "$$"),
    tokenize(src) {
      let open = 0;
      while (open < 3 && src[open] === " ") open += 1;
      if (!src.startsWith("$$", open)) return undefined;
      const closing = src.indexOf("$$", open + 2);
      if (closing === -1) return undefined;
      // The closing `$$` must end its line (or the document), so a mid-line
      // `$$x$$ trailing` is left as literal text instead of being sliced into
      // a stray block that would not round-trip.
      const afterClosing = src[closing + 2] ?? "\n";
      if (afterClosing !== "\n") return undefined;
      const raw = src.slice(0, closing + 2);
      const tex = src.slice(open + 2, closing);
      return { type: "mathBlock", raw, tex };
    },
  },

  parseMarkdown: (token, helpers) => helpers.createNode("mathBlock", { tex: token.tex }),

  renderMarkdown: (node) => `$$${String(node.attrs?.tex ?? "")}$$`,
});

// Sealed pieces: Markdown the editor cannot represent, kept as the file spells
// it. Both writers write `source` back exactly. A block is a raw HTML block, an
// HTML comment or a run of link reference definitions; an inline piece is a
// tag or a run of them, a link through a reference, or a link on a picture.
// Every editor must know them, because the editor binding deletes a node its
// schema cannot make.
// Their HTML holds the source as text so a paste brings it back; their parse
// rules rank above the code block's and code mark's, which match the same tags.
// Their text is the source too, for a plain-text copy.
const sealedSource = (node: { attrs: Record<string, unknown> }) => String(node.attrs.source ?? "");

export function joinSealedBlocks(content: JSONContent[]): JSONContent[] {
  const joined: JSONContent[] = [];
  let tight = false;
  for (const block of content) {
    if (block.type !== "rawBlock") {
      joined.push(block);
      tight = false;
      continue;
    }
    const raw = String(block.attrs?.source ?? "");
    const breaks = /\n[ \t\n]*$/u.exec(raw);
    const source = breaks ? raw.slice(0, breaks.index) : raw;
    const previous = joined.at(-1);
    if (tight && previous) {
      previous.attrs = { source: `${String(previous.attrs?.source)}\n${source}` };
    } else {
      joined.push({ type: "rawBlock", attrs: { source } });
    }
    tight = breaks?.[0] === "\n";
  }
  return joined;
}
const sealedText = {
  renderText: ({ node }: { node: { attrs: Record<string, unknown> } }) => sealedSource(node),
  // A plain ProseMirror view, as on the share page and phone, reads leafText.
  extendNodeSchema: (extension: { name: string }) =>
    extension.name === "rawBlock" || extension.name === "rawInline"
      ? { leafText: sealedSource }
      : {},
};
export const DohcRawBlock = Node.create({
  ...sealedText,
  name: "rawBlock",
  priority: CUSTOM_BLOCK_PRIORITY,
  group: "block",
  atom: true,
  addAttributes() {
    return { source: { default: "", parseHTML: (element) => element.textContent ?? "" } };
  },
  parseHTML() {
    return [{ tag: "pre[data-dohc-raw-block]", priority: 100 }];
  },
  renderHTML({ node }) {
    return [
      "pre",
      { class: "dohc-raw dohc-raw-block", "data-dohc-raw-block": "" },
      String(node.attrs.source ?? ""),
    ];
  },
  renderMarkdown: (node) => String(node.attrs?.source ?? ""),
});

export const DohcRawInline = Node.create({
  ...sealedText,
  name: "rawInline",
  priority: 1000,
  inline: true,
  group: "inline",
  atom: true,
  addAttributes() {
    return { source: { default: "", parseHTML: (element) => element.textContent ?? "" } };
  },
  parseHTML() {
    return [{ tag: "code[data-dohc-raw-inline]", priority: 100 }];
  },
  renderHTML({ node }) {
    return [
      "code",
      { class: "dohc-raw dohc-raw-inline", "data-dohc-raw-inline": "" },
      String(node.attrs.source ?? ""),
    ];
  },
  markdownTokenName: "dohcRawInline",
  parseMarkdown: (token) => ({ type: "rawInline", attrs: { source: String(token.dohcSource) } }),
  renderMarkdown: (node) => String(node.attrs?.source ?? ""),
});

// Row height is editor layout metadata. It lives on the canonical Y.Doc so a
// resized table remains stable across collaborative edits and reloads. GFM
// has no row-height syntax, so the Markdown projectors write it in an HTML
// comment above the table. HTML import/export keeps it through
// data-row-height.
export const DohcTableRowHeight = Extension.create({
  name: "dohcTableRowHeight",

  addGlobalAttributes() {
    return [
      {
        types: ["tableRow"],
        attributes: {
          height: {
            default: null,
            parseHTML: (element) => {
              const raw = element.getAttribute("data-row-height") ?? element.style.height;
              const height = Number.parseFloat(raw);
              return Number.isFinite(height) && height > 0 ? Math.round(height) : null;
            },
            renderHTML: (attributes) => {
              const height = Number(attributes.height);
              if (!Number.isFinite(height) || height <= 0) return {};
              const rounded = Math.round(height);
              return {
                "data-row-height": String(rounded),
                style: `height: ${rounded}px`,
              };
            },
          },
        },
      },
    ];
  },
});

// A bare TaskItem takes `paragraph+`, which makes an indented list under a
// checkbox schema-invalid — the Y.Doc conversion then drops the whole task
// list. `nested: true` widens it to `paragraph block*`. Every dohc
// schema registers this extension so the editor and the conversions agree.
export const DohcTaskItem = TaskItem.extend({
  addKeyboardShortcuts() {
    const shortcuts = this.parent?.();
    return {
      ...shortcuts,
      Enter: ({ editor }) => {
        const { state, view } = editor;
        const { empty, $from } = state.selection;
        const item = $from.depth >= 2 ? $from.node(-1) : null;
        if (
          !empty ||
          $from.parentOffset !== 0 ||
          item?.type !== this.type ||
          !item.attrs.checked ||
          $from.index(-1) !== 0 ||
          $from.parent.content.size === 0
        )
          return shortcuts?.Enter?.({ editor }) ?? false;

        // Splitting here leaves a checked blank and moves all the text to an unchecked item.
        // Insert the blank before the task so its check and caret stay with the text.
        const blank = this.type.createAndFill();
        if (!blank) return false;
        const tr = state.tr.insert($from.before(-1), blank);
        if (state.storedMarks) tr.setStoredMarks(state.storedMarks);
        view.dispatch(tr.scrollIntoView());
        return true;
      },
    };
  },

  renderMarkdown: (node, helpers, context) =>
    renderItemBlocks(
      node,
      helpers,
      `- [${node.attrs?.checked ? "x" : " "}] `,
      2,
      context.meta?.parentAttrs?.loose === true,
    ),
}).configure({ nested: true });

// dohc owns the `code` token instead of StarterKit's CodeBlock, whose
// parseMarkdown accepts a token only when its raw text starts at column 0 with
// ``` or ~~~. CommonMark allows a fence opener indented up to 3 spaces, so that
// test rejects a legal fence — and because no other handler claims `code`, the
// whole block (fence and body) is dropped from the document.
export const DohcCodeBlock = Extension.create({
  name: "dohcCodeBlock",
  priority: 1000,

  markdownTokenName: "code",

  parseMarkdown: (token, helpers) =>
    helpers.createNode(
      "codeBlock",
      { language: token.lang || null },
      token.text ? [helpers.createTextNode(token.text)] : [],
    ),
});

// Standalone editor managers must also wait for later reference definitions. `loose` reads a
// list the file spaces with blank lines as `loose: true`. When checking a seed,
// record whether the image descriptions differ from those an earlier reader wrote.
export const markdownParseState = {
  references: true,
  loose: false,
  images: true as boolean | { changed: boolean },
};

function markdownLists(projected = false) {
  const tokenizer = new Tokenizer();
  tokenizer.lexer = new Lexer({ ...getDefaults(), tokenizer });
  tokenizer.lexer.blockTokens = () => Object.assign([], { links: {} });
  return Extension.create({
    name: "dohcMarkdownLists",
    priority: 1001,
    markdownTokenName: "list",
    markdownTokenizer: {
      name: "list",
      level: "block",
      start: () => -1,
      tokenize(src, _tokens, helpers) {
        if (
          !" -+*0123456789".includes(src[0]) ||
          !/^ {0,3}(?:[-+*]|[0-9]{1,9}[.)])(?:[ \t]|\n|$)/u.test(src)
        )
          return undefined;
        // Ordinary tight items need only inline lexing. A following root paragraph
        // cannot continue the list across a blank; indented bodies stay on Marked.
        // Reference labels wait for later definitions through block lexing.
        const flatTasks =
          /^([-+*]) \[[ xX]\] [A-Za-z][^\n\t]*(?:\n\1 \[[ xX]\] [A-Za-z][^\n\t]*)*(?=\n\n[A-Za-z]|\n?$)/u.exec(
            src,
          );
        const flat =
          flatTasks ??
          /^([-+*]) [A-Za-z][^\n\t]*(?:\n\1 [A-Za-z][^\n\t]*)*(?=\n\n[A-Za-z]|\n?$)/u.exec(src) ??
          /^[0-9]{1,9}([.)]) [A-Za-z][^\n\t]*(?:\n[0-9]{1,9}\1 [A-Za-z][^\n\t]*)*(?=\n\n[A-Za-z]|\n?$)/u.exec(
            src,
          );
        if (flat && (!markdownParseState.references || !flat[0].includes("["))) {
          const raw = flat[0];
          const ordered = /^[0-9]/u.test(raw);
          const lines = raw.split("\n");
          return {
            type: "list",
            raw,
            ordered,
            start: ordered ? Number.parseInt(raw, 10) : "",
            loose: false,
            items: lines.map((line, at) => {
              const body = line.slice(flatTasks ? 6 : ordered ? line.indexOf(" ") + 1 : 2);
              const text = at === lines.length - 1 ? body.trimEnd() : body;
              return {
                type: "list_item",
                raw: line + (at < lines.length - 1 ? "\n" : ""),
                task: !!flatTasks,
                ...(flatTasks ? { checked: line[3].toLowerCase() === "x" } : {}),
                loose: false,
                text,
                tokens: [
                  {
                    type: "paragraph",
                    raw: text,
                    text,
                    tokens: /^[A-Za-z ]+$/u.test(text)
                      ? [{ type: "text", raw: text, text }]
                      : helpers.inlineTokens(text),
                  },
                ],
              };
            }),
          };
        }
        if (
          /^(?:(?:[-+*]|[0-9]{1,9}[.)]) (?![ \t]*(?:\n|$))[^\n[]+(?:\n|$))+(?:\n|$)(?![ \t\n0-9*+-])/u.test(
            src,
          )
        )
          return undefined;
        // Marked otherwise strips a checkbox from ordered item text as GFM tasks.
        tokenizer.options.gfm = !/^ {0,3}[0-9]/u.test(src);
        const list = tokenizer.list(src);
        if (!list) return undefined;
        for (const item of list.items) {
          const task = /^\[([ xX])\][ \t]*(?:\n|$)/u.exec(item.text);
          if (!list.ordered && task) {
            item.task = true;
            item.checked = task[1].toLowerCase() === "x";
            item.text = item.text.slice(task[0].length);
          }
          item.tokens = helpers.blockTokens(item.text) as Tokens.ListItem["tokens"];
        }
        // Marked finds a blank line between an item's blocks only in tokens lexed above.
        list.loose ||= list.items.some((item) =>
          item.tokens.some((block) => block.type === "space" && /\n.*\n/u.test(block.raw)),
        );
        return list;
      },
    },
    parseMarkdown: (token, helpers) => {
      if (token.type !== "list") return [];
      const lists: JSONContent[] = [];
      // Each part of a loose list that mixes plain and task items is loose.
      const loose = !projected && markdownParseState.loose && token.loose === true;
      let separate = false;
      for (const item of token.items ?? []) {
        const emptyTask = /^[ ]*[-+*] \[([ xX])\] *\n?$/u.exec(item.raw ?? "");
        const task = item.task || !!emptyTask;
        const type = token.ordered ? "orderedList" : task ? "taskList" : "bulletList";
        let list = lists.at(-1);
        if (list?.type !== type || (projected && separate)) {
          const start = token.ordered
            ? {
                start: Number(
                  projected
                    ? (/^[ ]*([0-9]+)/u.exec(item.raw ?? "")?.[1] ?? token.start ?? 1)
                    : (token.start ?? 1),
                ),
              }
            : {};
          list = {
            type,
            ...(token.ordered || loose
              ? { attrs: { ...start, ...(loose ? { loose: true } : {}) } }
              : {}),
            content: [],
          };
          lists.push(list);
        }
        separate = /\n[ \t]*\n$/u.test(item.raw ?? "");
        const tokens = (emptyTask ? [] : (item.tokens ?? [])).map((block) =>
          block.type === "text" ? { ...block, type: "paragraph" } : block,
        );
        const content = joinSealedBlocks(
          (helpers.parseBlockChildren ?? helpers.parseChildren)(tokens),
        );
        const opensBlank =
          /^[ \t]*\n/u.test(item.text ?? "") &&
          /^[ ]*(?:[-+*]|[0-9]{1,9}[.)])(?: \[([ xX])\])? *\n/u.test(item.raw ?? "");
        const first = content[0];
        if (first?.type === "rawBlock" && !opensBlank) {
          const source = String(first.attrs?.source ?? "").replace(/\n[ \t\n]*$/u, "");
          content[0] = { type: "paragraph", content: [{ type: "rawInline", attrs: { source } }] };
        } else if (first?.type !== "paragraph" || opensBlank) {
          content.unshift({ type: "paragraph" });
        }
        list.content!.push({
          type: task ? "taskItem" : "listItem",
          ...(task
            ? {
                attrs: { checked: emptyTask ? emptyTask[1].toLowerCase() === "x" : !!item.checked },
              }
            : {}),
          content,
        });
      }
      return lists;
    },
  });
}
const DohcMarkdownLists = markdownLists();
export const DohcProjectedMarkdownLists = markdownLists(true);

export const dohcMarkdownExtensions = [
  DohcImage,
  DohcEscapedPunctuation,
  DohcWikilink,
  DohcInlineAtom,
  DohcCallout,
  DohcHighlight,
  DohcLiteralPunctuation,
  DohcMathInline,
  DohcMathBlock,
  DohcRawBlock,
  DohcRawInline,
  DohcTableRowHeight,
  DohcCodeBlock,
  DohcMarkdownLists,
];

// GFM forbids block nodes inside table cells but permits inline raw HTML, so a
// multi-block ProseMirror cell uses a visible hard break instead of U+001F.
export const GFM_TABLE_CELL_BLOCK_SEPARATOR = "<br>";

// The projector holds some written text as tokens until it has serialized the
// document. A table pads its columns to the widths it measures, so each cell
// writes its tokens' text first.
let writeTableCellTokens: ((markdown: string) => string) | undefined;
export function writingTableCellTokens<T>(write: (markdown: string) => string, render: () => T): T {
  const previous = writeTableCellTokens;
  writeTableCellTokens = write;
  try {
    return render();
  } finally {
    writeTableCellTokens = previous;
  }
}

function prepareRenderedTableCell(markdown: string): string {
  let output = "";
  let precedingBackslashes = 0;

  for (const character of markdown) {
    if (character === "|" && precedingBackslashes % 2 === 0) {
      output += "\\";
    }
    output += character;
    precedingBackslashes = character === "\\" ? precedingBackslashes + 1 : 0;
  }

  // After the pipes, which a token's text must not change.
  return writeTableCellTokens ? writeTableCellTokens(output) : output;
}

const tableTokenizer = Table.config.markdownTokenizer!;

// A list the file spaces with blank lines (CommonMark's loose list) is
// `loose: true`, and both writers put a blank line between its items and
// between an item's blocks. Any other list leaves the attribute unset: the
// editor binding writes no null attribute, so a list an editor makes carries
// none, which a reader or check that predates it would refuse.
// Its HTML mark is data-loose, so a cut and paste keeps the spacing and HTML
// from elsewhere cannot give the attribute another value.
const looseListAttributes = {
  loose: {
    default: null,
    parseHTML: (element: HTMLElement) => (element.hasAttribute("data-loose") ? true : null),
    renderHTML: (attributes: Record<string, unknown>) =>
      attributes.loose === true ? { "data-loose": "" } : {},
  },
};
const renderLooseList = (node: JSONContent, helpers: MarkdownRendererHelpers): string =>
  node.content
    ? helpers.renderChildren(node.content, node.attrs?.loose === true ? "\n\n" : "\n")
    : "";
export const MarkdownBulletList = BulletList.extend({
  addAttributes() {
    return { ...this.parent?.(), ...looseListAttributes };
  },
  renderMarkdown: renderLooseList,
});

// Use marked's CommonMark item-body lexer; Tiptap's ordered-list tokenizer
// accepts letter markers and strips only two columns from child blocks.
export const MarkdownOrderedList = OrderedList.extend({
  addAttributes() {
    return { ...this.parent?.(), ...looseListAttributes };
  },
  renderMarkdown: renderLooseList,
  markdownTokenizer: {
    name: "orderedList",
    level: "block",
    start: () => -1,
    tokenize: () => undefined,
  },
});
export const MarkdownListItem = ListItem.extend({
  renderMarkdown: (node, helpers, context) => {
    const start = Number(context.meta?.parentAttrs?.start ?? 1);
    const prefix =
      context.parentType === "orderedList"
        ? `${Math.min(999_999_999, start + (context.index || 0))}. `
        : "- ";
    return renderItemBlocks(
      node,
      helpers,
      prefix,
      prefix.length,
      context.meta?.parentAttrs?.loose === true,
    );
  },
});

function renderItemBlocks(
  node: JSONContent,
  helpers: MarkdownRendererHelpers,
  prefix: string,
  indent: number,
  loose = false,
): string {
  const [first, ...children] = node.content ?? [];
  const firstText = helpers.renderChildren(first ? [first] : []).replace(/^[ \t]*$/u, "");
  const emptyMarker = node.type === "listItem" && firstText === "";
  let output = prefix + firstText.replaceAll("\n", "\n" + " ".repeat(indent));
  children.forEach((child, index) => {
    let content = helpers.renderChild?.(child, index + 1) ?? helpers.renderChildren([child]);
    if (index === 0 && emptyMarker) content = content.replace(/^\n/u, "");
    const rendered = content
      .split("\n")
      .map((line) => " ".repeat(indent) + line)
      .join("\n");
    const firstLine = content.split("\n", 1)[0];
    const previous = index === 0 ? first : children[index - 1];
    const interrupts =
      child.type === "orderedList"
        ? /^1\. [ \t]*[^ \t]/u.test(firstLine)
        : child.type !== "bulletList" || firstLine.replace(/[ \t]+$/u, "") !== "-";
    const separate =
      ["paragraph", "horizontalRule", "mathBlock", "rawBlock", "table"].includes(
        child.type ?? "",
      ) ||
      (["paragraph", "mathBlock", "rawBlock", "table", "blockquote", "callout"].includes(
        previous?.type ?? "",
      ) &&
        !interrupts);
    const lists = [previous, child].map((block) =>
      ["bulletList", "taskList"].includes(block?.type ?? "") ? block : undefined,
    );
    // The two halves of a tight list that mixes plain and task items stay one list.
    const tightMixedParts =
      lists[0] !== undefined &&
      lists[1] !== undefined &&
      lists[0].type !== lists[1].type &&
      lists.every((list) => list?.attrs?.loose !== true);
    const boundary =
      (loose && !tightMixedParts) ||
      separate ||
      (["blockquote", "callout"].includes(previous?.type ?? "") &&
        ["blockquote", "callout"].includes(child.type ?? "")) ||
      (previous?.type === child.type &&
        ["bulletList", "orderedList", "taskList"].includes(child.type ?? "")) ||
      // The parts of a loose list that mixes plain and task items.
      (["bulletList", "taskList"].includes(previous?.type ?? "") &&
        ["bulletList", "taskList"].includes(child.type ?? "") &&
        (previous?.attrs?.loose === true || child.attrs?.loose === true));
    output += (boundary && !(index === 0 && emptyMarker) ? "\n\n" : "\n") + rendered;
  });
  return output;
}
export const MarkdownTaskList = TaskList.extend({
  addAttributes() {
    return { ...this.parent?.(), ...looseListAttributes };
  },
  renderMarkdown: renderLooseList,
  // DohcMarkdownLists groups items before Tiptap's task-only list splitter.
  markdownTokenName: "list",
  markdownTokenizer: {
    name: "taskList",
    level: "block",
    start: () => -1,
    tokenize: () => undefined,
  },
});

const tableParseMarkdown = Table.config.parseMarkdown!;
type TableRowHeightsToken = Parameters<typeof tableParseMarkdown>[0] & {
  rowHeights?: [number, number][];
};

function tableRowHeightsAnnotation(rows: JSONContent[]): string {
  const pairs: string[] = [];
  rows.forEach((row, index) => {
    const height = tableRowHeight(row.attrs?.height);
    if (height !== null) pairs.push(`${index}:${height}`);
  });
  return pairs.length ? `<!-- dohc:table row-heights=${pairs.join(",")} -->` : "";
}

// Table.start only inspects the first two lines. Avoid splitting the full
// remaining document while probing ordinary blocks.
function tableStart(src: string): number {
  const newline = src.indexOf("\n");
  if (newline < 0) return -1;
  const second = src.indexOf("\n", newline + 1);
  const prefix = second < 0 ? src : src.slice(0, second);
  return (tableTokenizer.start as (source: string) => number)(prefix);
}

// Finds the table at the start of `rest` with marked's table rule and nothing
// else, and returns its lines as that rule read them. Lexing the rest of the
// document would re-enter this tokenizer for every later table, and even a
// plain lexer would parse every block after the table, so a run of tables
// would cost quadratic time. GFM rows are one line each, which Tiptap's raw
// reconstruction gets wrong when a cell holds a pipe inside inline code.
//
// The importer reads a table the way Tiptap's tokenizer does: first with the
// pipes inside code spans escaped, and only when that is no table, from the
// raw text with marked's own rule. The two can count a row's cells
// differently, so this reads the same text. An escape never starts or ends a
// line, so marked's rule spans the same lines of either text, and only those
// lines are read.
function leadingTable(
  rest: string,
): { table: Tokens.Table; lines: string[]; source: string[] } | undefined {
  const tokenizer = new Tokenizer();
  // The lexer gives the tokenizer its GFM rules and the inline queue the
  // table rule fills.
  tokenizer.lexer = new Lexer({ ...getDefaults(), tokenizer });
  const own = tokenizer.rules.block.table.exec(rest)?.[0].replace(/\n+$/u, "");
  if (own === undefined) return undefined;
  const escaped = preprocessTablePipes(own);
  for (const text of escaped === own ? [own] : [escaped, own]) {
    const table = tokenizer.table(text);
    // The header, the delimiter, and each row take one line.
    const count = 2 + (table?.rows.length ?? 0);
    if (table) return { table, lines: text.split("\n", count), source: own.split("\n", count) };
  }
  return undefined;
}

// A table row's cells as marked splits them: at each unescaped pipe, without
// the empty cells outside a leading or trailing pipe.
function tableRowCells(row: string): string[] {
  const cells: string[] = [];
  let start = 0;
  let backslashes = 0;
  for (let index = 0; index < row.length; index += 1) {
    if (row[index] === "|" && backslashes % 2 === 0) {
      cells.push(row.slice(start, index));
      start = index + 1;
    }
    backslashes = row[index] === "\\" ? backslashes + 1 : 0;
  }
  cells.push(row.slice(start));
  if (!cells[0]?.trim()) cells.shift();
  if (cells.length > 0 && !cells.at(-1)?.trim()) cells.pop();
  return cells;
}

// The lines of the table at the start of `rest`, joined. marked drops the
// cells of a row past its header's count, so a row whose extra cells hold
// text ends the table instead, and that text stays in the document.
// Otherwise a file, or a preserved source, could hold text its document
// lacks.
function leadingTableText(rest: string): { text: string; cut: boolean } | undefined {
  const read = leadingTable(rest);
  if (!read) return undefined;
  const { table, lines, source: raw } = read;
  for (let row = 2; row < lines.length; row += 1) {
    const extra = tableRowCells(lines[row]).slice(table.header.length);
    if (extra.some((cell) => cell.trim())) return { text: raw.slice(0, row).join("\n"), cut: true };
  }
  return { text: raw.join("\n"), cut: false };
}

// Only a line after the first that could be a delimiter row can start a
// table, so ordinary blocks skip the table probe.
const TABLE_DELIMITER_RE = /^[ \t|:]*-[ \t|:-]*$/u;
function secondLine(src: string): string {
  const first = src.indexOf("\n");
  if (first < 0) return "";
  const second = src.indexOf("\n", first + 1);
  return src.slice(first + 1, second < 0 ? undefined : second);
}

export const DohcMarkdownTable = Table.extend({
  markdownTokenizer: {
    ...tableTokenizer,
    start: (src: string) => (TABLE_ROW_HEIGHTS_RE.test(src) ? 0 : tableStart(src)),
    tokenize: (src, tokens, helpers) => {
      const annotation = TABLE_ROW_HEIGHTS_RE.exec(src);
      const prefix = annotation?.[0] ?? "";
      const rest = src.slice(prefix.length);
      const second = secondLine(rest);
      const delimiter = TABLE_DELIMITER_RE.test(second);
      const extent = annotation || delimiter ? leadingTableText(rest) : undefined;
      if (!annotation && !extent?.cut) {
        // Tiptap's tokenizer reads a table only when its second line is a
        // delimiter row with a pipe, and here it reads only the table's own
        // lines. Given the text up to the next blank line, it would read every
        // line after the table too, and when a code span there holds a pipe,
        // count the line after the table as one of its own.
        if (!extent || !second.includes("|")) return undefined;
        const table = tableTokenizer.tokenize(extent.text, tokens, helpers);
        if (!table?.raw) return undefined;
        // The newline after the last row belongs to the table, as in marked.
        return { ...table, raw: table.raw + (rest[table.raw.length] === "\n" ? "\n" : "") };
      }
      // An annotation belongs to the table that starts right after it. With
      // no table there it stays an ordinary HTML comment for marked.
      if (!extent) return undefined;
      const table = helpers.blockTokens(extent.text)[0];
      if (table?.type !== "table") return undefined;
      // The newline after the last row belongs to the table, as in marked.
      const raw = prefix + extent.text + (extent.text.length < rest.length ? "\n" : "");
      const rowHeights = annotation ? tableRowHeights(annotation[1]) : [];
      return { ...table, raw, rowHeights };
    },
  },
  parseMarkdown: (token: TableRowHeightsToken, helpers) => {
    const table = tableParseMarkdown(token, helpers) as JSONContent;
    const rows = table.content ?? [];
    for (const [index, height] of token.rowHeights ?? []) {
      const row = rows[index];
      if (row) row.attrs = { ...row.attrs, height };
    }
    return table;
  },
  renderMarkdown: (node, helpers) => {
    const writtenCells = new Map<JSONContent, string>();
    const rows = (node.content ?? []).map((row) => ({
      ...row,
      content: row.content?.map((cell, index) => {
        if ((cell.content?.length ?? 0) < 2) return cell;
        const written: JSONContent = { type: "text" };
        writtenCells.set(written, helpers.renderChild!(cell, index));
        return { ...cell, content: [written] };
      }),
    }));
    const tableHelpers: MarkdownRendererHelpers = {
      ...helpers,
      renderChildren: (nodes, separator) => {
        const written =
          Array.isArray(nodes) && nodes.length === 1 ? writtenCells.get(nodes[0]!) : undefined;
        return written ?? prepareRenderedTableCell(helpers.renderChildren(nodes, separator));
      },
    };
    // Tiptap's table renderer wraps the table in newlines. The block joiners
    // already put a blank line around a table, so keeping them adds a second.
    const table = renderTableToMarkdown({ ...node, content: rows }, tableHelpers, {
      cellLineSeparator: GFM_TABLE_CELL_BLOCK_SEPARATOR,
    }).replace(/^\n|\n$/gu, "");
    if (!table) return table;
    const annotation = tableRowHeightsAnnotation(node.content ?? []);
    return annotation ? `${annotation}\n${table}` : table;
  },
});

const renderTableCellBlocks = (node: JSONContent, helpers: MarkdownRendererHelpers): string =>
  (node.content ?? [])
    .map((block, index) => prepareRenderedTableCell(helpers.renderChild!(block, index)))
    .join(GFM_TABLE_CELL_BLOCK_SEPARATOR);
export const DohcMarkdownTableCell = TableCell.extend({ renderMarkdown: renderTableCellBlocks });
export const DohcMarkdownTableHeader = TableHeader.extend({
  renderMarkdown: renderTableCellBlocks,
});

export const TABLE_CELL_INLINE_CODE = "dohcTableCellInlineCode";
export const TABLE_CELL_FENCED_CODE = "dohcTableCellFencedCode";
export const DohcTableCellCode = [
  Extension.create({
    name: TABLE_CELL_INLINE_CODE,
    renderMarkdown: (node, helpers) =>
      (node.content ?? [])
        .map((line) => helpers.renderChildren(line.content ?? []))
        .join(GFM_TABLE_CELL_BLOCK_SEPARATOR),
  }),
  Extension.create({
    name: TABLE_CELL_FENCED_CODE,
    renderMarkdown: (node) => String(node.attrs?.source),
  }),
];

// Tiptap's paragraph returns a lone image without its paragraph, for a block
// image. The dohc image is inline, so keep the paragraph around it.
export const MarkdownParagraph = Paragraph.extend({
  parseMarkdown: (token, helpers) => {
    const tokens = token.tokens ?? [];
    return tokens.length === 1 && tokens[0]?.type === "image"
      ? helpers.createNode("paragraph", undefined, helpers.parseInline(tokens))
      : Paragraph.config.parseMarkdown!(token, helpers);
  },
});
