export type Wording = { before: string; after: string };
export type Span = { from: number; to: number };
type Phrase = Wording & { from: number; latestFrom?: number };

// Treat a written time, date or hyphenated name as one unit. Always use
// literal slices of the two saves for search and replacement.
const word = /[\p{L}\p{M}\p{N}_]+(?:[.:/’'-][\p{L}\p{M}\p{N}_]+)*/gu;
const capital = /^\p{Lu}/u;
const digits = /^\p{N}+$/u;
const meridiem = /^(?:am|pm|a\.m|p\.m)$/i;
const end = (w: RegExpMatchArray) => w.index! + w[0].length;

function phrase(
  before: string,
  after: string,
  from: number,
  latestFrom: number,
): Phrase | undefined {
  if (!before || !after || digits.test(before) || digits.test(after) || before === after) return;
  if (!/^[\p{L}\p{M}\p{N} .,:'’/-]+$/u.test(before + after)) return;
  if (from === latestFrom) return { before, after, from };
  return { before, after, from, latestFrom };
}

// A reader can supply both ends when lines moved or the wording was rewritten.
// Keep the exact occurrences selected, including when the wording repeats.
export function changedWording(then: string, now: string, selection?: Span, replacement?: Span) {
  if (replacement) {
    if (!selection) return;
    const before = then.slice(selection.from, selection.to);
    const after = now.slice(replacement.from, replacement.to);
    if (
      !exactPlaces(then, before, [selection]).length ||
      !exactPlaces(now, after, [replacement]).length
    )
      return;
    return phrase(before, after, selection.from, replacement.from);
  }
  const choices = changedWording.choices(then, now, selection);
  return choices.length === 1 ? choices[0] : undefined;
}

// Passage offsets are UTF-16 with LF line breaks, like both lens textareas.
// Never zip an inserted row to its neighbour.
changedWording.choices = function (then: string, now: string, selection?: Span): Phrase[] {
  const past = then.split("\n");
  const latest = now.split("\n");
  if (past.length !== latest.length) return [];
  const choices: Phrase[] = [];
  const labels = { removed: new Set<string>(), added: new Set<string>() };
  let offset = 0;
  let latestOffset = 0;
  for (const [line, earlier] of past.entries()) {
    const recent = latest[line]!;
    for (const edit of replacements(earlier, recent, past.length > 1, labels)) {
      const start = offset + edit.from;
      if (selection && (selection.from < start || selection.to > start + edit.before.length))
        continue;
      const selected = selection && { from: selection.from - start, to: selection.to - start };
      const pair = narrow(edit.before, edit.after, selected);
      if (!pair) continue;
      const choice = phrase(
        pair.before,
        pair.after,
        start + pair.from,
        latestOffset + edit.latestFrom + pair.from,
      );
      if (choice) choices.push(choice);
    }
    offset += earlier.length + 1;
    latestOffset += recent.length + 1;
  }
  // A cue label that vanished and reappeared elsewhere suggests a reorder,
  // even when both rows have the same shape ("Doors at …", "Show at …").
  for (const label of labels.removed) if (labels.added.has(label)) return [];
  return choices;
};

// Split aligned edits at unchanged words. Include the intervening context
// on both sides so either selection can grow, but never across another edit.
function replacements(
  then: string,
  now: string,
  multipleLines: boolean,
  labels: { removed: Set<string>; added: Set<string> },
) {
  const a = [...then.matchAll(word)];
  const b = [...now.matchAll(word)];
  const windows: (Wording & { from: number; latestFrom: number })[] = [];
  let from = 0;
  let latestFrom = 0;
  function take(to: number, latestTo: number) {
    const before = then.slice(from, to);
    const after = now.slice(latestFrom, latestTo);
    windows.push({ before, after, from, latestFrom });
  }

  // A shared AM or PM alone can't tell us which row a time belongs to.
  const label = (w: string) => /^\p{L}/u.test(w) && !meridiem.test(w);
  if (multipleLines && !a.some((w, i) => label(w[0]) && w[0] === b[i]?.[0])) return [];
  if (a.length === b.length) {
    let previous = -1;
    for (const [i, w] of a.entries()) {
      const other = b[i]!;
      if (w[0] === other[0]) continue;
      if (w[0].toLowerCase() !== other[0].toLowerCase()) {
        if (label(w[0])) labels.removed.add(w[0].toLowerCase());
        if (label(other[0])) labels.added.add(other[0].toLowerCase());
      }
      if (previous >= 0 && (i > previous + 1 || meridiem.test(a[previous]![0]))) {
        take(w.index, other.index);
        from = end(a[previous]!);
        latestFrom = end(b[previous]!);
      }
      previous = i;
    }
  }
  take(then.length, now.length);
  return windows;
}

// Narrow one replacement to the words it changed, or use the reader's
// selection if everything outside it in this window stayed the same.
function narrow(then: string, now: string, selection?: Span) {
  const a = [...then.matchAll(word)];
  const b = [...now.matchAll(word)];
  const shorter = Math.min(a.length, b.length);
  let left = 0;
  let right = 0;
  while (left < shorter && a[left]![0] === b[left]![0]) left++;
  while (right < shorter - left && a.at(-1 - right)![0] === b.at(-1 - right)![0]) right++;
  if (left + right === shorter) return;
  // Shared words inside an unequal-length rewrite could separate changes
  // that no longer line up. A selection in each save can disambiguate them.
  if (a.length !== b.length) {
    const middle = new Set(a.slice(left, a.length - right).map((w) => w[0]));
    if (b.slice(left, b.length - right).some((w) => middle.has(w[0]))) return;
  }
  if (selection) {
    const first = a.findIndex((w) => w.index === selection.from);
    const last = a.findIndex((w) => w.index + w[0].length === selection.to);
    if (first < 0 || first > left || last < a.length - right - 1) return;
    left = first;
    right = a.length - last - 1;
  } else {
    // Keep literal neighbours in “North Pier”, “May 12” and “4 pm”.
    // A bare number on its own would also find amounts, counts and ages.
    const first = a[left]!;
    const last = a.at(-1 - right)!;
    const next = a[a.length - right];
    const previous = a[left - 1];
    const time = next && meridiem.test(next[0]) && /^\p{N}/u.test(last[0]);
    const includeNext =
      next &&
      (time || (capital.test(last[0]) && (capital.test(next[0]) || digits.test(next[0])))) &&
      /^ +$/.test(then.slice(last.index + last[0].length, next.index));
    if (includeNext) right--;
    if (
      previous &&
      ((first === last && digits.test(first[0]) && !time) ||
        (meridiem.test(first[0]) && /^\p{N}/u.test(previous[0])) ||
        (capital.test(first[0]) &&
          (!includeNext || left > 1) &&
          (capital.test(previous[0]) || digits.test(previous[0])))) &&
      /^ +$/.test(then.slice(previous.index + previous[0].length, first.index))
    )
      left--;
    // Don't strip an explicit year from “May 4, 2027”.
    const tail = a.at(-1 - right)!;
    const year = a[a.length - right];
    if (
      year &&
      digits.test(tail[0]) &&
      /^\p{N}{4}$/u.test(year[0]) &&
      /^,? +$/.test(then.slice(tail.index + tail[0].length, year.index))
    )
      right--;
  }
  const from = a[left]!.index;
  const to = end(a.at(-1 - right)!);
  const until = end(b.at(-1 - right)!);
  if (then.slice(0, from) !== now.slice(0, b[left]!.index) || then.slice(to) !== now.slice(until))
    return;
  const before = then.slice(from, to);
  const after = now.slice(from, until);
  return { before, after, from };
}

// Both ends must be word boundaries in the actual document. A substring
// search alone would find 4:00 in 14:00, May 1 in May 12 or Pier in Pier-2.
export function exactPlaces(text: string, before: string, prose: readonly Span[]): number[] {
  if (!before) return [];
  const places: number[] = [];
  const starts = new Set<number>();
  const ends = new Set<number>();
  for (const w of text.matchAll(word)) {
    starts.add(w.index);
    ends.add(w.index + w[0].length);
  }
  for (const { from, to } of prose) {
    const value = text.slice(from, to);
    let at = 0;
    while ((at = value.indexOf(before, at)) >= 0) {
      if (starts.has(from + at) && ends.has(from + at + before.length)) {
        places.push(from + at);
        at += before.length;
      } else at++;
    }
  }
  return places;
}

// The document editor needs a unique find. Grow context geometrically
// around this occurrence, including across identical lines when necessary.
// Context goes back verbatim. Never fall back to the first occurrence.
export function singleEdit(text: string, at: number, { before, after }: Wording, body: number) {
  if (!before || at < body || !text.startsWith(before, at)) return;
  const end = at + before.length;
  const expected = text.slice(0, at) + after + text.slice(end);
  for (let reach = 0; ; reach = reach ? reach * 2 : 8) {
    let from = Math.max(body, at - reach);
    let to = Math.min(text.length, end + reach);
    if (from > body && /[\uDC00-\uDFFF]/.test(text.charAt(from))) from--;
    if (/[\uDC00-\uDFFF]/.test(text.charAt(to))) to++;
    const find = text.slice(from, to);
    if (text.indexOf(find) === from && text.indexOf(find, from + 1) === -1)
      return { find, replacement: text.slice(from, at) + after + text.slice(end, to), expected };
    if (from === body && to === text.length) return;
  }
}
