import { noteTitle } from "./title";

export interface Note {
  title: string;
  tags: string[];
  body: string;
}

/** Reads a Markdown note. Tags are `#word` marks in the text, in the order they first appear. */
export function parseNote(markdown: string): Note {
  const tags = [...markdown.matchAll(/(?:^|\s)#([a-z][\w-]*)/gi)].map((match) => match[1]!);
  return { title: noteTitle(markdown), tags: [...new Set(tags)], body: markdown.trim() };
}
