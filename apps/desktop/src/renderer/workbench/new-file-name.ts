import { FILE_KIND_RECORDS, fileKindForPath } from "@dohc/workspace-contracts/kinds";
import { nameByteLength, truncateName } from "@dohc/workspace-contracts/names";
import {
  MAX_WORKSPACE_PATH_BYTES,
  validateUserMaterializePath,
} from "@dohc/workspace-contracts/workspace-paths";

const PAGE_NAME_LIMIT = 120;
// A generated filename must fit one filesystem component, including its suffix.
const PAGE_FILENAME_BYTES = 255;

// A new page's file name comes from its title. Characters a file name cannot
// hold on Windows, macOS or Linux become spaces, runs of spaces close up, and
// leading dots (a hidden file) and trailing dots and spaces (which Windows
// drops) go. A title that still names no file this computer can write, such
// as CON, or names nothing at all, uses the fallback. Search passes an empty
// string so an invalid name never selects an unrelated Untitled.md.
export function pageFileStem(title: string, platform: string, fallback = "Untitled"): string {
  const cleaned = title
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[. ]+|[. ]+$/g, "");
  const stem = Array.from(cleaned)
    .slice(0, PAGE_NAME_LIMIT)
    .join("")
    .replace(/[. ]+$/, "");
  return stem && validateUserMaterializePath(`${stem}.md`, { platform }).ok ? stem : fallback;
}

export function fittedPageName(
  stem: string,
  platform: string,
  ending = ".md",
  available = PAGE_FILENAME_BYTES,
): string {
  const fitted = truncateName(stem, available - nameByteLength(ending)).replace(/[. ]+$/, "");
  const name = fitted + ending;
  return fitted && validateUserMaterializePath(name, { platform }).ok ? name : "";
}

// The first of "Stem.md", "Stem 2.md", "Stem 3.md"… in `folder` that no path
// in `occupied` holds. In a deep folder the stem is cut short so the path
// fits, and a cut that leaves no name this computer can write falls back to
// Untitled, cut the same way. `occupied` is lowercase, because Windows and
// macOS compare names without case.
export function nextPagePath(
  folder: string,
  stem: string,
  occupied: ReadonlySet<string>,
  platform: string,
): string {
  const prefix = folder ? `${folder}/` : "";
  const available = Math.min(
    PAGE_FILENAME_BYTES,
    MAX_WORKSPACE_PATH_BYTES - nameByteLength(prefix),
  );
  for (let index = 1; ; index += 1) {
    const ending = `${index === 1 ? "" : ` ${index}`}.md`;
    const name =
      fittedPageName(stem, platform, ending, available) ||
      fittedPageName("Untitled", platform, ending, available) ||
      "Untitled" + ending;
    const path = prefix + name;
    if (!occupied.has(path.toLowerCase())) return path;
  }
}

/** Whether a page still has the name dohc gave it, and nobody has chosen one. */
export const isUntitledPage = (path: string) =>
  /^Untitled(?: \d+)?\.md$/i.test(path.slice(path.lastIndexOf("/") + 1));

// A rename keeps the file's own extension. When the renamed file has one and
// the typed name has none, the typed name takes the file's last extension
// back: "report.csv" typed as "report" stays "report.csv", and
// "archive.tar.gz" typed as "archive" becomes "archive.gz", the same last-dot
// rule file kinds use. A typed extension is one dohc knows or the file's own,
// and it is respected exactly; any other tail is part of the name, so a page
// renamed "Release v1.2 notes" or "report.v2.final" stays a page. A dotfile
// is respected exactly, as for new files. A file without an extension
// ("LICENSE", ".env") takes the typed name exactly. A tail with whitespace is
// not an extension, so "Mr. Rogers" typed as "Fred" becomes "Fred".
export function withRenameDefault(fromPath: string, toPath: string): string {
  const extension = extensionOf(leafOf(fromPath));
  if (!extension || /\s/.test(extension)) return toPath;
  return withDefaultExtension(
    toPath,
    extension,
    (typed) =>
      typed.toLowerCase() === extension.toLowerCase() ||
      fileKindForPath(`.${typed}`) !== FILE_KIND_RECORDS.binary,
  );
}

function withDefaultExtension(
  relativePath: string,
  extension: string,
  isExtension: (typed: string) => boolean,
): string {
  // Backend validation accepts "\" as a separator too and drops empty
  // segments (workspace-core paths.ts), so a trailing separator is noise:
  // "notes/" creates the file "notes". Strip it so the default still lands,
  // and derive the leaf on either separator.
  const base = relativePath.replace(/[/\\]+$/, "");
  const leaf = leafOf(base);
  if (!leaf || leaf === "." || leaf === "..") return relativePath;
  const dot = leaf.lastIndexOf(".");
  if (dot === 0 && leaf.length > 1) return relativePath; // dotfile: .env
  const typed = extensionOf(leaf);
  if (typed && isExtension(typed)) return relativePath; // extension: a.txt
  if (dot === leaf.length - 1) return `${base}${extension}`; // trailing dot: a.
  return `${base}.${extension}`; // no extension: a
}

function leafOf(path: string): string {
  return path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
}

// The text after the leaf's last dot: "txt" for "a.txt", "gz" for
// "a.tar.gz". "a", "a." and the dotfile ".env" have none.
function extensionOf(leaf: string): string | null {
  const dot = leaf.lastIndexOf(".");
  return dot > 0 && dot < leaf.length - 1 ? leaf.slice(dot + 1) : null;
}
