// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import { EditorState } from "@tiptap/pm/state";
import { StarterKit } from "@tiptap/starter-kit";
import { doc, hardBreak, paragraph, schema } from "./testDocs";
import {
  buildReplaceAllTransaction,
  CLOSED_FIND_REPLACE_STATE,
  computeMatches,
  findReplaceExtension,
  findReplaceKey,
  findReplaceReducer,
  type FindReplaceAction,
} from "./findReplace";

// Real ProseMirror documents built through the shared dohc schema
// (testDocs.ts). A single paragraph's text starts at pos 1, matching the
// hand-computed positions below.

describe("computeMatches", () => {
  it("does not merge across a block boundary or a non-text gap", () => {
    // "end" at 1..4 in the first paragraph (nodeSize 5); "start" resumes at
    // 6 in the second — not contiguous.
    const d = doc(paragraph("end"), paragraph("start"));
    expect(computeMatches(d, "endstart", false)).toEqual([]);
    expect(computeMatches(d, "end", false)).toEqual([{ from: 1, to: 4 }]);
    expect(computeMatches(d, "start", false)).toEqual([{ from: 6, to: 11 }]);

    const withBreak = doc(paragraph("end", hardBreak(), "start"));
    expect(computeMatches(withBreak, "endstart", false)).toEqual([]);
  });
});

describe("findReplaceReducer", () => {
  const catDoc = doc(paragraph("the cat sat on the mat"));

  it("sync advances forward when the active match disappears (e.g. after Replace)", () => {
    const opened = findReplaceReducer(
      CLOSED_FIND_REPLACE_STATE,
      { type: "open", replace: false, query: "at" },
      catDoc,
    );
    const onSecond = findReplaceReducer(opened, { type: "next" }, catDoc);
    expect(onSecond.activeIndex).toBe(1);

    const editedDoc = doc(paragraph("the cat ran on the mat"));
    const synced = findReplaceReducer(onSecond, { type: "sync" }, editedDoc);
    expect(synced.matches).toHaveLength(2);
    expect(synced.activeIndex).toBe(1);
    expect(synced.matches[synced.activeIndex]?.from).toBe(21);
  });
});

describe("buildReplaceActiveTransaction / buildReplaceAllTransaction", () => {
  function stateFor(text: string): EditorState {
    return EditorState.create({ schema, doc: doc(paragraph(text)) });
  }

  it("replace-all replaces every match and reports the count", () => {
    const text = "the cat sat on the mat";
    const state = stateFor(text);
    const matches = computeMatches(state.doc, "the", true);
    expect(matches).toHaveLength(2);

    const { tr, count } = buildReplaceAllTransaction(state, { matches, replacement: "a" });
    expect(count).toBe(2);
    const next = state.apply(tr);
    expect(next.doc.textContent).toBe("a cat sat on a mat");
  });
});

describe("find highlights", () => {
  let editor: Editor;
  afterEach(() => editor.destroy());

  function dispatch(action: FindReplaceAction) {
    editor.view.dispatch(editor.state.tr.setMeta(findReplaceKey, action));
  }

  function open() {
    editor = new Editor({
      extensions: [StarterKit, findReplaceExtension],
      content: "<p>the cat</p><p>the mat</p><p>the hat</p>",
    });
    dispatch({ type: "open", replace: true, query: "the" });
  }

  function highlights() {
    const plugin = findReplaceKey.get(editor.state)!;
    return plugin.props.decorations?.call(plugin, editor.state);
  }

  function checkMatches() {
    const { view } = editor;
    const find = findReplaceKey.getState(editor.state)!;
    const shown = [...view.dom.querySelectorAll(".dohc-find-match")].map((el) => {
      const from = view.posAtDOM(el, 0);
      return {
        from,
        to: from + el.textContent!.length,
        active: el.classList.contains("dohc-find-match--active"),
      };
    });
    expect(shown).toEqual(find.matches.map((m, i) => ({ ...m, active: i === find.activeIndex })));
  }

  it("reuses unchanged highlights when moving the cursor, changing replacement text, or stepping through matches", () => {
    open();
    const before = highlights()!;
    editor.commands.setTextSelection(6);
    expect(highlights()).toBe(before);
    dispatch({ type: "setReplacement", replacement: "a" });
    expect(highlights()).toBe(before);

    const last = editor.state.doc.lastChild!;
    const offset = editor.state.doc.content.size - last.nodeSize;
    dispatch({ type: "next" });
    expect(highlights()!.forChild(offset, last)).toBe(before.forChild(offset, last));
    checkMatches();
    for (const type of ["next", "next", "prev"] as const) {
      dispatch({ type });
      checkMatches();
    }
  });

  it("refreshes highlights on edits and undo and clears them on close", () => {
    open();
    dispatch({ type: "next" });
    editor.commands.insertContentAt(1, "the ");
    checkMatches();
    editor.commands.undo();
    checkMatches();
    editor.view.dispatch(editor.state.tr.insertText("other ", 10).setMeta("addToHistory", false));
    checkMatches();
    dispatch({ type: "prev" });
    checkMatches();
    dispatch({ type: "close" });
    expect(highlights()).toBeUndefined();
    expect(editor.view.dom.querySelector(".dohc-find-match")).toBeNull();
  });
});
