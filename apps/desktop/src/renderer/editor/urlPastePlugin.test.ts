// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { Editor, Extension } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import { Slice } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import * as Y from "yjs";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import * as bodySequenceEditor from "@dohc/ydoc-projection/body-sequence-editor";
import { BodySequence } from "@dohc/ydoc-projection/body-sequence-tiptap";
import {
  BODY_CONTAINERS_FIELD,
  BODY_SEQUENCE_FIELD,
  declareBodySequence,
} from "@dohc/ydoc-projection/body-sequence-yjs";
import { bodySequencePositions } from "./collabPositions";
import {
  chooseUrlForm,
  makeUrlPasteOfferPlugin,
  urlPasteOfferKey,
  type UrlPasteOfferState,
} from "./urlPaste";

const URL_TEXT = "https://example.com/trip";
let editor: Editor | null = null;
afterEach(() => {
  editor?.destroy();
  editor = null;
  vi.unstubAllGlobals();
});

// The caret starts inside the empty second paragraph, at 9.
function setup(content = "<p>Before</p><p></p><p>After</p>", caret = 9) {
  const changes: Array<UrlPasteOfferState | null> = [];
  editor = new Editor({
    extensions: [
      StarterKit.configure({ link: { openOnClick: false, linkOnPaste: false } }),
      Extension.create({
        name: "urlOffer",
        addProseMirrorPlugins: () => [makeUrlPasteOfferPlugin((offer) => changes.push(offer))],
      }),
    ],
    content,
  });
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, caret)));
  return { editor, changes };
}

function offer(target: Editor) {
  return urlPasteOfferKey.getState(target.state) ?? null;
}

function paste(target: Editor, text = URL_TEXT) {
  const event = {
    clipboardData: { files: [], getData: (type: string) => (type === "text/plain" ? text : "") },
  } as unknown as ClipboardEvent;
  target.view.someProp("handlePaste", (handle) => handle(target.view, event, Slice.empty));
  const tr = target.state.tr.insertText(text, target.state.selection.from);
  target.view.dispatch(tr.setMeta("paste", true).setMeta("uiEvent", "paste"));
}

function linkedTexts(target: Editor): string[] {
  const texts: string[] = [];
  target.state.doc.descendants((node) => {
    if (node.isText && node.marks.some((mark) => mark.type.name === "link")) texts.push(node.text!);
  });
  return texts;
}

describe("URL paste offer", () => {
  it("makes a choice one transaction, mapped through later ones, that Undo takes back alone", () => {
    const { editor } = setup();
    paste(editor);
    const dispatch = vi.spyOn(editor.view, "dispatch");
    chooseUrlForm(editor.view, "plain");
    expect(dispatch).toHaveBeenCalledOnce();
    dispatch.mockRestore();
    expect(offer(editor)).toMatchObject({ form: "plain", chosen: true });
    expect(editor.getHTML()).toContain(`<p>${URL_TEXT}</p>`);

    // Another person's edit above the line moves the span. It is not in this
    // editor's undo history.
    editor.view.dispatch(editor.state.tr.insertText("Earlier ", 1).setMeta("addToHistory", false));
    expect(offer(editor)).toMatchObject({ from: 17, to: 17 + URL_TEXT.length, chosen: true });

    editor.chain().undo().run();
    expect(editor.getHTML()).toContain(`href="${URL_TEXT}">${URL_TEXT}</a>`);
    expect(editor.getHTML()).toContain("Earlier");
    expect(offer(editor)).toMatchObject({ form: "link" });
  });
});

// A collaborator's edits arrive through the note's sequence. The offer follows
// the pasted characters themselves, and never moves to text the person didn't paste.
describe("URL paste offer in a shared document", () => {
  const docs: Y.Doc[] = [];
  afterEach(() => {
    for (const doc of docs.splice(0)) doc.destroy();
  });

  function sequenceDoc(seed: Uint8Array): Y.Doc {
    const doc = new Y.Doc();
    declareBodySequence(doc);
    Y.applyUpdate(doc, seed);
    docs.push(doc);
    return doc;
  }

  // The caret starts on an empty line after the first, at 9.
  function setupShared(markdown: string) {
    const seed = Y.encodeStateAsUpdate(markdownToYDoc(markdown));
    const ydoc = sequenceDoc(seed);
    const peer = sequenceDoc(seed);
    const relay = (from: Y.Doc, to: Y.Doc) =>
      from.on("update", (update: Uint8Array, origin: unknown) => {
        if (origin !== "relay") Y.applyUpdate(to, update, "relay");
      });
    relay(ydoc, peer);
    relay(peer, ydoc);
    editor = new Editor({
      element: document.createElement("div"),
      extensions: [
        StarterKit.configure({
          trailingNode: false,
          undoRedo: false,
          link: { openOnClick: false, linkOnPaste: false },
        }),
        BodySequence.configure({
          sequence: ydoc.getText(BODY_SEQUENCE_FIELD),
          containers: ydoc.getMap(BODY_CONTAINERS_FIELD),
        }),
        Extension.create({
          name: "urlOffer",
          addProseMirrorPlugins: () => [
            makeUrlPasteOfferPlugin(
              () => {},
              bodySequencePositions(ydoc, { BodySequence, editor: bodySequenceEditor }),
            ),
          ],
        }),
      ],
    });
    editor.commands.setTextSelection(7);
    editor.commands.splitBlock();
    expect(editor.state.selection.from).toBe(9);
    const sequence = peer.getText(BODY_SEQUENCE_FIELD);
    // The sequence index of the nth line's boundary, or of the nth match of a text.
    const indexOf = (find: string | null, nth = 0) => {
      let index = 0;
      let seen = 0;
      for (const { insert } of sequence.toDelta() as Array<{ insert: string | object }>) {
        const at =
          find === null
            ? typeof insert === "string"
              ? -1
              : 0
            : typeof insert === "string"
              ? insert.indexOf(find)
              : -1;
        if (at >= 0 && seen++ === nth) return index + at;
        index += typeof insert === "string" ? insert.length : 1;
      }
      throw new Error("The sequence holds nothing like that.");
    };
    return { editor, sequence, indexOf };
  }

  it("leaves when a remote edit deletes the pasted line, and never takes an identical one", () => {
    const { editor, sequence, indexOf } = setupShared(`Before\n\n[${URL_TEXT}](${URL_TEXT})`);
    paste(editor);
    expect(linkedTexts(editor)).toEqual([URL_TEXT, URL_TEXT]);
    sequence.delete(indexOf(null, 1), 1 + URL_TEXT.length);
    expect(editor.state.doc.childCount).toBe(2);
    expect(offer(editor)).toBeNull();
    chooseUrlForm(editor.view, "plain");
    expect(linkedTexts(editor)).toEqual([URL_TEXT]);
  });
});
