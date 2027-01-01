// Show the words as written, never as links, images, lists or HTML.
export const literal = (text: string) => text.replace(/[\\`*_{}[\]()<>#+!|~&.:@$-]/g, "\\$&");

export function paperText(text: string) {
  // Protect indented lines from code blocks and keep blank lines as hard breaks.
  return literal(text.replace(/\r\n?/g, "\n"))
    .replace(/=/g, "\\=")
    .replace(/^[ \t]/gm, (first) => (first === " " ? "&#32;" : "&#9;"))
    .replace(/\n+/g, (breaks, offset, source) =>
      offset + breaks.length === source.length ? breaks : "\\\n".repeat(breaks.length),
    );
}
