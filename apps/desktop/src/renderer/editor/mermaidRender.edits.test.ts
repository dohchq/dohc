import { describe, expect, it } from "vitest";
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState, TextSelection, type Plugin } from "@tiptap/pm/state";
import { type DecorationSet } from "@tiptap/pm/view";
import { makeMermaidPreviewPlugin } from "./mermaidRender";
import { codeBlock, doc, paragraph, randomEdit, seededRandom } from "./testDocs";

const render = async () => ({ svg: "" });

// Each decoration's range and class; a preview's key holds its fence id, which
// depends on history, so only its position is compared.
function shown(state: EditorState, plugin: Plugin) {
  const { set } = plugin.getState(state) as { set: DecorationSet };
  return set
    .find()
    .map(({ from, to, spec }) => ({ from, to, preview: typeof spec.key === "string" }))
    .sort((a, b) => a.from - b.from || a.to - b.to);
}

function classes(state: EditorState, plugin: Plugin) {
  const { set } = plugin.getState(state) as { set: DecorationSet };
  // A node decoration keeps its attributes on its type.
  return set
    .find()
    .filter((decoration) => decoration.from !== decoration.to)
    .map((decoration) => ({
      from: decoration.from,
      className: (decoration as unknown as { type: { attrs: { class: string } } }).type.attrs.class,
    }))
    .sort((a, b) => a.from - b.from);
}

function expected(state: EditorState) {
  const plugin = makeMermaidPreviewPlugin(render);
  const fresh = EditorState.create({
    doc: state.doc,
    selection: state.selection,
    plugins: [plugin],
  });
  return { shown: shown(fresh, plugin), classes: classes(fresh, plugin) };
}

function randomCursor(document: PMNode, random: () => number): TextSelection {
  const positions: number[] = [];
  document.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    for (let offset = 0; offset <= node.content.size; offset += 1) positions.push(pos + 1 + offset);
    return false;
  });
  return TextSelection.create(document, positions[Math.floor(random() * positions.length)]!);
}

describe("makeMermaidPreviewPlugin — edits", () => {
  it("matches a full rebuild after every edit and cursor move", () => {
    const random = seededRandom(2260);
    const plugin = makeMermaidPreviewPlugin(render);
    let state = EditorState.create({
      doc: doc(
        paragraph("lead"),
        codeBlock("graph TD;\n  A --> B;", "mermaid"),
        paragraph("between"),
        codeBlock("const x = 1", "typescript"),
        codeBlock("graph LR;", "Mermaid"),
        paragraph("after"),
      ),
      plugins: [plugin],
    });
    for (let step = 0; step < 400; step += 1) {
      state =
        random() < 0.3
          ? state.apply(state.tr.setSelection(randomCursor(state.doc, random)))
          : state.apply(randomEdit(state, random, ["a", " ", "\n", "-->"]));
      const { shown: wanted, classes: wantedClasses } = expected(state);
      expect(shown(state, plugin), `step ${step}`).toEqual(wanted);
      expect(classes(state, plugin), `step ${step}`).toEqual(wantedClasses);
    }
  });

  it("keeps a diagram's id through one edit on both sides of it, and through a remote update", () => {
    const plugin = makeMermaidPreviewPlugin(render);
    let state = EditorState.create({
      doc: doc(paragraph("lead"), codeBlock("graph TD;", "mermaid"), paragraph("after")),
      plugins: [plugin],
    });
    const ids = () =>
      (plugin.getState(state) as { entries: readonly { id: string }[] }).entries.map(
        ({ id }) => id,
      );
    const before = ids();

    const tr = state.tr.insertText("x", 1);
    state = state.apply(tr.insertText("y", tr.doc.content.size - 1));
    expect(ids()).toEqual(before);

    const remote = doc(
      paragraph("lead, edited"),
      codeBlock("graph TD;", "mermaid"),
      paragraph("after, edited"),
    );
    state = state.apply(state.tr.replaceWith(0, state.doc.content.size, remote.content));
    expect(ids()).toEqual(before);
    expect(shown(state, plugin)).toEqual(expected(state).shown);
  });

  it("gives no diagram another diagram's id when one edit deletes a diagram and adds one", () => {
    const plugin = makeMermaidPreviewPlugin(render);
    const a = codeBlock("graph A;", "mermaid");
    const b = codeBlock("graph B;", "mermaid");
    const c = codeBlock("graph C;", "mermaid");
    const start = EditorState.create({
      doc: doc(paragraph("lead"), a, b, paragraph("after")),
      plugins: [plugin],
    });
    const ids = (state: EditorState) =>
      (plugin.getState(state) as { entries: readonly { id: string }[] }).entries.map(
        ({ id }) => id,
      );
    const [idA, idB] = ids(start);
    const posA = paragraph("lead").nodeSize;
    const posB = posA + a.nodeSize;

    let tr = start.tr.insert(posB + b.nodeSize, c);
    tr = tr.delete(posA, posA + a.nodeSize);
    let state = start.apply(tr.insertText("x", 1));
    expect(ids(state)[0]).toBe(idB);
    expect([idA, idB]).not.toContain(ids(state)[1]);

    const remote = doc(paragraph("lead, edited"), b, c, paragraph("after, edited"));
    state = start.apply(start.tr.replaceWith(0, start.doc.content.size, remote.content));
    expect(ids(state)[0]).toBe(idB);
    expect([idA, idB]).not.toContain(ids(state)[1]);
  });
});
