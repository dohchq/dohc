// @vitest-environment jsdom
import { liftListItem, wrapInList } from "@tiptap/pm/schema-list";
import { EditorState, Selection, TextSelection, type Transaction } from "@tiptap/pm/state";
import { beforeAll, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  mountLiveBodyEditor,
  renderReadOnlyBody,
  toggleListCommand,
  type LiveBodyEditorHandle,
  type LiveEditorToolbarState,
} from "./browser-editor.js";
import { oldFormatNote } from "./bodySequenceTestSupport.js";
import {
  getDohcProseMirrorSchema,
  markdownToYDoc,
  parseRichdocMarkdown,
  readNote,
  serializeRichdocBody,
  yDocToMarkdown,
} from "./import-export.js";
import { liveEditRefusal } from "./liveDocumentValidation.js";

beforeAll(() => {
  const emptyRect = {
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    width: 0,
    height: 0,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  } as DOMRect;
  const rectList = () =>
    Object.assign([emptyRect], { item: () => emptyRect }) as unknown as DOMRectList;
  if (typeof Range !== "undefined" && !Range.prototype.getClientRects) {
    Range.prototype.getClientRects = rectList;
    Range.prototype.getBoundingClientRect = () => emptyRect;
  }
  if (!Element.prototype.getClientRects) {
    Element.prototype.getClientRects = rectList;
  }
  if (!HTMLElement.prototype.scrollIntoView) {
    HTMLElement.prototype.scrollIntoView = () => {};
  }
});

function setup(
  markdown: string,
  options: {
    editable?: boolean;
    phone?: boolean;
    resolveImage?: (src: string) => string | null;
    loadImage?: (src: string, holder: HTMLElement) => Promise<string | null>;
    onLinkTap?: (href: string, kind: "markdown" | "wikilink") => void;
    doc?: Y.Doc;
  } = {},
) {
  const doc = options.doc ?? markdownToYDoc(markdown);
  const mount = document.createElement("div");
  document.body.append(mount);
  let editable = options.editable ?? true;
  const editor = mountLiveBodyEditor(mount, {
    doc,
    label: "Shared file editor",
    phone: options.phone,
    canEdit: () => editable,
    edit(change) {
      if (!editable) return false;
      change();
      return true;
    },
    resolveImage: options.resolveImage,
    ...(options.loadImage ? { loadImage: options.loadImage } : {}),
    onLinkTap: options.onLinkTap,
  });
  const textbox = mount.querySelector<HTMLElement>('[role="textbox"]')!;

  const dispatchKey = (
    key: string,
    mods: {
      ctrlKey?: boolean;
      metaKey?: boolean;
      shiftKey?: boolean;
      altKey?: boolean;
      keyCode?: number;
    } = {},
  ) => {
    const event = new KeyboardEvent("keydown", {
      key,
      bubbles: true,
      cancelable: true,
      ...mods,
    });
    textbox.dispatchEvent(event);
    return event;
  };

  const paste = (text: string, html?: string) => {
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: {
        getData: (type: string) => {
          if (type === "text/plain") return text;
          if (type === "text/html") return html ?? "";
          return "";
        },
        files: [],
      },
    });
    textbox.dispatchEvent(event);
  };

  const selectAllText = () => {
    editor.focus();
    dispatchKey("a", { ctrlKey: true });
  };

  const setCaretAt = (node: Node, offset: number) => {
    editor.focus();
    const range = document.createRange();
    range.setStart(node, offset);
    range.collapse(true);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  };

  // Mutate the active paragraph's text node one step so ProseMirror's DOMObserver
  // invokes handleTextInput and runs Markdown inputRules through the real browser path.
  const typeTrigger = async (prefix: string, triggerChar: string) => {
    editor.focus();
    const paragraph = textbox.querySelector("p")!;
    if (prefix) {
      paste(prefix);
    }
    const target = textbox.querySelector("p")!;
    // Pasted punctuation sits in its own element, so type after the last text.
    const existing = target.lastChild;
    if (existing && existing.nodeType === Node.TEXT_NODE) {
      existing.textContent = (existing.textContent ?? "") + triggerChar;
      setCaretAt(existing, existing.textContent.length);
    } else {
      const created = document.createTextNode(triggerChar);
      if (target.textContent) target.append(created);
      else target.replaceChildren(created);
      setCaretAt(created, created.textContent!.length);
    }
    void paragraph;
    await new Promise((resolve) => setTimeout(resolve, 10));
  };

  return {
    doc,
    mount,
    textbox,
    editor,
    setEditable(value: boolean) {
      editable = value;
      editor.refresh();
    },
    dispatchKey,
    paste,
    selectAllText,
    setCaretAt,
    typeTrigger,
    cleanup() {
      editor.destroy();
      doc.destroy();
      mount.remove();
    },
  };
}

describe("toggleListCommand", () => {
  const schema = getDohcProseMirrorSchema();
  type Kind = "bulletList" | "orderedList" | "taskList";

  const liftThenWrap = (state: EditorState, target: Kind): Transaction | null => {
    const { $from } = state.selection;
    let depth = $from.depth;
    while (depth > 0 && !$from.node(depth).type.name.endsWith("List")) depth--;
    const current = $from.node(depth).type === schema.nodes.taskList ? "taskItem" : "listItem";
    let lifted: Transaction | null = null;
    liftListItem(schema.nodes[current]!)(state, (tr) => (lifted = tr));
    if (!lifted) return null;
    let wrapped: Transaction | null = null;
    wrapInList(schema.nodes[target]!)(state.apply(lifted), (tr) => (wrapped = tr));
    if (!wrapped) return null;
    const combined = state.tr;
    for (const step of [...(lifted as Transaction).steps, ...(wrapped as Transaction).steps])
      combined.step(step);
    return combined.setSelection(
      Selection.fromJSON(combined.doc, (wrapped as Transaction).selection.toJSON()),
    );
  };

  const selecting = (markdown: string, from: string, to: string) => {
    const doc = schema.nodeFromJSON(parseRichdocMarkdown(markdown));
    const find = (text: string) => {
      let found = -1;
      doc.descendants((node, pos) => {
        const at = node.isText ? node.text!.indexOf(text) : -1;
        if (found < 0 && at >= 0) found = pos + at;
        return found < 0;
      });
      return found;
    };
    return EditorState.create({
      doc,
      selection: TextSelection.create(doc, find(from), find(to) + to.length),
    });
  };

  it.each([
    ["- one\n- two\n- three\n", "one", "three", "taskList", true],
    ["- one\n- two\n- three\n", "two", "two", "taskList", true],
    ["- one\n- two\n- three\n", "one", "two", "orderedList", true],
    ["- one\n- two\n- three\n", "two", "three", "taskList", true],
    ["1. one\n2. two\n", "one", "two", "bulletList", true],
    ["3. one\n4. two\n5. three\n", "two", "two", "taskList", true],
    ["- [x] one\n- [ ] two\n", "one", "one", "bulletList", true],
    ["> - one\n> - two\n> - three\n", "two", "three", "taskList", true],
    ["- one\n\n  more\n- two\n", "one", "two", "taskList", false],
    ["- # one\n- two\n", "one", "two", "taskList", false],
  ] as const)(
    "in %j from %s to %s, makes a %s as a lift and a wrap do",
    (markdown, from, to, kind, oneStep) => {
      const state = selecting(markdown, from, to);
      let made: Transaction | null = null;
      toggleListCommand(schema, kind)(state, (tr) => (made = tr));
      const expected = liftThenWrap(state, kind);
      expect(made === null).toBe(expected === null);
      if (!made || !expected) return;
      const tr = made as Transaction;
      expect(tr.doc.toJSON()).toEqual(expected.doc.toJSON());
      expect(tr.selection.toJSON()).toEqual(expected.selection.toJSON());
      expect(tr.scrolledIntoView).toBe(true);
      expect(tr.steps.length === 1).toBe(oneStep);
    },
  );

  it.each([
    [
      "- one\n  - two\n  - three\n",
      "two",
      "three",
      "taskList",
      "- one\n  - [ ] two\n  - [ ] three",
    ],
    [
      "- one\n  - two\n  - three\n- four\n",
      "two",
      "two",
      "orderedList",
      "- one\n  1. two\n  2. three\n- four",
    ],
    [
      "- [ ] one\n  - [x] two\n  - [ ] **three**\n",
      "three",
      "three",
      "bulletList",
      "- [ ] one\n  - two\n  - **three**",
    ],
    [
      "1. one\n   1. two\n   2. three\n",
      "three",
      "three",
      "bulletList",
      "1. one\n   - two\n   - three",
    ],
    [
      "- one\n  - [ ] two\n  - three\n",
      "three",
      "three",
      "taskList",
      "- one\n  - [ ] two\n  - [ ] three",
    ],
    [
      "- one\n  - [ ] two\n\n  1. three\n",
      "two",
      "two",
      "orderedList",
      "- one\n  1. two\n  2. three",
    ],
  ] as const)(
    "in %j from %s to %s, changes the whole child list to a %s under its parent",
    (markdown, from, to, kind, expected) => {
      const selected = selecting(markdown, from, to);
      const state = selected.apply(selected.tr.setStoredMarks([schema.marks.bold!.create()]));
      expect(toggleListCommand(schema, kind)(state)).toBe(true);
      let made: Transaction | null = null;
      toggleListCommand(schema, kind)(state, (tr) => (made = tr));
      const tr = made! as Transaction;
      expect(serializeRichdocBody(tr.doc.toJSON())).toBe(expected);
      const text = (at: number) => tr.doc.textBetween(at, at + 3);
      expect([text(tr.selection.from), text(tr.selection.to - 3)]).toEqual([
        state.doc.textBetween(state.selection.from, state.selection.from + 3),
        state.doc.textBetween(state.selection.to - 3, state.selection.to),
      ]);
      expect(tr.storedMarks).toEqual(state.storedMarks);
      expect(tr.scrolledIntoView).toBe(true);
    },
  );
});

