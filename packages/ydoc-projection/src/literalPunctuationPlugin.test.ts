// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { AllSelection, EditorState, TextSelection, type Transaction } from "@tiptap/pm/state";
import { DOMSerializer, Fragment, Slice } from "@tiptap/pm/model";
import { EditorView } from "@tiptap/pm/view";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { getDohcProseMirrorSchema } from "./import-export.js";
import {
  clearFormatting,
  literalPunctuationPlugin,
  literalRuns,
} from "./literalPunctuationPlugin.js";

const schema = getDohcProseMirrorSchema();

function editor(...blocks: ProseMirrorNode[]) {
  let state = EditorState.create({
    doc: schema.nodes.doc!.create(null, blocks),
    plugins: [literalPunctuationPlugin()],
  });
  return {
    get state() {
      return state;
    },
    run(change: (state: EditorState) => Transaction) {
      state = state.applyTransaction(change(state)).state;
    },
  };
}

const paragraph = (text = "", marks: string[] = []) =>
  schema.nodes.paragraph!.create(
    null,
    text
      ? schema.text(
          text,
          marks.map((name) => schema.marks[name]!.create()),
        )
      : null,
  );

/** Each text with its marks, as `marks:text`. */
const shown = (doc: ProseMirrorNode) => {
  const texts: string[] = [];
  doc.descendants((node) => {
    if (node.isText)
      texts.push(`${node.marks.map((mark) => mark.type.name).join("+")}:${node.text}`);
  });
  return texts;
};

const typing = (at: number, text: string) => (state: EditorState) =>
  state.tr.setSelection(TextSelection.create(state.doc, at)).insertText(text);

describe("literal punctuation a person types", () => {
  it("marks each typed `*`, `_`, backtick, and backslash, and nothing else", () => {
    const note = editor(paragraph("Say "));
    note.run(typing(5, "2*3 a_b `c` C:\\x"));
    expect(shown(note.state.doc)).toEqual([
      ":Say 2",
      "literalPunctuation:*",
      ":3 a",
      "literalPunctuation:_",
      ":b ",
      "literalPunctuation:`",
      ":c",
      "literalPunctuation:`",
      ": C:",
      "literalPunctuation:\\",
      ":x",
    ]);
    expect(note.state.storedMarks ?? []).toEqual([]);
  });

  it("leaves punctuation the note already held, and text it did not type", () => {
    const note = editor(paragraph("a*b"));
    for (const meta of ["preventUpdate", "history$", "y-sync$"]) {
      note.run((state) => typing(4, "_")(state).setMeta(meta, true));
    }
    note.run((state) => typing(1, "*")(state).setMeta("uiEvent", "drop"));
    note.run((state) => typing(1, "*")(state).setMeta("uiEvent", "paste"));
    expect(shown(note.state.doc)).toEqual([":**a*b___"]);
  });

  it("leaves punctuation in code as it is", () => {
    const note = editor(paragraph("x"), schema.nodes.codeBlock!.create(null, schema.text("y")));
    note.run((state) => state.tr.insert(2, schema.text("*", [schema.marks.code!.create()])));
    note.run(typing(5, "_"));
    expect(shown(note.state.doc)).toEqual([":x", "code:*", ":_y"]);
  });

  it("leaves text a command moves or rebuilds as whole blocks", () => {
    const note = editor(paragraph("a_b"), paragraph("c"));
    note.run((state) =>
      state.tr.replaceWith(0, state.doc.content.size, [paragraph("c"), paragraph("a_b")]),
    );
    expect(shown(note.state.doc)).toEqual([":c", ":a_b"]);
  });

  it("marks punctuation typed over a selection across two paragraphs", () => {
    const note = editor(paragraph("ab"), paragraph("cd"));
    note.run((state) =>
      state.tr.setSelection(TextSelection.create(state.doc, 2, 6)).insertText("*"),
    );
    expect(shown(note.state.doc)).toEqual([":a", "literalPunctuation:*", ":d"]);
  });
});

