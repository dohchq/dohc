// Test-only builders for real ProseMirror documents. Editor test suites
// build actual `Node` trees through the projection's dohc schema (the one the
// live editor mirrors and the Y.Doc conversions use), so position math,
// traversal order, and code-mark/code-block exclusions run against the real
// document model instead of duck-typed fakes.
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { getDohcProseMirrorSchema, markdownToYDoc } from "@dohc/ydoc-projection";
import { createBodyReader } from "@dohc/ydoc-projection/body-sequence-reading";
import {
  BODY_CONTAINERS_FIELD,
  BODY_SEQUENCE_FIELD,
} from "@dohc/ydoc-projection/body-sequence-yjs";

export const schema = getDohcProseMirrorSchema();

/** The document a live note's editor shows for `markdown`: the note dohc makes from it, read
 *  back from its sequence. */
export function noteEditorDoc(markdown: string): ProseMirrorNode {
  const note = markdownToYDoc(markdown);
  try {
    return createBodyReader(
      schema,
      note.getText(BODY_SEQUENCE_FIELD),
      note.getMap(BODY_CONTAINERS_FIELD),
    ).reading().doc;
  } finally {
    note.destroy();
  }
}

/** A `doc` node. Content is validated against the schema. */
export function doc(...blocks: ProseMirrorNode[]): ProseMirrorNode {
  return schema.node("doc", null, blocks);
}

/** A paragraph. Strings become plain text nodes. */
export function paragraph(...inline: Array<string | ProseMirrorNode>): ProseMirrorNode {
  return schema.node(
    "paragraph",
    null,
    inline.map((part) => (typeof part === "string" ? schema.text(part) : part)),
  );
}

export function codeBlock(content: string, language = ""): ProseMirrorNode {
  return schema.node("codeBlock", { language }, content ? [schema.text(content)] : []);
}

export function heading(level: number, content = ""): ProseMirrorNode {
  return schema.node("heading", { level }, content ? [schema.text(content)] : []);
}

export function hardBreak(): ProseMirrorNode {
  return schema.node("hardBreak");
}
