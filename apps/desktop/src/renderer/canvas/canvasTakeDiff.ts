import { buildUnifiedDiffLines, computeTextDiff } from "@dohc/workspace-contracts/text-diff";

export type PickSide = "A" | "B" | "both";
export type Passage = {
  text: string;
  marks?: [number, number][];
};
export type TakePart = {
  A: Passage;
  B: Passage;
  kind: "text" | "properties" | "endings";
  // Context has no choice. The number is the position among differences only.
  change: number | null;
};
export type NoteText = { properties: string; body: string };

function lineEnd(text: string, start: number, count: number) {
  const breaks = /\r\n?|\n/g;
  breaks.lastIndex = start;
  for (let i = 0; i < count; i++) if (!breaks.test(text)) return text.length;
  return breaks.lastIndex;
}

// History's display drops context, normalizes line breaks and can stop mid-change.
// Only its word marks are for display here. Every choice takes a complete slice
// of the actual file, including any trailing whitespace and final line break.
export function compareNotes(a: NoteText, b: NoteText) {
  const parts: TakePart[] = [];
  let changes = 0;
  function add(kind: TakePart["kind"], A: Passage, B: Passage, changed: boolean) {
    if (!A.text && !B.text) return;
    parts.push({ kind, A, B, change: changed ? changes++ : null });
  }
  // Choose the entire YAML block together, including its delimiters.
  add("properties", { text: a.properties }, { text: b.properties }, a.properties !== b.properties);

  const diff = computeTextDiff(a.body, b.body, 1200);
  if (diff.note !== null) {
    const same = a.body === b.body;
    add(same ? "text" : "endings", { text: a.body }, { text: b.body }, !same);
  } else if (diff.degraded || diff.hiddenLines) {
    // Keep every line of a long note, even if History only built a prefix.
    const prefix = diff.firstLine - 1 + diff.lines.findIndex((line) => line.kind !== "context");
    const left = lineEnd(a.body, 0, prefix);
    const right = lineEnd(b.body, 0, prefix);
    const endA = lineEnd(a.body, left, diff.counts!.removed);
    const endB = lineEnd(b.body, right, diff.counts!.added);
    add("text", { text: a.body.slice(0, left) }, { text: b.body.slice(0, right) }, false);
    // For edits on distant lines, History can report one large changed
    // block. Where line numbers still align, find the unchanged runs in
    // one pass. Keep the tail intact when we reach the display budget.
    let startA = left;
    let startB = right;
    let changed = true;
    if (diff.counts!.removed === diff.counts!.added) {
      let x = left;
      let y = right;
      while (x < endA && y < endB && parts.length < diff.displayLimit) {
        const nextA = lineEnd(a.body, x, 1);
        const nextB = lineEnd(b.body, y, 1);
        const different =
          a.body.slice(x, nextA).replace(/[\r\n]+$/, "") !==
          b.body.slice(y, nextB).replace(/[\r\n]+$/, "");
        if (different !== changed) {
          add(
            "text",
            { text: a.body.slice(startA, x) },
            { text: b.body.slice(startB, y) },
            changed,
          );
          startA = x;
          startB = y;
          changed = different;
        }
        x = nextA;
        y = nextB;
      }
    }
    // The two middles end on a difference by definition.
    add("text", { text: a.body.slice(startA, endA) }, { text: b.body.slice(startB, endB) }, true);
    add("text", { text: a.body.slice(endA) }, { text: b.body.slice(endB) }, false);
  } else {
    const marked = diff.lines.length <= diff.displayLimit ? buildUnifiedDiffLines(diff) : [];
    const before = new Map(marked.map((line) => [line.oldLineNumber, line.words]));
    const after = new Map(marked.map((line) => [line.newLineNumber, line.words]));
    let left = 0;
    let right = 0;
    let oldLine = 1;
    let newLine = 1;
    for (let i = 0; i < diff.lines.length;) {
      const startA = left;
      const startB = right;
      const A: Passage = { text: "", marks: [] };
      const B: Passage = { text: "", marks: [] };
      const changed = diff.lines[i]!.kind !== "context";
      while (i < diff.lines.length && (diff.lines[i]!.kind !== "context") === changed) {
        const { kind } = diff.lines[i++]!;
        if (kind !== "added") {
          for (const [from, to] of before.get(oldLine++) ?? [])
            A.marks!.push([left - startA + from, left - startA + to]);
          left = lineEnd(a.body, left, 1);
        }
        if (kind !== "removed") {
          for (const [from, to] of after.get(newLine++) ?? [])
            B.marks!.push([right - startB + from, right - startB + to]);
          right = lineEnd(b.body, right, 1);
        }
      }
      A.text = a.body.slice(startA, left);
      B.text = b.body.slice(startB, right);
      add("text", A, B, changed);
    }
  }
  return { parts, changes };
}

type Origin = { side: "A" | "B"; change: number };

export function composeNote(parts: TakePart[], choices: PickSide[]) {
  // Even the unchanged lines can have different line endings in A and B.
  const base = choices.length && choices.every((side) => side === "B") ? "B" : "A";
  const pieces: { text: string; origin?: Origin }[] = [];
  function append(text: string, origin?: Origin) {
    if (!text) return;
    const last = pieces.at(-1)?.text;
    if (last && !/[\r\n]$/.test(last)) pieces.push({ text: "\n" });
    pieces.push({ text, origin });
  }
  for (const part of parts) {
    const change = part.change;
    if (change === null) {
      append(part[base].text);
      continue;
    }
    const side = choices[change]!;
    if (side !== "both") {
      append(part[side].text, { side, change });
      continue;
    }
    append(part.A.text, { side: "A", change });
    // A single Markdown line break can run two sentences together.
    if (!/(\r\n\r\n|\n\n|\r\r)$/.test(part.A.text) && !/^[\r\n]/.test(part.B.text)) append("\n");
    append(part.B.text, { side: "B", change });
  }
  // The preview gets the source of each passage. Only plain Markdown is saved.
  return { base, pieces, text: pieces.map((piece) => piece.text).join("") };
}
