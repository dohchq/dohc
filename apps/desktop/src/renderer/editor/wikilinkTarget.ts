import { linkResolver } from "@dohc/workspace-contracts/link-resolution";

// A slash at the root keeps a file there distinct from one beside the source.
// The editor and engine read delimiters before decoding the path.
function fullPath(path: string): string {
  const rooted = !path.includes("/") || /^[!\s]|^[a-z][a-z0-9+.-]*:/i.test(path);
  return (rooted ? "/" + path : path).replace(/[#?%|[\]\\]/g, encodeURIComponent);
}

// Use the shortest spelling that opens the selected file. A folder or a file
// without an extension can win even when the link includes the full path.
export function wikilinkTargets(
  paths: Iterable<string>,
): (source: string, target: string) => string {
  const resolver = linkResolver(paths);
  return (source, target) => {
    const path = target.replace(/\.md$/i, "");
    const name = path.slice(path.lastIndexOf("/") + 1);
    if (
      name &&
      name === name.trim() &&
      !/\.md$/i.test(name) &&
      !/^[.!]|[#?%|[\]\\]/.test(name) &&
      resolver.resolve(source, name, "wikilink") === target
    )
      return name;
    const full = fullPath(path);
    return resolver.resolve(source, full, "wikilink") === target ? full : fullPath(target);
  };
}
