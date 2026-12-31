import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
import { dirnameOf } from "../path";

// One lookup per ancestor, without scanning every folder for every path.
export function insideFolders(folders: ReadonlySet<string> | undefined, path: string): boolean {
  if (!folders?.size) return false;
  for (let end = path.length; end > 0; end = path.lastIndexOf("/", end - 1))
    if (folders.has(end === path.length ? path : path.slice(0, end))) return true;
  return false;
}

// Keep headings short until two originals would be indistinguishable.
export function fileDetails(paths: Iterable<string>, titles?: ReadonlyMap<string, string>) {
  const details = new Map<string, string>();
  const groups = Map.groupBy(new Set(paths), fileDisplayName);
  for (const files of groups.values()) {
    if (files.length < 2) continue;
    const byFolder = Map.groupBy(files, (path) => {
      const folder = dirnameOf(path);
      return titles?.get(folder) ?? (folder || "Home");
    });
    for (const [folder, matches] of byFolder)
      for (const path of matches) details.set(path, matches.length === 1 ? folder : path);
  }
  return details;
}