describe("literal punctuation in a view", () => {
  function view(...blocks: ProseMirrorNode[]) {
    const place = document.createElement("div");
    const state = EditorState.create({
      doc: schema.nodes.doc!.create(null, blocks),
      plugins: [literalPunctuationPlugin()],
    });
    const shown = new EditorView(place, { state });
    // ProseMirror's own composing flag, which an input method sets and clears.
    const input = (shown as unknown as { input: { composing: boolean } }).input;
    return { view: shown, input };
  }

  it("marks composed punctuation once the composition ends", () => {
    const { view: note, input } = view(paragraph("a"));
    input.composing = true;
    note.dispatch(typing(2, "*")(note.state).setMeta("composition", 1));
    expect(shown(note.state.doc)).toEqual([":a*"]);
    input.composing = false;
    note.dispatch(typing(3, "_")(note.state).setMeta("composition", 1));
    expect(shown(note.state.doc)).toEqual([":a", "literalPunctuation:*_"]);
    note.destroy();
  });

  it("keeps punctuation typed as text through a copy and a rich paste", () => {
    const literal = schema.marks.literalPunctuation!.create();
    const copied = schema.nodes.paragraph!.create(null, [
      schema.text("a"),
      schema.text("*", [literal]),
      schema.text("b"),
    ]);
    const html = document.createElement("div");
    html.append(DOMSerializer.fromSchema(schema).serializeFragment(Fragment.from(copied)));
    const { view: note } = view(paragraph("x"));
    note.dispatch(note.state.tr.setSelection(TextSelection.create(note.state.doc, 2)));
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: { getData: (type: string) => (type === "text/html" ? html.innerHTML : "a*b") },
    });
    note.dom.dispatchEvent(event);
    expect(shown(note.state.doc)).toEqual([":xa", "literalPunctuation:*", ":b"]);
    note.destroy();
  });

  // A paste as ProseMirror reads it: plain when it has no HTML, or for Paste as Plain Text.
  const pasted = (note: EditorView, plain: boolean, ...lines: string[]) => {
    let slice = new Slice(Fragment.fromArray(lines.map((line) => paragraph(line))), 1, 1);
    note.someProp("transformPasted", (transform) => {
      slice = transform(slice, note, plain);
    });
    return slice;
  };

  it("marks a paste ProseMirror reads as plain text, and leaves a rich one as it came", () => {
    const { view: note } = view(paragraph("a"));
    const paste = (plain: boolean, ...lines: string[]) => {
      const slice = pasted(note, plain, ...lines);
      const end = note.state.doc.content.size - 1;
      note.dispatch(
        note.state.tr
          .setSelection(TextSelection.create(note.state.doc, end))
          .replaceSelection(slice)
          .setMeta("uiEvent", "paste"),
      );
    };
    paste(true, "*", "b_c", "d\\");
    paste(false, "*", "e_");
    expect(shown(note.state.doc)).toEqual([
      ":a",
      "literalPunctuation:*",
      ":b",
      "literalPunctuation:_",
      ":c",
      ":d",
      "literalPunctuation:\\",
      ":*",
      ":e_",
    ]);
    note.destroy();
  });

  it("marks a plain paste a table puts into its cells, which says nothing of a paste", () => {
    const { view: note } = view(paragraph("a"));
    const slice = pasted(note, true, "x_y");
    const end = note.state.doc.content.size;
    note.dispatch(note.state.tr.replaceWith(end, end, slice.content));
    expect(shown(note.state.doc)).toEqual([":a", ":x", "literalPunctuation:_", ":y"]);
    note.destroy();
  });

  it("leaves a plain paste into code as it is", () => {
    const { view: note } = view(schema.nodes.codeBlock!.create(null, schema.text("y")));
    note.dispatch(note.state.tr.setSelection(TextSelection.create(note.state.doc, 2)));
    let slice = new Slice(Fragment.from(schema.text("a*b")), 0, 0);
    note.someProp("transformPasted", (transform) => {
      slice = transform(slice, note, true);
    });
    note.dispatch(note.state.tr.replaceSelection(slice).setMeta("uiEvent", "paste"));
    expect(shown(note.state.doc)).toEqual([":ya*b"]);
    note.destroy();
  });
});

describe("clearFormatting", () => {
  it("removes formatting and keeps punctuation typed as text", () => {
    const note = editor(
      schema.nodes.paragraph!.create(null, [
        schema.text("b", [schema.marks.bold!.create()]),
        schema.text(" "),
        schema.text("*", [schema.marks.literalPunctuation!.create()]),
        schema.text("foo", [schema.marks.italic!.create()]),
        schema.text("*", [schema.marks.literalPunctuation!.create()]),
      ]),
    );
    note.run((state) => {
      const transaction = state.tr.setSelection(new AllSelection(state.doc));
      clearFormatting(transaction);
      return transaction;
    });
    expect(shown(note.state.doc)).toEqual([
      ":b ",
      "literalPunctuation:*",
      ":foo",
      "literalPunctuation:*",
    ]);
  });
});

describe("literalRuns", () => {
  it("gives each punctuation character its own run", () => {
    expect(literalRuns("a*b__c")).toEqual([
      { text: "a", literal: false },
      { text: "*", literal: true },
      { text: "b", literal: false },
      { text: "_", literal: true },
      { text: "_", literal: true },
      { text: "c", literal: false },
    ]);
    expect(literalRuns("")).toEqual([]);
  });
});
