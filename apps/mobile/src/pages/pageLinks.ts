import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import {
  linkResolver,
  type LinkKind,
  type LinkResolver,
} from "@dohc/workspace-contracts/link-resolution";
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

// One index per file list, which each tap and image of a page reuses until the list is read again.
const resolvers = new WeakMap<readonly WorkspaceFile[], LinkResolver>();
function resolverFor(files: readonly WorkspaceFile[]): LinkResolver {
  let resolver = resolvers.get(files);
  if (!resolver) {
    resolver = linkResolver(files.map((file) => file.path));
    resolvers.set(files, resolver);
  }
  return resolver;
}

/**
 * A link's `href` from the page at `currentPath`, or a `[[wikilink]]`'s target: a heading on this page, a web or mail
 * link, or a file `files` lists, found by the engine's rule for its `kind` (`linkResolver`). A member who joined the
 * workspace sees a sketch as a file.
 */
export function resolvePageLink(
  rawHref: string,
  currentPath: string,
  files: readonly WorkspaceFile[] | null,
  joined: boolean,
  linkKind: LinkKind = "markdown",
): ResolvedPageLink | null {
  const href = rawHref.trim();
  if (!href) return null;
  if (href.startsWith("#")) {
    const heading = decoded(href.slice(1)).trim();
    return heading ? { kind: "heading", heading } : null;
  }
  if (linkKind === "markdown") {
    if (/\p{Cc}/u.test(href)) return null;
    if (/^[a-z][a-z0-9+.-]*:/i.test(href)) {
      if (/^https?:\/\/[^/?#\s]/i.test(href))
        return {
          kind: "external",
          url: href.replace(/^https?:/i, (scheme) => scheme.toLowerCase()),
        };
      if (/^mailto:\S/i.test(href)) return { kind: "mailto", url: href };
      return null;
    }
  }
  if (!files) return null;
  // As written: the rule trims as the engine does.
  const matched = resolverFor(files).resolve(currentPath, rawHref, linkKind);
  if (!matched) return null;
  const hash = href.indexOf("#");
  const heading = hash === -1 ? "" : decoded(href.slice(hash + 1)).trim();
  const kind = fileKindForPath(matched).displayKind;
  if (kind === "markdown") return { kind: "page", path: matched, ...(heading ? { heading } : {}) };
  if (kind === "drawing" && !joined) return { kind: "sketch", path: matched };
  return { kind: "file", path: matched };
}
