import { FILE_KIND_RECORDS, fileKindForPath } from "@dohc/workspace-contracts/kinds";
import { validateUserMaterializePath } from "@dohc/workspace-contracts/workspace-paths";
import { bridge } from "../bridge";
import { collectionWritesPaused } from "../collections/recordFieldWrites";

const PAGE_NAME_LIMIT = 120;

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

// The paths directly in `folder` ("" is the home's top level) now, to choose a
// free name: the home's listing can miss a file another program just added.
// When they can't be read, creating refuses each taken name instead. Callers
// hold the version with holdUnsentWrite. A change already under way no longer
// waits for that, so creating asks at once.
export async function pathsInFolder(workspaceId: string, folder: string): Promise<string[]> {
  if (collectionWritesPaused(workspaceId)) return [];
  try {
    const listed = await bridge().listWorkspaceFiles({ workspaceId, folderPath: folder || "." });
    return [...listed.files.map((file) => file.path), ...(listed.folders ?? [])];
  } catch {
    return [];
  }
}

// The engine takes paths of up to 1,024 bytes.
const PATH_BYTE_LIMIT = 1_024;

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
  for (let index = 1; ; index += 1) {
    const ending = `${index === 1 ? "" : ` ${index}`}.md`;
    const bytes = PATH_BYTE_LIMIT - byteLength(prefix + ending);
    const name = [stem, "Untitled"]
      .map((candidate) => fittedStem(candidate, bytes))
      .find(
        (candidate) =>
          candidate !== "" && validateUserMaterializePath(`${candidate}${ending}`, { platform }).ok,
      );
    const path = `${prefix}${name ?? "Untitled"}${ending}`;
    if (!occupied.has(path.toLowerCase())) return path;
  }
}

function fittedStem(stem: string, bytes: number): string {
  const characters = Array.from(stem);
  while (characters.length > 0 && byteLength(characters.join("")) > bytes) characters.pop();
  return characters.join("").replace(/[. ]+$/, "");
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

// New files are markdown by default: a typed name whose leaf has no
// extension gets ".md" appended. An explicit extension ("notes.txt") is
// respected exactly, dotfiles (".env") stay literal — a leading dot is not
// an extension — and a trailing dot reads as "extension not typed yet", so
// "notes." becomes "notes.md". A tail with a space or no letter is part of
// the name, so "Release v1.2 notes" and "Meeting 3.5" become pages.
export function withMarkdownDefault(relativePath: string): string {
  return withDefaultExtension(relativePath, "md", (typed) => /^[^\s]*\p{L}[^\s]*$/u.test(typed));
}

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
