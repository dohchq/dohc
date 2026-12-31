export type Side = 0 | 1;
export type Line = [color: number, nib: number, ...points: number[]];
export type Face = { cat: Side | null; lines: Line[] };
export type Drawing = {
  title: string;
  front: string;
  back: string;
  morning: boolean;
  art: [Face, Face];
};
export type Card = Drawing & {
  id: string;
  version: number;
  side: Side;
  marked: number | null;
  expires: number | null;
  undoable: boolean;
};
export type Deck = { card: Card | null; deck: { id: string; title: string }[] };

export const pens = [
  ["Ink", "#28313f"],
  ["Poppy", "#e34b39"],
  ["Honey", "#eb9d1c"],
  ["Fern", "#168264"],
  ["Sea", "#2368c1"],
  ["Plum", "#9654a3"],
];
export const nibs = [3, 7, 15];
export const blank = (): Face => ({ cat: null, lines: [] });
export const empty = (face: Face) => face.cat === null && !face.lines.length;
export const other = (side: Side): Side => (side ? 0 : 1);

// Use a local calendar boundary, including on 23- and 25-hour days.
export function nextMorning(now: number) {
  const date = new Date(now);
  if (date.getHours() >= 8) date.setDate(date.getDate() + 1);
  return date.setHours(8, 0, 0, 0);
}

export function display(card: Card, now: number) {
  const reset = card.expires !== null && now >= card.expires;
  const side: Side = reset ? 0 : card.side;
  return { reset, side, label: side ? card.back : card.front };
}

// Drop interior samples along a straight run without rounding off corners.
// The simplification is in paper units, independent of window size or pen speed.
export function simplify(line: Line): Line {
  if (line.length <= 6) return line;
  const keep = new Set([2, line.length - 2]);
  const spans = [[2, line.length - 2]];
  while (spans.length) {
    const [a, b] = spans.pop()!;
    const dx = line[b] - line[a];
    const dy = line[b + 1] - line[a + 1];
    const length = dx * dx + dy * dy;
    let largest = 0.8;
    let split = 0;
    for (let i = a + 2; i < b; i += 2) {
      const x = line[i] - line[a];
      const y = line[i + 1] - line[a + 1];
      const t = length ? Math.max(0, Math.min(1, (x * dx + y * dy) / length)) : 0;
      const d = (x - t * dx) ** 2 + (y - t * dy) ** 2;
      if (d > largest) {
        largest = d;
        split = i;
      }
    }
    if (split) {
      keep.add(split);
      spans.push([a, split], [split, b]);
    }
  }
  const reduced: Line = [line[0], line[1]];
  for (let i = 2; i < line.length; i += 2) if (keep.has(i)) reduced.push(line[i], line[i + 1]);
  return reduced;
}

export function path(line: Line) {
  let d = `M${line[2]} ${line[3]}`;
  if (line.length === 4) return d + "h0.01";
  for (let i = 4; i < line.length - 2; i += 2) {
    const x = line[i];
    const y = line[i + 1];
    const toward = (j: number) => {
      const dx = line[j] - x;
      const dy = line[j + 1] - y;
      const t = Math.min(0.5, 4 / Math.hypot(dx, dy));
      return `${x + dx * t} ${y + dy * t}`;
    };
    d += `L${toward(i - 2)}Q${x} ${y} ${toward(i + 2)}`;
  }
  return d + `L${line.at(-2)} ${line.at(-1)}`;
}
