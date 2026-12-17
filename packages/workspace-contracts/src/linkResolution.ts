// The engine's rule for the file a link in a page names, for a host that has the workspace's file list but no engine,
// such as the phone. The engine's rule is crates/dohc-engine-runtime/src/links/resolver.rs, and both pass the cases in
// crates/dohc-engine-runtime/src/links/parity.json, so a change to one shows as a failing case in the other.

/** A `[[wikilink]]` or a Markdown `[text](href)` link. */
export type LinkKind = "wikilink" | "markdown";

/** The files of one workspace, which resolve a link in any of its pages. */
export interface LinkResolver {
  /** The listed path the link `literal` in the page at `source` opens, or null when it names no listed file. */
  resolve(source: string, literal: string, kind: LinkKind): string | null;
}

// Rust's `str::trim` trims Unicode White_Space: it includes U+0085 and leaves U+FEFF, the reverse of JavaScript's.
const SPACE = String.raw`[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]`;
const EDGE_SPACE = new RegExp(`^${SPACE}+|${SPACE}+$`, "g");
const trim = (text: string) => text.replace(EDGE_SPACE, "");
const asciiLower = (text: string) => text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

function decode(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    // A malformed escape, or one that isn't UTF-8, leaves the whole text as written.
    return raw;
  }
}

// The path part of a link: before its fragment and its query, unless it starts with `?`, and decoded. A web address,
// any other scheme, a network path, a backslash or NUL names no file.
function target(literal: string): string | null {
  let raw = trim(literal);
  const hash = raw.indexOf("#");
  if (hash !== -1) raw = raw.slice(0, hash);
  const query = raw.indexOf("?");
  if (query > 0) raw = raw.slice(0, query);
  raw = trim(raw);
  if (!raw || raw.includes("\0") || raw.includes("\\") || raw.startsWith("//")) return null;
  const colon = raw.indexOf(":");
  if (colon !== -1 && /^[A-Za-z][A-Za-z0-9+.-]*$/.test(raw.slice(0, colon))) return null;
  return decode(raw);
}

/** `a/./b/../c` as `a/c`; null when `..` leaves the workspace. */
function normalize(path: string): string | null {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.pop() === undefined) return null;
    } else parts.push(part);
  }
  return parts.join("/");
}

function withoutExtension(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? path.slice(0, path.length - name.length + dot) : path;
}

function markdownExtension(path: string): boolean {
  const trimmed = path.replace(/\/+$/, "");
  const name = trimmed.slice(trimmed.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return false;
  const extension = asciiLower(name.slice(dot + 1));
  return extension === "md" || extension === "markdown" || extension === "mdx";
}

const directoryOf = (source: string) => {
  const slash = source.lastIndexOf("/");
  return slash === -1 ? "" : source.slice(0, slash);
};

// A key two paths share names neither of them.
function unique(map: Map<string, string | null>, key: string, path: string) {
  const found = map.get(key);
  if (found === undefined) map.set(key, path);
  else if (found !== path) map.set(key, null);
}

/** The engine's link rule over `paths`, the workspace's files. */
export function linkResolver(paths: Iterable<string>): LinkResolver {
  const exact = new Set<string>();
  const folded = new Map<string, string | null>();
  const stems = new Map<string, string | null>();
  const extensionless = new Map<string, string | null>();
  for (const path of paths) {
    unique(folded, path.toLowerCase(), path);
    const bare = withoutExtension(path);
    unique(extensionless, bare.toLowerCase(), path);
    unique(stems, bare.slice(bare.lastIndexOf("/") + 1).toLowerCase(), path);
    exact.add(path);
  }

  const lookup = (candidate: string): string | null => {
    let path = normalize(candidate);
    if (!path) return null;
    if (candidate.endsWith("/")) path += "/";
    return exact.has(path) ? path : (folded.get(path.toLowerCase()) ?? null);
  };
  // The path as named, then with a Markdown extension, then any one file named so without its extension.
  const family = (candidate: string): string | null => {
    const found = lookup(candidate);
    if (found !== null) return found;
    if (!markdownExtension(candidate)) {
      for (const extension of ["md", "markdown", "mdx"]) {
        const filled = lookup(`${candidate}.${extension}`);
        if (filled !== null) return filled;
      }
    }
    return extensionless.get(candidate.toLowerCase()) ?? null;
  };
  // Relative to the page's folder, or to the workspace with a leading `/`.
  const markdown = (source: string, literal: string): string | null => {
    const named = target(literal);
    if (named === null) return null;
    const directory = directoryOf(source);
    const candidate =
      named.startsWith("/") || !directory ? named.replace(/^\/+/, "") : `${directory}/${named}`;
    let path = normalize(candidate);
    if (path === null) return null;
    if (named.endsWith("/")) path += "/";
    return family(path);
  };
  // A path from the workspace, `./` or `../` from the page's folder, or a bare name: in the page's folder, then any one
  // file of that name anywhere.
  const wikilink = (source: string, literal: string): string | null => {
    const named = target(literal);
    if (named === null) return null;
    const directory = directoryOf(source);
    const relative = directory ? `${directory}/${named}` : named;
    if (named.startsWith("/")) return family(named.replace(/^\/+/, ""));
    if (named.startsWith("./") || named.startsWith("../")) {
      let path = normalize(relative);
      if (path === null) return null;
      if (named.endsWith("/")) path += "/";
      return family(path);
    }
    if (named.includes("/")) return family(named);
    const local = normalize(relative);
    if (local === null) return null;
    const found = family(local);
    if (found !== null) return found;
    const stem = stems.get(named.toLowerCase());
    if (stem !== undefined) return stem;
    return markdownExtension(named) ? family(named) : null;
  };

  return {
    resolve: (source, literal, kind) =>
      kind === "wikilink" ? wikilink(source, literal) : markdown(source, literal),
  };
}
