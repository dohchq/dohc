// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { Editor, Extension } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import { afterEach, expect, it, vi } from "vitest";
import { makeHeadingFlashPlugin, OutlinePanel } from "./OutlinePanel";
import { extractOutline } from "./outline";
import { doc, schema } from "./testDocs";
import { scrollToPlace } from "./scrollToPlace";

vi.mock("./scrollToPlace", () => ({ scrollToPlace: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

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

it("tracks the active heading only while the outline is shown", async () => {
  const observers = new Map<Element, (width: number) => void>();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) {
        observers.set(target, (width) =>
          this.callback(
            [{ target, contentRect: { width } } as unknown as ResizeObserverEntry],
            this as unknown as ResizeObserver,
          ),
        );
      }
      disconnect() {}
    },
  );
  const frame = () => act(() => new Promise<void>((done) => requestAnimationFrame(() => done())));
  const editor = new Editor({ extensions: [StarterKit], content: "<h1>One</h1><h2>Two</h2>" });
  const containerRef = { current: null as HTMLDivElement | null };
  try {
    const view = render(
      <div data-testid="scroll" style={{ overflowY: "auto" }}>
        <div ref={containerRef}>
          <OutlinePanel editor={editor} containerRef={containerRef} />
        </div>
      </div>,
    );
    const scroll = view.getByTestId("scroll");
    const measure = vi.spyOn(scroll, "getBoundingClientRect");
    const outline = view.getByLabelText("Document outline");
    const active = () => outline.querySelector('[aria-current="true"]')?.textContent;

    act(() => void editor.commands.insertContentAt(editor.state.doc.content.size, "<p>x</p>"));
    scroll.dispatchEvent(new Event("scroll"));
    await frame();
    expect(measure).not.toHaveBeenCalled();
    expect(active()).toBeUndefined();

    act(() => observers.get(outline)!(22));
    await frame();
    expect(active()).toBe("One");

    act(() => observers.get(outline)!(0));
    measure.mockClear();
    scroll.dispatchEvent(new Event("scroll"));
    await frame();
    expect(measure).not.toHaveBeenCalled();
  } finally {
    cleanup();
    editor.destroy();
  }
});
