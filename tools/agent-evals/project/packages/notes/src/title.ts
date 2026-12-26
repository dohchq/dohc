const MAX_TITLE = 60;

/** The first heading or first non-empty line of a note, on one line. */
export function noteTitle(markdown: string): string {
  const line = markdown.split("\n").find((candidate) => candidate.trim() !== "");
  if (!line) return "Untitled";
  const text = line.replace(/^#+\s*/, "").trim();
  return text.length > MAX_TITLE ? `${text.slice(0, MAX_TITLE - 1)}…` : text;
}
