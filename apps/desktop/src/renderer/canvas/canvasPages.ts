import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import type { WorkspaceFileEntry } from "../../ipc/bridgeContract";
import type { WikilinkFile } from "../editor/wikilinkPlugin";
import { wikilinkTargets } from "../editor/wikilinkTarget";
import { dirnameOf } from "../path";

// A folder in words: a canvas folder by its canvas's title, so people never
// see the hidden id. Undefined when no canvas holds it.
export function canvasFolderLabel(
  folder: string,
  canvasTitles: ReadonlyMap<string, string> | undefined,
): string | undefined {
  const slash = folder.indexOf("/");
  const first = slash < 0 ? folder : folder.slice(0, slash);
  const title = canvasTitles?.get(first);
  return title === undefined ? undefined : title + (slash < 0 ? "" : folder.slice(slash));
}

type Shared = {
  folders: readonly string[] | undefined;
  canvasTitles: ReadonlyMap<string, string> | undefined;
  link: (source: string, target: string) => string;
  notes: { file: WorkspaceFileEntry; where: string | undefined }[];
};

// Every note card on a canvas reads the same file list, so the link index and
// the note list are built once per list and shared, not once per card. Each
// card's own links are cheap and its caller memoizes them, so none are kept here.
const shared = new WeakMap<readonly WorkspaceFileEntry[], Shared>();

const sameFolders = (a: readonly string[] | undefined, b: readonly string[] | undefined) =>
  a === b ||
  (a !== undefined &&
    b !== undefined &&
    a.length === b.length &&
    a.every((folder, index) => folder === b[index]));

function sharedFor(
  files: readonly WorkspaceFileEntry[],
  folders: readonly string[] | undefined,
  canvasTitles: ReadonlyMap<string, string> | undefined,
): Shared {
  const cached = shared.get(files);
  if (cached && cached.canvasTitles === canvasTitles && sameFolders(cached.folders, folders))
    return cached;
  const next: Shared = {
    folders,
    canvasTitles,
    link: wikilinkTargets([...files.map((file) => file.path), ...(folders ?? [])]),
    notes: files
      .filter((file) => fileKindForPath(file.path).displayKind === "markdown")
      .map((file) => ({ file, where: canvasFolderLabel(dirnameOf(file.path), canvasTitles) })),
  };
  shared.set(files, next);
  return next;
}

// The notes a canvas note can link to with `[[`, each with the shortest link
// that reaches it from `source` and its canvas's name in place of its folder.
// Folders count as names a bare link could mean, so a link stays unambiguous.
export function canvasPages(
  files: readonly WorkspaceFileEntry[],
  folders: readonly string[] | undefined,
  source: string,
  canvasTitles: ReadonlyMap<string, string> | undefined,
): WikilinkFile[] {
  const { link, notes } = sharedFor(files, folders, canvasTitles);
  return notes.map(({ file, where }) => ({
    ...file,
    link: link(source, file.path),
    ...(where !== undefined ? { where } : {}),
  }));
}
