import { countWords } from "@dohc/notes";

/** The line under a note: "3 words". */
export function footerText(markdown: string): string {
  return `${countWords(markdown)} words`;
}
