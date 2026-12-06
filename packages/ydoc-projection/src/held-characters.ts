import type { InlineTokens } from "./inline-marks.js";

type BacktickShape = {
  head: number;
  inner: number[];
  innerWidths: Set<number>;
  tail: number;
  split: boolean;
};

type Opaque = {
  kind: "opaque";
  written: string;
  first: string | undefined;
  last: string | undefined;
  shapes: [BacktickShape?, BacktickShape?];
};

type Cell =
  | { kind: "text"; first: string; last: string }
  | { kind: "delimiter"; character: string; group: number | undefined }
  | { kind: "held"; character: string; at: number; literal: boolean }
  | Opaque
  | { kind: "open"; close: number }
  | { kind: "close" };

const SPACE = /\s/u;
const PUNCTUATION = /[\p{P}\p{S}]/u;
const ASCII_PUNCTUATION = /^[!-/:-@[-`{-~]/u;
const PAIRING_WORK_PER_CELL = 256;
const PAIRING_MINIMUM_CELLS = 256;
const PAIRING_WORK_LIMIT = 2 ** 21;
const PAIRING_CELL_LIMIT = 2 ** 16;
/** Stands in for punctuation where an edit looks for a character's place: a typed slash before it is doubled. */
export const PUNCTUATION_PROBE = "\u{E0FF}";
const REFERENCE = "";
const TOKEN = /DOHC[A-Z]+\d+/gu;

export function writeHeldCharacters(
  markdown: string,
  tokens: InlineTokens,
  judged = false,
): { written: string; strands: boolean } {
  const holds = tokens.held.size > 0 && markdown.includes("DOHCHELD");
  const addresses =
    judged && (markdown.includes("++") || markdown.includes("==")) && markdown.includes("](");
  if (!holds && !addresses && !(judged && /[*_~]/u.test(markdown))) {
    return { written: markdown, strands: false };
  }
  const cells = cellsOf(markdown, tokens);
  if (cells === undefined) return { written: writtenAsTyped(markdown, tokens), strands: false };
  const escaped = new Set<number>();
  escapeLiteralBesideBare(cells, escaped);
  escapeBackticksBesideCode(cells, escaped);
  escapeMarkerRuns(cells, escaped);
  const paired = escapePairs(cells, escaped);
  if (paired === undefined) return { written: writtenAsTyped(markdown, tokens), strands: false };
  const strands = paired || (addresses && closesInAddress(cells));
  if (!holds) return { written: markdown, strands };
  const decided = new Map<number, string>();
  cells.forEach((cell, index) => {
    if (cell.kind !== "held") return;
    if (escaped.has(index)) decided.set(cell.at, tokens.reference(cell.character));
    else if (cell.character === "\\" && escapesNext(cells, escaped, index)) {
      decided.set(cell.at, tokens.raw("\\\\"));
    } else decided.set(cell.at, tokens.raw(cell.character));
  });
  let at = 0;
  const written = markdown.replace(TOKEN, (token) => {
    const character = tokens.held.get(token);
    if (character === undefined) return token;
    const written = decided.get(at) ?? tokens.raw(character);
    at += 1;
    return written;
  });
  return { written, strands };
}

// Spelling one typed `*`, `_` or backtick as a reference changes how the bare ones beside it
// pair, so where the block shows the same character bare, every typed copy is a reference.
// One touching a formatting delimiter is left to the pairing, as a reference there can end the
// formatting.
function escapeLiteralBesideBare(cells: Cell[], escaped: Set<number>): void {
  const bare = new Set<string>();
  for (const cell of cells) {
    if (cell.kind === "delimiter" || (cell.kind === "held" && !cell.literal))
      bare.add(cell.character);
    else if (cell.kind === "text" && cell.first === "`") bare.add("`");
  }
  const delimits = (index: number) => cells[index]?.kind === "delimiter";
  cells.forEach((cell, index) => {
    if (
      cell.kind === "held" &&
      cell.literal &&
      cell.character !== "\\" &&
      bare.has(cell.character) &&
      !delimits(index - 1) &&
      !delimits(index + 1)
    )
      escaped.add(index);
  });
}

function closesInAddress(cells: Cell[]): boolean {
  const open = new Set<string>();
  for (const cell of cells) {
    if (cell.kind !== "opaque") continue;
    if (cell.written === "++" || cell.written === "==") {
      if (!open.delete(cell.written)) open.add(cell.written);
    } else if (cell.written.startsWith("](")) {
      for (const delimiter of open) if (cell.written.includes(delimiter)) return true;
    }
  }
  return false;
}

// Past the work bound, literal punctuation, whose role nothing proved, is
// written in a spelling that reads back as text anywhere.
function writtenAsTyped(markdown: string, tokens: InlineTokens): string {
  return markdown.replace(TOKEN, (token) => {
    const character = tokens.held.get(token);
    if (character === undefined) return token;
    if (tokens.literal.has(token))
      return character === "\\" ? tokens.raw("\\\\") : tokens.reference(character);
    return MARKERS.includes(character) ? tokens.reference(character) : tokens.raw(character);
  });
}

function holdsPastCellLimit(markdown: string, tokens: InlineTokens): boolean {
  let count = 0;
  for (const token of tokens.held.keys()) {
    for (let at = markdown.indexOf(token); at !== -1; at = markdown.indexOf(token, at + 1)) {
      count += 1;
      if (count > PAIRING_CELL_LIMIT) return true;
    }
  }
  return false;
}

function cellsOf(markdown: string, tokens: InlineTokens): Cell[] | undefined {
  if (holdsPastCellLimit(markdown, tokens)) return undefined;
  const cells: Cell[] = [];
  const scopes: number[] = [];
  const tags = new Map<string, { type: string; opens: boolean }>();
  for (const [type, [open, close]] of Object.entries(tokens.starred)) {
    if (open) tags.set(open, { type, opens: true });
    if (close) tags.set(close, { type, opens: false });
  }
  const groups = new Map<string, number[]>();
  let groupCount = 0;
  let tagged: { group: number | undefined; character?: string } | undefined;
  let plain = "";
  let opaque = "";
  let depth = 0;
  let at = 0;
  let last = 0;
  const flush = () => {
    let tagging = tagged;
    tagged = undefined;
    for (const [, reference, delimiter, other] of tokens
      .write(plain)
      .matchAll(/(&(?:amp;)?#\d+;|\\=)|([*_`])|([^*_`&\\]+|[\s\S])/gu)) {
      if (cells.length > PAIRING_CELL_LIMIT) break;
      const continues =
        tagging !== undefined &&
        (delimiter === "*" || delimiter === "_") &&
        (tagging.character ?? delimiter) === delimiter;
      if (continues) tagging!.character = delimiter;
      else tagging = undefined;
      if (reference) {
        cells.push({ kind: "text", first: REFERENCE, last: REFERENCE });
      } else if (delimiter === "`") {
        cells.push({ kind: "text", first: delimiter, last: delimiter });
      } else if (delimiter) {
        cells.push({ kind: "delimiter", character: delimiter, group: tagging?.group });
      } else {
        const characters = Array.from(other!);
        const previous = cells.at(-1);
        if (previous?.kind === "text" && previous.first !== REFERENCE && previous.first !== "`") {
          previous.last = characters.at(-1)!;
        } else {
          cells.push({ kind: "text", first: characters[0]!, last: characters.at(-1)! });
        }
      }
    }
    plain = "";
  };
  for (const match of markdown.matchAll(TOKEN)) {
    if (cells.length > PAIRING_CELL_LIMIT) return undefined;
    const token = match[0];
    const held = tokens.held.get(token);
    const marker = [...tokens.opaque, ...tokens.scope].indexOf(token);
    const tag = tags.get(token);
    if (held === undefined && marker === -1 && tag === undefined) continue;
    const between = markdown.slice(last, match.index);
    last = match.index + token.length;
    if (depth > 0) {
      opaque += between;
      if (marker === 0) depth += 1;
      if (marker === 1) depth -= 1;
      if (depth > 0) opaque += token;
      else {
        cells.push(opaqueCell(tokens.write(opaque)));
        opaque = "";
      }
      if (held !== undefined) at += 1;
      continue;
    }
    plain += between;
    flush();
    if (held !== undefined) {
      cells.push({ kind: "held", character: held, at, literal: tokens.literal.has(token) });
      at += 1;
    } else if (tag !== undefined) {
      const open = groups.get(tag.type) ?? [];
      groups.set(tag.type, open);
      if (tag.opens) {
        open.push(groupCount);
        tagged = { group: groupCount };
        groupCount += 1;
      } else tagged = { group: open.pop() };
    } else if (marker === 0) {
      depth = 1;
    } else if (marker === 2) {
      scopes.push(cells.length);
      cells.push({ kind: "open", close: -1 });
    } else if (marker === 3) {
      const open = scopes.pop();
      if (open !== undefined) {
        (cells[open] as { close: number }).close = cells.length;
        cells.push({ kind: "close" });
      }
    }
  }
  plain += markdown.slice(last);
  flush();
  if (cells.length > PAIRING_CELL_LIMIT) return undefined;
  for (const open of scopes) cells[open] = { kind: "close" };
  return cells;
}