describe("mountLiveBodyEditor", () => {
  it("applies formatting commands and updates toolbar state", () => {
    const ctx = setup("Hello");
    const observed: LiveEditorToolbarState[] = [];
    const unsubscribe = ctx.editor.subscribeToolbar((state) => observed.push(state));
    try {
      ctx.selectAllText();
      expect(ctx.editor.toggleMark("bold")).toBe(true);
      expect(yDocToMarkdown(ctx.doc)).toBe("**Hello**\n");
      expect(ctx.editor.getToolbarState().bold).toBe(true);

      expect(ctx.editor.toggleMark("italic")).toBe(true);
      expect(ctx.editor.getToolbarState().italic).toBe(true);

      expect(ctx.editor.toggleMark("strike")).toBe(true);
      expect(ctx.editor.getToolbarState().strike).toBe(true);

      expect(ctx.editor.toggleMark("code")).toBe(true);
      expect(ctx.editor.getToolbarState().code).toBe(true);

      expect(ctx.editor.setHeading(2)).toBe(true);
      expect(ctx.editor.getToolbarState().heading).toBe(2);
      expect(yDocToMarkdown(ctx.doc).startsWith("## ")).toBe(true);

      expect(ctx.editor.setHeading(2)).toBe(true);
      expect(ctx.editor.getToolbarState().heading).toBe(0);

      expect(observed.length).toBeGreaterThan(2);
    } finally {
      unsubscribe();
      ctx.cleanup();
    }
  });

  it("supports keyboard shortcuts for marks, headings, and hard break", () => {
    const ctx = setup("Alpha");
    try {
      ctx.selectAllText();
      ctx.dispatchKey("b", { ctrlKey: true });
      expect(yDocToMarkdown(ctx.doc)).toBe("**Alpha**\n");

      ctx.dispatchKey("i", { ctrlKey: true });
      expect(ctx.editor.getToolbarState().italic).toBe(true);

      ctx.dispatchKey("x", { ctrlKey: true, shiftKey: true });
      expect(ctx.editor.getToolbarState().strike).toBe(true);

      ctx.dispatchKey("e", { ctrlKey: true });
      expect(ctx.editor.getToolbarState().code).toBe(true);

      ctx.dispatchKey("1", { ctrlKey: true, altKey: true });
      expect(ctx.editor.getToolbarState().heading).toBe(1);

      ctx.dispatchKey("2", { ctrlKey: true, altKey: true });
      expect(ctx.editor.getToolbarState().heading).toBe(2);

      ctx.dispatchKey("3", { ctrlKey: true, altKey: true });
      expect(ctx.editor.getToolbarState().heading).toBe(3);

      let leaf: Node = ctx.textbox.querySelector("h3")!;
      while (leaf.firstChild) leaf = leaf.firstChild;
      ctx.setCaretAt(leaf, (leaf.textContent ?? "").length);
      ctx.dispatchKey("Enter", { shiftKey: true });
      expect(ctx.textbox.querySelector("br")).not.toBeNull();
    } finally {
      ctx.cleanup();
    }
  });

  it("toggles lists, blockquotes, code blocks, and supports undo/redo", () => {
    const ctx = setup("Item one");
    try {
      const p = ctx.textbox.querySelector("p")!;
      ctx.setCaretAt(p.firstChild!, 4);

      expect(ctx.editor.toggleBulletList()).toBe(true);
      expect(ctx.editor.getToolbarState().bulletList).toBe(true);
      expect(yDocToMarkdown(ctx.doc)).toBe("- Item one\n");

      expect(ctx.editor.toggleOrderedList()).toBe(true);
      expect(ctx.editor.getToolbarState().orderedList).toBe(true);
      expect(ctx.editor.getToolbarState().bulletList).toBe(false);
      expect(yDocToMarkdown(ctx.doc)).toBe("1. Item one\n");

      expect(ctx.editor.toggleTaskList()).toBe(true);
      expect(ctx.editor.getToolbarState().taskList).toBe(true);
      expect(yDocToMarkdown(ctx.doc)).toBe("- [ ] Item one\n");

      expect(ctx.editor.toggleTaskList()).toBe(true);
      expect(ctx.editor.getToolbarState().taskList).toBe(false);
      expect(yDocToMarkdown(ctx.doc)).toBe("Item one\n");

      expect(ctx.editor.toggleBlockquote()).toBe(true);
      expect(ctx.editor.getToolbarState().blockquote).toBe(true);
      expect(yDocToMarkdown(ctx.doc)).toBe("> Item one\n");

      expect(ctx.editor.toggleBlockquote()).toBe(true);
      expect(ctx.editor.getToolbarState().blockquote).toBe(false);

      expect(ctx.editor.toggleCodeBlock()).toBe(true);
      expect(ctx.editor.getToolbarState().codeBlock).toBe(true);
      expect(yDocToMarkdown(ctx.doc)).toBe("```\nItem one\n```\n");

      expect(ctx.editor.getToolbarState().canUndo).toBe(true);
      expect(ctx.editor.undo()).toBe(true);
      expect(ctx.editor.getToolbarState().canRedo).toBe(true);
      expect(ctx.editor.redo()).toBe(true);
    } finally {
      ctx.cleanup();
    }
  });

  it("changes a phone's nested list in place, and Undo takes each change by itself", () => {
    const ctx = setup("- Parent\n  - First\n  - Second\n- End\n", { phone: true });
    try {
      ctx.setCaretAt(ctx.textbox.querySelectorAll("p")[2]!.firstChild!, 3);
      ctx.paste("!");
      ctx.editor.toggleMark("bold");
      expect(ctx.editor.toggleTaskList()).toBe(true);
      expect(yDocToMarkdown(ctx.doc)).toBe("- Parent\n  - [ ] First\n  - [ ] Sec!ond\n- End\n");
      expect(ctx.editor.getToolbarState()).toMatchObject({ taskList: true, bulletList: false });
      ctx.paste("x");
      expect(yDocToMarkdown(ctx.doc)).toBe(
        "- Parent\n  - [ ] First\n  - [ ] Sec!**x**ond\n- End\n",
      );
      expect(ctx.editor.toggleOrderedList()).toBe(true);
      expect(yDocToMarkdown(ctx.doc)).toBe("- Parent\n  1. First\n  2. Sec!**x**ond\n- End\n");
      ctx.editor.undo();
      ctx.editor.undo();
      expect(yDocToMarkdown(ctx.doc)).toBe("- Parent\n  - [ ] First\n  - [ ] Sec!ond\n- End\n");
      ctx.editor.undo();
      expect(yDocToMarkdown(ctx.doc)).toBe("- Parent\n  - First\n  - Sec!ond\n- End\n");
    } finally {
      ctx.cleanup();
    }
  });

  it("splits, sinks, and lifts bullet and task list items via Enter, Tab, and Shift-Tab", () => {
    const ctx = setup("- First\n- Second\n");
    try {
      const items = ctx.textbox.querySelectorAll("li");
      const secondText = items[1]!.querySelector("p")!.firstChild!;
      ctx.setCaretAt(secondText, 6);

      ctx.dispatchKey("Tab");
      expect(yDocToMarkdown(ctx.doc)).toBe("- First\n  - Second\n");

      ctx.dispatchKey("Tab", { shiftKey: true });
      expect(yDocToMarkdown(ctx.doc)).toBe("- First\n- Second\n");

      ctx.dispatchKey("Enter");
      expect(ctx.textbox.querySelectorAll("li")).toHaveLength(3);
    } finally {
      ctx.cleanup();
    }

    const taskCtx = setup("- [x] Done\n- [ ] Next\n");
    try {
      const items = taskCtx.textbox.querySelectorAll('li[data-type="taskItem"]');
      const secondText = items[1]!.querySelector("p")!.firstChild!;
      taskCtx.setCaretAt(secondText, 4);

      taskCtx.dispatchKey("Tab");
      expect(yDocToMarkdown(taskCtx.doc)).toBe("- [x] Done\n  - [ ] Next\n");

      taskCtx.dispatchKey("Tab", { shiftKey: true });
      expect(yDocToMarkdown(taskCtx.doc)).toBe("- [x] Done\n- [ ] Next\n");

      taskCtx.dispatchKey("Enter");
      expect(taskCtx.textbox.querySelectorAll('li[data-type="taskItem"]')).toHaveLength(3);

      // Pressing Enter at the end of a checked task creates an unchecked next task.
      const checkedItems = taskCtx.textbox.querySelectorAll('li[data-type="taskItem"]');
      const firstText = checkedItems[0]!.querySelector("p")!.firstChild!;
      taskCtx.setCaretAt(firstText, 4);
      taskCtx.dispatchKey("Enter");
      const afterSplit = taskCtx.textbox.querySelectorAll('li[data-type="taskItem"]');
      expect(afterSplit[0]?.getAttribute("data-checked")).toBe("true");
      expect(afterSplit[1]?.getAttribute("data-checked")).toBe("false");
    } finally {
      taskCtx.cleanup();
    }
  });

  it("converts Markdown input rules for headings, lists, tasks, quotes, fences, and rules", async () => {
    const h1 = setup("");
    try {
      await h1.typeTrigger("#", " ");
      await vi.waitFor(() => expect(h1.textbox.querySelector("h1")).not.toBeNull());
    } finally {
      h1.cleanup();
    }

    const h2 = setup("");
    try {
      await h2.typeTrigger("##", " ");
      await vi.waitFor(() => expect(h2.textbox.querySelector("h2")).not.toBeNull());
    } finally {
      h2.cleanup();
    }

    const h3 = setup("");
    try {
      await h3.typeTrigger("###", " ");
      await vi.waitFor(() => expect(h3.textbox.querySelector("h3")).not.toBeNull());
    } finally {
      h3.cleanup();
    }

    const bullet = setup("");
    try {
      await bullet.typeTrigger("-", " ");
      await vi.waitFor(() => expect(bullet.textbox.querySelector("ul > li")).not.toBeNull());
      // Typing "[x] " inside the bullet item converts it into a checked task item.
      await bullet.typeTrigger("[x]", " ");
      await vi.waitFor(() => {
        const item = bullet.textbox.querySelector('li[data-type="taskItem"]');
        expect(item).not.toBeNull();
        expect(item?.getAttribute("data-checked")).toBe("true");
      });
    } finally {
      bullet.cleanup();
    }

    const ordered = setup("");
    try {
      await ordered.typeTrigger("1.", " ");
      await vi.waitFor(() => expect(ordered.textbox.querySelector("ol > li")).not.toBeNull());
    } finally {
      ordered.cleanup();
    }

    const directTask = setup("");
    try {
      await directTask.typeTrigger("- [ ]", " ");
      await vi.waitFor(() =>
        expect(directTask.textbox.querySelector('li[data-type="taskItem"]')).not.toBeNull(),
      );
    } finally {
      directTask.cleanup();
    }

    const quote = setup("");
    try {
      await quote.typeTrigger(">", " ");
      await vi.waitFor(() => expect(quote.textbox.querySelector("blockquote")).not.toBeNull());
    } finally {
      quote.cleanup();
    }

    const fenceSpace = setup("");
    try {
      await fenceSpace.typeTrigger("```js", " ");
      await vi.waitFor(() => expect(fenceSpace.textbox.querySelector("pre > code")).not.toBeNull());
    } finally {
      fenceSpace.cleanup();
    }

    const fenceEnter = setup("");
    try {
      fenceEnter.editor.focus();
      fenceEnter.paste("```ts");
      fenceEnter.dispatchKey("Enter");
      expect(fenceEnter.textbox.querySelector("pre > code")).not.toBeNull();
      expect(yDocToMarkdown(fenceEnter.doc)).toBe("```ts\n\n```\n");
    } finally {
      fenceEnter.cleanup();
    }

    const hrEnter = setup("");
    try {
      hrEnter.editor.focus();
      hrEnter.paste("---");
      hrEnter.dispatchKey("Enter");
      expect(hrEnter.textbox.querySelector("hr")).not.toBeNull();
      expect(yDocToMarkdown(hrEnter.doc)).toContain("***");
    } finally {
      hrEnter.cleanup();
    }

    const hrSpace = setup("");
    try {
      await hrSpace.typeTrigger("---", " ");
      await vi.waitFor(() => expect(hrSpace.textbox.querySelector("hr")).not.toBeNull());
    } finally {
      hrSpace.cleanup();
    }

    // Typing "--- " before existing text must never replace the paragraph and drop that text.
    const hrBeforeText = setup("Keep this text");
    try {
      const textNode = hrBeforeText.textbox.querySelector("p")!.firstChild!;
      hrBeforeText.setCaretAt(textNode, 0);
      await hrBeforeText.typeTrigger("---", " ");
      expect(hrBeforeText.textbox.querySelector("hr")).toBeNull();
      expect(yDocToMarkdown(hrBeforeText.doc)).toContain("Keep this text");
    } finally {
      hrBeforeText.cleanup();
    }
  });

  it("pastes a Markdown checklist with nested items on a blank phone line only", () => {
    const list = "- [ ] Bring **coffee**\n  - [x] Cups\n- [ ] Tickets";
    const phone = setup("", { phone: true });
    const web = setup("");
    try {
      phone.editor.focus();
      phone.paste(list);
      expect(phone.textbox.querySelectorAll('li[data-type="taskItem"]')).toHaveLength(3);
      expect(phone.textbox.querySelector("li li input")?.matches(":checked")).toBe(true);
      expect(phone.textbox.querySelector("strong")?.textContent).toBe("coffee");
      expect(yDocToMarkdown(phone.doc)).toContain(list);
      expect(phone.editor.undo()).toBe(true);
      expect(phone.textbox.textContent).toBe("");
      web.editor.focus();
      web.paste(list);
      expect(web.textbox.textContent).toBe(list);
    } finally {
      web.cleanup();
      phone.cleanup();
    }
  });

  it("moves only the chosen list item and keeps typing on each side of a move separate", () => {
    const ctx = setup("- [ ] Tea\n  - [x] Cups\n- [ ] Water\n", { phone: true });
    try {
      ctx.setCaretAt(ctx.textbox.querySelector("p")!.firstChild!, 3);
      ctx.paste("!");
      // Gboard keeps the last word in composition while offering suggestions.
      ctx.textbox.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      expect(ctx.editor.outline("moveDown")).toBe(true);
      ctx.textbox.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
      ctx.paste("?");
      expect(yDocToMarkdown(ctx.doc)).toBe("- [ ] Water\n- [ ] Tea!?\n  - [x] Cups\n");
      ctx.editor.undo();
      expect(yDocToMarkdown(ctx.doc)).toBe("- [ ] Water\n- [ ] Tea!\n  - [x] Cups\n");
      ctx.editor.undo();
      expect(yDocToMarkdown(ctx.doc)).toBe("- [ ] Tea!\n  - [x] Cups\n- [ ] Water\n");
      ctx.editor.redo();
      expect(yDocToMarkdown(ctx.doc)).toBe("- [ ] Water\n- [ ] Tea!\n  - [x] Cups\n");
    } finally {
      ctx.cleanup();
    }
  });

  it.each(["moveUp", "moveDown"] as const)(
    "keeps typing in the moved item after undo and redo of %s",
    (action) => {
      const ctx = setup("- One\n- Two\n- Three\n", { phone: true });
      try {
        ctx.setCaretAt(ctx.textbox.querySelectorAll("p")[1]!.firstChild!, 2);
        ctx.editor.outline(action);
        ctx.editor.undo();
        expect(window.getSelection()?.focusNode?.textContent).toBe("Two");
        expect(window.getSelection()?.focusOffset).toBe(2);
        ctx.editor.redo();
        ctx.editor.undo();
        ctx.editor.redo();
        ctx.paste("!");
        expect(yDocToMarkdown(ctx.doc)).toContain("- Tw!o");
      } finally {
        ctx.cleanup();
      }
    },
  );

  it("keeps the formatting chosen for the next word through outline actions", () => {
    for (const action of ["moveUp", "toggleDone", "indent", "outdent"] as const) {
      for (const bold of [true, false]) {
        const ctx = setup(`- [ ] One\n- [ ] ${bold ? "**Two**" : "Two"}\n`, { phone: true });
        try {
          const line = ctx.textbox.querySelectorAll("p")[1]!;
          ctx.setCaretAt(line.querySelector("strong")?.firstChild ?? line.firstChild!, 3);
          ctx.editor.toggleMark("bold");
          expect(ctx.editor.outline(action)).toBe(true);
          ctx.paste("more");
          expect(yDocToMarkdown(ctx.doc)).toContain(bold ? "**Two**more" : "Two**more**");
        } finally {
          ctx.cleanup();
        }
      }
    }
  });

  it("checks only sibling tasks in a backwards selection, then moves the selected family intact", () => {
    const ctx = setup("- [ ] First\n- [x] Middle\n  - [ ] Child\n- [ ] Last\n", { phone: true });
    try {
      const lines = ctx.textbox.querySelectorAll("p");
      const sel = window.getSelection()!;
      ctx.setCaretAt(lines[3]!.firstChild!, 3);
      sel.extend(lines[1]!.firstChild!, 1);
      document.dispatchEvent(new Event("selectionchange"));
      const selected = sel.toString();
      expect(ctx.editor.outline("toggleDone")).toBe(true);
      expect(yDocToMarkdown(ctx.doc)).toBe(
        "- [ ] First\n- [x] Middle\n  - [ ] Child\n- [x] Last\n",
      );
      expect(ctx.editor.getToolbarState().outline?.checked).toBe(true);
      expect(ctx.editor.outline("moveUp")).toBe(true);
      expect(yDocToMarkdown(ctx.doc)).toBe(
        "- [x] Middle\n  - [ ] Child\n- [x] Last\n- [ ] First\n",
      );
      expect(sel.toString()).toBe(selected);
      expect(sel.anchorNode?.textContent).toBe("Last");
      expect(sel.focusNode?.textContent).toBe("Middle");
      expect(ctx.editor.outline("moveUp")).toBe(false);
      expect(ctx.editor.outline("toggleDone")).toBe(true);
      expect(yDocToMarkdown(ctx.doc)).not.toContain("[x]");
      ctx.editor.undo();
      expect(yDocToMarkdown(ctx.doc)).toContain("[x] Last");
    } finally {
      ctx.cleanup();
    }
  });

  it("moves a paragraph past a heading without rewriting a concurrent edit in that heading", () => {
    const here = setup("## Start\n\nDraft\n", { phone: true });
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(here.doc));
    const there = setup("", { doc });
    try {
      there.setCaretAt(there.textbox.querySelector("h2")!.firstChild!, 5);
      there.paste(" here");
      here.setCaretAt(here.textbox.querySelector("p")!.firstChild!, 3);
      expect(here.editor.outline("moveUp")).toBe(true);
      Y.applyUpdate(here.doc, Y.encodeStateAsUpdate(doc));
      expect(yDocToMarkdown(here.doc)).toBe("Draft\n\n## Start here\n");
      here.editor.undo();
      expect(yDocToMarkdown(here.doc)).toBe("## Start here\n\nDraft\n");
      here.paste("!");
      expect(yDocToMarkdown(here.doc)).toBe("## Start here\n\nDra!ft\n");
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(here.doc));
      expect(yDocToMarkdown(doc)).toBe(yDocToMarkdown(here.doc));
    } finally {
      there.cleanup();
      here.cleanup();
    }
  });

  it("targets the inner bullet, rejects a selection across levels and obeys an edit lock", () => {
    const ctx = setup("- [ ] Parent\n  - First\n  - Second\n- [x] End\n", { phone: true });
    try {
      const lines = ctx.textbox.querySelectorAll("p");
      ctx.setCaretAt(lines[2]!.firstChild!, 2);
      const sel = window.getSelection()!;
      sel.extend(lines[0]!.firstChild!, 0);
      document.dispatchEvent(new Event("selectionchange"));
      expect(ctx.editor.outline("moveDown")).toBe(false);
      expect(ctx.editor.outline("toggleDone")).toBe(false);
      ctx.setCaretAt(lines[2]!.firstChild!, 2);
      expect(ctx.editor.outline("toggleDone")).toBe(false);
      expect(ctx.editor.getToolbarState()).toMatchObject({ taskList: false, bulletList: true });
      expect(ctx.editor.outline("indent")).toBe(true);
      expect(yDocToMarkdown(ctx.doc)).toContain("  - First\n    - Second");
      expect(ctx.editor.outline("outdent")).toBe(true);
      expect(yDocToMarkdown(ctx.doc)).toContain("  - First\n  - Second");
      ctx.setEditable(false);
      const before = Y.encodeStateAsUpdate(ctx.doc);
      expect(ctx.editor.outline("moveUp")).toBe(false);
      expect(Y.encodeStateAsUpdate(ctx.doc)).toEqual(before);
    } finally {
      ctx.cleanup();
    }
  });

  it("keeps plain paste for unsupported syntax or context", () => {
    for (const [initial, text] of [
      ["", "- one\n  ~~~\n  two"],
      ["Existing", "- First\n- Second"],
      ["- Item", "- First\n- Second"],
      ["```\ncode\n```", "- First\n- Second"],
    ] as const) {
      const ctx = setup(initial, { phone: true });
      try {
        ctx.editor.focus();
        ctx.paste(text);
        expect(ctx.textbox.textContent).toContain(text);
      } finally {
        ctx.cleanup();
      }
    }
  });

  it("splits multi-line plain-text paste into paragraphs without injecting HTML", () => {
    const ctx = setup("");
    try {
      ctx.paste("First paragraph\n\nSecond paragraph\n\n<b>Not bold</b>", "<b>Injected</b>");
      expect(ctx.textbox.querySelector("b")).toBeNull();
      expect(yDocToMarkdown(ctx.doc)).toBe(
        "First paragraph\n\nSecond paragraph\n\n&lt;b&gt;Not bold&lt;/b&gt;\n",
      );
    } finally {
      ctx.cleanup();
    }
  });

  it("renders resolved safe blob images and keeps unresolved or unsafe images as text", () => {
    const sha = "a".repeat(64);
    const safeUrl = `/api/view/blob/${sha}?session=AbCdEfGhIjKl`;
    const ctx = setup(
      `![Safe](assets/ok.png)\n\n![Remote](https://attacker.example/pixel.png)\n\n![Evil](assets/evil.png)`,
      {
        resolveImage: (src) => {
          if (src === "assets/ok.png") return safeUrl;
          if (src === "assets/evil.png") return "javascript:alert(1)";
          return null;
        },
      },
    );
    try {
      const images = ctx.textbox.querySelectorAll("img[src]");
      expect(images).toHaveLength(1);
      expect(images[0]!.getAttribute("src")).toBe(safeUrl);
      expect(images[0]!.getAttribute("alt")).toBe("Safe");
      expect(ctx.textbox.textContent).toContain("[Image: Remote]");
      expect(ctx.textbox.textContent).toContain("[Image: Evil]");
    } finally {
      ctx.cleanup();
    }
  });

  it("refuses shortcuts, toolbar commands, and paste when read-only", () => {
    const ctx = setup("Locked text", { editable: false });
    try {
      const before = Y.encodeStateAsUpdate(ctx.doc);
      ctx.selectAllText();

      const editor: LiveBodyEditorHandle = ctx.editor;
      expect(editor.toggleMark("bold")).toBe(false);
      expect(editor.setHeading(1)).toBe(false);
      expect(editor.toggleBulletList()).toBe(false);
      expect(editor.toggleOrderedList()).toBe(false);
      expect(editor.toggleTaskList()).toBe(false);
      expect(editor.toggleBlockquote()).toBe(false);
      expect(editor.toggleCodeBlock()).toBe(false);
      expect(editor.undo()).toBe(false);
      expect(editor.redo()).toBe(false);

      ctx.dispatchKey("b", { ctrlKey: true });
      ctx.dispatchKey("1", { ctrlKey: true, altKey: true });
      ctx.paste("Blocked\n\nParagraph");

      expect(Y.encodeStateAsUpdate(ctx.doc)).toEqual(before);
    } finally {
      ctx.cleanup();
    }
  });
});

