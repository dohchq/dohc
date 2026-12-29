import { linkResolver } from "@dohc/workspace-contracts/link-resolution";
import { dirnameOf } from "../path";

// A slash at the root keeps a file there distinct from one beside the source.
// The editor and engine read delimiters before decoding the path.
export function fullWikilinkPath(path: string): string {
  const rooted = !path.includes("/") || /^[!\s]|^[a-z][a-z0-9+.-]*:/i.test(path);
  return (rooted ? "/" + path : path).replace(/[#?%|[\]\\]/g, encodeURIComponent);
}

// A bare name can reach a distant page only while its stem is unique.
// Keep the exact path for those picks so a later namesake can't steal the
// link or hide it from the engine when the page is renamed.
export function wikilinkTargets(
  paths: Iterable<string>,
): (source: string, target: string) => string {
  const resolver = linkResolver(paths);
  return (source, target) => {
    if (dirnameOf(source) !== dirnameOf(target)) return fullWikilinkPath(target);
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
    const full = fullWikilinkPath(path);
    return resolver.resolve(source, full, "wikilink") === target ? full : fullWikilinkPath(target);
  };
}
