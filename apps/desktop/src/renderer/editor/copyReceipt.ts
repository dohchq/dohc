// A recovered correction keeps the original passage number and records its
// new live anchor separately. Older receipts have only the live place.
export type Passage = { text: string; place: string; anchor?: string };
export type SavedPlace = { moment: string; block: number };
export type Copy = Passage & {
  audience: string;
  prepared: string;
  saved?: SavedPlace;
  sent?: string;
  // The first preparation's number, even after several corrections.
  original?: number;
};
export type Book = { copies: Copy[]; hash: string | null; path?: string; notice?: string };
export type Source = { path: string; objectId: string };

// The receipt is ordinary Markdown. Only the source becomes a link. Keep even
// lines that look like headings, dates or a closing fence inside the quotation.
export function receiptHeader({ path, objectId }: Source) {
  const href = path
    .split("/")
    .map(encodeURIComponent)
    .join("/")
    .replaceAll("(", "%28")
    .replaceAll(")", "%29");
  return (
    "# Copies\n\n[Open original](/" +
    href +
    ") · Page `" +
    encodeURIComponent(objectId) +
    "`\n\nPrepared here. Sent marks are personal notes. dohc sends nothing.\n"
  );
}

function fence(text: string) {
  let width = 3;
  for (const run of text.matchAll(/`+/g)) width = Math.max(width, run[0].length + 1);
  return "`".repeat(width);
}

const literal = (name: string) => name.replace(/[!-/:-@[-`{-~]/g, "\\$&");

function entry(copy: Copy, number: number) {
  const ticks = fence(copy.text);
  const correction = copy.original ? " · Correction to " + copy.original : "";
  return (
    "\n## " +
    number +
    " · For " +
    literal(copy.audience) +
    "\n\n" +
    "Prepared " +
    copy.prepared +
    correction +
    "\n\n" +
    ticks +
    "\n" +
    copy.text +
    "\n" +
    ticks +
    "\n\n" +
    "Passage `" +
    copy.place +
    "`" +
    (copy.anchor ? " · Anchor `" + copy.anchor + "`" : "") +
    (copy.saved
      ? " · Save `" + encodeURIComponent(copy.saved.moment) + "/" + copy.saved.block + "`"
      : "") +
    "\n" +
    (copy.sent ? "\nMarked sent by me " + copy.sent + "\n" : "")
  );
}

export function receipt(source: Source, copies: Copy[]) {
  return receiptHeader(source) + copies.map((copy, i) => entry(copy, i + 1)).join("");
}

export class CopyProblem extends Error {}

function date(value: string) {
  return Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

// Never regenerate a file we can't read in full, including a receipt for a
// replaced page or a handwritten note that happens to have the same name.
export function readReceipt(source: Source, body: string): Copy[] {
  const invalid = new CopyProblem(
    "This receipt was edited or belongs to another note. Keep it under a different name to start a new one.",
  );
  const header = receiptHeader(source);
  if (!body.startsWith(header)) throw invalid;
  const lines = body.slice(header.length).split("\n");
  const copies: Copy[] = [];
  let i = 0;
  while (i < lines.length - 1) {
    const audience = /^## \d+ · For (.+)$/.exec(lines[i + 1] ?? "")?.[1]?.replace(/\\(.)/g, "$1");
    const when = /^Prepared (\S+)(?: · Correction to (\d+))?$/.exec(lines[i + 3] ?? "");
    const ticks = lines[i + 5];
    if (!audience?.trim() || !when || !date(when[1]!) || !ticks || !/^`{3,}$/.test(ticks))
      throw invalid;
    const original = when[2] ? Number(when[2]) : undefined;
    if (original !== undefined) {
      const first = copies[original - 1];
      if (!first || first.original || first.audience !== audience) throw invalid;
    }
    const end = lines.indexOf(ticks, i + 6);
    if (end < 0) throw invalid;
    const text = lines.slice(i + 6, end).join("\n");
    const location =
      /^Passage `([0-9.,/-]+)`(?: · Anchor `([0-9.,/-]+)`)?(?: · Save `([^/`]+)\/(\d+)`)?$/.exec(
        lines[end + 2] ?? "",
      );
    const place = location?.[1];
    if (!text.trim() || !place) throw invalid;
    const anchor = location?.[2];
    if (anchor && !original) throw invalid;
    let saved: SavedPlace | undefined;
    if (location?.[3]) {
      const block = Number(location[4]);
      if (!Number.isSafeInteger(block)) throw invalid;
      try {
        saved = { moment: decodeURIComponent(location[3]), block };
      } catch {
        throw invalid;
      }
    }
    i = end + 3;
    const sent = /^Marked sent by me (\S+)$/.exec(lines[i + 1] ?? "")?.[1];
    if (sent && !date(sent)) throw invalid;
    if (sent) i += 2;
    copies.push({ audience, prepared: when[1]!, text, place, anchor, saved, original, sent });
  }
  if (receipt(source, copies) !== body) throw invalid;
  return copies;
}

export function threads(copies: Copy[]) {
  const grouped = new Map<number, Copy[]>();
  copies.forEach((copy, i) => {
    if (copy.original) grouped.get(copy.original)!.push(copy);
    else grouped.set(i + 1, [copy]);
  });
  return Array.from(grouped, ([number, history]) => ({
    number,
    history,
    latest: history.at(-1)!,
    confirmed: history.findLast((copy) => copy.sent),
  })).reverse();
}

// The Yjs items outside a selection can survive both a correction and an
// insertion inside a closing quote. Check the quotation itself, even if it
// got shorter. Allow substitutions, never additional words or separators.
export function samePassage(before: string, after: string) {
  if (before === after) return true;
  const parts = /[\p{L}\p{M}]+|\p{N}+|[^\p{L}\p{M}\p{N}]+/gu;
  const next = after.matchAll(parts);
  let first = true;
  let grew = false;
  for (const [old] of before.matchAll(parts)) {
    const value = next.next().value?.[0];
    if (!value) return false;
    const number = /^\p{N}/u.test(old);
    if (!number && !/^[\p{L}\p{M}]/u.test(old)) {
      if (old !== value) return false;
      continue;
    }
    if (number ? !/^\p{N}/u.test(value) : !/^[\p{L}\p{M}]/u.test(value)) return false;
    // An extra digit in a time such as 7:00 → 10:15 is unambiguous.
    // Otherwise a longer outer word might include an adjacent insertion.
    grew = value.length > old.length && !(first && /^\d{1,2}:\d{2}$/.test(after));
    if (first && grew) return false;
    first = false;
  }
  return !first && !grew && next.next().done;
}

export function reviewCopies(
  copies: Copy[],
  resolve: (place: string) => Passage | null,
  restored?: ReadonlyMap<Copy, Passage>,
) {
  // A coordinator may have given the same detail to many people. Locate
  // it once. A pending correction never clears the last sent mark.
  const found = new Map<string, Passage | null>();
  const rows = threads(copies).map((thread) => {
    const { latest, confirmed } = thread;
    const key = latest.anchor ?? latest.place;
    if (!found.has(key)) found.set(key, resolve(key));
    // Share the lookup, never the decision. Two audiences at the same
    // place can have copied different words.
    const candidate = found.get(key) ?? restored?.get(latest);
    const match = candidate && samePassage(latest.text, candidate.text) ? candidate : null;
    const live =
      match && match.place !== latest.place
        ? { text: match.text, place: latest.place, anchor: match.place }
        : match;
    const oldSent = !!(live && confirmed && confirmed.text !== live.text);
    const needsReview = oldSent || !live || live.text !== latest.text;
    const rank = oldSent ? 0 : needsReview ? 1 : latest.sent ? 3 : 2;
    return { thread, live, oldSent, needsReview, rank };
  });
  return rows.sort((a, b) => a.rank - b.rank);
}

export type Action = {
  before: Book;
  after: Copy[];
  copy?: string;
  feedback: string;
};

// Only a new preparation can acquire a save. A retry or sent mark must
// never rewrite the evidence that went with an earlier selection.
export function newPreparation(action: Action) {
  return action.copy && action.after !== action.before.copies ? action.after.at(-1) : undefined;
}

export function withSavedPlace(action: Action, saved?: SavedPlace): Action {
  const next = newPreparation(action);
  if (!next) return action;
  if (!saved)
    return {
      ...action,
      feedback: action.feedback + " You may need to select this passage again after reopening.",
    };
  return { ...action, after: [...action.after.slice(0, -1), { ...next, saved }] };
}

export function prepareCopy(
  before: Book,
  audience: string,
  passage: Passage,
  previous?: ReturnType<typeof threads>[number],
): Action {
  if (previous?.latest.text === passage.text && previous.latest.place === passage.place) {
    return {
      before,
      after: before.copies,
      copy: passage.text,
      feedback: "Copied again for " + audience + ".",
    };
  }
  const copy = {
    ...passage,
    audience,
    prepared: new Date().toISOString(),
    original: previous?.number,
  };
  return {
    before,
    after: [...before.copies, copy],
    copy: passage.text,
    feedback: previous
      ? "Correction copied for " + audience + ". Send it yourself, then mark it here."
      : "Copied for " + audience + ". Nothing was sent.",
  };
}

export function toggleSent(before: Book, latest: Copy): Action {
  return {
    before,
    after: before.copies.map((copy) =>
      copy === latest ? { ...copy, sent: copy.sent ? undefined : new Date().toISOString() } : copy,
    ),
    feedback: latest.sent ? "Sent mark removed." : "Marked sent by you.",
  };
}

// A preparation outlives a denied clipboard or a window switch. Marking
// sent is an independent, explicit action. No automatic retry can send or
// even put an old selection back on the clipboard.
export async function commitCopy(
  action: Action,
  checked: Book,
  current: () => boolean,
  save: () => Promise<void>,
  clipboard: (text: string) => Promise<void>,
) {
  if (!current()) throw new CopyProblem("The note changed. Select the passage again.");
  if (action.before.hash !== checked.hash || action.before.path !== checked.path)
    throw new CopyProblem("The receipt changed. Review the latest copy and try again.");
  if (action.after !== action.before.copies) await save();
  if (action.copy !== undefined) {
    if (!current())
      throw new CopyProblem("The note changed. Check the receipt before copying again.");
    try {
      await clipboard(action.copy);
    } catch {
      throw new CopyProblem("Receipt saved. Clipboard unavailable. Try Copy again.");
    }
  }
  return action.feedback;
}
