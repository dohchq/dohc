import { PHONE_READS } from "@dohc/workspace-contracts/phone-reads";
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