function opaqueCell(written: string): Opaque {
  const last = written.slice((written.codePointAt(written.length - 2) ?? 0) > 0xffff ? -2 : -1);
  return {
    kind: "opaque",
    written,
    first: written === "" ? undefined : String.fromCodePoint(written.codePointAt(0)!),
    last: written === "" ? undefined : last,
    shapes: [],
  };
}

function backtickShape(cell: Opaque, escapes: boolean): BacktickShape {
  const mode = escapes ? 1 : 0;
  const known = cell.shapes[mode];
  if (known) return known;
  const { written } = cell;
  const inner: number[] = [];
  let head = 0;
  let width = 0;
  let split = false;
  for (let at = 0; at < written.length; at += 1) {
    if (written[at] === "`") {
      width += 1;
      continue;
    }
    if (escapes && written[at] === "\\" && ASCII_PUNCTUATION.test(written[at + 1] ?? "")) at += 1;
    if (!split) head = width;
    else if (width > 0) inner.push(width);
    split = true;
    width = 0;
  }
  const shape = split
    ? { head, inner, innerWidths: new Set(inner), tail: width, split }
    : { head: width, inner, innerWidths: new Set<number>(), tail: 0, split };
  cell.shapes[mode] = shape;
  return shape;
}

function escapesNext(cells: Cell[], escaped: Set<number>, index: number): boolean {
  if (endsUnderline(cells, index)) return false;
  const next = charAfter(cells, escaped, index + 1, cells.length, "first");
  // Before a newline, a backslash would make a hard break.
  return (
    next === REFERENCE ||
    next === PUNCTUATION_PROBE ||
    next === "\n" ||
    (next !== undefined && ASCII_PUNCTUATION.test(next))
  );
}

