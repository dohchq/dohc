import { markdownToYDoc } from "@dohc/ydoc-projection";
import * as Y from "yjs";

/**
 * Frontmatter the canonical TypeScript writer keeps in shared Y types: maps
 * with a `__proto__` or `constructor` key, an exact integer beside one, and a
 * literal key spelled like the integer's marker. `exact` and `nested` hold the
 * same integer as plain Yjs Any, and `settings` and `status` are ordinary
 * values. The block is canonical, so a document keeps no text for it and every
 * surface writes it from the values.
 */
export const EDGE_FRONTMATTER = [
  "---",
  "exact: 9007199254740993",
  "hostile:",
  "  __proto__: nested-value",
  "  constructor: own",
  "literal:",
  "  - constructor: hostile-constructor",
  "  - $dohcBigInt: 9007199254740993",
  "mixed:",
  "  - constructor: hostile-constructor",
  "  - 9007199254740993",
  "nested:",
  "  exact: 9007199254740993",
  "settings:",
  "  pinned: true",
  "status: draft",
  "---",
  "",
  "",
].join("\n");

export const EDGE_MARKDOWN = `${EDGE_FRONTMATTER}Body\n`;

/** The document as a desktop receives it: the canonical TypeScript writer, then the Yjs wire. */
export function receivedYDoc(markdown: string): Y.Doc {
  const written = markdownToYDoc(markdown);
  const received = new Y.Doc();
  try {
    Y.applyUpdate(received, Y.encodeStateAsUpdate(written));
  } finally {
    written.destroy();
  }
  return received;
}
