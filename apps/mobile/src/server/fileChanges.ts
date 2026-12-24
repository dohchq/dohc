import { PHONE_READS } from "@dohc/workspace-contracts/phone-reads";
import {
  buildUnifiedDiffLines,
  computeTextDiff,
  splitDiffLines,
  type UnifiedDiffLine,
} from "@dohc/workspace-contracts/text-diff";
import type { Model } from "./api";
import { okAnswer, parse, segment } from "./api";
import { ServerError, type ServerClient } from "./client";

export type FileChangesAnswer = Extract<Model<(typeof PHONE_READS)["fileChanges"]>, { ok: true }>;
export type RecordedChange = FileChangesAnswer["changes"][number];

/** What changed in a file since a change, or why the server has nothing to say of it. */
export type FileChangesRead =
  | { readonly status: "found"; readonly answer: FileChangesAnswer }
  /** The file is gone, or hidden from the phone. */
  | { readonly status: "missing" }
  /** The server doesn't know this read, or no longer shows this workspace to the phone: both answer 404. */
  | { readonly status: "unsupported" };

export const readFileChanges = (
  client: ServerClient,
  workspaceId: string,
  objectId: string,
  since: string,
): Promise<FileChangesRead> =>
  client
    .send(
      "POST",
      `/sync/${segment(workspaceId)}/ops/fileChanges`,
      (body): FileChangesRead | null => {
        const answer = parse(PHONE_READS.fileChanges, okAnswer(body)?.result);
        if (answer === null) return null;
        return answer.ok ? { status: "found", answer } : { status: "missing" };
      },
      { objectId, since },
    )
    .catch((error: unknown) => {
      if (error instanceof ServerError && error.problem === "not-found")
        return { status: "unsupported" };
      throw error;
    });

/** Changes in a row by the same people, as one line of the list. */
export interface ChangeGroup {
  readonly by: RecordedChange["by"];
  readonly count: number;
  /** The clock of the computer that saved each, so a first can read later than a last. */
  readonly firstMs: number;
  readonly lastMs: number;
}

/** The list as it's read, newest first. */
export function groupChanges(changes: readonly RecordedChange[]): readonly ChangeGroup[] {
  const groups: ChangeGroup[] = [];
  let key = "";
  for (const { by, atMs } of changes) {
    const next = JSON.stringify(by);
    const open = groups.at(-1);
    if (open && next === key)
      groups[groups.length - 1] = { ...open, count: open.count + 1, firstMs: atMs };
    else groups.push({ by, count: 1, firstMs: atMs, lastMs: atMs });
    key = next;
  }
  return groups;
}

const LINE_CHARS = 2000;
const LEAD_CHARS = 200;
/** How many lines of a comparison are drawn. The rest are counted in a note under them. */
const MAX_LINES = 400;
/** Unchanged lines kept around the part that changed, as many as the comparison shows. */
const AROUND = 3;

/** Two versions line by line, or, when too much lies between their first and last change to match up, how many lines. */
export function compareTexts(
  before: string,
  after: string,
): { readonly lines: readonly UnifiedDiffLine[] } | { readonly tooLong: number } {
  const then = splitDiffLines(before);
  const now = splitDiffLines(after);
  const shorter = Math.min(then.length, now.length);
  let start = 0;
  while (start < shorter && then[start] === now[start]) start += 1;
  let end = 0;
  while (end < shorter - start && then[then.length - 1 - end] === now[now.length - 1 - end])
    end += 1;
  // Only the ending or nothing differs, which the comparison words itself.
  if (start + end === then.length && then.length === now.length)
    return { lines: buildUnifiedDiffLines(computeTextDiff(before, after, MAX_LINES)) };
  const part = (lines: readonly string[]) =>
    lines
      .slice(Math.max(0, start - AROUND), lines.length - Math.max(0, end - AROUND))
      .map((line) => `${line}\n`)
      .join("");
  const diff = computeTextDiff(part(then), part(now), MAX_LINES);
  // With nothing on one side, the other is one insertion or deletion, exact however long it is.
  if (diff.degraded && start + end < shorter)
    return { tooLong: Math.max(then.length - start - end, now.length - start - end) };
  return { lines: markLongLines(buildUnifiedDiffLines(diff)) };
}

/** Marks what differs in a line too long to draw whole, by character: a word in it can be longer than what's drawn. */
function markLongLines(lines: readonly UnifiedDiffLine[]): UnifiedDiffLine[] {
  const marked = [...lines];
  for (let from = 0; from < lines.length;) {
    let removed = from;
    while (lines[removed]?.kind === "removed") removed += 1;
    let added = removed;
    while (lines[added]?.kind === "added") added += 1;
    for (let i = 0; i < Math.min(removed - from, added - removed); i += 1) {
      const a = lines[from + i]!;
      const b = lines[removed + i]!;
      const shorter = Math.min(a.text.length, b.text.length);
      if (Math.max(a.text.length, b.text.length) <= LINE_CHARS) continue;
      let at = 0;
      while (at < shorter && a.text[at] === b.text[at]) at += 1;
      let end = 0;
      while (end < shorter - at && a.text.at(-1 - end) === b.text.at(-1 - end)) end += 1;
      marked[from + i] = { ...a, words: [[at, a.text.length - end]] };
      marked[removed + i] = { ...b, words: [[at, b.text.length - end]] };
    }
    from = Math.max(added, from + 1);
  }
  return marked;
}

/** A line short enough to draw, from just before its first changed word, with the marks that fall in it. */
export function clipLine(
  text: string,
  words: readonly (readonly [number, number])[] = [],
): { readonly text: string; readonly words: readonly (readonly [number, number])[] } {
  if (text.length <= LINE_CHARS) return { text, words };
  const first = words[0]?.[0] ?? 0;
  const from = first + LEAD_CHARS < LINE_CHARS ? 0 : first - LEAD_CHARS;
  const to = Math.min(text.length, from + LINE_CHARS);
  const lead = from > 0 ? "…" : "";
  const shift = lead.length - from;
  return {
    text: `${lead}${text.slice(from, to)}${to < text.length ? "…" : ""}`,
    words: words.flatMap(([start, end]) =>
      start < to && end > from
        ? [[Math.max(start, from) + shift, Math.min(end, to) + shift] as const]
        : [],
    ),
  };
}