function endsUnderline(cells: Cell[], index: number): boolean {
  const delimiter = cells[index + 1];
  return (
    delimiter?.kind === "opaque" && delimiter.written === "++" && cells[index + 2]?.kind === "close"
  );
}

function shown(cell: Cell, escaped: Set<number>, index: number, side: "first" | "last") {
  switch (cell.kind) {
    case "text":
      return side === "first" ? cell.first : cell.last;
    case "delimiter":
      return cell.character;
    case "held":
      return escaped.has(index) ? REFERENCE : cell.character;
    case "opaque":
      return side === "first" ? cell.first : cell.last;
    default:
      return undefined;
  }
}

function charAfter(
  cells: Cell[],
  escaped: Set<number>,
  from: number,
  to: number,
  side: "first",
): string | undefined {
  for (let index = from; index < to; index += 1) {
    const character = shown(cells[index]!, escaped, index, side);
    if (character !== undefined) return character;
  }
  return undefined;
}

function charBefore(cells: Cell[], escaped: Set<number>, from: number): string | undefined {
  for (let index = from; index >= 0; index -= 1) {
    const character = shown(cells[index]!, escaped, index, "last");
    if (character !== undefined) return character;
  }
  return undefined;
}

type Backtick = { index: number; held: boolean };
type Run = { backticks: Backtick[]; width: number };

