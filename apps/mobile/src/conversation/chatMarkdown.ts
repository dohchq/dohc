import { formatChatWorkReferenceToken } from "@dohc/workspace-contracts/chat-mentions";
import type { Segment } from "./types";

// A chat message's Markdown as the phone draws it: the desktop chat's subset (chatMarkdownParse.ts), parsed in one pass
// with no backtracking, so text from other people and agents can't stall the chat. Mentions and file links arrive as
// segments already, never inside code, and stay whole. Raw HTML stays text, and a link opens only http(s) or mailto.

export const CHAT_MARKDOWN_MAX_LENGTH = 50_000;
export const CHAT_MARKDOWN_MAX_NODES = 16_000;
export const CHAT_MARKDOWN_MAX_DEPTH = 64;
export const SAFE_HREF = /^(?:https?:\/\/|mailto:)/iu;

export type InlineRun =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "bold" | "italic" | "strike"; readonly children: readonly InlineRun[] }
  | { readonly kind: "code"; readonly text: string }
  | { readonly kind: "link"; readonly href: string; readonly label: string }
  | { readonly kind: "mention"; readonly mention: string; readonly agent?: boolean }
  | { readonly kind: "work"; readonly work: string }
  | {
      readonly kind: "file";
      readonly file: string;
      readonly heading?: string;
      readonly objectId?: string;
    };

export type ChatBlock =
  | { readonly kind: "paragraph"; readonly runs: readonly InlineRun[] }
  | { readonly kind: "codeBlock"; readonly lang?: string; readonly code: string }
  | { readonly kind: "blockquote"; readonly lines: readonly (readonly InlineRun[])[] }
  | {
      readonly kind: "list";
      readonly ordered: boolean;
      readonly items: readonly { readonly marker: string; readonly runs: readonly InlineRun[] }[];
    };

