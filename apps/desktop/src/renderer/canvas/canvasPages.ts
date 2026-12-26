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
  pages: Map<string, WeakRef<readonly WikilinkFile[]>>;
};

// Every note card on a canvas reads the same file list, so the link index is
// built once per list. Each card's pages cost a pass over every note in the
// home, so cards share them too: a link depends on its source only through the
// source's folder. The cards hold the pages, so a folder's go with its last card.
const shared = new WeakMap<readonly WorkspaceFileEntry[], Shared>();

export const sameStringList = (
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
) =>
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
  if (cached && cached.canvasTitles === canvasTitles && sameStringList(cached.folders, folders))
    return cached;
  const next: Shared = {
    folders,
    canvasTitles,
    link: wikilinkTargets([...files.map((file) => file.path), ...(folders ?? [])]),
    notes: files
      .filter((file) => fileKindForPath(file.path).displayKind === "markdown")
      .map((file) => ({ file, where: canvasFolderLabel(dirnameOf(file.path), canvasTitles) })),
    pages: new Map(),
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
): readonly WikilinkFile[] {
  const { link, notes, pages } = sharedFor(files, folders, canvasTitles);
  const folder = dirnameOf(source);
  const kept = pages.get(folder)?.deref();
  if (kept) return kept;
  const next = notes.map(({ file, where }) => ({
    ...file,
    link: link(source, file.path),
    ...(where !== undefined ? { where } : {}),
  }));
  pages.set(folder, new WeakRef(next));
  return next;
}
