import {
  extractChatFileReferenceTokens,
  type ChatFileReferenceToken,
} from "@dohc/workspace-contracts/chat-mentions";

export interface ComposerDraft {
  // The words, which the text box shows.
  text: string;
  // Files added to the message, which the box shows as previews.
  files: readonly ChatFileReferenceToken[];
}

// A draft keeps the files added to it (pasted, dropped, or picked with Add
// files) as links on its last line, so the draft stays one string and sends as
// it always has. The box shows that line as previews and the rest as text.
export function splitComposerDraft(value: string): ComposerDraft {
  if (!value.includes("@[")) return { text: value, files: [] };
  const tokens = extractChatFileReferenceTokens(value);
  let start = value.length;
  let first = tokens.length;
  for (let index = tokens.length - 1; index >= 0; index--) {
    const token = tokens[index]!;
    if (token.headingAnchor !== undefined) break;
    if (value.slice(token.end, start) !== (start === value.length ? "" : " ")) break;
    start = token.start;
    first = index;
  }
  // The line must be its own: at the start of the draft or after a line break.
  if (first === tokens.length || (start > 0 && value[start - 1] !== "\n")) {
    return { text: value, files: [] };
  }
  return { text: value.slice(0, Math.max(0, start - 1)), files: tokens.slice(first) };
}

export function joinComposerDraft(text: string, files: readonly { text: string }[]): string {
  if (files.length === 0) return text;
  const line = files.map((file) => file.text).join(" ");
  return text === "" ? line : `${text}\n${line}`;
}
