import { attrsEqual, type JSONContent } from "@tiptap/core";
import { MarkdownManager } from "@tiptap/markdown";

import { writeHeldCharacters } from "./held-characters.js";

type Mark = NonNullable<JSONContent["marks"]>[number];
type OpeningMode = "markdown" | "underscore";

const RANK: Record<string, number> = {
  link: 0,
  highlight: 1,
  bold: 2,
  code: 3,
  italic: 4,
  strike: 5,
  underline: 6,
};

const DELIMITERS: Record<string, string> = {
  highlight: "==",
  bold: "**",
  italic: "*",
  strike: "~~",
  underline: "++",
};

const UNDERSCORES: Record<string, string> = { bold: "__", italic: "_" };

const FLANKING = new Set(["bold", "italic", "strike"]);
const FLAT_ORDER = ["link", "highlight", "underline", "bold", "italic", "strike"];
const STARRED = new Set(["bold", "italic"]);

const LOOSE = /^[\s!-)+-/:-@[-^`{-}]/u;

function looseBefore(written: string): boolean {
  if (written === "") return true;
  if (/#\d+;$/u.test(written)) return false;
  return LOOSE.test(written.slice(-1));
}

function looseAfter(written: string): boolean {
  if (written === "") return true;
  if (/^&(?:amp;)?#/u.test(written)) return false;
  return LOOSE.test(written);
}

export type InlineTokens = {
  write: (text: string) => string;
  held: ReadonlyMap<string, string>;
  /** The held tokens of literal punctuation. */
  literal: ReadonlySet<string>;
  opaque: readonly [string, string];
  scope: readonly [string, string];
  starred: Readonly<Record<string, readonly [string, string]>>;
  raw: (text: string) => string;
  reference: (character: string) => string;
};

const NO_TOKENS: InlineTokens = {
  write: (text) => text,
  held: new Map(),
  literal: new Set(),
  opaque: ["", ""],
  scope: ["", ""],
  starred: { bold: ["", ""], italic: ["", ""] },
  raw: (text) => text,
  reference: (character) => character,
};

function opening(mark: Mark, mode: OpeningMode, tokens: InlineTokens): string {
  const tag = tokens.starred[mark.type]?.[0] ?? "";
  if (mode === "underscore") return tag + (UNDERSCORES[mark.type] ?? "");
  if (STARRED.has(mark.type)) return tag + DELIMITERS[mark.type]!;
  const written = mark.type === "link" ? "[" : (DELIMITERS[mark.type] ?? "");
  if (written === "") return "";
  return tokens.scope[0] + tokens.opaque[0] + written + tokens.opaque[1];
}

function closing(mark: Mark, mode: OpeningMode, tokens: InlineTokens): string {
  const tag = tokens.starred[mark.type]?.[1] ?? "";
  if (mode === "underscore") return tag + (UNDERSCORES[mark.type] ?? "");
  if (STARRED.has(mark.type)) return tag + DELIMITERS[mark.type]!;
  let written = DELIMITERS[mark.type] ?? "";
  if (mark.type === "link") {
    const href = linkDestination(`${mark.attrs?.href ?? ""}`);
    const title = mark.attrs?.title ?? "";
    written = title ? `](${href || "<>"} "${linkTitle(`${title}`)}")` : `](${href})`;
  }
  if (written === "") return "";
  return tokens.opaque[0] + written + tokens.opaque[1] + tokens.scope[1];
}

function escapeBackslashes(value: string): string {
  return value.replace(/\\(?=[\p{P}\p{S}]|$)/gu, "\\\\");
}

function nestsOnce(value: string): boolean {
  let depth = 0;
  for (let at = 0; at < value.length; at += 1) {
    if (value[at] === "\\") at += 1;
    else if (value[at] === "(") depth += 1;
    else if (value[at] === ")") depth -= 1;
    if (depth < 0 || depth > 1) return false;
  }
  return depth === 0;
}

function escapeParentheses(value: string): string {
  return nestsOnce(value) ? value : value.replace(/[()]/gu, "\\$&");
}

function linkDestination(href: string): string {
  const escaped = escapeParentheses(escapeBackslashes(href));
  if (/[\0- ]/u.test(escaped)) return `<${escaped.replace(/[<>]/gu, "\\$&")}>`;
  return escaped.startsWith("<") ? `\\${escaped}` : escaped;
}

function linkTitle(title: string): string {
  return escapeParentheses(escapeBackslashes(title).replace(/"/gu, '\\"'));
}

const carries = (marks: Mark[] | undefined, mark: Mark): boolean =>
  (marks ?? []).some((other) => other.type === mark.type && attrsEqual(other.attrs, mark.attrs));

export class DohcMarkdownManager extends MarkdownManager {
  private tokens: InlineTokens = NO_TOKENS;

  writingTokens<T>(tokens: InlineTokens, render: () => T): T {
    const previous = this.tokens;
    this.tokens = tokens;
    try {
      return render();
    } finally {
      this.tokens = previous;
    }
  }

  override renderNodes(
    nodeOrNodes: JSONContent | JSONContent[],
    parentNode?: JSONContent,
    separator = "",
    index = 0,
    level = 0,
  ): string {
    if (!Array.isArray(nodeOrNodes)) {
      return super.renderNodes(nodeOrNodes, parentNode, separator, index, level);
    }
    return this.renderInline(nodeOrNodes, parentNode, separator, level);
  }

  private renderInline(
    nodes: JSONContent[],
    parentNode: JSONContent | undefined,
    separator: string,
    level: number,
  ): string {
    const written = this.chooseInline(nodes, parentNode, separator, level);
    const { scope, opaque, starred } = this.tokens;
    const delimited = [scope[0] + opaque[0] + "~~", ...Object.values(starred).flat()].some(
      (token) => token && written.includes(token),
    );
    return delimited ? spellMarkNeighbours(written, this.tokens) : written;
  }

  private chooseInline(
    nodes: JSONContent[],
    parentNode: JSONContent | undefined,
    separator: string,
    level: number,
  ): string {
    const rendered = new Map<number, string>();
    const layered = nodes.some((node) => (node.marks?.length ?? 0) > 1);
    const plain = layered
      ? this.writeMarks(nodes, parentNode, separator, level, true, rendered)
      : undefined;
    const nested = this.writeMarks(nodes, parentNode, separator, level, false, rendered)!;
    if (plain !== undefined && plain !== nested) {
      const kept = writeHeldCharacters(plain, this.tokens, true);
      if (!kept.strands) return kept.written;
    }
    const kept = writeHeldCharacters(nested, this.tokens, layered);
    if (!kept.strands || !layered) return kept.written;
    const flat = this.writeFlat(nodes, parentNode, separator, level, rendered);
    if (flat === nested || flat === plain) return kept.written;
    const written = writeHeldCharacters(flat, this.tokens, true);
    return written.strands ? kept.written : written.written;
  }

  private writeFlat(
    nodes: JSONContent[],
    parentNode: JSONContent | undefined,
    separator: string,
    level: number,
    rendered: Map<number, string>,
  ): string {
    const tokens = this.tokens;
    const opaque = nodes.some((node) => node.type === "text") ? tokens.opaque : ["", ""];
    const result: string[] = [];
    const stack: Array<{ mark: Mark; mode: OpeningMode }> = [];
    const closeTo = (keep: number): void => {
      if (stack.length <= keep) return;
      let closers = "";
      while (stack.length > keep) {
        const { mark, mode } = stack.pop()!;
        closers += closing(mark, mode, tokens);
      }
      const last = result.pop() ?? "";
      const spaces = /\s*$/u.exec(last)![0];
      result.push(last.slice(0, last.length - spaces.length) + closers + spaces);
    };
    nodes.forEach((node, index) => {
      if (!node.type) return;
      if (node.type !== "text") {
        closeTo(0);
        result.push(
          opaque[0] + this.renderNodeToMarkdown(node, parentNode, index, level) + opaque[1],
        );
        return;
      }
      let text = rendered.get(index);
      if (text === undefined) {
        text = this.renderNodeToMarkdown(node, parentNode, index, level);
        rendered.set(index, text);
      }
      const wanted = FLAT_ORDER.flatMap((type) =>
        (node.marks ?? []).filter((mark) => mark.type === type),
      );
      let keep = 0;
      while (
        keep < stack.length &&
        keep < wanted.length &&
        !FLANKING.has(wanted[keep]!.type) &&
        carries([stack[keep]!.mark], wanted[keep]!)
      ) {
        keep += 1;
      }
      const same =
        stack.length === wanted.length &&
        stack.every(({ mark }, at) => carries([mark], wanted[at]!));
      if (/^\s*$/u.test(text)) {
        if (!same) closeTo(keep);
        result.push(text);
        return;
      }
      if (same) {
        result.push(text);
        return;
      }
      closeTo(keep);
      const leading = /^\s*/u.exec(text)![0];
      let before = leading.slice(-1);
      for (let at = result.length - 1; !before && at >= 0; at -= 1) {
        before = tokens.write(result[at]!).slice(-1);
      }
      let openers = "";
      let first = true;
      for (const mark of wanted.slice(keep)) {
        const mode: OpeningMode =
          first && STARRED.has(mark.type) && before === "*" ? "underscore" : "markdown";
        if (STARRED.has(mark.type)) first = false;
        const written = opening(mark, mode, tokens);
        openers += written;
        before = tokens.write(written).slice(-1) || before;
        stack.push({ mark, mode });
      }
      result.push(leading + openers + text.slice(leading.length));
    });
    closeTo(0);
    return result.join(separator);
  }

  private writeMarks(
    nodes: JSONContent[],
    parentNode: JSONContent | undefined,
    separator: string,
    level: number,
    plain: boolean,
    rendered: Map<number, string>,
  ): string | undefined {
    const result: string[] = [];
    const active = new Map<string, Mark>();
    const modes = new Map<string, OpeningMode>();
    let boldOpenedWithItalic = false;
    const noteRun = (opened: Mark[]): void => {
      const at = opened.findIndex((mark) => mark.type === "bold");
      if (at === -1) return;
      boldOpenedWithItalic = modes.get("bold") === "markdown" && opened[at - 1]?.type === "italic";
    };
    let reopened = new Set<string>();
    let tangled = false;
    let looseEdge: boolean | undefined = true;
    const tokens = this.tokens;
    const opaque = nodes.some((node) => node.type === "text") ? tokens.opaque : ["", ""];
    const writtenEnd = (): string => {
      let end = "";
      for (let at = result.length - 1; at >= 0 && end.length < 64; at -= 1) {
        end = tokens.write(result[at]!.slice(-256)) + end;
      }
      return end;
    };
    const textAt = (index: number): string => {
      let text = rendered.get(index);
      if (text === undefined) {
        text = this.renderNodeToMarkdown(nodes[index]!, parentNode, index, level);
        rendered.set(index, text);
      }
      return text;
    };
    const ends = new Map<string, { from: number; end: number; mark: Mark }>();
    const endOf = (index: number, mark: Mark): number => {
      const known = ends.get(mark.type);
      if (known && known.from <= index && index <= known.end && carries([known.mark], mark)) {
        return known.end;
      }
      let end = index;
      while (nodes[end + 1]?.type === "text" && carries(nodes[end + 1]!.marks, mark)) end += 1;
      ends.set(mark.type, { from: index, end, mark });
      return end;
    };
    const looseAfterRun = (end: number): boolean => {
      if (/\s$/u.test(textAt(end))) return true;
      const after = nodes[end + 1];
      if (!after || after.type === "hardBreak") return true;
      if (after.type !== "text") return false;
      const head = tokens.write(textAt(end + 1).slice(0, 256));
      if (/^\s/u.test(head)) return true;
      const opens = (after.marks ?? []).filter((mark) => !carries(nodes[end]!.marks, mark));
      if (opens.length > 0) return !opens.some((mark) => FLANKING.has(mark.type));
      return looseAfter(head);
    };
    const nestFlankingInside = (index: number, toOpen: Mark[], before: () => boolean): Mark[] => {
      const order = toOpen.slice().reverse();
      const outer = Array.from(active.values());
      const tight = order.some((mark, at) => {
        if (!FLANKING.has(mark.type)) return false;
        const inside = order.slice(at + 1).filter((other) => !FLANKING.has(other.type));
        if (inside.length === 0) return false;
        if (at === 0 && !before()) return true;
        const end = endOf(index, mark);
        if (!inside.some((other) => endOf(index, other) === end)) return false;
        if ([...outer, ...order.slice(0, at)].some((other) => endOf(index, other) === end)) {
          const bold = active.get("bold");
          return (
            mark.type === "italic" && boldOpenedWithItalic && !!bold && endOf(index, bold) === end
          );
        }
        return !looseAfterRun(end);
      });
      if (!tight) return toOpen;
      return [
        ...order.filter((mark) => !FLANKING.has(mark.type)),
        ...order.filter((mark) => FLANKING.has(mark.type)),
      ].reverse();
    };
    const reopensOutside = (index: number, toOpen: Mark[]): string[] => {
      const opening = toOpen.filter((mark) => !FLANKING.has(mark.type));
      if (opening.length === 0 || /^\s*$/u.test(result.at(-1) ?? "")) return [];
      const order = Array.from(active.keys());
      const at = order.findIndex((type) => {
        if (!FLANKING.has(type)) return false;
        const end = endOf(index, active.get(type)!);
        if (!opening.some((other) => endOf(index, other) === end)) return false;
        const outer = order.slice(0, order.indexOf(type));
        if (outer.some((other) => endOf(index, active.get(other)!) === end)) return false;
        return !looseAfterRun(end);
      });
      return at === -1 ? [] : order.slice(at).reverse();
    };
    const closesWith = (closing: string[]): string[] => {
      const order = Array.from(active.keys());
      const from = Math.min(...closing.map((type) => order.indexOf(type)));
      const inner = order.slice(from);
      const keeps = inner.some((type) => !closing.includes(type));
      tangled ||= inner.some((type) => !closing.includes(type) && !STARRED.has(type));
      const closes = !plain && keeps && inner.some((type) => !STARRED.has(type)) ? inner : closing;
      return closes.slice().sort((a, b) => order.indexOf(b) - order.indexOf(a));
    };

    nodes.forEach((node, i) => {
      const after = nodes[i + 1];
      const next =
        after === undefined ? null : after.type === "text" ? after : { type: after.type };
      if (!node.type) return;
      if (node.type !== "text") {
        let before = "";
        for (const [type, mark] of Array.from(active).reverse()) {
          before += closing(mark, modes.get(type) ?? "markdown", tokens);
        }
        active.clear();
        modes.clear();
        const written = this.renderNodeToMarkdown(node, parentNode, i, level);
        result.push(before + opaque[0] + written + opaque[1]);
        looseEdge = true;
        return;
      }

      let text = textAt(i);
      const reopening = reopened;
      reopened = new Set();
      if (active.size === 0 && !node.marks?.length) {
        looseEdge = undefined;
        result.push(text);
        return;
      }
      const current = new Map((node.marks ?? []).map((mark) => [mark.type, mark]));
      const toClose = Array.from(current)
        .filter(([, mark]) => !next || !carries(next.marks, mark))
        .map(([type]) => type);
      const blank = /^\s*$/u.test(text);
      let reopensHere = false;
      if (!blank && !plain) {
        let head = "";
        for (const type of reopensOutside(i, this.marksToOpen(active, current, next))) {
          head += closing(active.get(type)!, modes.get(type) ?? "markdown", tokens);
          active.delete(type);
          modes.delete(type);
        }
        if (head !== "") {
          const last = result.pop()!;
          const spaces = /\s*$/u.exec(last)![0];
          result.push(last.slice(0, last.length - spaces.length) + head + spaces);
          reopensHere = true;
        }
      }
      const before = (): boolean =>
        reopensHere || /^\s/u.test(text) || (looseEdge ?? looseBefore(writtenEnd()));
      const toOpen = blank
        ? []
        : plain
          ? this.marksToOpen(active, current, next)
          : nestFlankingInside(i, this.marksToOpen(active, current, next), before);
      const activeClosing = toClose.filter((type) => active.has(type));
      const crossed = activeClosing.length > 0 && toOpen.length > 0;

      let middleTrailing = "";
      if (toClose.length > 0 && !crossed) {
        middleTrailing = /\s+$/.exec(text)?.[0] ?? "";
        text = text.slice(0, text.length - middleTrailing.length);
      }
      let closed = false;
      if (!crossed && activeClosing.length > 0) {
        closed = true;
        for (const type of closesWith(activeClosing)) {
          text += closing(
            current.get(type) ?? active.get(type)!,
            modes.get(type) ?? "markdown",
            tokens,
          );
          active.delete(type);
          modes.delete(type);
        }
      }
      let leading = "";
      if (toOpen.length > 0) {
        leading = /^\s+/.exec(text)?.[0] ?? "";
        text = text.slice(leading.length);
      }
      toOpen.forEach((mark, at) => {
        const outermost = at === toOpen.length - 1;
        const asterisked =
          outermost && reopening.has(mark.type) && leading === "" && writtenEnd().endsWith("*");
        const mode: OpeningMode = asterisked ? "underscore" : "markdown";
        text = opening(mark, mode, tokens) + text;
        modes.set(mark.type, mode);
      });
      noteRun(toOpen);
      if (!crossed) {
        for (const mark of toOpen.slice().reverse()) active.set(mark.type, mark);
      }
      text = leading + text;

      let closeAtEnd: string[];
      if (crossed) {
        const nextTypes = new Set((next?.marks ?? []).map((mark) => mark.type));
        for (const mark of toOpen) {
          if (nextTypes.has(mark.type) && STARRED.has(mark.type)) reopened.add(mark.type);
        }
        tangled ||= reopened.size > 0;
        closeAtEnd = [...toOpen.map((mark) => mark.type), ...closesWith(activeClosing)];
      } else {
        closeAtEnd = closesWith(marksToCloseAtEnd(active, current, next));
      }
      let trailing = "";
      if (closeAtEnd.length > 0) {
        trailing = /\s+$/.exec(text)?.[0] ?? "";
        text = text.slice(0, text.length - trailing.length);
      }
      for (const type of closeAtEnd) {
        const mark = active.get(type) ?? current.get(type);
        if (mark) text += closing(mark, modes.get(type) ?? "markdown", tokens);
        closed = true;
        active.delete(type);
        modes.delete(type);
      }
      looseEdge = closed && trailing === "" && middleTrailing === "" ? true : undefined;
      result.push(text + trailing + middleTrailing);
    });
    return plain && tangled ? undefined : result.join(separator);
  }

  private marksToOpen(
    active: Map<string, Mark>,
    current: Map<string, Mark>,
    next: JSONContent | null,
  ): Mark[] {
    const toOpen = Array.from(current.values()).filter((mark) => {
      const open = active.get(mark.type);
      return !open || !attrsEqual(open.attrs, mark.attrs);
    });
    if (toOpen.length <= 1) return toOpen;
    const innerFirst = (a: Mark, b: Mark) =>
      (RANK[b.type] ?? Number.MAX_SAFE_INTEGER) - (RANK[a.type] ?? Number.MAX_SAFE_INTEGER) ||
      a.type.localeCompare(b.type);
    const continues = (mark: Mark) => carries(next?.marks, mark);
    return [
      ...toOpen.filter((mark) => !continues(mark)).sort(innerFirst),
      ...toOpen.filter(continues).sort(innerFirst),
    ];
  }
}

function marksToCloseAtEnd(
  active: Map<string, Mark>,
  current: Map<string, Mark>,
  next: JSONContent | null,
): string[] {
  const nextMarks = next?.marks;
  const currentMarks = Array.from(current.values());
  const sameSet =
    nextMarks &&
    nextMarks.length === current.size &&
    nextMarks.every((mark) => carries(currentMarks, mark));
  if (next && nextMarks?.length && sameSet) return [];
  const types = Array.from(active.entries()).reverse();
  if (next && nextMarks?.length) {
    return types.filter(([, mark]) => !carries(nextMarks, mark)).map(([type]) => type);
  }
  return types.map(([type]) => type);
}

const [TOKEN_OPEN, TOKEN_CLOSE] = [String.fromCharCode(0xe000), String.fromCharCode(0xe001)];
const WRITER_TOKEN = new RegExp(
  `${TOKEN_OPEN}DOHC(?:[A-Z0-9_]|${TOKEN_OPEN}DOHCCHARACTER[0-9]+${TOKEN_CLOSE})+${TOKEN_CLOSE}`,
  "gu",
);
const PLACEHOLDER_CODE = /^(?:9|10|13|3[2-9]|4[0-7]|5[89]|6[0-4]|9[1-6]|12[3-6]|160)$/u;
const RESPELLED_CODE = /^(?:13|35|36|41|42|43|45|46|61|91|95|96|126|160)$/u;
const HELD_CHARACTER = /^[*_`\\~]$/u;
const MARK_PUNCTUATION = /[\p{P}\p{S}]/u;
const RESPELLED_CHARACTER = /^[\p{L}\p{N}\p{M}]$/u;

