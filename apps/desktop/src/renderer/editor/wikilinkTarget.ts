import { dirnameOf } from "../path";
import type { WikilinkFile } from "./wikilinkPlugin";

/** The files a link can reach, before they are read. No link is broken yet. */
export const UNREAD_WIKILINK_FILES: ReadonlyArray<WikilinkFile> = [];

const MARKDOWN = ["md", "markdown", "mdx"];

function withoutExtension(path: string): string {
  const slash = path.lastIndexOf("/");
  const dot = path.lastIndexOf(".");
  return dot > slash + 1 ? path.slice(0, dot) : path;
}

// Returns what to write between `[[` and `]]` in `source` to link `target`:
// the bare name when the engine resolves it to `target`, otherwise the path.
// Mirrors how the engine resolves a wikilink without a slash
// (crates/dohc-engine-runtime/src/links/resolver.rs): first beside the source,
// then by a name no other file in the home shares. `paths` lists every path in
// the home, since a PDF or folder with the same name makes the bare name
// ambiguous. Both spellings drop `.md`, as the picker always has.
export function wikilinkTargets(
  paths: Iterable<string>,
): (source: string, target: string) => string {
  const exact = new Set<string>();
  // A key two paths share resolves to neither (null).
  const folded = new Map<string, string | null>();
  const extensionless = new Map<string, string | null>();
  const stems = new Map<string, string | null>();
  const unique = (map: Map<string, string | null>, key: string, path: string) =>
    map.set(key, map.has(key) && map.get(key) !== path ? null : path);
  for (const path of paths) {
    exact.add(path);
    unique(folded, path.toLowerCase(), path);
    const bare = withoutExtension(path);
    unique(extensionless, bare.toLowerCase(), path);
    unique(stems, bare.slice(bare.lastIndexOf("/") + 1).toLowerCase(), path);
  }
  const lookup = (candidate: string) =>
    exact.has(candidate) ? candidate : (folded.get(candidate.toLowerCase()) ?? null);

  function resolveBare(directory: string, name: string): string | null {
    const relative = directory ? `${directory}/${name}` : name;
    const dot = name.lastIndexOf(".");
    const markdown = dot > 0 && MARKDOWN.includes(name.slice(dot + 1).toLowerCase());
    let beside = lookup(relative);
    if (beside === null && !markdown)
      for (const ext of MARKDOWN) beside ??= lookup(`${relative}.${ext}`);
    beside ??= extensionless.get(relative.toLowerCase()) ?? null;
    if (beside !== null) return beside;
    const stem = stems.get(name.toLowerCase());
    if (stem !== undefined) return stem;
    return markdown ? (lookup(name) ?? extensionless.get(name.toLowerCase()) ?? null) : null;
  }

  return (source, target) => {
    const path = target.replace(/\.md$/i, "");
    // A leading slash reads from the top of the home, so a note there isn't
    // taken for one beside the source with the same name.
    const full = path.includes("/") ? path : `/${path}`;
    const name = path.slice(path.lastIndexOf("/") + 1);
    // Characters the engine reads as a fragment, query, alias, escape or
    // percent-encoding keep the full path, as before. So do a name the
    // engine would read as a link scheme ("Re: Packing"), one it would trim,
    // and one the editor would read as an embed ("!Packing").
    if (
      !name ||
      /^[.!]/.test(name) ||
      /[#?%|[\]\\]/.test(name) ||
      /^[a-z][a-z0-9+.-]*:/i.test(name) ||
      name !== name.trim()
    )
      return full;
    return resolveBare(dirnameOf(source), name) === target ? name : full;
  };
}
