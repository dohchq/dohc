// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { stubEditorLayout } from "./editorLayout.testSupport";
import { Editor } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import { Markdown } from "@tiptap/markdown";
import type { JSONContent } from "@tiptap/core";
import { desktopMarkdownExtensions } from "./extensions";
import { applyWikilinkPick, WikilinkPicker } from "./WikilinkPicker";
import type { WikilinkFile } from "./wikilinkPlugin";

// The editor's plugins and node views measure layout, which jsdom lacks.
beforeEach(stubEditorLayout);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function makeEditor(markdown: string): Editor {
  return new Editor({
    element: document.createElement("div"),
    extensions: [
      StarterKit.configure({ trailingNode: false }),
      ...desktopMarkdownExtensions,
      Markdown.configure({ indentation: { style: "space", size: 2 } }),
    ],
    content: markdown,
    contentType: "markdown",
  });
}

function firstWikilinkNode(json: JSONContent): JSONContent | undefined {
  return json.content?.[0]?.content?.find((n) => n.type === "wikilink");
}

function options() {
  return screen.queryAllByRole("option").map((row) => row.getAttribute("aria-label"));
}

it("ranks prefixes in locale order as the query grows and shrinks, then picks from a replaced list", () => {
  const editor = makeEditor("@pro");
  editor.commands.setTextSelection(5);
  const names = [
    "東京",
    "Café",
    "Cafe\u0301",
    "Å",
    ...Array.from({ length: 15 }, (_, i) => String(i)),
  ];
  const pages = Object.freeze(names.map((name) => ({ path: `Project ${name}.MD` })).reverse());
  const picker = (query: string, list: readonly WikilinkFile[] = pages) => (
    <WikilinkPicker
      state={{ active: true, from: 1, query }}
      files={list}
      view={editor.view}
      mention
      onDismiss={vi.fn()}
    />
  );
  const top = pages
    .toSorted((a, b) => a.path.localeCompare(b.path))
    .slice(0, 12)
    .map((file) => file.path.slice(0, -3));
  const view = render(picker(""));
  expect(options()).toEqual(top);
  view.rerender(picker("pro"));
  expect(options()).toEqual(top);
  view.rerender(picker(" PROJECT CAFÉ "));
  expect(options()).toEqual(["Project Café"]);
  view.rerender(picker("project missing"));
  expect(options()).toEqual([]);
  view.rerender(picker("pro"));
  expect(options()).toEqual(top);

  // A late title beats even a full menu of leaf prefixes.
  view.rerender(picker("pro", [...pages, { path: "Z.md", title: "Proposal", link: "/Z" }]));
  expect(options()).toEqual(["Proposal Z", ...top.slice(0, 11)]);
  fireEvent.keyDown(window, { key: "Enter" });
  expect(firstWikilinkNode(editor.getJSON())?.attrs).toMatchObject({
    target: "/Z",
    label: "Proposal",
  });
  editor.destroy();
});

it("keeps title, leaf, folder and typo tiers and preserves input order for equivalent paths", () => {
  const editor = makeEditor("[[project");
  render(
    <WikilinkPicker
      state={{ active: true, from: 1, query: "project" }}
      files={[
        { path: "Project/Plan.md" },
        { path: "My Project.md" },
        { path: "A.md", title: "All projects" },
        { path: "Proejct.md" },
        { path: "Project Cafe\u0301.md" },
        { path: "Project Café.md" },
        { path: "Z.md", title: "Project brief" },
        { path: "P-r-o-j-e-c-t.md" },
      ]}
      view={editor.view}
      onDismiss={vi.fn()}
    />,
  );
  expect(options()).toEqual([
    "Project brief Z",
    "Project Cafe\u0301",
    "Project Café",
    "All projects A",
    "My Project",
    "Plan Project/Plan",
    "Proejct",
  ]);
  editor.destroy();
});

it("keeps a mention's label even when it matches the target", () => {
  const editor = makeEditor("@road");
  editor.commands.setTextSelection(editor.state.doc.content.size - 1);
  applyWikilinkPick(editor.view, 1, { path: "notes/Roadmap.md", link: "Roadmap" }, true);
  expect(editor.getMarkdown()).toBe("[[Roadmap|Roadmap]]");
  editor.destroy();
});

it("omits a display label that would close the link early or exceed the engine's span", () => {
  for (const title of ["Packing [2]", "x".repeat(490)]) {
    const editor = makeEditor("[[Pack");
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    applyWikilinkPick(editor.view, 1, { path: "notes/Packing [2].md", title });
    expect(editor.getMarkdown()).toBe("[[notes/Packing %5B2%5D.md]]");
    editor.destroy();
  }
});
