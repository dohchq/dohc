/** Counts words the way the note footer shows them. */
export function countWords(markdown: string): number {
  return markdown.split(" ").filter(Boolean).length;
}