describe("a tap on a link", () => {
  const tap = (target: Element, type: "mousedown" | "click", mods: { metaKey?: boolean } = {}) => {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, ...mods });
    target.dispatchEvent(event);
    return event;
  };

  it("opens the link from a read-only body without navigating, and each drawing listens once", () => {
    const taps: string[] = [];
    const mount = document.createElement("div");
    document.body.append(mount);
    const { doc, body } = readNote("See [the plan](./plan.md).");
    try {
      const draw = () => {
        mount.replaceChildren();
        renderReadOnlyBody(mount, body, { label: "Note", onLinkTap: (href) => taps.push(href) });
      };
      draw();
      draw();
      const link = mount.querySelector("a")!;
      expect(tap(link, "click").defaultPrevented).toBe(true);
      link.removeAttribute("href");
      expect(tap(link, "click").defaultPrevented).toBe(true);
      expect(taps).toEqual(["./plan.md"]);
    } finally {
      doc.destroy();
      mount.remove();
    }
  });

  it("opens the link while reading or before the editor has focus, without focusing it", () => {
    const taps: string[] = [];
    const ctx = setup("See [the plan](./plan.md).", { onLinkTap: (href) => taps.push(href) });
    try {
      const link = ctx.textbox.querySelector("a")!;
      expect(tap(link, "mousedown").defaultPrevented).toBe(true);
      expect(tap(link, "click").defaultPrevented).toBe(true);
      expect(document.activeElement).not.toBe(ctx.textbox);
      ctx.setEditable(false);
      tap(link, "click");
      expect(taps).toEqual(["./plan.md", "./plan.md"]);
    } finally {
      ctx.cleanup();
    }
  });

  it("opens a wikilink by its target, from a read-only body and while reading", () => {
    const taps: [string, string][] = [];
    const onLinkTap = (href: string, kind: string) => void taps.push([href, kind]);
    const markdown = "See [[docs/Plan#Next steps|the plan]] and [the list](./list.md).";
    const mount = document.createElement("div");
    document.body.append(mount);
    const { doc, body } = readNote(markdown);
    const ctx = setup(markdown, { onLinkTap });
    try {
      renderReadOnlyBody(mount, body, { label: "Note", onLinkTap });
      for (const root of [mount, ctx.textbox]) {
        const pill = root.querySelector(".dohc-wikilink-pill")!;
        expect(pill.textContent).toBe("the plan");
        expect(tap(pill, "mousedown").defaultPrevented).toBe(root === ctx.textbox);
        expect(tap(pill, "click").defaultPrevented).toBe(true);
        tap(root.querySelector("a")!, "click");
      }
      expect(document.activeElement).not.toBe(ctx.textbox);
      expect(taps).toEqual([
        ["docs/Plan#Next steps", "wikilink"],
        ["./list.md", "markdown"],
        ["docs/Plan#Next steps", "wikilink"],
        ["./list.md", "markdown"],
      ]);
    } finally {
      ctx.cleanup();
      doc.destroy();
      mount.remove();
    }
  });

  it("places the caret in the link while typing, and opens it with Cmd held", () => {
    const taps: string[] = [];
    const ctx = setup("See [the plan](./plan.md).", { onLinkTap: (href) => taps.push(href) });
    try {
      ctx.editor.focus();
      const link = ctx.textbox.querySelector("a")!;
      expect(tap(link, "click").defaultPrevented).toBe(true);
      expect(taps).toEqual([]);
      tap(link, "click", { metaKey: true });
      expect(taps).toEqual(["./plan.md"]);
    } finally {
      ctx.cleanup();
    }
  });
});

