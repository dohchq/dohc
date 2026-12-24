// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { parseRichdocMarkdown } from "@dohc/ydoc-projection";
import { afterEach, expect, it, vi } from "vitest";
import { CanvasFooter, clipBrowserToNote, createMarkdown, pasteOnCanvas } from "./CanvasFooter";
import { holdTypeAhead, takeTypeAhead, type TypeAheadHold } from "./typeAhead";
import type { CanvasContext } from "./types";

afterEach(() => {
  cleanup();
  // A press ends any hold a test left.
  fireEvent.pointerDown(document.body);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function context(
  createWorkspaceFile: (input: { relativePath: string }) => Promise<{ path: string }>,
) {
  vi.stubGlobal("dohcDesktop", { platform: "darwin", createWorkspaceFile });
  return {
    workspaceId: "ws",
    folder: "canvas-1",
    files: [],
    folders: [],
    open: vi.fn(),
    refresh: vi.fn(),
    report: vi.fn(),
  } as unknown as CanvasContext & { open: ReturnType<typeof vi.fn> };
}

it("pastes filenames, line breaks and formatting as plain text", async () => {
  const create = vi.fn(async ({ relativePath }: { relativePath: string }) => ({
    path: relativePath,
  }));
  const ctx = context(create);
  await pasteOnCanvas(ctx, "plan.md", []);
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ initialText: "plan\\.md" }));
  await pasteOnCanvas(ctx, "# Shopping\r\n* apples\r\n* milk", []);
  const input = create.mock.lastCall![0] as { initialText?: string };
  const body = parseRichdocMarkdown(input.initialText!);
  expect(body.content?.[0]?.content?.filter((node) => node.type === "hardBreak")).toHaveLength(2);
});

it.each([
  "    foo.bar()",
  "Price\n===\n$15",
  "$x$",
  "$$x$$",
  "$a_b$",
  "\t* apples\n    # oranges",
  "==hello==",
  "one\n\nthree",
])("keeps plain pasted text intact: %s", async (text) => {
  const create = vi.fn(async ({ relativePath }: { relativePath: string }) => ({
    path: relativePath,
  }));
  await pasteOnCanvas(context(create), text, []);
  const input = create.mock.lastCall![0] as { initialText?: string };
  const doc = parseRichdocMarkdown(input.initialText!);
  expect(doc.content?.map((node) => node.type)).toEqual(["paragraph"]);
  expect(
    doc
      .content![0]!.content?.map((node) => {
        expect(node.marks?.length ?? 0).toBe(0);
        return node.type === "hardBreak" ? "\n" : (node.text ?? node.attrs?.value);
      })
      .join(""),
  ).toBe(text);
});

it.each(["\n", "\r\n\r\n", "\n\n\n"])(
  "keeps trailing line endings without adding text: %j",
  async (ending) => {
    const create = vi.fn(
      async ({ relativePath }: { relativePath: string; initialText?: string }) => ({
        path: relativePath,
      }),
    );
    await pasteOnCanvas(context(create), "Order 102" + ending, []);
    const markdown = create.mock.lastCall![0].initialText!;
    expect(markdown).toBe("Order 102" + ending.replaceAll("\r", ""));
    expect(parseRichdocMarkdown(markdown).content?.[0]?.content).toEqual([
      { type: "text", text: "Order 102" },
    ]);
  },
);

it("names a new note from what its folder holds now, not only from the files listed", async () => {
  const create = vi.fn(async ({ relativePath }: { relativePath: string }) => ({
    path: relativePath,
  }));
  const ctx = { ...context(create), files: [{ path: "canvas-1/Plan.md" }] } as never;
  const files = ["untitled", "Untitled 2"].map((name) => ({ path: `canvas-1/${name}.md` }));
  const listWorkspaceFiles = vi.fn(async (_input: unknown) => ({ files, folders: [] }));
  vi.stubGlobal("dohcDesktop", {
    platform: "linux",
    createWorkspaceFile: create,
    listWorkspaceFiles,
  });
  await createMarkdown(ctx);
  expect(create.mock.calls.map(([input]) => input.relativePath)).toEqual([
    "canvas-1/Untitled 3.md",
  ]);
  expect(listWorkspaceFiles).toHaveBeenCalledWith({ workspaceId: "ws", folderPath: "canvas-1" });
});

