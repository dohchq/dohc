// The renderer copies and shows a note's Markdown with the projection's own
// exporter, so it gives the bytes the worker's canonical fallback gives,
// line endings included.
export { yDocToArtifactMarkdown, yDocToMarkdown } from "@dohc/ydoc-projection";
import { getHTMLFromFragment } from "@tiptap/core";
import { getDohcProseMirrorSchema, parseRichdocMarkdown } from "@dohc/ydoc-projection";
import { Node as ProseMirrorNode } from "@tiptap/pm/model";

const schema = getDohcProseMirrorSchema();

// Renders BODY markdown (post-frontmatter — split a full document string
// with parseFrontmatter first) to HTML through the projection's parser and
// schema, the same ones the editor and Y.Doc conversions use, so custom nodes
// (wikilinks, callouts, highlight marks, task lists) render via their own
// renderHTML — never a generic/lossy fallback. Used by the document export
// menu (documentExport.ts). Needs a DOM (`document` global): true in the
// renderer and under vitest's jsdom environment, never in the main process.
export function markdownBodyToHtml(body: string): string {
  const node = ProseMirrorNode.fromJSON(schema, parseRichdocMarkdown(body));
  return getHTMLFromFragment(node.content, schema);
}
