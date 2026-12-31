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

export function passageMarkdown(
  text: string,
  path: string,
  section?: { text: string; anchor: string },
) {
  // A rooted path still points to the right page if a namesake sits beside the copy.
  const name = path.slice(path.lastIndexOf("/") + 1).replace(/\.(md|markdown|mdx)$/i, "");
  const label = section ? `${name} · ${section.text}` : name;
  const file = path
    .split("/")
    .map(encodeURIComponent)
    .join("/")
    .replaceAll("(", "%28")
    .replaceAll(")", "%29");
  const href = "/" + file + (section ? "#" + section.anchor : "");
  return `${paperText(text)}\n\nFrom [${paperText(label.replace(/\s+/g, " "))}](${href})\n`;
}