type Unit = { written: string; from: number; to: number; text: boolean; opens?: boolean };
type Edit = { from: number; to: number; written: string };

function spellMarkNeighbours(markdown: string, tokens: InlineTokens): string {
  for (;;) {
    const edits = neighbourEdits(writtenUnits(markdown, tokens));
    if (edits.length === 0) return markdown;
    let written = "";
    let at = 0;
    for (const edit of edits.sort((a, b) => a.from - b.from)) {
      if (edit.from < at) continue;
      written += markdown.slice(at, edit.from) + edit.written;
      at = edit.to;
    }
    markdown = written + markdown.slice(at);
  }
}

function writtenUnits(markdown: string, tokens: InlineTokens): Unit[] {
  const tags = new Map<string, boolean>();
  for (const [open, close] of Object.values(tokens.starred)) {
    tags.set(open, true);
    tags.set(close, false);
  }
  const units: Unit[] = [];
  let tagged: boolean | undefined;
  let scoped = false;
  let at = 0;
  const literal = (to: number): void => {
    for (const character of markdown.slice(at, to)) {
      const delimits = tagged !== undefined && (character === "*" || character === "_");
      const to = at + character.length;
      units.push({
        written: character,
        from: at,
        to,
        text: !delimits,
        opens: delimits ? tagged : undefined,
      });
      if (!delimits) tagged = undefined;
      at = to;
    }
  };
  for (const match of markdown.matchAll(WRITER_TOKEN)) {
    if (match.index < at) continue;
    literal(match.index);
    const token = match[0];
    at = match.index + token.length;
    if (tags.has(token)) {
      tagged = tags.get(token);
      continue;
    }
    tagged = undefined;
    if (token === tokens.scope[0]) {
      scoped = true;
      continue;
    }
    if (token === tokens.scope[1]) {
      const last = units.at(-1);
      if (last && !last.text && last.opens === undefined && last.written === "~~")
        last.opens = false;
      continue;
    }
    if (token === tokens.opaque[0]) {
      const close = closingOpaque(markdown, at, tokens.opaque);
      const written = tokens.write(markdown.slice(at, close));
      const opens = scoped && written === "~~" ? true : undefined;
      units.push({
        written,
        from: match.index,
        to: close + tokens.opaque[1].length,
        text: false,
        opens,
      });
      at = close + tokens.opaque[1].length;
      scoped = false;
      continue;
    }
    scoped = false;
    units.push({ written: tokens.write(token), from: match.index, to: at, text: true });
  }
  literal(markdown.length);
  return units;
}

