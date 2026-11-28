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
  return {
    text: value.slice(0, Math.max(0, start - 1)),
    files: files.map((file) => ({ path: file.path, text: file.text })),
  };
}

export function joinComposerDraft(text: string, files: readonly { text: string }[]): string {
  if (files.length === 0) return text;
  const line = files.map((file) => file.text).join(" ");
  return text === "" ? line : `${text}\n${line}`;
}