function type(text: string) {
  for (const key of text) fireEvent.keyDown(document.body, { key });
}

it("keeps what is typed while a new note is created, away from the canvas", async () => {
  let created!: (file: { path: string }) => void;
  const ctx = context(() => new Promise((resolve) => (created = resolve)));
  const canvas = vi.fn();
  window.addEventListener("keydown", canvas);
  try {
    const creating = createMarkdown(ctx);
    type("Pick");
    fireEvent.keyDown(document.body, { key: "x" });
    fireEvent.keyDown(document.body, { key: "Backspace" });
    fireEvent.keyDown(document.body, { key: "k", metaKey: true });
    type(" up");
    await vi.waitFor(() => expect(created).toBeDefined());
    created({ path: "canvas-1/Untitled.md" });
    await creating;
    expect(ctx.open).toHaveBeenCalledWith(
      { kind: "file", path: "canvas-1/Untitled.md" },
      undefined,
      "edit",
      expect.anything(),
    );
    const hold = ctx.open.mock.calls[0]![3] as TypeAheadHold;
    // The editor is still loading, so typing still waits for it.
    type(" prints");
    expect(canvas.mock.calls.map(([event]) => (event as KeyboardEvent).key)).toEqual(["k"]);
    expect(takeTypeAhead(hold)).toBe("Pick up prints");
    type("!");
    expect(canvas).toHaveBeenCalledTimes(2);
  } finally {
    window.removeEventListener("keydown", canvas);
  }
});

it("starts a note with its text where asked, and clips a web page to a note citing it", async () => {
  const create = vi.fn(async ({ relativePath }: { relativePath: string }) => ({
    path: relativePath,
  }));
  const ctx = context(create);
  await createMarkdown(ctx, { title: "Plan", initialText: "# Plan\n", at: { x: 5, y: 6 } });
  expect(create).toHaveBeenLastCalledWith(
    expect.objectContaining({ relativePath: "canvas-1/Plan.md", initialText: "# Plan\n" }),
  );
  expect(ctx.open).toHaveBeenLastCalledWith(
    { kind: "file", path: "canvas-1/Plan.md" },
    { x: 5, y: 6 },
    "edit",
    expect.anything(),
  );
  fireEvent.pointerDown(document.body);
  await clipBrowserToNote(ctx, { url: "https://example.com/a?b=1", title: "  A/B:  test " });
  expect(create).toHaveBeenLastCalledWith(
    expect.objectContaining({
      relativePath: "canvas-1/A B test.md",
      initialText: "# A/B\\: test\n\nSource: <https://example.com/a?b=1>\n",
    }),
  );
  fireEvent.pointerDown(document.body);
  await clipBrowserToNote(ctx, { url: "https://example.com/", selectionText: "Quoted" });
  expect(create).toHaveBeenLastCalledWith(
    expect.objectContaining({
      relativePath: "canvas-1/example.com.md",
      initialText: "# example\\.com\n\nSource: <https://example.com/>\n\n> Quoted\n",
    }),
  );
});

it("clips a page's words as plain text under a name that fits on disk", async () => {
  const create = vi.fn(async (input: { relativePath: string }) => ({ path: input.relativePath }));
  const ctx = context(create);
  const clip = async (title: string, selectionText?: string) => {
    fireEvent.pointerDown(document.body);
    await clipBrowserToNote(ctx, { url: "https://example.com/", title, selectionText });
    return create.mock.lastCall![0] as { relativePath: string; initialText: string };
  };
  const clipped = await clip(
    "![x](https://t.example/p.png) [text](https://evil.example) <b>*Hi*</b>",
    "a\r\nhttps://bare.example/path me@evil.example\r1. item `c` _u_ # h & ~s~",
  );
  expect(clipped.initialText).toBe(
    "# \\!\\[x\\]\\(https\\://t\\.example/p\\.png\\) \\[text\\]\\(https\\://evil\\.example\\) \\<b\\>\\*Hi\\*\\</b\\>\n\n" +
      "Source: <https://example.com/>\n\n" +
      "> a\n" +
      "> https\\://bare\\.example/path me\\@evil\\.example\n" +
      "> 1\\. item \\`c\\` \\_u\\_ \\# h \\& \\~s\\~\n",
  );
  // Real Markdown parser check: only the intentional Source link becomes a link; no lists, images, or injected links.
  const links: string[] = [];
  const types = new Set<string>();
  const walk = (node: ReturnType<typeof parseRichdocMarkdown>) => {
    if (node.type) types.add(node.type);
    for (const mark of node.marks ?? [])
      if (mark.type === "link") links.push(String(mark.attrs?.href));
    for (const child of node.content ?? []) walk(child);
  };
  walk(parseRichdocMarkdown(clipped.initialText));
  expect(links).toEqual(["https://example.com/"]);
  expect(types.has("orderedList")).toBe(false);
  expect(types.has("bulletList")).toBe(false);
  expect(types.has("image")).toBe(false);
  expect((await clip("#1 Issue#2")).relativePath).toBe("canvas-1/1 Issue 2.md");
  expect((await clip(".env")).relativePath).toBe("canvas-1/env.md");
  expect((await clip("...")).relativePath).toBe("canvas-1/Untitled.md");
  expect((await clip("漢".repeat(150))).relativePath).toBe(`canvas-1/${"漢".repeat(60)}.md`);
  expect((await clip("😀".repeat(100))).relativePath).toBe(`canvas-1/${"😀".repeat(45)}.md`);
});