function backtickRuns(
  cells: Cell[],
  escaped: Set<number>,
  from: number,
  to: number,
  masking = false,
  partner = false,
): Run[] {
  const found: Run[] = [];
  let run: Run = { backticks: [], width: 0 };
  const add = (index: number, held: boolean, width = 1): void => {
    run.backticks.push({ index, held });
    run.width += width;
  };
  const end = (): boolean => {
    if (run.width > 0) {
      if (!partner || found.length === 0 || run.width === found[0]!.width) found.push(run);
      run = { backticks: [], width: 0 };
    }
    return partner && found.length > 1;
  };
  for (let index = from; index < to; index += 1) {
    const cell = cells[index]!;
    if (cell.kind === "held") {
      if (cell.character === "`" && !escaped.has(index)) add(index, true);
      else if (end()) return found;
    } else if (cell.kind === "opaque") {
      const shape = backtickShape(cell, masking || !cell.written.startsWith("`"));
      if (shape.head > 0) add(index, false, shape.head);
      if (!shape.split) continue;
      if (end()) return found;
      if (partner && found.length > 0) {
        if (shape.innerWidths.has(found[0]!.width)) {
          add(index, false, found[0]!.width);
          end();
          return found;
        }
      } else {
        for (const width of shape.inner) {
          add(index, false, width);
          if (end()) return found;
        }
      }
      if (shape.tail > 0) add(index, false, shape.tail);
    } else if (cell.kind === "text" && cell.first === "`") {
      add(index, false);
    } else if ((cell.kind === "text" || cell.kind === "delimiter") && end()) {
      return found;
    }
  }
  end();
  return found;
}

function escapeBackticksBesideCode(cells: Cell[], escaped: Set<number>): void {
  for (const { backticks } of backtickRuns(cells, escaped, 0, cells.length)) {
    if (backticks.some(({ held }) => held) && backticks.some(({ held }) => !held)) {
      for (const { index, held } of backticks) if (held) escaped.add(index);
    }
  }
}

const MARKERS = ["~", "=", "+"];

type MarkerRun = {
  width: number;
  typed: number[];
  written: boolean;
  lexed: boolean;
  before: string | undefined;
  after: string | undefined;
};

function markerRuns(cells: Cell[], escaped: Set<number>, character: string): MarkerRun[] {
  const runs: MarkerRun[] = [];
  let run: MarkerRun | undefined;
  let previous: string | undefined;
  const push = (shown: string, held?: number, lexed = true): void => {
    if (shown !== character) {
      if (run) run.after = shown;
      run = undefined;
    } else {
      const current: MarkerRun = run ?? {
        width: 0,
        typed: [],
        written: false,
        lexed: true,
        before: previous,
        after: undefined,
      };
      if (!run) runs.push(current);
      run = current;
      current.width += 1;
      if (held === undefined) current.written = true;
      else current.typed.push(held);
      current.lexed &&= lexed;
    }
    previous = shown;
  };
  cells.forEach((cell, index) => {
    if (cell.kind === "text") {
      push(cell.first);
      push(cell.last);
    } else if (cell.kind === "delimiter") push(cell.character);
    else if (cell.kind === "held") {
      if (escaped.has(index)) push(REFERENCE);
      else push(cell.character, index);
    } else if (cell.kind === "opaque") {
      const lexed = cell.written === character.repeat(2);
      for (const shown of cell.written) push(shown, undefined, lexed);
    }
  });
  return runs;
}

function escapeMarkerRuns(cells: Cell[], escaped: Set<number>): void {
  const filled = (side: string | undefined): boolean => side !== undefined && !SPACE.test(side);
  const escape = (run: MarkerRun): void => {
    for (const index of run.typed) escaped.add(index);
  };
  for (const character of MARKERS) {
    for (const run of markerRuns(cells, escaped, character)) {
      if (run.written || (character === "~" && run.after === "`")) escape(run);
    }
    const runs = markerRuns(cells, escaped, character);
    if (character !== "~") {
      let next: MarkerRun | undefined;
      for (const run of runs.filter((run) => run.width >= 2).reverse()) {
        const opens =
          run.typed.length > 0 &&
          (character === "+" || run.width === 3 || (run.width === 2 && filled(run.after)));
        const pairs =
          character === "+" ? next !== undefined || run.width >= 5 : filled(next?.before);
        if (opens && pairs) escape(run);
        else next = run;
      }
    } else {
      const narrow = runs.filter((run) => run.width <= 2);
      const opens = (run: MarkerRun): boolean =>
        run.lexed &&
        filled(run.after) &&
        (!PUNCTUATION.test(run.after!) || !filled(run.before) || PUNCTUATION.test(run.before!));
      const closers = [0, 0, 0];
      const openers = [0, 0, 0];
      for (const run of narrow) if (filled(run.before)) closers[run.width]! += 1;
      for (const run of narrow) {
        const closes = filled(run.before);
        if (closes) closers[run.width]! -= 1;
        if ((opens(run) && closers[run.width]! > 0) || (closes && openers[run.width]! > 0)) {
          escape(run);
        }
        if (opens(run)) openers[run.width]! += 1;
      }
    }
  }
}