function closingOpaque(
  markdown: string,
  from: number,
  [open, close]: readonly [string, string],
): number {
  let depth = 1;
  for (let at = from; ;) {
    const next = markdown.indexOf(close, at);
    if (next === -1) return markdown.length;
    const nested = markdown.indexOf(open, at);
    if (nested !== -1 && nested < next) {
      depth += 1;
      at = nested + open.length;
      continue;
    }
    depth -= 1;
    if (depth === 0) return next;
    at = next + close.length;
  }
}

function neighbourEdits(units: Unit[]): Edit[] {
  const edits: Edit[] = [];
  for (let start = 0; start < units.length;) {
    const opens = units[start]!.opens;
    if (opens === undefined) {
      start += 1;
      continue;
    }
    const character = units[start]!.written[0]!;
    let end = start + 1;
    let mixed = false;
    while (units[end]?.opens !== undefined && units[end]!.written[0] === character) {
      mixed ||= units[end]!.opens !== opens;
      end += 1;
    }
    const inside = opens ? end : start - 1;
    const outside = opens ? start - 1 : end;
    const star = character === "*";
    if (!mixed && (character === "_" || punctuatedInside(units, inside, opens, star))) {
      const edit = outsideEdit(units, outside, opens, star);
      if (edit) edits.push(edit);
    }
    start = end;
  }
  return edits;
}

