import { documentWords } from "@dohc/interface-words/documents";

export const unwrittenText = (why: unknown) =>
  why === "overtaken" ? documentWords.unwrittenOvertaken : documentWords.unwritten;
