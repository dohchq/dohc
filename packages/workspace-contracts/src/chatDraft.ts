import { scanChatLinks } from "./chatMentions";

export type ComposerFile = { path: string; text: string } | { reference: string; text: string };

export interface ComposerDraft {
  text: string;
  files: readonly ComposerFile[];
}

export function splitComposerDraft(value: string): ComposerDraft {
  if (!value.includes("@[")) return { text: value, files: [] };
  const start = value.lastIndexOf("\n") + 1;
  const line = value.slice(start);
  const { files, works } = scanChatLinks(line);
  const links = [...files, ...works].sort((a, b) => a.start - b.start);
  const whole =
    links.length > 0 &&
    files.every((file) => file.headingAnchor === undefined) &&
    links.map((link) => link.text).join(" ") === line;
  if (!whole) return { text: value, files: [] };
  const words = value.slice(0, Math.max(0, start - 1));
  const cut = words.lastIndexOf("\n");
  const before = words.slice(0, Math.max(0, cut));
  const closed = cut >= 0 && words.slice(cut + 1) === closingFence(before);
  return {
    text: closed ? before : words,
    files: links.map((link) =>
      "path" in link
        ? { path: link.path, text: link.text }
        : { reference: link.reference, text: link.text },
    ),
  };
}

export function joinComposerDraft(text: string, files: readonly { text: string }[]): string {
  if (files.length === 0) return text;
  const line = files.map((file) => file.text).join(" ");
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
