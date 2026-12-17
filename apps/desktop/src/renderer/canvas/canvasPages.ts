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

// The notes a canvas note can link to with `[[`, each with the shortest link
// that reaches it from `source` and its canvas's name in place of its folder.
// Folders count as names a bare link could mean, so a link stays unambiguous.
export function canvasPages(
  files: readonly WorkspaceFileEntry[],
  folders: readonly string[] | undefined,
  source: string,
  canvasTitles: ReadonlyMap<string, string> | undefined,
): WikilinkFile[] {
  const link = wikilinkTargets([...files.map((file) => file.path), ...(folders ?? [])]);
  return files
    .filter((file) => fileKindForPath(file.path).displayKind === "markdown")
    .map((file) => {
      const where = canvasFolderLabel(dirnameOf(file.path), canvasTitles);
      return {
        ...file,
        link: link(source, file.path),
        ...(where !== undefined ? { where } : {}),
      };
    });
}