it("lets go of typing when creation fails, after a press elsewhere, in a field, or after five seconds", async () => {
  vi.useFakeTimers();
  const failing = context(async () => {
    throw new Error("disk full");
  });
  await createMarkdown(failing);
  expect(failing.report).toHaveBeenCalledOnce();
  expect(fireEvent.keyDown(document.body, { key: "a" })).toBe(true);

  const ctx = context(() => new Promise(() => undefined));
  void createMarkdown(ctx);
  expect(fireEvent.keyDown(document.body, { key: "a" })).toBe(false);
  fireEvent.pointerDown(document.body);
  expect(fireEvent.keyDown(document.body, { key: "b" })).toBe(true);

  // Search opened meanwhile: its field gets what is typed there.
  void createMarkdown(ctx);
  const search = document.body.appendChild(document.createElement("input"));
  expect(fireEvent.keyDown(search, { key: "d" })).toBe(true);
  expect(fireEvent.keyDown(document.body, { key: "e" })).toBe(true);
  search.remove();

  void createMarkdown(ctx);
  vi.advanceTimersByTime(5_000);
  expect(fireEvent.keyDown(document.body, { key: "c" })).toBe(true);
});

it("lets no earlier note take or end a newer note's typing", async () => {
  let fail!: (error: Error) => void;
  const earlier = context(() => new Promise((_, reject) => (fail = reject)));
  const creating = createMarkdown(earlier);
  const older = holdTypeAhead();
  const newer = holdTypeAhead();
  type("Pi");
  expect(takeTypeAhead(older)).toBe("");
  await vi.waitFor(() => expect(fail).toBeDefined());
  fail(new Error("disk full"));
  await creating;
  type("ck");
  expect(takeTypeAhead(newer)).toBe("Pick");
});

it("tells a note placed after a newer one started that the newer one takes focus", async () => {
  let created!: (file: { path: string }) => void;
  const ctx = context(() => new Promise((resolve) => (created = resolve)));
  const creating = createMarkdown(ctx);
  const newer = holdTypeAhead();
  await vi.waitFor(() => expect(created).toBeDefined());
  created({ path: "canvas-1/Untitled.md" });
  await creating;
  expect((ctx.open.mock.calls[0]![3] as TypeAheadHold).replaced).toBe(true);
  expect(newer.replaced).toBe(false);
});

it("tells an earlier note it was replaced even when a press ended its typing first", () => {
  const older = holdTypeAhead();
  // Clicking Markdown again presses before the newer note asks for typing.
  fireEvent.pointerDown(document.body);
  const newer = holdTypeAhead();
  expect(older.replaced).toBe(true);
  expect(newer.replaced).toBe(false);
});

const tabs = ["Shop", "Print fair", "Stock"].map((title) => ({
  id: title,
  title,
  style: "Paper" as const,
  pinned: false,
  actions: () => [],
}));

// jsdom has no layout, so tests call what the tab row's ResizeObserver would.
const resizes: (() => void)[] = [];
function observeResizes() {
  resizes.length = 0;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resizes.push(callback);
      }
      observe() {}
      disconnect() {}
    },
  );
}

