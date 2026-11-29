/**
 * A message's words with the files added to it as links on its last line, separated by spaces, as the desktop's chat
 * box sends them. Links inside an open code fence would be code, so a fence the words leave open is closed first, by
 * a line one mark longer than its opener and ending in a space, at the opener's indent.
 */
export function joinComposerDraft(text: string, links: readonly string[]): string {
  if (links.length === 0) return text;
  const line = links.join(" ");
  if (text === "") return line;
  const fence = closingFence(text);
  return fence ? `${text}\n${fence}\n${line}` : `${text}\n${line}`;
}

const FENCE = /^([ \t]*)(`{3,}|~{3,})/u;

function closingFence(text: string): string | null {
  let open: { indent: string; marker: string } | null = null;
  for (const line of text.split("\n")) {
    const [, indent = "", marker] = FENCE.exec(line) ?? [];
    if (!marker) continue;
    if (open === null) open = { indent, marker };
    else if (
      marker[0] === open.marker[0] &&
      marker.length >= open.marker.length &&
      line.trim() === marker
    )
      open = null;
  }
  if (open === null) return null;
  return `${open.indent}${open.marker[0]!.repeat(open.marker.length + 1)} `;
}
