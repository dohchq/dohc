import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import type { WorkspaceFile } from "../server/workspaceReads";

/** Where a link tapped in a page goes. Anything else, such as `javascript:` or a file the workspace doesn't have, goes nowhere. */
export type ResolvedPageLink =
  | { readonly kind: "heading"; readonly heading: string }
  | { readonly kind: "external"; readonly url: string }
  | { readonly kind: "mailto"; readonly url: string }
  | { readonly kind: "page"; readonly path: string; readonly heading?: string }
  | { readonly kind: "sketch"; readonly path: string }
  | { readonly kind: "file"; readonly path: string };

const decoded = (text: string): string => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

function visiblePath(candidate: string, files: readonly WorkspaceFile[]): string | null {
  if (files.some((file) => file.path === candidate)) return candidate;
  const folded = candidate.toLowerCase();
  let match: string | null = null;
  for (const { path } of files) {
    if (path.toLowerCase() !== folded) continue;
    if (match !== null && match !== path) return null;
    match = path;
  }
  return match;
}

/**
 * A link's `href` from the page at `currentPath`: a heading on this page, a web or mail link, or a file `files` lists,
 * relative to the page's folder or, with a leading `/`, to the workspace. A member who joined the workspace sees a
 * sketch as a file.
 */
export function resolvePageLink(
  rawHref: string,
  currentPath: string,
  files: readonly WorkspaceFile[] | null,
  joined: boolean,
): ResolvedPageLink | null {
  const href = rawHref.trim();
  if (!href || /\p{Cc}/u.test(href)) return null;
  if (href.startsWith("#")) {
    const heading = decoded(href.slice(1)).trim();
    return heading ? { kind: "heading", heading } : null;
  }
  if (href.startsWith("//")) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) {
    if (/^https?:\/\/[^/?#\s]/i.test(href))
      return {
        kind: "external",
        url: href.replace(/^https?:/i, (scheme) => scheme.toLowerCase()),
      };
    if (/^mailto:\S/i.test(href)) return { kind: "mailto", url: href };
    return null;
  }
  const hash = href.indexOf("#");
  const heading = hash === -1 ? "" : decoded(href.slice(hash + 1)).trim();
  const target = decoded((hash === -1 ? href : href.slice(0, hash)).replace(/\?.*/s, ""));
  const name = target.slice(target.lastIndexOf("/") + 1);
  // A folder, or no path at all, is no file.
  if (!name || name === "." || name === "..") return null;
  const parts = target.startsWith("/") ? [] : currentPath.split("/").slice(0, -1);
  for (const part of target.split("/")) {
    if (part === "..") {
      if (parts.pop() === undefined) return null;
    } else if (part && part !== ".") parts.push(part);
  }
  const path = parts.join("/");
  if (!files) return null;
  let matched = visiblePath(path, files);
  if (!matched && !/^.+\.(md|markdown|mdx)$/i.test(name)) {
    matched = visiblePath(`${path}.md`, files) ?? visiblePath(`${path}.markdown`, files);
  }
  if (!matched) return null;
  const kind = fileKindForPath(matched).displayKind;
  if (kind === "markdown") return { kind: "page", path: matched, ...(heading ? { heading } : {}) };
  if (kind === "drawing" && !joined) return { kind: "sketch", path: matched };
  return { kind: "file", path: matched };
}