function setup(focusMode = false, canvases = tabs) {
  // jsdom has no layout to scroll the current tab into.
  const scrollIntoView = vi.fn();
  Element.prototype.scrollIntoView = scrollIntoView;
  observeResizes();
  render(
    <CanvasFooter
      ctx={{ title: "Shop" } as CanvasContext}
      id="Shop"
      tabs={canvases}
      picker={null}
      createLabel="New canvas"
      moveCanvas={vi.fn()}
      select={vi.fn()}
      create={vi.fn()}
      creating={false}
      add={vi.fn()}
      expanded={false}
      focusMode={focusMode}
      toggleFocus={vi.fn()}
    >
      {null}
    </CanvasFooter>,
  );
  return { nav: screen.getByRole("navigation", { name: "Open canvases" }), scrollIntoView };
}

it("shows the current tab and New canvas from the first canvas", () => {
  const { nav } = setup(false, tabs.slice(0, 1));
  expect(nav.querySelector('[aria-current="page"]')?.textContent).toBe("Shop");
  expect(screen.getByRole("button", { name: "New canvas" })).toBeTruthy();
});

it("scrolls an overflowing tab row sideways with a mouse wheel", () => {
  const { nav } = setup();
  Object.defineProperties(nav, {
    scrollWidth: { value: 900, configurable: true },
    clientWidth: { value: 300, configurable: true },
  });
  expect(fireEvent.wheel(nav, { deltaY: 120 })).toBe(false);
  expect(nav.scrollLeft).toBe(120);
  // A trackpad's sideways swipe already scrolls the row.
  expect(fireEvent.wheel(nav, { deltaX: 40, deltaY: 10 })).toBe(true);
  expect(nav.scrollLeft).toBe(120);
  Object.defineProperty(nav, "scrollWidth", { value: 300 });
  expect(fireEvent.wheel(nav, { deltaY: 120 })).toBe(true);
});

it("keeps the current tab in view when the tab row narrows, unless the strip is in use", () => {
  const { nav, scrollIntoView } = setup(true);
  const resize = () => {
    scrollIntoView.mockClear();
    for (const callback of resizes) callback();
  };
  resize();
  expect(scrollIntoView).toHaveBeenCalledOnce();
  expect(scrollIntoView.mock.contexts[0]).toBe(screen.getByRole("button", { name: "Shop" }));
  const strip = nav.closest(".cv-strip")!;
  vi.spyOn(strip, "matches").mockImplementation((selector) => selector === ":hover");
  resize();
  expect(scrollIntoView).not.toHaveBeenCalled();
});

it("keeps the drop marker while dragging over a tab's own label", () => {
  setup();
  const [shop, fair] = screen.getAllByRole("button", { name: /Shop|Print fair/ });
  fireEvent.dragStart(shop!, { dataTransfer: { effectAllowed: "" } });
  fireEvent.dragOver(fair!);
  expect(fair!.dataset.drop).toBe("after");
  // jsdom has no DragEvent, so send one that keeps its relatedTarget.
  const leave = (to: Element | null) =>
    fireEvent(fair!, new MouseEvent("dragleave", { bubbles: true, relatedTarget: to }));
  leave(fair!.querySelector("span"));
  expect(fair!.dataset.drop).toBe("after");
  leave(document.body);
  expect(fair!.dataset.drop).toBeUndefined();
});

it("opens Rename for the canvas whose tab is double-clicked", () => {
  const renamed = tabs.map((tab) => ({
    ...tab,
    rename: vi.fn(),
  }));
  observeResizes();
  Element.prototype.scrollIntoView = vi.fn();
  render(
    <CanvasFooter
      ctx={{ title: "Shop" } as CanvasContext}
      id="Shop"
      tabs={renamed.map((tab) => ({
        ...tab,
        actions: () => [
          { id: "pin", label: "Pin", onSelect: vi.fn() },
          "separator" as const,
          { id: "rename", label: "Rename", onSelect: tab.rename },
        ],
      }))}
      picker={null}
      createLabel="New canvas"
      moveCanvas={vi.fn()}
      select={vi.fn()}
      create={vi.fn()}
      creating={false}
      add={vi.fn()}
      expanded={false}
      focusMode={false}
      toggleFocus={vi.fn()}
    >
      {null}
    </CanvasFooter>,
  );
  fireEvent.doubleClick(screen.getByRole("button", { name: "Print fair" }));
  expect(renamed[1]!.rename).toHaveBeenCalledOnce();
  expect(renamed[0]!.rename).not.toHaveBeenCalled();
});

