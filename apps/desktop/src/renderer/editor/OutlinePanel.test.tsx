// @vitest-environment jsdom
import { render, cleanup, waitFor } from "@testing-library/react";
import { Editor, Extension } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import { afterEach, expect, it, vi } from "vitest";
import { makeHeadingFlashPlugin, OutlinePanel } from "./OutlinePanel";
import { extractOutline } from "./outline";
import { doc, schema } from "./testDocs";
import { scrollToPlace } from "./scrollToPlace";

vi.mock("./scrollToPlace", () => ({ scrollToPlace: vi.fn() }));
afterEach(cleanup);

it("uses the displayed label or target for links in headings", () => {
  const heading = schema.node("heading", { level: 2 }, [
    schema.node("wikilink", { target: "Projects", label: "Plans" }),
    schema.text(" and "),
    schema.node("wikilink", { target: "Notes" }),
  ]);
  expect(extractOutline(doc(heading))).toEqual([{ level: 2, text: "Plans and Notes", pos: 0 }]);
});

it("reveals the requested heading after an empty heading", async () => {
  const editor = new Editor({
    extensions: [
      StarterKit.configure({ trailingNode: false }),
      Extension.create({
        name: "testHeadingFlash",
        addProseMirrorPlugins: () => [makeHeadingFlashPlugin()],
      }),
    ],
    content: "<h1></h1><h2>Plans</h2>",
  });
  try {
    render(
      <OutlinePanel
        editor={editor}
        containerRef={{ current: null }}
        headingTarget={{ anchor: "plans", nonce: 1 }}
      />,
    );
    await waitFor(() =>
      expect(vi.mocked(scrollToPlace).mock.calls[0]?.[0].textContent).toBe("Plans"),
    );
  } finally {
    cleanup();
    editor.destroy();
  }
});