const SYNTAX = /[\\*_~`[>#]|[-+][ \t]|---|\d[.)]\s|https?:\/\/|mailto:/iu;

/** Whether any of the text could be Markdown. When not, the message draws as one plain text. */
export const hasMarkdownSyntax = (segments: readonly Segment[]): boolean =>
  segments.some((segment) => "text" in segment && SYNTAX.test(segment.text));

type Atom = Exclude<Segment, { readonly text: string }>;
const ATOM = "\uFFFC";

const atomRun = (atom: Atom): InlineRun =>
  "mention" in atom
    ? { kind: "mention", mention: atom.mention, ...(atom.agent ? { agent: true } : {}) }
    : "work" in atom
      ? { kind: "work", work: atom.work }
      : {
          kind: "file",
          file: atom.file,
          ...(atom.heading ? { heading: atom.heading } : {}),
          ...(atom.objectId ? { objectId: atom.objectId } : {}),
        };
const atomText = (atom: Atom) =>
  "mention" in atom
    ? `@${atom.mention}`
    : "work" in atom
      ? formatChatWorkReferenceToken(atom.work)
      : `@[${atom.file}${atom.heading ? `#${atom.heading}` : ""}]`;

class TooLarge extends Error {}

/** The plain paragraph a message shows when its Markdown is too large to draw. */
function plain(segments: readonly Segment[]): ChatBlock[] {
  return [
    {
      kind: "paragraph",
      runs: segments.map((segment) =>
        "text" in segment ? { kind: "text", text: segment.text } : atomRun(segment),
      ),
    },
  ];
}

/** A message's blocks, or one plain paragraph when it passes the desktop's caps. */
export function parseChatMarkdown(segments: readonly Segment[]): ChatBlock[] {
  let src = "";
  const atoms = new Map<number, Atom>();
  for (const segment of segments) {
    if ("text" in segment) src += segment.text.replace(/\r\n?/gu, "\n");
    else {
      atoms.set(src.length, segment);
      src += ATOM;
    }
  }
  if (src.length > CHAT_MARKDOWN_MAX_LENGTH) return plain(segments);
  try {
    return new Parser(src, atoms).blocks();
  } catch (error) {
    if (error instanceof TooLarge) return plain(segments);
    throw error;
  }
}

const FENCE_OPEN = /^ {0,3}(`{3,})/u;
const QUOTE = /^ {0,3}> ?/u;
const BULLET = /^ {0,3}([-*+])[ \t]+(?=\S)/u;
const NUMBERED = /^ {0,3}(\d{1,9})([.)])[ \t]+(?=\S)/u;
const HEADING = /^ {0,3}#{1,6}[ \t]+(?=\S)/u;
const RULE_MARKS = /^(?:-{3,}|\*{3,}|_{3,})$/u;
const SPACE = /\s/u;
const PUNCTUATION = /[\p{P}\p{S}]/u;
const ESCAPABLE = /[!-/:-@[-`{-~]/u;
const TRAILING = ".,;:!?\"'*_~";

/** A fence's ticks and language, or null. Read by hand: a fence regex with an info string can backtrack. */
function fenceOf(text: string): { readonly ticks: number; readonly lang: string } | null {
  const open = FENCE_OPEN.exec(text);
  if (!open) return null;
  const info = text.slice(open[0].length);
  if (info.includes("`")) return null;
  return { ticks: open[1]!.length, lang: info.trim().split(/\s/u, 1)[0] ?? "" };
}

/** Whether `text` closes an open fence of `ticks` backticks, without compiling a dynamic RegExp. */
function isClosingFence(text: string, ticks: number, indent = 0): boolean {
  let at = 0;
  while (at < indent + 3 && text[at] === " ") at += 1;
  let count = 0;
  while (text[at] === "`") {
    count += 1;
    at += 1;
  }
  if (count < ticks) return false;
  while (at < text.length) {
    if (text[at] !== " " && text[at] !== "\t") return false;
    at += 1;
  }
  return true;
}

const isRule = (text: string) => RULE_MARKS.test(text.replace(/[ \t]/gu, ""));

interface Line {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

interface Delimiter {
  readonly kind: "delimiter";
  readonly char: string;
  /** Characters not yet matched. */
  left: number;
  readonly canOpen: boolean;
  readonly canClose: boolean;
  /** The pairs this run opens, innermost first (iterated in reverse when building the tree). */
  readonly opens: ("bold" | "italic" | "strike")[];
}
type Token = InlineRun | Delimiter;

class Parser {
  private nodes = 0;
  private readonly src: string;
  private readonly atoms: ReadonlyMap<number, Atom>;
  private readonly lineList: Line[] = [];

  constructor(src: string, atoms: ReadonlyMap<number, Atom>) {
    this.src = src;
    this.atoms = atoms;
    let start = 0;
    for (;;) {
      const end = src.indexOf("\n", start);
      const stop = end === -1 ? src.length : end;
      this.lineList.push({ start, end: stop, text: src.slice(start, stop) });
      if (end === -1) break;
      start = end + 1;
    }
  }

  private count(added = 1) {
    this.nodes += added;
    if (this.nodes > CHAT_MARKDOWN_MAX_NODES) throw new TooLarge();
  }

  /** The source between two offsets as text, with each mention or file as it was written. */
  private literal(from: number, to: number): string {
    const slice = this.src.slice(from, to);
    if (this.atoms.size === 0) return slice;
    let text = "";
    let at = 0;
    for (let index = slice.indexOf(ATOM); index !== -1; index = slice.indexOf(ATOM, index + 1)) {
      const atom = this.atoms.get(from + index);
      if (atom) {
        text += slice.slice(at, index) + atomText(atom);
        at = index + 1;
      }
    }
    return text + slice.slice(at);
  }

  blocks(): ChatBlock[] {
    const lines = this.lineList;
    const blocks: ChatBlock[] = [];
    let index = 0;
    const push = (block: ChatBlock) => {
      this.count();
      blocks.push(block);
    };
    while (index < lines.length) {
      const line = lines[index]!;
      const fence = fenceOf(line.text);
      if (fence) {
        const { ticks } = fence;
        let end = index + 1;
        while (end < lines.length && !isClosingFence(lines[end]!.text, ticks)) end += 1;
        const body = lines.slice(index + 1, end);
        push({
          kind: "codeBlock",
          ...(fence.lang ? { lang: fence.lang } : {}),
          code: body.length ? this.literal(body[0]!.start, body.at(-1)!.end) : "",
        });
        index = end + 1;
        continue;
      }
      if (line.text.trim() === "" || isRule(line.text)) {
        index += 1;
        continue;
      }
      if (QUOTE.test(line.text)) {
        const quoted: InlineRun[][] = [];
        for (let match = QUOTE.exec(lines[index]!.text); match;) {
          this.count();
          const { start, end } = lines[index]!;
          quoted.push(this.inline(start + match[0].length, end));
          index += 1;
          match = index < lines.length ? QUOTE.exec(lines[index]!.text) : null;
        }
        push({ kind: "blockquote", lines: quoted });
        continue;
      }
      const ordered = NUMBERED.test(line.text);
      if (ordered || BULLET.test(line.text)) {
        const marker = ordered ? NUMBERED : BULLET;
        const items: { marker: string; start: number; end: number }[] = [];
        let itemFence: { ticks: number; indent: number } | undefined;
        while (index < lines.length) {
          const { start, end, text } = lines[index]!;
          const item = marker.exec(text);
          // Measure the closing fence's three-space allowance from the item's content.
          const closes = itemFence && isClosingFence(text, itemFence.ticks, itemFence.indent);
          if (
            itemFence &&
            (closes || text.trim() === "" || text.search(/\S/u) >= itemFence.indent)
          ) {
            // Keep a fence starting on the marker line in that item, including its closer.
            items.at(-1)!.end = end;
            if (closes) itemFence = undefined;
          } else if (item) {
            const indent = item[0].length;
            const opening = fenceOf(text.slice(indent));
            itemFence = opening ? { ticks: opening.ticks, indent } : undefined;
            items.push({
              marker: ordered ? `${item[1]}${item[2]}` : "•",
              start: start + indent,
              end,
            });
          } else if (/^[ \t]{2,}\S/u.test(text) && !fenceOf(text)) items.at(-1)!.end = end;
          else break;
          index += 1;
        }
        push({
          kind: "list",
          ordered,
          items: items.map((item) => ({
            marker: item.marker,
            runs: this.inline(item.start, item.end),
          })),
        });
        continue;
      }
      const heading = HEADING.exec(line.text);
      if (heading) {
        push({
          kind: "paragraph",
          runs: [{ kind: "bold", children: this.inline(line.start + heading[0].length, line.end) }],
        });
        index += 1;
        continue;
      }
      // A paragraph runs to a blank line or the start of another block, and keeps its line breaks.
      let end = index + 1;
      while (end < lines.length) {
        const text = lines[end]!.text;
        if (
          text.trim() === "" ||
          fenceOf(text) !== null ||
          QUOTE.test(text) ||
          BULLET.test(text) ||
          NUMBERED.test(text) ||
          HEADING.test(text) ||
          isRule(text)
        )
          break;
        end += 1;
      }
      push({ kind: "paragraph", runs: this.inline(line.start, lines[end - 1]!.end) });
      index = end;
    }
    return blocks;
  }

  /** The runs of the source from `from` to `to`. */
  private inline(from: number, to: number): InlineRun[] {
    const src = this.src;
    const tokens: Token[] = [];
    let text = "";
    const flush = () => {
      if (text === "") return;
      this.count();
      tokens.push({ kind: "text", text });
      text = "";
    };
    const emit = (run: InlineRun) => {
      flush();
      this.count();
      tokens.push(run);
    };
    // Each scan below reads ahead through tables built in one backward pass, so no position is read twice per kind.
    const nextTicks = new Map<number, number>();
    const tickRuns = new Map<number, number>();
    {
      const lastOfLength = new Map<number, number>();
      for (let at = to - 1; at >= from;) {
        if (src[at] !== "`") {
          at -= 1;
          continue;
        }
        let start = at;
        while (start > from && src[start - 1] === "`") start -= 1;
        const length = at - start + 1;
        tickRuns.set(start, length);
        const next = lastOfLength.get(length);
        if (next !== undefined) nextTicks.set(start, next);
        lastOfLength.set(length, start);
        at = start - 1;
      }
    }
    const closeBracket = new Int32Array(to - from + 1).fill(-1);
    const closeParen = new Int32Array(to - from + 1).fill(-1);
    // A label ends at the first `]` on its line, with no `[` before it, so `[a [b](url)` links only `b`.
    // Each `(` matches its balanced `)` within the same whitespace-free URL span, in one O(n) pass.
    const openParens: number[] = [];
    for (let at = to - 1, bracket = -1; at >= from; at -= 1) {
      const char = src[at]!;
      if (char === "]") bracket = at;
      else if (char === "\n" || char === "[") bracket = -1;
      closeBracket[at - from] = bracket;
      if (SPACE.test(char) || char === ATOM) {
        openParens.length = 0;
      } else if (char === ")") {
        openParens.push(at);
      } else if (char === "(") {
        const match = openParens.pop();
        if (match !== undefined) closeParen[at - from] = match;
      }
    }
    const before = (at: number) => (at <= from ? " " : src[at - 1]!);
    const after = (at: number) => (at >= to ? " " : src[at]!);
    const wordChar = (char: string) => !SPACE.test(char) && !PUNCTUATION.test(char);

    let at = from;
    while (at < to) {
      const char = src[at]!;
      if (char === ATOM && this.atoms.has(at)) {
        emit(atomRun(this.atoms.get(at)!));
        at += 1;
        continue;
      }
      if (char === "\\" && at + 1 < to && ESCAPABLE.test(src[at + 1]!)) {
        text += src[at + 1];
        at += 2;
        continue;
      }
      if (char === "`") {
        // Mid-run after an escaped tick, it's text.
        const length = tickRuns.get(at) ?? 1;
        const close = tickRuns.has(at) ? nextTicks.get(at) : undefined;
        if (close === undefined) {
          text += src.slice(at, at + length);
          at += length;
          continue;
        }
        let code = this.literal(at + length, close).replace(/\n/gu, " ");
        if (code.length > 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim() !== "")
          code = code.slice(1, -1);
        emit({ kind: "code", text: code });
        at = close + length;
        continue;
      }
      if (char === "[") {
        const close = closeBracket[at + 1 - from]!;
        if (close !== -1 && close + 1 < to && src[close + 1] === "(") {
          const stop = closeParen[close + 1 - from]!;
          if (stop !== -1) {
            const href = src.slice(close + 2, stop);
            const label = src.slice(at + 1, close);
            if (SAFE_HREF.test(href) && label.trim() !== "" && !label.includes(ATOM)) {
              emit({ kind: "link", href, label });
              at = stop + 1;
              continue;
            }
          }
        }
        text += char;
        at += 1;
        continue;
      }
      if ((char === "h" || char === "H" || char === "m" || char === "M") && !wordChar(before(at))) {
        const head = src.slice(at, at + 8).toLowerCase();
        const scheme = head.startsWith("https://")
          ? 8
          : head.startsWith("http://")
            ? 7
            : head.startsWith("mailto:")
              ? 7
              : 0;
        if (scheme > 0) {
          let end = at + scheme;
          while (
            end < to &&
            !SPACE.test(src[end]!) &&
            src[end] !== ATOM &&
            src[end] !== "<" &&
            src[end] !== ">"
          )
            end += 1;
          let opened = 0;
          let closed = 0;
          for (let index = at; index < end; index += 1) {
            if (src[index] === "(") opened += 1;
            else if (src[index] === ")") closed += 1;
          }
          for (;;) {
            const last = src[end - 1]!;
            if (TRAILING.includes(last)) end -= 1;
            else if (last === ")" && closed > opened) {
              end -= 1;
              closed -= 1;
            } else break;
          }
          if (end > at + scheme) {
            const href = src.slice(at, end);
            emit({ kind: "link", href, label: href });
            at = end;
            continue;
          }
        }
      }
      if (char === "*" || char === "_" || char === "~") {
        let end = at + 1;
        while (end < to && src[end] === char) end += 1;
        const length = end - at;
        const previous = before(at);
        const next = after(end);
        const left =
          !SPACE.test(next) &&
          (!PUNCTUATION.test(next) || SPACE.test(previous) || PUNCTUATION.test(previous));
        const right =
          !SPACE.test(previous) &&
          (!PUNCTUATION.test(previous) || SPACE.test(next) || PUNCTUATION.test(next));
        const canOpen = char === "_" ? left && (!right || PUNCTUATION.test(previous)) : left;
        const canClose = char === "_" ? right && (!left || PUNCTUATION.test(next)) : right;
        if ((canOpen || canClose) && (char !== "~" || length === 2)) {
          flush();
          this.count();
          tokens.push({
            kind: "delimiter",
            char,
            left: length,
            canOpen,
            canClose,
            opens: [],
          });
        } else text += src.slice(at, end);
        at = end;
        continue;
      }
      text += char;
      at += 1;
    }
    flush();
    return this.emphasis(tokens);
  }

  /**
   * Pairs each closing run of `*`, `_` or `~~` with the nearest opener of its character, so `**` makes bold, `*` and
   * `_` italic, and `~~` strike. An opener left inside a closed pair of another character stays text, so pairs always
   * nest. Each opener leaves its stack once, so this is linear.
   */
  private emphasis(tokens: Token[]): InlineRun[] {
    const stacks = new Map<string, number[]>([
      ["*", []],
      ["_", []],
      ["~", []],
    ]);
    const closesAt = new Map<number, ("bold" | "italic" | "strike")[]>();
    for (const [index, token] of tokens.entries()) {
      if (token.kind !== "delimiter") continue;
      const stack = stacks.get(token.char)!;
      if (token.canClose) {
        while (token.left > 0 && stack.length > 0) {
          const openerIndex = stack.at(-1)!;
          const opener = tokens[openerIndex] as Delimiter;
          const used = token.char === "~" ? 2 : opener.left >= 2 && token.left >= 2 ? 2 : 1;
          const kind = token.char === "~" ? "strike" : used === 2 ? "bold" : "italic";
          opener.left -= used;
          token.left -= used;
          this.count();
          opener.opens.push(kind);
          if (opener.opens.length > CHAT_MARKDOWN_MAX_DEPTH) throw new TooLarge();
          const closes = closesAt.get(index) ?? [];
          closes.push(kind);
          closesAt.set(index, closes);
          if (opener.left === 0) stack.pop();
          for (const [char, other] of stacks)
            if (char !== token.char)
              while (other.length > 0 && other.at(-1)! > openerIndex) other.pop();
        }
      }
      if (token.canOpen && token.left > 0) stack.push(index);
    }
    // Draw the pairs as a tree: each run closes what it closes, keeps its unmatched characters as text, then opens.
    const root: InlineRun[] = [];
    const frames: { kind: "bold" | "italic" | "strike"; children: InlineRun[] }[] = [];
    const into = () => frames.at(-1)?.children ?? root;
    const addText = (text: string) => {
      const list = into();
      const last = list.at(-1);
      if (last?.kind === "text") list[list.length - 1] = { kind: "text", text: last.text + text };
      else list.push({ kind: "text", text });
    };
    for (const [index, token] of tokens.entries()) {
      if (token.kind !== "delimiter") {
        if (token.kind === "text") addText(token.text);
        else into().push(token);
        continue;
      }
      for (const kind of closesAt.get(index) ?? []) {
        const frame = frames.pop()!;
        into().push({ kind, children: frame.children });
      }
      if (token.left > 0) addText(token.char.repeat(token.left));
      for (let open = token.opens.length - 1; open >= 0; open -= 1) {
        frames.push({ kind: token.opens[open]!, children: [] });
        if (frames.length > CHAT_MARKDOWN_MAX_DEPTH) throw new TooLarge();
      }
    }
    return root;
  }
}