type Match = { from: number; width: number; end: number };

class PairingTooLong extends Error {}

function escapePairs(cells: Cell[], escaped: Set<number>): boolean | undefined {
  let work = Math.min(
    Math.max(cells.length, PAIRING_MINIMUM_CELLS) * PAIRING_WORK_PER_CELL,
    PAIRING_WORK_LIMIT,
  );
  const spend = (steps: number): void => {
    work -= steps;
    if (work < 0) throw new PairingTooLong();
  };
  const delimits = (index: number, character: string): boolean => {
    const cell = cells[index]!;
    return (
      (cell.kind === "delimiter" && cell.character === character) ||
      (cell.kind === "held" && cell.character === character && !escaped.has(index))
    );
  };
  const punctuation = (character: string, star: boolean): boolean =>
    PUNCTUATION.test(character) && !(star && character === "~");
  const classify = (
    star: boolean,
    before: string | undefined,
    after: string | undefined,
  ): "open" | "close" | "both" | undefined => {
    const spaceAfter = after === undefined || SPACE.test(after);
    if (before === undefined || SPACE.test(before)) return spaceAfter ? undefined : "open";
    if (punctuation(before, star)) {
      if (spaceAfter) return "close";
      return punctuation(after, star) ? "both" : "open";
    }
    if (spaceAfter || punctuation(after!, star)) return "close";
    return star ? "both" : undefined;
  };
  const inner = (open: number): [number, number] => {
    const close = (cells[open] as { close: number }).close;
    return [
      open + 1 + (cells[open + 1]?.kind === "opaque" ? 1 : 0),
      close - (cells[close - 1]?.kind === "opaque" ? 1 : 0),
    ];
  };
  const isLink = (open: number): boolean => {
    const first = cells[open + 1];
    return first?.kind === "opaque" && first.written.startsWith("[");
  };
  const consumed = new Set<number>();
  const matches: Match[] = [];

  const codeSpans = (from: number, to: number): Backtick[][] => {
    const runs = backtickRuns(cells, escaped, from, to, true);
    const spans: Backtick[][] = [];
    for (let at = 0; at + 1 < runs.length; at += 1) {
      if (runs[at]!.width !== runs[at + 1]!.width) continue;
      spans.push([...runs[at]!.backticks, ...runs[at + 1]!.backticks]);
      at += 1;
    }
    return spans;
  };

  const maskCodeSpans = (from: number, to: number): Set<number> => {
    const hidden = new Set<number>();
    for (const span of codeSpans(from, to)) {
      for (let index = span[0]!.index; index <= span.at(-1)!.index; index += 1) hidden.add(index);
    }
    return hidden;
  };

  const pastOrphanInStrong = (
    from: number,
    to: number,
    character: string,
    masked: Set<number>,
  ): number => {
    const strong = character === "*" ? "_" : "*";
    let index = from;
    const plain = () => {
      while (
        index < to &&
        (masked.has(index) || (!delimits(index, "*") && !delimits(index, "_")))
      ) {
        const cell = cells[index]!;
        index =
          cell.kind === "open" && cell.close < to && isLink(index) ? cell.close + 1 : index + 1;
      }
    };
    const pair = () => index + 1 < to && delimits(index, strong) && delimits(index + 1, strong);
    plain();
    if (!pair()) return from;
    index += 2;
    plain();
    if (!(index < to && delimits(index, character))) return from;
    index += 1;
    plain();
    return pair() ? index : from;
  };

  const emStrong = (
    from: number,
    to: number,
    before: string,
    masked: Set<number>,
  ): Match | undefined => {
    const character = shown(cells[from]!, escaped, from, "first")!;
    const star = character === "*";
    let end = from;
    while (end < to && delimits(end, character)) end += 1;
    spend(end - from);
    const length = end - from;
    const after = charAfter(cells, escaped, end, to, "first");
    if (after === undefined || SPACE.test(after)) return undefined;
    const punctuationAfter = PUNCTUATION.test(after) && after !== "~";
    if (!star && !punctuationAfter && /[\p{L}\p{N}]/u.test(before)) return undefined;
    if (
      punctuationAfter &&
      before !== "" &&
      (before === "*" || before === "_" || !(SPACE.test(before) || PUNCTUATION.test(before)))
    ) {
      return undefined;
    }
    let open = length;
    let middle = 0;
    let index = pastOrphanInStrong(end, to, character, masked);
    let match: Match | undefined;
    while (index < to && match === undefined) {
      const cell = cells[index]!;
      if (cell.kind === "open" && cell.close < to && isLink(index)) {
        index = cell.close + 1;
        continue;
      }
      if (masked.has(index) || !delimits(index, character)) {
        index += 1;
        continue;
      }
      const start = index;
      while (index < to && !masked.has(index) && delimits(index, character)) index += 1;
      const size = index - start;
      const kind = classify(
        star,
        charBefore(cells, escaped, start - 1),
        charAfter(cells, escaped, index, to, "first"),
      );
      if (kind === undefined) continue;
      if (kind === "open") {
        open += size;
        continue;
      }
      if (kind === "both" && length % 3 && !((length + size) % 3)) {
        middle += size;
        continue;
      }
      open -= size;
      if (open > 0) continue;
      const used = Math.min(size, size + open + middle);
      match = { from, width: Math.min(length, used) % 2 ? 1 : 2, end: start + used };
    }
    spend(index - end);
    return match;
  };

  const blockers = new Set<number>();
  let broken = false;
  const opensStrike = (index: number): boolean => {
    const delimiter = cells[index + 1];
    return (
      cells[index]?.kind === "open" && delimiter?.kind === "opaque" && delimiter.written === "~~"
    );
  };
  const letter = (character: string | undefined): boolean =>
    character !== undefined && !SPACE.test(character) && !PUNCTUATION.test(character);

  const strikeForms = (open: number, to: number, before: string, masked: Set<number>): boolean => {
    const { close } = cells[open] as { close: number };
    if (masked.has(close - 1)) return false;
    const first = charAfter(cells, escaped, open + 2, close - 1, "first");
    const last = charBefore(cells, escaped, close - 2);
    const next = charAfter(cells, escaped, close + 1, to, "first");
    const opens =
      first !== undefined &&
      !SPACE.test(first) &&
      first !== "~" &&
      (letter(first) || before === "" || (!letter(before) && before !== "*" && before !== "_"));
    const closes =
      letter(last) || (last !== undefined && !SPACE.test(last) && last !== "~" && !letter(next));
    if (opens && closes) return true;
    broken = true;
    for (const at of [open - 1, open + 2, close - 2, close + 1]) {
      const cell = cells[at];
      if (cell?.kind === "held" && cell.character !== "\\" && delimits(at, cell.character)) {
        blockers.add(at);
      }
    }
    return false;
  };

  const holdLabelBackticks = (from: number, to: number): void => {
    const runs = backtickRuns(cells, escaped, from, to);
    const last = runs.at(-1);
    if (runs.length % 2 === 0 || !last) return;
    const end = last.backticks.at(-1)!.index;
    const atEnd =
      charAfter(cells, escaped, end + 1, to, "first") === undefined &&
      shown(cells[end]!, escaped, end, "last") === "`";
    if (last.width >= 2 && atEnd) return;
    const held = runs.find((run) => run.backticks.every((backtick) => backtick.held));
    if (held) for (const { index } of held.backticks) blockers.add(index);
  };

  const lex = (from: number, to: number): void => {
    spend(to - from);
    const masked = maskCodeSpans(from, to);
    let before = "";
    for (let index = from; index < to;) {
      const cell = cells[index]!;
      if (cell.kind === "open") {
        if (cell.close >= to) broken = true;
        if (cell.close < to && !(opensStrike(index) && !strikeForms(index, to, before, masked))) {
          const [innerFrom, innerTo] = inner(index);
          lex(innerFrom, innerTo);
          if (isLink(index)) holdLabelBackticks(innerFrom, innerTo);
          before = "";
          index = cell.close + 1;
        } else {
          index += 1;
        }
        continue;
      }
      if (cell.kind === "close") {
        broken = true;
        index += 1;
        continue;
      }
      if (cell.kind === "opaque") {
        before = "";
        index += 1;
        continue;
      }
      const character = shown(cell, escaped, index, "first")!;
      if (cell.kind === "held" && character === "`") {
        const [first, second] = backtickRuns(cells, escaped, index, to, false, true);
        const run = first!.backticks;
        const partner = second?.backticks;
        spend((partner ? partner.at(-1)!.index + 1 : to) - index);
        if (partner) for (const { index: at } of run) consumed.add(at);
        else if (opensStrike(run.at(-1)!.index + 1))
          for (const { index: at } of run) blockers.add(at);
        before = partner ? "" : character;
        index = (partner ?? run).at(-1)!.index + 1;
        continue;
      }
      if ((character === "*" || character === "_") && delimits(index, character)) {
        const match = emStrong(index, to, before, masked);
        if (match) {
          for (let offset = 0; offset < match.width; offset += 1) {
            consumed.add(match.from + offset);
            consumed.add(match.end - 1 - offset);
          }
          matches.push(match);
          lex(match.from + match.width, match.end - match.width);
          before = "";
          index = match.end;
          continue;
        }
      }
      const last = shown(cell, escaped, index, "last")!;
      if (last !== "_") before = last;
      index += 1;
    }
  };

  const backticksHidingLoose = (): number[] => {
    const looseBefore = [0];
    cells.forEach((cell, index) => {
      const loose = cell.kind === "delimiter" && !consumed.has(index);
      looseBefore.push(looseBefore[index]! + (loose ? 1 : 0));
    });
    return codeSpans(0, cells.length).flatMap((span) =>
      looseBefore[span.at(-1)!.index]! > looseBefore[span[0]!.index + 1]!
        ? span.flatMap(({ index, held }) => (held ? [index] : []))
        : [],
    );
  };

  const mispaired = (): boolean => {
    const runs: number[] = [];
    const groups = new Map<number, { open: number; close?: number; width: number }>();
    let run = -1;
    cells.forEach((cell, index) => {
      const previous = cells[index - 1];
      if (cell.kind !== "delimiter") return;
      if (previous?.kind !== "delimiter" || previous.character !== cell.character) run += 1;
      runs[index] = run;
      if (cell.group === undefined) return;
      const group = groups.get(cell.group) ?? { open: run, width: 0 };
      groups.set(cell.group, group);
      if (group.open === run) group.width += 1;
      else group.close = run;
    });
    const counts = new Map<string, number>();
    const add = (
      open: number | undefined,
      close: number | undefined,
      width: number,
      by: number,
    ) => {
      const key = `${open}:${close}:${width}`;
      counts.set(key, (counts.get(key) ?? 0) + by);
    };
    for (const { open, close, width } of groups.values()) {
      if (close !== undefined) add(open, close, width, 1);
    }
    for (const { from, width, end } of matches) add(runs[from], runs[end - 1], width, -1);
    return [...counts.values()].some((count) => count !== 0);
  };

  const escapeRun = (index: number): void => {
    const { character } = cells[index] as { character: string };
    let from = index;
    while (from > 0 && cells[from - 1]!.kind === "held" && delimits(from - 1, character)) from -= 1;
    for (
      let at = from;
      at < cells.length && cells[at]!.kind === "held" && delimits(at, character);
    ) {
      escaped.add(at);
      at += 1;
    }
  };

  try {
    for (;;) {
      consumed.clear();
      matches.length = 0;
      blockers.clear();
      broken = false;
      lex(0, cells.length);
      const taken = cells.flatMap((cell, index) =>
        cell.kind === "held" && consumed.has(index) ? [index] : [],
      );
      for (const index of taken) escapeRun(index);
      if (taken.length > 0) continue;
      const stranded = ["*", "_"].filter((character) =>
        cells.some(
          (cell, index) =>
            cell.kind === "delimiter" && cell.character === character && !consumed.has(index),
        ),
      );
      const besideDelimiter = (index: number): boolean =>
        stranded.length > 0 &&
        (cells[index - 1]?.kind === "delimiter" || cells[index + 1]?.kind === "delimiter");
      const blocking = cells.flatMap((cell, index) => {
        if (cell.kind !== "held" || cell.character === "\\" || !delimits(index, cell.character)) {
          return [];
        }
        if (besideDelimiter(index) || blockers.has(index)) return [index];
        if (!stranded.includes(cell.character)) return [];
        const kind = classify(
          cell.character === "*",
          charBefore(cells, escaped, index - 1),
          charAfter(cells, escaped, index + 1, cells.length, "first"),
        );
        return kind === undefined ? [] : [index];
      });
      if (blocking.length === 0 && stranded.length > 0) blocking.push(...backticksHidingLoose());
      for (const index of blocking) escapeRun(index);
      if (blocking.length === 0) return stranded.length > 0 || broken || mispaired();
    }
  } catch (error) {
    if (error instanceof PairingTooLong) return undefined;
    throw error;
  }
}
