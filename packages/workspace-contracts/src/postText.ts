// The engine's chat_thread_display_title (chats.rs): an untitled post's title
// is its first line with whitespace runs collapsed, and a line over 80
// characters becomes its first 79, trimmed, plus "…", less a work link the
// cut would split. Characters are Unicode scalar values, and whitespace is
// Rust's char::is_whitespace.
const DERIVED_TITLE_MAX_CHARS = 80;
const WORK_LINK = /@\[work:[A-Za-z0-9_-]{43}\]/gu;
const RUST_WHITESPACE =
  /[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/u;

function derivedTitle(firstLine: string): string {
  const line = firstLine.split(RUST_WHITESPACE).filter(Boolean).join(" ");
  const chars = [...line];
  if (chars.length <= DERIVED_TITLE_MAX_CHARS) return line;
  let cut = chars.slice(0, DERIVED_TITLE_MAX_CHARS - 1).join("").length;
  for (const link of line.matchAll(WORK_LINK)) {
    if (link.index >= cut) break;
    if (cut < link.index + link[0].length) cut = link.index;
  }
  // The collapsed line's only whitespace is single spaces.
  return `${line.slice(0, cut).replace(/ $/, "")}…`;
}

// Whether a post's title is the one the engine derives from its first line,
// so it repeats the text. An explicit title that ends in "…" is still a
// title; only one identical to the derived title repeats the text.
export function titleRepeatsFirstLine(title: string, firstLine: string): boolean {
  const derived = derivedTitle(firstLine);
  return derived !== "" && title === derived;
}

// The card shows a post's words once: a derived title gives way to the whole
// first line it came from, and the text continues after that line.
export function postText(title: string, body: string): { heading: string; excerpt: string } {
  const newline = body.indexOf("\n");
  const firstLine = (newline === -1 ? body : body.slice(0, newline)).trim();
  if (!titleRepeatsFirstLine(title, firstLine)) return { heading: title, excerpt: body };
  return { heading: firstLine, excerpt: newline === -1 ? "" : body.slice(newline + 1).trim() };
}
