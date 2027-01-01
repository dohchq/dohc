import { formatChatWorkReferenceToken } from "@dohc/workspace-contracts/chat-mentions";
import { fileDisplayName, fileKindForPath } from "@dohc/workspace-contracts/kinds";
import { listDefaults } from "../collections/datasetDefinitionFromDrafts";
import { CSV_IMPORT_MAX_ROWS } from "../datasetCsv";
import { maxTakeParseLength } from "./canvasTakeLinks";
import { readTakeNotes } from "./canvasTakeNotes";
import { checklistItems } from "./nextNote";
import type { PlacedFile } from "./storyFiles";
import type { CanvasContext } from "./types";
import { verifyCanvasFiles } from "./verifyCanvasFiles";

export const statuses = listDefaults.board.options.split(", ");
export function isNote(file: PlacedFile) {
  return fileKindForPath(file.source.path).displayKind === "markdown";
}

export interface BoardItem {
  file: PlacedFile;
  key: string;
  title: string;
  column: number;
}

// A vertical strip of empty paper separates two piles. Never split overlapping
// files, or guess a workflow from a tidy grid. Using the layout is opt-in.
export function fileColumns(files: readonly PlacedFile[]) {
  const groups: PlacedFile[][] = [];
  let right = -Infinity;
  for (const file of [...files].sort((a, b) => a.bounds.x - b.bounds.x)) {
    const { x, width } = file.bounds;
    if (x > right) groups.push([]);
    groups.at(-1)!.push(file);
    right = Math.max(right, x + width);
  }
  return groups.map((group) => group.sort((a, b) => a.bounds.y - b.bounds.y));
}

export function fileItems(groups: readonly (readonly PlacedFile[])[]): BoardItem[] {
  return groups.flatMap((group, column) =>
    group.map((file) => ({
      file,
      key: file.id,
      column,
      title: fileDisplayName(file.source.path),
    })),
  );
}

// Read only on request. A file without checkboxes still has a place on the board.
export async function checklistCards(
  ctx: CanvasContext,
  files: readonly PlacedFile[],
  signal: AbortSignal,
) {
  await verifyCanvasFiles(ctx, files, signal, "board");
  const items: BoardItem[] = [];
  for (const file of files) {
    signal.throwIfAborted();
    if (isNote(file)) {
      const { snapshots, direct } = await readTakeNotes(ctx, [file], signal);
      signal.throwIfAborted();
      if (!direct) throw Error("Open this note on a private local canvas in Main.");
      const { text, label } = snapshots[0]!;
      if (text.length > maxTakeParseLength)
        throw Error(
          `“${label}” has ${text.length.toLocaleString()} UTF-16 units. Checklist preview reads up to ${maxTakeParseLength.toLocaleString()}. Uncheck it under Files or make one card per file.`,
        );
      const tasks = checklistItems(text);
      if (tasks.length) {
        // Re-reading a preview creates new objects. Keep each choice, even
        // when two tasks have the same words or a different task moved.
        const counts = new Map<string, number>();
        for (const task of tasks) {
          const index = counts.get(task.title) ?? 0;
          counts.set(task.title, index + 1);
          items.push({
            file,
            key: JSON.stringify([file.id, task.title, index]),
            title: task.title,
            column: task.done ? statuses.length - 1 : 0,
          });
        }
        continue;
      }
    }
    items.push({ file, key: file.id, title: fileDisplayName(file.source.path), column: 0 });
  }
  return items;
}

export function boardRows(items: readonly BoardItem[], names: readonly string[]) {
  return items.map(({ file, title, column }) => [
    title,
    names[column]!,
    formatChatWorkReferenceToken(file.reference),
  ]);
}

export function boardProblem(rows: number, names: readonly string[]) {
  if (names.length > 100)
    return `These files span ${names.length} columns. Choose files in up to 100 columns.`;
  for (const name of names) {
    const bytes = new TextEncoder().encode(name).byteLength;
    if (bytes > 200) return `This column name uses ${bytes} bytes. Use up to 200 bytes.`;
  }
  if (rows > CSV_IMPORT_MAX_ROWS)
    return `You picked ${rows.toLocaleString()} cards. Choose up to ${CSV_IMPORT_MAX_ROWS.toLocaleString()} per board.`;
  if (
    names.some((name) => !name || /[,\p{Cc}]/u.test(name)) ||
    new Set(names).size !== names.length
  )
    return "Give each column a different name without commas or control characters.";
  return null;
}
