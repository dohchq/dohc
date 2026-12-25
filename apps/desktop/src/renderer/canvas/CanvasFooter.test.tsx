// @vitest-environment jsdom
import { cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { parseRichdocMarkdown } from "@dohc/ydoc-projection";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { noteOpenVersion } from "../documentVersionKey";
import { draftFilesForTests } from "../orphanedDraftFiles.testHarness";
import {
  atRiskOrphanedDraftIds,
  dismissOrphanedDraft,
  useAllOrphanedDrafts,
} from "../orphanedDrafts";
import {
  hasPendingEditorDrafts,
  saveDraftsBeforeVersionChange,
  settlePendingEditorDrafts,
} from "../pendingEditorDrafts";
import { CanvasFooter, clipBrowserToNote, createMarkdown, pasteOnCanvas } from "./CanvasFooter";
import {
  holdTypeAhead,
  isTypingAhead,
  refuseTypeAhead,
  takeTypeAhead,
  type TypeAheadHold,
} from "./typeAhead";
import type { CanvasContext } from "./types";
import type { MenuEntry } from "../ui/Menu";

const setAside = () =>
  renderHook(() => useAllOrphanedDrafts()).result.current.map(({ workspaceId, path, draft }) => ({
    path,
    text: draft.text,
    versionId: draft.versionId,
    dismiss: () => dismissOrphanedDraft(workspaceId, path, draft.id),
  }));

afterEach(() => {
  cleanup();
  // A press ends any hold a test left.
  fireEvent.pointerDown(document.body);
  for (const { dismiss } of setAside()) void dismiss();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const drafts = draftFilesForTests();
const DESKTOP = { platform: "darwin", ...drafts.calls };
beforeEach(() => vi.stubGlobal("dohcDesktop", DESKTOP));

function context(
  createWorkspaceFile: (input: { relativePath: string }) => Promise<{ path: string }>,
) {
  vi.stubGlobal("dohcDesktop", { ...DESKTOP, createWorkspaceFile });
  return {
    workspaceId: "ws",
    folder: "canvas-1",
    files: [],
    folders: [],
    open: vi.fn(),
    refresh: vi.fn(),
    report: vi.fn(),
    refuseAdd: vi.fn(),
  } as unknown as CanvasContext & Record<"open" | "report", ReturnType<typeof vi.fn>>;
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

function type(text: string) {
  for (const key of text) fireEvent.keyDown(document.body, { key });
}

const NOTE = { workspaceId: "ws", versionId: "v1", path: "canvas-1/Untitled.md" };

/** What the note's editor gets when it opens. */
function take(hold: TypeAheadHold) {
  const insert = vi.fn((_: string) => true);
  takeTypeAhead(hold, insert);
  return insert.mock.lastCall?.[0] ?? "";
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
    expect(take(hold)).toBe("Pick up prints");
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

it("sets aside what is typed for a note that can't be created, and Try again starts afresh", async () => {
  noteOpenVersion("ws", "v1");
  let fail!: (error: Error) => void;
  const create = vi.fn(
    (_: { relativePath: string }) => new Promise<{ path: string }>((_, reject) => (fail = reject)),
  );
  const ctx = context(create);
  const button = document.body.appendChild(document.createElement("button"));
  button.focus();
  void createMarkdown(ctx);
  // Space would press the button that asked for the note.
  expect(document.activeElement).toBe(document.body);
  type("Pick");
  // The Library gives focus back to the button that opened it.
  button.focus();
  fail(new Error("disk full"));
  await vi.waitFor(() => expect(ctx.report).toHaveBeenCalledOnce());
  expect(document.activeElement).toBe(document.body);
  expect(ctx.refuseAdd).toHaveBeenCalledOnce();
  type(" up milk");
  fireEvent.pointerDown(document.body);
  const kept = { path: NOTE.path, versionId: "v1", text: "Pick up milk" };
  expect(setAside()).toMatchObject([kept]);

  create.mockImplementation(async ({ relativePath }) => ({ path: relativePath }));
  (ctx.report.mock.lastCall![2] as () => void)();
  type("Eggs");
  await vi.waitFor(() => expect(ctx.open).toHaveBeenCalledOnce());
  expect(take(ctx.open.mock.lastCall![3])).toBe("Eggs");
  expect(setAside()).toMatchObject([kept]);
  button.remove();
});

it("sets aside what no editor took, and an editor that opens later takes it", () => {
  const hold = holdTypeAhead(NOTE);
  type("  ");
  expect(hasPendingEditorDrafts()).toBe(false);
  type("Milk");
  expect(hasPendingEditorDrafts()).toBe(true);
  expect(setAside()).toEqual([]);
  // The note opened read-only.
  takeTypeAhead(hold, () => false);
  expect(hasPendingEditorDrafts()).toBe(false);
  expect(setAside()).toMatchObject([{ path: NOTE.path, versionId: "v1", text: "  Milk" }]);
  expect(take(hold)).toBe("Milk");
  expect(setAside()).toEqual([]);
  expect(take(hold)).toBe("");
});

it("gives a note made with text only what is typed until it opens, not words already set aside", () => {
  // Nothing tells such a note from another one at its path.
  const late = holdTypeAhead(NOTE, false);
  type("Milk");
  late.end();
  expect(take(late)).toBe("");
  expect(setAside()).toMatchObject([{ text: "Milk" }]);
  const typing = holdTypeAhead(NOTE, false);
  type("Eggs");
  expect(take(typing)).toBe("Eggs");
  expect(setAside()).toMatchObject([{ text: "Milk" }]);
});

it("never brings back words dismissed in Recovery", () => {
  const hold = holdTypeAhead(NOTE);
  type("Milk");
  hold.end();
  void setAside()[0]!.dismiss();
  expect(take(hold)).toBe("");
  expect(setAside()).toEqual([]);
});

it("sets aside what is typed before a version change", async () => {
  holdTypeAhead(NOTE);
  type("Milk");
  expect(await saveDraftsBeforeVersionChange("ws")).toBeNull();
  expect(setAside()).toMatchObject([{ path: NOTE.path, versionId: "v1", text: "Milk" }]);
  expect(fireEvent.keyDown(document.body, { key: "a" })).toBe(true);
});

it("sets aside what is typed before an exit, which waits until storage has it", async () => {
  holdTypeAhead(NOTE);
  type("Milk");
  const store = drafts.hold();
  const settled = settlePendingEditorDrafts();
  expect(setAside()).toMatchObject([{ text: "Milk" }]);
  // The close warning lists text storage doesn't have.
  expect(atRiskOrphanedDraftIds()).toHaveLength(1);
  setTimeout(store);
  await settled;
  expect(atRiskOrphanedDraftIds()).toEqual([]);
});

it("sets typing aside under the name the note got", async () => {
  const ctx = context(async ({ relativePath }) => {
    await Promise.resolve();
    // Typing ends before dohc finds the first name taken.
    fireEvent.pointerDown(document.body);
    if (relativePath === "canvas-1/Untitled.md")
      throw Object.assign(new Error("Taken"), { code: "EEXIST" });
    return { path: relativePath };
  });
  const creating = createMarkdown(ctx);
  type("Milk");
  await creating;
  expect(setAside()).toMatchObject([{ path: "canvas-1/Untitled 2.md", text: "Milk" }]);
});

it.each(["Tab", "F6"])("gives a control reached with %s its own keys, and focus", (key) => {
  const button = document.body.appendChild(document.createElement("button"));
  const hold = holdTypeAhead(NOTE);
  type("Pick");
  fireEvent.keyDown(document.body, { key });
  button.focus();
  // The note's editor takes focus only from someone still typing.
  expect(isTypingAhead()).toBe(false);
  refuseTypeAhead(hold);
  expect(document.activeElement).toBe(button);
  expect(fireEvent.keyDown(button, { key: "Enter" })).toBe(true);
  expect(setAside()).toMatchObject([{ text: "Pick" }]);
  button.remove();
});

it("gives a dialog its own keys", () => {
  const dialog = document.body.appendChild(document.createElement("div"));
  dialog.setAttribute("role", "dialog");
  holdTypeAhead(NOTE);
  expect(fireEvent.keyDown(dialog, { key: " " })).toBe(true);
  expect(fireEvent.keyDown(document.body, { key: "a" })).toBe(true);
  dialog.remove();
});

it("lets go of typing after a press elsewhere, in a field, or five seconds after the last key", async () => {
  vi.useFakeTimers();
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
  vi.advanceTimersByTime(4_000);
  expect(fireEvent.keyDown(document.body, { key: "c" })).toBe(false);
  vi.advanceTimersByTime(4_000);
  expect(fireEvent.keyDown(document.body, { key: "f" })).toBe(false);
  vi.advanceTimersByTime(5_000);
  expect(fireEvent.keyDown(document.body, { key: "g" })).toBe(true);
});

it("lets no earlier note take or end a newer note's typing", async () => {
  let fail!: (error: Error) => void;
  const earlier = context(() => new Promise((_, reject) => (fail = reject)));
  const creating = createMarkdown(earlier);
  const older = holdTypeAhead(NOTE);
  const newer = holdTypeAhead(NOTE);
  type("Pi");
  expect(take(older)).toBe("");
  fail(new Error("disk full"));
  await creating;
  type("ck");
  expect(take(newer)).toBe("Pick");
});

it("tells a note placed after a newer one started that the newer one takes focus", async () => {
  let created!: (file: { path: string }) => void;
  const ctx = context(() => new Promise((resolve) => (created = resolve)));
  const creating = createMarkdown(ctx);
  const newer = holdTypeAhead(NOTE);
  created({ path: "canvas-1/Untitled.md" });
  await creating;
  expect((ctx.open.mock.calls[0]![3] as TypeAheadHold).replaced).toBe(true);
  expect(newer.replaced).toBe(false);
});

it("tells an earlier note it was replaced even when a press ended its typing first", () => {
  const older = holdTypeAhead(NOTE);
  // Clicking Markdown again presses before the newer note asks for typing.
  fireEvent.pointerDown(document.body);
  const newer = holdTypeAhead(NOTE);
  expect(older.replaced).toBe(true);
  expect(newer.replaced).toBe(false);
});

const tabs = ["Shop", "Print fair", "Stock"].map((title) => ({
  id: title,
  title,
  style: "Paper" as const,
  pinned: false,
  actions: (): MenuEntry[] => [],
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

function setup(
  focusMode = false,
  canvases = tabs,
  { moveCanvas = vi.fn(), select = vi.fn() } = {},
) {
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
      moveCanvas={moveCanvas}
      select={select}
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

// Tabs 100 wide with a gap of 3, which jsdom can't lay out.
function layOutTabs() {
  const place = (tab: HTMLElement) => [...tab.parentElement!.children].indexOf(tab) * 103;
  vi.spyOn(HTMLElement.prototype, "offsetLeft", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.dataset.cvTab ? place(this) : 0;
  });
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(100);
}

function dragSetup(canvases = tabs) {
  layOutTabs();
  const moveCanvas = vi.fn();
  const select = vi.fn();
  const { nav } = setup(false, canvases, { moveCanvas, select });
  const tab = (name: string) => screen.getByRole("button", { name });
  const at = (clientX: number) => ({ clientX, pointerId: 1, button: 0, detail: 1 });
  const shifts = () =>
    [...nav.children].map((item) => (item as HTMLElement).style.transform || "home");
  return { moveCanvas, select, tab, at, shifts };
}

it("moves a dragged tab past its neighbors, which make room, and does not open it", () => {
  const rename = vi.fn();
  const { moveCanvas, select, tab, at, shifts } = dragSetup(
    tabs.map((item) => ({
      ...item,
      actions: () => [{ id: "rename", label: "Rename", onSelect: rename }],
    })),
  );
  const shop = tab("Shop");
  fireEvent.pointerDown(shop, at(50));
  fireEvent.pointerMove(shop, at(53));
  expect(shifts()).toEqual(["home", "home", "home"]);
  fireEvent.pointerMove(shop, at(130));
  expect(shifts()).toEqual(["translateX(80px)", "translateX(-103px)", "home"]);
  fireEvent.pointerMove(shop, at(900));
  expect(shifts()).toEqual(["translateX(206px)", "translateX(-103px)", "translateX(-103px)"]);
  expect(moveCanvas).not.toHaveBeenCalled();
  fireEvent.pointerUp(shop, at(900));
  fireEvent.click(shop, at(900));
  expect(moveCanvas.mock.calls).toEqual([["Shop", "Stock"]]);
  expect(select).not.toHaveBeenCalled();
  expect(shifts()).toEqual(["home", "home", "home"]);
  // Neither is a press that leaves the row, nor a drag that starts as a second click.
  fireEvent.pointerDown(tab("Stock"), at(250));
  fireEvent.pointerMove(tab("Stock"), { ...at(250), clientY: -80 });
  fireEvent.pointerUp(tab("Stock"), { ...at(250), clientY: -80 });
  fireEvent.click(tab("Stock"), at(250));
  fireEvent.doubleClick(tab("Stock"), { ...at(250), detail: 2 });
  expect(select).not.toHaveBeenCalled();
  expect(rename).not.toHaveBeenCalled();
  // A press that barely moves is still a click.
  fireEvent.pointerDown(tab("Stock"), at(250));
  fireEvent.pointerMove(tab("Stock"), at(252));
  fireEvent.pointerUp(tab("Stock"), at(252));
  fireEvent.click(tab("Stock"), at(252));
  expect(select).toHaveBeenCalledWith("Stock");
});

it("keeps a dragged tab among the pinned or the unpinned ones", () => {
  const { moveCanvas, tab, at, shifts } = dragSetup(
    tabs.map((item) => ({ ...item, pinned: item.id === "Shop" })),
  );
  // The only pinned tab has nowhere to go.
  fireEvent.pointerDown(tab("Shop"), at(50));
  fireEvent.pointerMove(tab("Shop"), at(300));
  fireEvent.pointerUp(tab("Shop"), at(300));
  expect(moveCanvas).not.toHaveBeenCalled();
  fireEvent.pointerDown(tab("Stock"), at(250));
  fireEvent.pointerMove(tab("Stock"), at(0));
  expect(shifts()).toEqual(["home", "translateX(103px)", "translateX(-103px)"]);
  fireEvent.pointerUp(tab("Stock"), at(0));
  expect(moveCanvas.mock.calls).toEqual([["Stock", "Print fair"]]);
});

it("puts a dragged tab back on Escape, which goes no further", () => {
  const { moveCanvas, select, tab, at, shifts } = dragSetup();
  const heard = vi.fn();
  window.addEventListener("keydown", heard);
  const shop = tab("Shop");
  fireEvent.pointerDown(shop, at(50));
  fireEvent.pointerMove(shop, at(200));
  expect(fireEvent.keyDown(shop, { key: "Escape" })).toBe(false);
  expect(shifts()).toEqual(["home", "home", "home"]);
  fireEvent.pointerMove(shop, at(220));
  fireEvent.pointerUp(shop, at(220));
  fireEvent.click(shop, at(220));
  expect(moveCanvas).not.toHaveBeenCalled();
  expect(select).not.toHaveBeenCalled();
  expect(heard).not.toHaveBeenCalled();
  // Without a drag, Escape is the canvas's.
  expect(fireEvent.keyDown(shop, { key: "Escape" })).toBe(true);
  expect(heard).toHaveBeenCalledOnce();
  window.removeEventListener("keydown", heard);
});

it("scrolls the row while a dragged tab is held at an end, once it is taken there", () => {
  vi.useFakeTimers();
  const { tab, at } = dragSetup();
  const shop = tab("Shop");
  const nav = shop.parentElement!;
  vi.spyOn(nav, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 200, 40));
  Object.defineProperty(nav, "clientWidth", { value: 200 });
  // Whole pixels only, as on most screens.
  let left = 0;
  Object.defineProperty(nav, "scrollLeft", {
    get: () => left,
    set: (to: number) => {
      left = Math.max(0, Math.trunc(to));
    },
  });
  const hold = (frames: number) => {
    for (let i = 0; i < frames; i++) vi.advanceTimersToNextFrame();
  };
  fireEvent.pointerDown(shop, at(195));
  fireEvent.pointerMove(shop, at(170));
  hold(3);
  expect(left).toBe(0);
  // Back to the edge without leaving it, or passing where the drag began.
  fireEvent.pointerMove(shop, at(161));
  fireEvent.pointerMove(shop, at(194));
  hold(3);
  expect(left).toBeGreaterThan(20);
  hold(30);
  expect(left).toBe(106);
  // A pointer only just inside the edge still scrolls, slowly.
  fireEvent.pointerMove(shop, at(39));
  hold(10);
  expect(left).toBeLessThan(106);
  expect(left).toBeGreaterThan(98);
  // Neither end cancels what is left of a step toward the other.
  fireEvent.pointerUp(shop, at(39));
  left = 50;
  fireEvent.pointerDown(shop, at(100));
  fireEvent.pointerMove(shop, at(161));
  hold(1);
  fireEvent.pointerMove(shop, at(100));
  hold(1);
  fireEvent.pointerMove(shop, at(39));
  hold(20);
  expect(left).toBeLessThan(50);
  fireEvent.pointerUp(shop, at(39));
  vi.useRealTimers();
});

it("leaves the row to a finger, whose tap still opens a canvas", () => {
  const { moveCanvas, select, tab, at, shifts } = dragSetup();
  const finger = (x: number) => ({ ...at(x), pointerType: "touch" });
  fireEvent.pointerDown(tab("Stock"), finger(250));
  fireEvent.pointerMove(tab("Stock"), finger(60));
  expect(shifts()).toEqual(["home", "home", "home"]);
  fireEvent.pointerUp(tab("Stock"), finger(60));
  expect(moveCanvas).not.toHaveBeenCalled();
  fireEvent.pointerDown(tab("Stock"), finger(250));
  fireEvent.pointerUp(tab("Stock"), finger(250));
  fireEvent.click(tab("Stock"), at(250));
  expect(select).toHaveBeenCalledWith("Stock");
});

it("puts a dragged tab back when its menu opens or the window loses focus", () => {
  const { moveCanvas, tab, at, shifts } = dragSetup();
  const shop = tab("Shop");
  for (const interrupt of [
    () => fireEvent.keyDown(shop, { key: "F10", shiftKey: true }),
    () => fireEvent.blur(window),
  ]) {
    fireEvent.pointerDown(shop, at(50));
    fireEvent.pointerMove(shop, at(200));
    expect(shifts()[0]).toBe("translateX(150px)");
    interrupt();
    expect(shifts()).toEqual(["home", "home", "home"]);
    fireEvent.pointerUp(shop, at(200));
  }
  expect(moveCanvas).not.toHaveBeenCalled();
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
