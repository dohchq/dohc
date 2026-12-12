// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { StarterKit } from "@tiptap/starter-kit";
import { serializeRichdocBody } from "@dohc/ydoc-projection";
import {
  DohcTaskItem,
  MarkdownBulletList,
  MarkdownListItem,
  MarkdownOrderedList,
  MarkdownTaskList,
} from "@dohc/ydoc-projection/markdown-extensions";
import { desktopMarkdownExtensions } from "./extensions";
import { ListConversions } from "./listEditing";
import { noteEditorDoc } from "./testDocs";

const editors: Editor[] = [];
afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
});

function editing(markdown: string, caretIn: string) {
  const editor = new Editor({
    extensions: [
      ...desktopMarkdownExtensions,
      StarterKit.configure({
        trailingNode: false,
        bulletList: false,
        orderedList: false,
        listItem: false,
      }),
      ListConversions,
      MarkdownBulletList,
      MarkdownListItem,
      MarkdownOrderedList,
      MarkdownTaskList,
      DohcTaskItem,
    ],
    content: noteEditorDoc(markdown).toJSON(),
  });
  editors.push(editor);
  let at = -1;
  editor.state.doc.descendants((node, pos) => {
    if (at < 0 && node.isText && node.text!.includes(caretIn)) at = pos + 2;
    return at < 0;
  });
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, at)));
  return editor;
}

const markdown = (editor: Editor) => serializeRichdocBody(editor.getJSON());

it.each([
  [
    "- Parent\n  - First\n  - Second\n- End\n",
    "toggleTaskList",
    "- Parent\n  - [ ] First\n  - [ ] Second\n- End",
  ],
  [
    "- Parent\n  - First\n  - Second\n- End\n",
    "toggleOrderedList",
    "- Parent\n  1. First\n  2. Second\n- End",
  ],
  [
    "- [ ] Parent\n  1. First\n  2. Second\n",
    "toggleBulletList",
    "- [ ] Parent\n  - First\n  - Second",
  ],
  [
    "- Parent\n  - [ ] First\n  - Second\n",
    "toggleTaskList",
    "- Parent\n  - [ ] First\n  - [ ] Second",
  ],
] as const)(
  "in %j, %s changes the whole child list under its parent",
  (start, command, expected) => {
    const editor = editing(start, "Second");
    expect(editor.can()[command]()).toBe(true);
    expect(markdown(editor)).toBe(serializeRichdocBody(noteEditorDoc(start).toJSON()));
    expect(editor.commands[command]()).toBe(true);
    expect(markdown(editor)).toBe(expected);
    const { from, empty } = editor.state.selection;
    expect([empty, editor.state.doc.textBetween(from - 2, from + 2)]).toEqual([true, "Seco"]);
  },
);

it("leaves a top-level list, and the same kind lifting its item, to Tiptap", () => {
  const editor = editing("- Parent\n  - First\n  - Second\n- End\n", "End");
  expect(editor.commands.toggleTaskList()).toBe(true);
  expect(markdown(editor)).toBe("- Parent\n  - First\n  - Second\n- [ ] End");
  const nested = editing("- Parent\n  - First\n  - Second\n", "Second");
  expect(nested.commands.toggleBulletList()).toBe(true);
  expect(markdown(nested)).toBe("- Parent\n  - First\n- Second");
});