describe("an image the host loads", () => {
  const OBJECT = "blob:null/0b8f1d2e-4c5a-4f7b-9d3e-2a1c6b7e8f90";
  const tap = (target: Element, type: "mousedown" | "click") => {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    return event;
  };
  const settle = () => new Promise((done) => setTimeout(done, 0));
  const host = (answers: Record<string, string | null | Error>) => {
    const holders: Array<{ src: string; holder: HTMLElement }> = [];
    const loadImage = (src: string, holder: HTMLElement) => {
      holders.push({ src, holder });
      const answer = answers[src];
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer ?? null);
    };
    return { holders, loadImage };
  };

  it("shows an object URL the host answers with, and keeps the alt text for anything else", async () => {
    const { holders, loadImage } = host({
      "ok.png": OBJECT,
      "js.png": "javascript:alert(1)",
      "data.png": "data:image/png;base64,iVBORw0KGgo=",
      "svg.png": "data:image/svg+xml,<svg onload=alert(1)>",
      "web.png": "https://attacker.example/pixel.png",
      "loose.png": "blob:javascript:alert(1)",
      "spaced.png": `${OBJECT} `,
      "file.png": "file:///etc/passwd",
      "failed.png": new Error("offline"),
    });
    const names = ["ok", "js", "data", "svg", "web", "loose", "spaced", "file", "failed", "none"];
    const ctx = setup(names.map((name) => `![${name}](${name}.png)`).join("\n\n"), { loadImage });
    try {
      expect(holders.map(({ src }) => src)).toEqual(names.map((name) => `${name}.png`));
      expect(holders.every(({ holder }) => holder.classList.contains("dohc-image"))).toBe(true);
      await settle();
      const images = ctx.textbox.querySelectorAll("img:not(.ProseMirror-separator)");
      expect(images).toHaveLength(1);
      expect(images[0]!.getAttribute("src")).toBe(OBJECT);
      expect(images[0]!.getAttribute("alt")).toBe("ok");
      expect(images[0]!.parentElement).toBe(holders[0]!.holder);
      for (const name of names.slice(1))
        expect(ctx.textbox.textContent).toContain(`[Image: ${name}]`);
    } finally {
      ctx.cleanup();
    }
  });

  it("leaves a share's blob URL to resolveImage, which goes first", async () => {
    const safeUrl = `/api/view/blob/${"b".repeat(64)}`;
    const { holders, loadImage } = host({ "a.png": OBJECT });
    const ctx = setup("![A](a.png)", { resolveImage: () => safeUrl, loadImage });
    try {
      await settle();
      expect(holders).toEqual([]);
      expect(ctx.textbox.querySelector("img")?.getAttribute("src")).toBe(safeUrl);
    } finally {
      ctx.cleanup();
    }
  });

  it("goes back to the alt text when the image can't be drawn", async () => {
    const ctx = setup("![Broken](a.png)", { loadImage: host({ "a.png": OBJECT }).loadImage });
    try {
      await settle();
      ctx.textbox.querySelector(".dohc-image > img")!.dispatchEvent(new Event("error"));
      expect(ctx.textbox.querySelector(".dohc-image > img")).toBeNull();
      expect(ctx.textbox.textContent).toContain("[Image: Broken]");
    } finally {
      ctx.cleanup();
    }
  });

  it("keeps its image while the text around it changes", async () => {
    const { holders, loadImage } = host({ "a.png": OBJECT });
    const ctx = setup("Before\n\n![A](a.png)", { loadImage });
    try {
      await settle();
      const shown = ctx.textbox.querySelector(".dohc-image > img");
      ctx.setCaretAt(ctx.textbox.querySelector("p")!.firstChild!, 6);
      ctx.paste(" and after");
      expect(yDocToMarkdown(ctx.doc)).toContain("Before and after");
      expect(ctx.textbox.querySelector(".dohc-image > img")).toBe(shown);
      expect(holders).toHaveLength(1);
    } finally {
      ctx.cleanup();
    }
  });

  it("opens a shown image on a tap while reading, and places the caret while typing", async () => {
    const taps: string[] = [];
    const ctx = setup("![A](img/a.png) and text", {
      loadImage: host({ "img/a.png": OBJECT }).loadImage,
      onLinkTap: (href) => taps.push(href),
    });
    try {
      await settle();
      const shown = ctx.textbox.querySelector(".dohc-image > img")!;
      expect(tap(shown, "mousedown").defaultPrevented).toBe(true);
      expect(tap(shown, "click").defaultPrevented).toBe(true);
      expect(document.activeElement).not.toBe(ctx.textbox);
      expect(taps).toEqual(["img/a.png"]);
      ctx.editor.focus();
      tap(shown, "click");
      expect(taps).toEqual(["img/a.png"]);
    } finally {
      ctx.cleanup();
    }
  });

  it("opens a shown image from a read-only body, and not its alt text", async () => {
    const taps: string[] = [];
    const mount = document.createElement("div");
    document.body.append(mount);
    const { doc, body } = readNote("![A](a.png) ![B](b.png)");
    try {
      renderReadOnlyBody(mount, body, {
        label: "Note",
        loadImage: host({ "a.png": OBJECT }).loadImage,
        onLinkTap: (href) => taps.push(href),
      });
      await settle();
      tap(mount.querySelector(".dohc-image > img")!, "click");
      tap(mount.querySelectorAll(".dohc-image")[1]!, "click");
      expect(taps).toEqual(["a.png"]);
    } finally {
      doc.destroy();
      mount.remove();
    }
  });
});