function punctuatedInside(units: Unit[], index: number, opens: boolean, star: boolean): boolean {
  const inside = units[index];
  if (!inside || inside.opens !== undefined) return false;
  if (inside.text) {
    const reference = referenceAt(units, index, opens);
    if (reference && PLACEHOLDER_CODE.test(reference.code)) return false;
  }
  const shown = Array.from(inside.written).at(opens ? 0 : -1) ?? "";
  return MARK_PUNCTUATION.test(shown) && !(star && shown === "~");
}

function outsideEdit(
  units: Unit[],
  index: number,
  opens: boolean,
  star: boolean,
): Edit | undefined {
  const outside = units[index];
  if (!outside?.text) return undefined;
  const reference = referenceAt(units, index, !opens);
  const [first, last] = reference ? [reference.first, reference.last] : [index, index];
  if (heldBeyond(units, opens ? first - 1 : last + 1, opens) || linked(units, first, last)) {
    return undefined;
  }
  if (reference) {
    if (!RESPELLED_CODE.test(reference.code)) return undefined;
    return {
      from: units[reference.first]!.from,
      to: units[reference.last]!.to,
      written: hexReference(Number(reference.code)),
    };
  }
  const character = outside.written;
  if (Array.from(character).length !== 1) return undefined;
  const respelled =
    RESPELLED_CHARACTER.test(character) ||
    (star && !opens && character === "~") ||
    character.codePointAt(0) === 0xa0;
  if (!respelled) return undefined;
  return { from: outside.from, to: outside.to, written: hexReference(character.codePointAt(0)!) };
}

