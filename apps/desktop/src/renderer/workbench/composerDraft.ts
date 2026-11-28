import { scanChatLinks } from "@dohc/workspace-contracts/chat-mentions";

export interface ComposerFile {
  path: string;
  // The file's link as the draft holds it.
  text: string;
}

export interface ComposerDraft {
  // The words, which the text box shows.
  text: string;
  // Files added to the message, which the box shows as previews.
  files: readonly ComposerFile[];
}

// A draft keeps the files added to it (pasted, dropped, or picked with Add
// files) as links on its last line, so the draft stays one string and sends as
// it always has. The box shows that line as previews and the rest as text.
export function splitComposerDraft(value: string): ComposerDraft {
  if (!value.includes("@[")) return { text: value, files: [] };
  const start = value.lastIndexOf("\n") + 1;
  const line = value.slice(start);
  // Read on its own, so a code fence the words open does not hide the files.
  const { files, works } = scanChatLinks(line);
  const whole =
    works.length === 0 &&
    files.length > 0 &&
    files.every((file) => file.headingAnchor === undefined) &&
    files.map((file) => file.text).join(" ") === line;
  if (!whole) return { text: value, files: [] };
  const words = value.slice(0, Math.max(0, start - 1));
  // Take back the fence joinComposerDraft closed for the words.
  const cut = words.lastIndexOf("\n");
  const before = words.slice(0, Math.max(0, cut));
  const closed = cut >= 0 && words.slice(cut + 1) === closingFence(before);
  return {
    text: closed ? before : words,
    files: files.map((file) => ({ path: file.path, text: file.text })),
  };
}

export function joinComposerDraft(text: string, files: readonly { text: string }[]): string {
  if (files.length === 0) return text;
  const line = files.map((file) => file.text).join(" ");
  if (text === "") return line;
  // Links inside an open code fence are code, and the message would not link
  // the files. One mark longer than the opener and a trailing space close it,
  // and tell this close apart from one the person typed.
  const fence = closingFence(text);
  return fence ? `${text}\n${fence}\n${line}` : `${text}\n${line}`;
}

const FENCE = /^([ \t]*)(`{3,}|~{3,})/u;

// The line that closes the code fence the words leave open, or null. Fences
// open and close as codeRanges in chatMentions reads them. The close keeps the
// opener's indent, so a fence in a list closes in that list.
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