describe("mountLiveBodyEditor on a note in format 2", () => {
  function sequenceNote(markdown: string, options: { editable?: boolean; doc?: Y.Doc } = {}) {
    const ctx = setup(markdown, options);
    const stored = new Y.Doc();
    Y.applyUpdate(stored, Y.encodeStateAsUpdate(ctx.doc));
    const refusals: unknown[] = [];
    ctx.doc.on("update", (update: Uint8Array) => refusals.push(liveEditRefusal(stored, update)));
    return { ...ctx, stored, refusals };
  }

  it("shows the note's text and writes typing, list toggles, Markdown shortcuts and a tick that the save takes", async () => {
    const ctx = sequenceNote("Item one");
    try {
      expect(ctx.textbox.textContent).toBe("Item one");
      ctx.setCaretAt(ctx.textbox.querySelector("p")!.firstChild!, 8);
      ctx.paste(" and two");
      expect(yDocToMarkdown(ctx.doc)).toBe("Item one and two\n");
      expect(ctx.editor.toggleBulletList()).toBe(true);
      expect(yDocToMarkdown(ctx.doc)).toBe("- Item one and two\n");
      expect(ctx.editor.toggleOrderedList()).toBe(true);
      expect(yDocToMarkdown(ctx.doc)).toBe("1. Item one and two\n");
      expect(ctx.editor.toggleTaskList()).toBe(true);
      expect(yDocToMarkdown(ctx.doc)).toBe("- [ ] Item one and two\n");
      const box = ctx.textbox.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
      box.checked = true;
      box.dispatchEvent(new Event("change"));
      expect(yDocToMarkdown(ctx.doc)).toBe("- [x] Item one and two\n");
      expect(ctx.editor.toggleTaskList()).toBe(true);
      expect(yDocToMarkdown(ctx.doc)).toBe("Item one and two\n");
      expect(ctx.refusals).toHaveLength(6);
      expect(ctx.refusals.every((refusal) => refusal === undefined)).toBe(true);
    } finally {
      ctx.cleanup();
    }

    const task = sequenceNote("");
    try {
      await task.typeTrigger("-", " ");
      await vi.waitFor(() => expect(task.textbox.querySelector("ul > li")).not.toBeNull());
      await task.typeTrigger("[x]", " ");
      await vi.waitFor(() =>
        expect(
          task.textbox.querySelector('li[data-type="taskItem"]')?.getAttribute("data-checked"),
        ).toBe("true"),
      );
      expect(yDocToMarkdown(task.doc)).toBe("- [x]\n");
      expect(task.refusals.length).toBeGreaterThan(0);
      expect(task.refusals.every((refusal) => refusal === undefined)).toBe(true);
    } finally {
      task.cleanup();
    }

    const rule = sequenceNote("");
    try {
      await rule.typeTrigger("---", " ");
      await vi.waitFor(() => expect(rule.textbox.querySelector("hr")).not.toBeNull());
      expect(yDocToMarkdown(rule.doc)).toContain("***");
      expect(rule.refusals.length).toBeGreaterThan(0);
      expect(rule.refusals.every((refusal) => refusal === undefined)).toBe(true);
    } finally {
      rule.cleanup();
    }
  });

  it.each([undefined, "<p>rich</p>"])(
    "writes punctuation in a pasted text of several paragraphs as text (HTML: %s)",
    (html) => {
      const ctx = sequenceNote("Path");
      try {
        ctx.setCaretAt(ctx.textbox.querySelector("p")!.firstChild!, 4);
        ctx.paste(" C:\\Users\n\nmid a*b*c\n\nfoo_bar *end*", html);
        expect(yDocToMarkdown(ctx.doc)).toBe(
          "Path C:\\Users\n\nmid a&#42;b&#42;c\n\nfoo_bar &#42;end&#42;\n",
        );
        expect(ctx.refusals.every((refusal) => refusal === undefined)).toBe(true);
      } finally {
        ctx.cleanup();
      }
    },
  );

  it("writes punctuation in pasted paragraphs as text when the paste starts inside inline code", () => {
    const ctx = sequenceNote("Say `xy`");
    try {
      ctx.setCaretAt(ctx.textbox.querySelector("code")!.firstChild!, 1);
      ctx.paste("*z*");
      expect(yDocToMarkdown(ctx.doc)).toBe("Say `x*z*y`\n");
      ctx.paste("first\n\n*a*\n\nb_c_");
      expect(yDocToMarkdown(ctx.doc)).toBe("Say `x*z*`first\n\n&#42;a&#42;\n\nb_c_`y`\n");
    } finally {
      ctx.cleanup();
    }
  });

  it("changes a list's kind without touching the punctuation or short links it holds", () => {
    const markdown = "- https://a.example/a_b and x_y\n";
    const reading = { linkSpelling: true, literalPunctuation: true };
    const ctx = sequenceNote(markdown, { doc: markdownToYDoc(markdown, reading) });
    try {
      ctx.setCaretAt(ctx.textbox.querySelector("li p")!.lastChild!, 2);
      expect(ctx.editor.toggleOrderedList()).toBe(true);
      expect(yDocToMarkdown(ctx.doc)).toBe("1. https://a.example/a_b and x_y\n");
    } finally {
      ctx.cleanup();
    }
  });

  it("writes pasted plain-text punctuation as text the relay takes, and undoes it whole", () => {
    const ctx = sequenceNote("Path");
    try {
      ctx.setCaretAt(ctx.textbox.querySelector("p")!.firstChild!, 4);
      ctx.paste(" C:\\Users a*b*c");
      expect(yDocToMarkdown(ctx.doc)).toBe("Path C:\\Users a&#42;b&#42;c\n");
      expect(ctx.refusals.length).toBeGreaterThan(0);
      expect(ctx.refusals.every((refusal) => refusal === undefined)).toBe(true);
      expect(ctx.editor.undo()).toBe(true);
      expect(yDocToMarkdown(ctx.doc)).toBe("Path\n");
    } finally {
      ctx.cleanup();
    }
  });

  it("takes Redo with nothing left to redo without bringing back a deleted paragraph", () => {
    const ctx = sequenceNote("Start line.\n\nDoomed block.\n\nEnd line.");
    try {
      const [, doomed, end] = ctx.textbox.querySelectorAll("p");
      ctx.editor.focus();
      const range = document.createRange();
      range.setStart(doomed!.firstChild!, 0);
      range.setEnd(end!.firstChild!, 0);
      window.getSelection()!.removeAllRanges();
      window.getSelection()!.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
      ctx.dispatchKey("Backspace");
      const edited = "Start line.\n\nEnd line.\n";
      expect(yDocToMarkdown(ctx.doc)).toBe(edited);

      ctx.dispatchKey("z", { ctrlKey: true, keyCode: 90 });
      expect(yDocToMarkdown(ctx.doc)).toContain("Doomed block.");
      ctx.dispatchKey("Z", { ctrlKey: true, shiftKey: true, keyCode: 90 });
      expect(yDocToMarkdown(ctx.doc)).toBe(edited);

      for (const [key, mods] of [
        ["z", { ctrlKey: true, shiftKey: true, keyCode: 90 }],
        ["Z", { ctrlKey: true, shiftKey: true, keyCode: 90 }],
        ["y", { ctrlKey: true, keyCode: 89 }],
      ] as const) {
        expect(ctx.dispatchKey(key, mods).defaultPrevented).toBe(true);
        expect(yDocToMarkdown(ctx.doc)).toBe(edited);
      }
      expect(ctx.refusals.every((refusal) => refusal === undefined)).toBe(true);
    } finally {
      ctx.cleanup();
    }
  });

  it("refuses to mount on a note in format 1", () => {
    const doc = oldFormatNote();
    const mount = document.createElement("div");
    try {
      expect(() =>
        mountLiveBodyEditor(mount, {
          doc,
          label: "Shared file editor",
          canEdit: () => true,
          edit: () => true,
        }),
      ).toThrow("older format");
      expect(mount.childElementCount).toBe(0);
    } finally {
      doc.destroy();
    }
  });

  it("adds no format-1 body to the note when it mounts", () => {
    const ctx = sequenceNote("Item one");
    try {
      expect(ctx.textbox.textContent).toBe("Item one");
      expect(ctx.doc.share.has("body")).toBe(false);
    } finally {
      ctx.cleanup();
    }
  });

  it("writes typing, Enter and list toggles in a browser that has no toSorted or toReversed", () => {
    const missing = ["toSorted", "toReversed"] as const;
    const kept = missing.map((name) => Object.getOwnPropertyDescriptor(Array.prototype, name)!);
    for (const name of missing) Reflect.deleteProperty(Array.prototype, name);
    const ctx = sequenceNote("Item one\n\nItem two");
    try {
      ctx.setCaretAt(ctx.textbox.querySelector("p")!.firstChild!, 8);
      ctx.paste(" and more");
      expect(yDocToMarkdown(ctx.doc)).toBe("Item one and more\n\nItem two\n");
      expect(ctx.editor.toggleBulletList()).toBe(true);
      expect(yDocToMarkdown(ctx.doc)).toBe("- Item one and more\n\nItem two\n");
      ctx.dispatchKey("Enter");
      ctx.paste("new");
      expect(yDocToMarkdown(ctx.doc)).toBe("- Item one and more\n- new\n\nItem two\n");
      expect(ctx.editor.toggleOrderedList()).toBe(true);
      expect(yDocToMarkdown(ctx.doc)).toBe("- Item one and more\n\n1. new\n\nItem two\n");
      expect(ctx.refusals.every((refusal) => refusal === undefined)).toBe(true);
    } finally {
      ctx.cleanup();
      missing.forEach((name, at) => Object.defineProperty(Array.prototype, name, kept[at]!));
    }
  });

  it("undoes and redoes from the toolbar, which says when each can", () => {
    const ctx = sequenceNote("Item one");
    try {
      const seen: LiveEditorToolbarState[] = [];
      ctx.editor.subscribeToolbar((state) => seen.push(state));
      expect(ctx.editor.getToolbarState().canUndo).toBe(false);
      ctx.setCaretAt(ctx.textbox.querySelector("p")!.firstChild!, 4);
      expect(ctx.editor.toggleBlockquote()).toBe(true);
      expect(seen.at(-1)?.canUndo).toBe(true);
      expect(ctx.editor.undo()).toBe(true);
      expect(yDocToMarkdown(ctx.doc)).toBe("Item one\n");
      expect(seen.at(-1)).toMatchObject({ canUndo: false, canRedo: true });
      expect(ctx.editor.redo()).toBe(true);
      expect(yDocToMarkdown(ctx.doc)).toBe("> Item one\n");
      expect(seen.at(-1)).toMatchObject({ canUndo: true, canRedo: false });
      expect(ctx.refusals.every((refusal) => refusal === undefined)).toBe(true);
    } finally {
      ctx.cleanup();
    }
  });

  it("writes nothing for Undo or Redo, by key or from the toolbar, while the page takes no edits", () => {
    const ctx = sequenceNote("Item one");
    try {
      ctx.setCaretAt(ctx.textbox.querySelector("p")!.firstChild!, 4);
      expect(ctx.editor.toggleBlockquote()).toBe(true);
      const refuses = (markdown: string) => {
        ctx.setEditable(false);
        const before = Y.encodeStateAsUpdate(ctx.doc);
        expect(ctx.editor.undo()).toBe(false);
        expect(ctx.editor.redo()).toBe(false);
        for (const [key, mods] of [
          ["z", { ctrlKey: true, keyCode: 90 }],
          ["Z", { ctrlKey: true, shiftKey: true, keyCode: 90 }],
          ["y", { ctrlKey: true, keyCode: 89 }],
        ] as const)
          ctx.dispatchKey(key, mods);
        expect(Y.encodeStateAsUpdate(ctx.doc)).toEqual(before);
        expect(yDocToMarkdown(ctx.doc)).toBe(markdown);
        ctx.setEditable(true);
      };
      refuses("> Item one\n");
      expect(ctx.editor.undo()).toBe(true);
      refuses("Item one\n");
    } finally {
      ctx.cleanup();
    }
  });
});

