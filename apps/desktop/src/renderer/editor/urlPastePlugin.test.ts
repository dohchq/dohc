// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { Editor, Extension } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import { Slice } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import * as Y from "yjs";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import * as bodySequenceEditor from "@dohc/ydoc-projection/body-sequence-editor";
import { boundary } from "@dohc/ydoc-projection/body-sequence-testing";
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
  urlPasteOfferKeyDown,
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

function key(target: Editor, init: KeyboardEventInit) {
  const focusRow = vi.fn();
  const handled = urlPasteOfferKeyDown(target.view, new KeyboardEvent("keydown", init), focusRow);
  return { handled, focusRow };
}

describe("URL paste offer", () => {
  it("appears under a URL pasted on its own line, with the current form marked", () => {
    const { editor, changes } = setup();
    paste(editor);
    expect(offer(editor)).toEqual({
      from: 9,
      to: 9 + URL_TEXT.length,
      url: URL_TEXT,
      text: URL_TEXT,
      form: "link",
      chosen: false,
      anchors: null,
    });
    expect(changes.at(-1)).toBe(offer(editor));
  });

  it("never follows a keystroke: a URL typed key by key raises nothing", () => {
    const { editor, changes } = setup();
    for (const character of URL_TEXT) editor.view.dispatch(editor.state.tr.insertText(character));
    expect(offer(editor)).toBeNull();
    expect(changes).toEqual([]);
  });

  it("stays through a modifier and is dismissed by typing", () => {
    const { editor } = setup();
    paste(editor);
    expect(key(editor, { key: "Control", ctrlKey: true }).handled).toBe(false);
    expect(offer(editor)).not.toBeNull();
    expect(key(editor, { key: "a" }).handled).toBe(false);
    expect(offer(editor)).toBeNull();
  });

  it("is dismissed by Escape, which the editor then does not see", () => {
    const { editor } = setup();
    paste(editor);
    expect(key(editor, { key: "Escape" }).handled).toBe(true);
    expect(offer(editor)).toBeNull();
  });

  it("leaves when the caret leaves its line", () => {
    const { editor } = setup();
    paste(editor);
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 2)));
    expect(offer(editor)).toBeNull();
  });

  it("reaches the row on Mod+K without leaving", () => {
    const { editor } = setup();
    paste(editor);
    const { handled, focusRow } = key(editor, { key: "k", ctrlKey: true });
    expect(handled).toBe(true);
    expect(focusRow).toHaveBeenCalledOnce();
    expect(offer(editor)).not.toBeNull();
    editor.view.dispatch(editor.state.tr.setMeta(urlPasteOfferKey, { type: "dismiss" }));
    expect(key(editor, { key: "k", ctrlKey: true }).handled).toBe(false);
  });

  it.each([
    ["⌘K reaches", { metaKey: true }, true],
    ["⌃K, which edits the line, does not reach", { ctrlKey: true }, false],
  ] as const)("on macOS, %s the row", (_name, modifier, reaches) => {
    vi.stubGlobal("dohcDesktop", { platform: "darwin" });
    const { editor } = setup();
    paste(editor);
    const { handled, focusRow } = key(editor, { key: "k", ...modifier });
    expect(handled).toBe(reaches);
    expect(focusRow).toHaveBeenCalledTimes(reaches ? 1 : 0);
  });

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

  it("changes nothing when the current form is chosen", () => {
    const { editor } = setup();
    paste(editor);
    const before = editor.state.doc;
    chooseUrlForm(editor.view, "link");
    expect(editor.state.doc).toBe(before);
    expect(offer(editor)).toBeNull();
  });

  it("leaves when the whole document is replaced in an editor without a Y.Doc", () => {
    const { editor } = setup();
    paste(editor);
    const tr = editor.state.tr.replaceWith(
      0,
      editor.state.doc.content.size,
      editor.state.doc.content,
    );
    editor.view.dispatch(tr.setSelection(TextSelection.create(tr.doc, 33)));
    expect(offer(editor)).toBeNull();
  });

  it("is dismissed when an IME starts composing, which the key handler never sees", () => {
    const { editor } = setup();
    paste(editor);
    editor.view.dom.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    expect(offer(editor)).toBeNull();
  });

  it("leaves when its text changes", () => {
    const { editor } = setup();
    paste(editor);
    const { from } = offer(editor)!;
    editor.view.dispatch(editor.state.tr.insertText("x", from + 4));
    expect(offer(editor)).toBeNull();
  });

  it("ignores a URL pasted beside other text", () => {
    const { editor } = setup("<p>See </p>", 5);
    paste(editor);
    expect(offer(editor)).toBeNull();
  });
});