function heldBeyond(units: Unit[], beyond: number, opens: boolean): boolean {
  let edge = "";
  for (let at = beyond; units[at]?.text && edge.length < 2; at += opens ? -1 : 1) {
    edge = opens ? units[at]!.written + edge : edge + units[at]!.written;
  }
  const [near, far] = opens ? [edge.at(-1), edge.at(-2)] : [edge.at(0), edge.at(1)];
  if (near === "+" || near === "=") return far === near;
  return near !== undefined && HELD_CHARACTER.test(near);
}

function linked(units: Unit[], first: number, last: number): boolean {
  let before = "";
  for (let at = first - 1; at >= 0 && !codeSpan(units[at]!) && before.length < 2048; at -= 1) {
    before = units[at]!.written + before;
    if (/\s/u.test(units[at]!.written)) break;
  }
  let after = "";
  for (
    let at = last + 1;
    at < units.length && !codeSpan(units[at]!) && after.length < 2048;
    at += 1
  ) {
    after += units[at]!.written;
    if (/\s/u.test(units[at]!.written)) break;
  }
  const word =
    lastUnits(/\S*$/u.exec(before)![0]) +
    units
      .slice(first, last + 1)
      .map((unit) => unit.written)
      .join("") +
    firstUnits(/^\S*/u.exec(after)![0]);
  const at = word.indexOf("@", 1);
  return word.includes("://") || /www\./iu.test(word) || (at !== -1 && word.includes(".", at));
}

function codeSpan(unit: Unit): boolean {
  return !unit.text && unit.opens === undefined && unit.written.startsWith("`");
}

function lastUnits(text: string): string {
  const tail = text.slice(-2048);
  return text.length > 2048 && /^[\uDC00-\uDFFF]/u.test(tail) ? tail.slice(1) : tail;
}

function firstUnits(text: string): string {
  const head = text.slice(0, 2048);
  return text.length > 2048 && /[\uD800-\uDBFF]$/u.test(head) ? head.slice(0, -1) : head;
}

function referenceAt(
  units: Unit[],
  index: number,
  forwards: boolean,
): { code: string; first: number; last: number } | undefined {
  let text = "";
  for (let at = index; units[at]?.text && text.length < 8; at += forwards ? 1 : -1) {
    text = forwards ? text + units[at]!.written : units[at]!.written + text;
    const found = /^&#(\d+);$/u.exec(text);
    if (found) return { code: found[1]!, first: Math.min(index, at), last: Math.max(index, at) };
  }
  return undefined;
}

function hexReference(code: number): string {
  return `&#x${code.toString(16).toUpperCase()};`;
}
