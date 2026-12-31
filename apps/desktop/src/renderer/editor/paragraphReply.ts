import { LITERAL_PUNCTUATION } from "@dohc/ydoc-projection/literal-punctuation";
import type { EditorState } from "@tiptap/pm/state";
import { currentCollaborationExtensionsLoad } from "./collaborationExtensions";
import { paragraphProblem, REPLY_FORMAT, returnId, type Reply } from "./paragraphFile";
import { canType, editSlip, type Slip } from "./slipDraft";
import type { SlipDesk } from "./useSlipHost";

type Source = NonNullable<SlipDesk["lending"]>;

function uniqueIndex(state: EditorState, text: string) {
  let found = -1;
  state.doc.forEach((node, _, index) => {
    if (node.type.name === "paragraph" && node.textContent === text)
      found = found === -1 ? index : -2;
  });
  return found;
}

export function lendingProblem(state: EditorState, index: number) {
  const node = state.doc.child(index);
  if (
    node.type.name !== "paragraph" ||
    !canType(node) ||
    node.content.content.some((child) =>
      child.marks.some((mark) => mark.type.name !== LITERAL_PUNCTUATION),
    )
  )
    return "Choose a plain paragraph without formatting, links or pictures.";
  if (uniqueIndex(state, node.textContent) !== index)
    return "This paragraph appears more than once. Choose a unique paragraph.";
  return paragraphProblem(node.textContent);
}

// Nothing in the returned file selects a home, opens a page or supplies an
// edit. Recompute an opaque match on the already-open page. Bind to both
// the slot and the Yjs items so a move or a replacement can't retarget it.
// The changing lengths of earlier paragraphs deliberately don't participate.
export function paragraphKey(state: EditorState, source: Source, index: number) {
  const loaded = currentCollaborationExtensionsLoad();
  if (loaded.status !== "ready") return null;
  const { editor } = loaded.extensions;
  const pos = state.doc.resolve(0).posAtIndex(index);
  const node = state.doc.child(index);
  const block = editor.bodySequenceBlockAnchor(state, pos)?.item;
  const start = editor.bodySequenceAnchor(state, pos + 2, -1)?.item;
  const end = editor.bodySequenceAnchor(state, pos + node.nodeSize - 1, -1)?.item;
  if (!block || !start || !end) return null;
  return JSON.stringify([
    REPLY_FORMAT,
    source.workspaceId,
    source.versionId,
    source.objectId,
    source.path,
    index,
    [block.client, block.clock],
    [start.client, start.clock],
    [end.client, end.clock],
    node.toJSON(),
  ]);
}

export async function matchReply(state: EditorState, source: Source, draft: Slip[], data: Reply) {
  const { original, reply, id } = data;
  const index = uniqueIndex(state, original);
  if (index === -2) return { problem: "More than one paragraph matches. Nothing was replaced." };
  const mismatch = {
    problem:
      "The paragraph moved, changed or belongs to another page or version. Nothing was replaced.",
  };
  if (index < 0 || lendingProblem(state, index)) return mismatch;
  const key = paragraphKey(state, source, index);
  if (!key || (await returnId(key, id.slice(0, 32))) !== id) return mismatch;
  if (reply === original) return { problem: "The reply is the same as the original." };
  // A private rearrangement still knows the exact slip. Never search by
  // text within the draft, where a join or split can retire that identity.
  const at = draft.findIndex((slip) => slip.id === index);
  if (at < 0 || !draft[at]!.node.eq(state.doc.child(index)))
    return { problem: "That slip changed in your draft. Nothing was replaced." };
  if (
    draft.some(
      ({ node }, i) => i !== at && node.type.name === "paragraph" && node.textContent === original,
    )
  )
    return { problem: "More than one slip matches in your draft. Nothing was replaced." };
  // Use the same literal text path as typing in a slip. Never parse the
  // reply as HTML, Markdown, a path, a command or a document update.
  const replacement = editSlip(draft[at]!, reply, reply.length, draft.length)[0]!;
  return { slips: draft.toSpliced(at, 1, replacement), at, index, key };
}