it("scrolls the current tab back into view when the focus-mode strip collapses", async () => {
  const actions = [{ id: "rename", label: "Rename", onSelect: vi.fn() }];
  const menuTabs = tabs.map((tab) => ({ ...tab, actions: () => actions }));
  const scrollIntoView = vi.fn();
  Element.prototype.scrollIntoView = scrollIntoView;
  observeResizes();
  const view = (pickerOpen: boolean) => (
    <CanvasFooter
      ctx={{ title: "Shop" } as CanvasContext}
      id="Shop"
      tabs={menuTabs}
      picker={
        <>
          <button type="button" aria-label="All canvases" aria-expanded={pickerOpen}>
            All
          </button>
          {pickerOpen && <input aria-label="Filter canvases" />}
        </>
      }
      createLabel="New canvas"
      moveCanvas={vi.fn()}
      select={vi.fn()}
      create={vi.fn()}
      creating={false}
      add={vi.fn()}
      expanded={false}
      focusMode
      toggleFocus={vi.fn()}
    >
      {null}
    </CanvasFooter>
  );
  const { rerender } = render(view(false));
  const strip = screen.getByRole("navigation", { name: "Open canvases" }).closest(".cv-strip")!;
  // Mouse focus on another strip button does not match :focus-visible, so leaving collapses and reveals.
  const pickerButton = screen.getByRole("button", { name: "All canvases" });
  const origPickerMatches = pickerButton.matches.bind(pickerButton);
  vi.spyOn(pickerButton, "matches").mockImplementation(
    (selector: string) => selector !== ":focus-visible" && origPickerMatches(selector),
  );
  pickerButton.focus();
  scrollIntoView.mockClear();
  fireEvent.pointerLeave(strip);
  expect(scrollIntoView).toHaveBeenCalledOnce();
  // Keyboard (:focus-visible) focus on another tab keeps it in view until focus leaves the strip.
  scrollIntoView.mockClear();
  const fair = screen.getByRole("button", { name: "Print fair" });
  const origMatches = fair.matches.bind(fair);
  vi.spyOn(fair, "matches").mockImplementation(
    (selector: string) => selector === ":focus-visible" || origMatches(selector),
  );
  fair.focus();
  fireEvent.pointerLeave(strip);
  expect(scrollIntoView).not.toHaveBeenCalled();
  fireEvent.blur(fair, { relatedTarget: pickerButton });
  expect(scrollIntoView).not.toHaveBeenCalled();
  fireEvent.blur(fair, { relatedTarget: document.body });
  expect(scrollIntoView).toHaveBeenCalledOnce();
  // Escape from a tab's context menu returns keyboard focus to that tab instead of scrolling it away.
  fireEvent.contextMenu(fair, { clientX: 20, clientY: 20 });
  const item = screen.getByRole("menuitem", { name: "Rename", hidden: true });
  item.focus();
  scrollIntoView.mockClear();
  fireEvent.keyDown(item, { key: "Escape" });
  expect(screen.queryByRole("menu", { hidden: true })).toBeNull();
  await Promise.resolve();
  expect(document.activeElement).toBe(fair);
  expect(scrollIntoView).not.toHaveBeenCalled();
  // Dismissing the menu by clicking outside leaves no :focus-visible in the strip and reveals the current tab.
  vi.spyOn(fair, "matches").mockImplementation(
    (selector: string) => selector !== ":focus-visible" && origMatches(selector),
  );
  fireEvent.contextMenu(fair, { clientX: 20, clientY: 20 });
  scrollIntoView.mockClear();
  fireEvent.pointerDown(document.body);
  expect(screen.queryByRole("menu", { hidden: true })).toBeNull();
  await Promise.resolve();
  expect(scrollIntoView).toHaveBeenCalledOnce();
  // Closing an open All canvases popover whose input unmounts without blur reveals the current tab too.
  rerender(view(true));
  screen.getByRole("textbox", { name: "Filter canvases" }).focus();
  scrollIntoView.mockClear();
  fireEvent.pointerLeave(strip);
  expect(scrollIntoView).not.toHaveBeenCalled();
  rerender(view(false));
  await Promise.resolve();
  expect(scrollIntoView).toHaveBeenCalledOnce();
});