// A collaborator's edits arrive through the note's sequence. The offer follows
// the pasted characters themselves, and never moves to text the person didn't paste.
describe("URL paste offer in a shared document", () => {
  const docs: Y.Doc[] = [];
  afterEach(() => {
    for (const doc of docs.splice(0)) doc.destroy();
  });

  // The link a pasted URL carries in the sequence.
  const LINK = {
    link: {
      href: URL_TEXT,
      target: "_blank",
      rel: "noopener noreferrer nofollow",
      class: null,
      title: null,
    },
  };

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

  it("anchors the paste in the Y.Doc and keeps it through an edit elsewhere", () => {
    const { editor, sequence, indexOf } = setupShared("Before\n\nAfter");
    paste(editor);
    expect(offer(editor)?.anchors).not.toBeNull();
    sequence.insert(indexOf("Before") + 6, ", edited");
    expect(editor.state.doc.child(0).textContent).toBe("Before, edited");
    expect(offer(editor)).toMatchObject({ from: 17, to: 17 + URL_TEXT.length, form: "link" });
    chooseUrlForm(editor.view, "plain");
    expect(offer(editor)).toMatchObject({ form: "plain", chosen: true });
    expect(linkedTexts(editor)).toEqual([]);
  });

  it("leaves when a remote edit changes its text", () => {
    const { editor, sequence, indexOf } = setupShared("Before\n\nAfter");
    paste(editor);
    sequence.delete(indexOf(URL_TEXT) + 10, 1);
    expect(offer(editor)).toBeNull();
  });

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

  it("keeps its own span when a collaborator adds a copy of the URL to its line", () => {
    const { editor, sequence, indexOf } = setupShared("Before\n\nAfter");
    paste(editor);
    const end = indexOf(URL_TEXT) + URL_TEXT.length;
    sequence.insert(end, " ", { link: null });
    sequence.insert(end + 1, URL_TEXT, LINK);
    expect(linkedTexts(editor)).toEqual([URL_TEXT, URL_TEXT]);
    expect(offer(editor)).toMatchObject({ from: 9, to: 9 + URL_TEXT.length });
    chooseUrlForm(editor.view, "plain");
    expect(linkedTexts(editor)).toEqual([URL_TEXT]);
    expect(editor.state.doc.textBetween(9 + URL_TEXT.length + 1, 9 + 2 * URL_TEXT.length + 1)).toBe(
      URL_TEXT,
    );
    expect(
      editor.state.doc.rangeHasMark(
        9 + URL_TEXT.length + 1,
        9 + 2 * URL_TEXT.length + 1,
        editor.schema.marks.link!,
      ),
    ).toBe(true);
  });

  it("leaves when the caret moves into another paragraph with the URL", () => {
    const { editor, sequence } = setupShared("Before\n\nAfter");
    paste(editor);
    sequence.doc!.transact(() => {
      sequence.insertEmbed(sequence.length, boundary(), {});
      sequence.insert(sequence.length, URL_TEXT, LINK);
    });
    expect(editor.state.doc.childCount).toBe(4);
    expect(offer(editor)).not.toBeNull();
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    expect(offer(editor)).toBeNull();
    chooseUrlForm(editor.view, "plain");
    expect(linkedTexts(editor)).toEqual([URL_TEXT, URL_TEXT]);
  });
});