describe("mountLiveBodyEditor with a change from someone else", () => {
  it("keeps a caret the browser moved just before the change arrived", () => {
    const here = setup("Alpha line\n\nBravo line\n\nCharlie line\n");
    const elsewhere = new Y.Doc();
    Y.applyUpdate(elsewhere, Y.encodeStateAsUpdate(here.doc));
    const there = setup("", { doc: elsewhere });
    const held: Uint8Array[] = [];
    elsewhere.on("update", (update: Uint8Array) => held.push(update));
    try {
      there.setCaretAt(there.textbox.querySelector("p")!.firstChild!, 10);
      there.paste(" Z");
      const [, bravo, charlie] = here.textbox.querySelectorAll("p");
      here.setCaretAt(charlie!.firstChild!, 12);

      window.getSelection()!.collapse(bravo!.firstChild!, 0);
      for (const update of held) Y.applyUpdate(here.doc, update);
      document.dispatchEvent(new Event("selectionchange"));
      here.dispatchKey("Backspace");

      expect(yDocToMarkdown(here.doc)).toBe("Alpha line ZBravo line\n\nCharlie line\n");
    } finally {
      there.cleanup();
      here.cleanup();
    }
  });

  it("keeps typing the editor has not read yet when the change arrives", async () => {
    const here = setup("Alpha line\n\nBravo line\n\nCharlie line\n");
    const elsewhere = new Y.Doc();
    Y.applyUpdate(elsewhere, Y.encodeStateAsUpdate(here.doc));
    const there = setup("", { doc: elsewhere });
    const held: Uint8Array[] = [];
    elsewhere.on("update", (update: Uint8Array) => held.push(update));
    try {
      there.setCaretAt(there.textbox.querySelector("p")!.firstChild!, 10);
      there.paste(" Z");
      const charlie = here.textbox.querySelectorAll("p")[2]!.firstChild as Text;
      here.setCaretAt(charlie, 12);

      charlie.data += "X";
      window.getSelection()!.collapse(charlie, 13);
      for (const update of held) Y.applyUpdate(here.doc, update);

      await vi.waitFor(() =>
        expect(yDocToMarkdown(here.doc)).toBe("Alpha line Z\n\nBravo line\n\nCharlie lineX\n"),
      );
    } finally {
      there.cleanup();
      here.cleanup();
    }
  });

  it("keeps a caret moved right after Enter when the change arrives", () => {
    const here = setup("Alpha line\n\nBravo line\n\nCharlie line\n");
    const elsewhere = new Y.Doc();
    Y.applyUpdate(elsewhere, Y.encodeStateAsUpdate(here.doc));
    const there = setup("", { doc: elsewhere });
    const held: Uint8Array[] = [];
    elsewhere.on("update", (update: Uint8Array) => held.push(update));
    try {
      there.setCaretAt(there.textbox.querySelector("p")!.firstChild!, 10);
      there.paste(" Z");
      const charlie = here.textbox.querySelectorAll("p")[2]!.firstChild!;
      here.setCaretAt(charlie, 12);
      here.dispatchKey("Enter", { keyCode: 13 });

      window.getSelection()!.collapse(charlie, 0);
      for (const update of held) Y.applyUpdate(here.doc, update);
      document.dispatchEvent(new Event("selectionchange"));
      here.dispatchKey("Backspace");

      expect(yDocToMarkdown(here.doc)).toBe("Alpha line Z\n\nBravo lineCharlie line\n");
    } finally {
      there.cleanup();
      here.cleanup();
    }
  });

  const unmoved = (event: Event) => event.stopImmediatePropagation();

  it("keeps an edit that left the caret in place when the change arrives", async () => {
    const here = setup("Alpha line\n\nBravo line\n\nCharlie line\n");
    const elsewhere = new Y.Doc();
    Y.applyUpdate(elsewhere, Y.encodeStateAsUpdate(here.doc));
    const there = setup("", { doc: elsewhere });
    const held: Uint8Array[] = [];
    elsewhere.on("update", (update: Uint8Array) => held.push(update));
    try {
      there.setCaretAt(there.textbox.querySelector("p")!.firstChild!, 10);
      there.paste(" Z");
      const charlie = here.textbox.querySelectorAll("p")[2]!.firstChild as Text;
      here.setCaretAt(charlie, 12);

      document.addEventListener("selectionchange", unmoved, true);
      charlie.replaceData(10, 1, "m");
      for (const update of held) Y.applyUpdate(here.doc, update);

      await vi.waitFor(() =>
        expect(yDocToMarkdown(here.doc)).toBe("Alpha line Z\n\nBravo line\n\nCharlie lime\n"),
      );
    } finally {
      document.removeEventListener("selectionchange", unmoved, true);
      there.cleanup();
      here.cleanup();
    }
  });
});
