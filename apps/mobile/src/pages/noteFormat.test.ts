import type { BodySequenceUnwritten } from "@dohc/ydoc-projection/body-sequence-editor";
import { oldFormatNote } from "@dohc/ydoc-projection/body-sequence-testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { createLiveAdapter, LiveProvider } from "../../editor/liveAdapter";

const hoisted = vi.hoisted(() => ({
  posted: [] as string[],
  payloads: [] as unknown[],
  copied: [] as unknown[],
  mounted: [] as {
    doc: Y.Doc;
    canEdit(): boolean;
    edit(change: () => void): boolean;
    unwritten?(why: BodySequenceUnwritten): void;
    destroy: ReturnType<typeof vi.fn>;
    refresh: ReturnType<typeof vi.fn>;
    unsubscribeToolbar: ReturnType<typeof vi.fn>;
  }[],
  readDoc: null as Y.Doc | null,
  drawn: [] as { label: string }[],
  adapter: null as Parameters<typeof createLiveAdapter>[0] | null,
}));

const EMPTY_TOOLBAR = {
  bold: false,
  italic: false,
  strike: false,
  code: false,
  heading: 0 as const,
  bulletList: false,
  orderedList: false,
  taskList: false,
  blockquote: false,
  codeBlock: false,
  canUndo: false,
  canRedo: false,
};

vi.mock("../../editor/bridge", () => ({
  post: (kind: string, payload?: { markdown?: unknown }) => {
    hoisted.posted.push(kind);
    hoisted.payloads.push(payload);
    if (kind === "markdown") hoisted.copied.push(payload?.markdown);
  },
}));
vi.mock("@dohc/ydoc-projection/browser-editor", () => ({
  renderReadOnlyBody: (_element: unknown, _body: unknown, input: { label: string }) => {
    hoisted.drawn.push(input);
  },
  mountLiveBodyEditor: (
    _element: unknown,
    options: { doc: Y.Doc; canEdit(): boolean; edit(change: () => void): boolean },
  ) => {
    const unsubscribeToolbar = vi.fn();
    const editor = {
      ...options,
      destroy: vi.fn(),
      refresh: vi.fn(),
      unsubscribeToolbar,
      subscribeToolbar: (listener: (state: typeof EMPTY_TOOLBAR) => void) => {
        listener(EMPTY_TOOLBAR);
        return unsubscribeToolbar;
      },
      toggleMark: vi.fn(() => true),
      setHeading: vi.fn(() => true),
      toggleBulletList: vi.fn(() => true),
      toggleOrderedList: vi.fn(() => true),
      toggleTaskList: vi.fn(() => true),
      toggleBlockquote: vi.fn(() => true),
      toggleCodeBlock: vi.fn(() => true),
      undo: vi.fn(() => true),
      redo: vi.fn(() => true),
    };
    hoisted.mounted.push(editor);
    return editor;
  },
}));
vi.mock("@dohc/ydoc-projection", async (original) => ({
  ...(await original<typeof import("@dohc/ydoc-projection")>()),
  markdownToYDoc: () => hoisted.readDoc!,
}));
vi.mock("../../editor/liveAdapter", () => ({
  createLiveAdapter: (options: Parameters<typeof createLiveAdapter>[0]) => {
    hoisted.adapter = options;
    return { receive: () => undefined, provider: () => undefined };
  },
}));

const { markdownToYDoc, yDocToMarkdown } =
  await vi.importActual<typeof import("@dohc/ydoc-projection")>("@dohc/ydoc-projection");
const { mountDocument } = await import("../../editor/document");
const { followLive } = await import("../../editor/live");

class FakeElement {
  className = "";
  textContent: string | null = null;
  hidden = false;
  disabled = false;
  type = "";
  offsetHeight = 0;
  clientHeight = 0;
  readonly siblings: FakeElement[] = [];
  readonly attrs = new Map<string, string>();
  readonly props = new Map<string, string>();
  readonly scrolled: [number, number][] = [];
  readonly style: { paddingBottom: string; setProperty(name: string, value: string): void } = {
    paddingBottom: "",
    setProperty: (name: string, value: string) => {
      this.props.set(name, value);
    },
  };
  setAttribute(name: string, value: string) {
    this.attrs.set(name, value);
  }
  append() {}
  after(...nodes: FakeElement[]) {
    this.siblings.push(...nodes);
  }
  remove() {}
  replaceChildren() {}
  addEventListener() {}
  scrollTo() {}
  scrollBy(x: number, y: number) {
    this.scrolled.push([x, y]);
  }
  getBoundingClientRect() {
    return { height: this.offsetHeight };
  }
}

/** A note that says it is in `format`, or in none, with its text under `body` as format 1 kept it. */
function note(format: number | undefined) {
  const doc = oldFormatNote("Packing list");
  if (format === undefined) doc.getMap("meta").delete("schemaVersion");
  else doc.getMap("meta").set("schemaVersion", format);
  return doc;
}

const sequenceNote = (words = "Packing list") => markdownToYDoc(words);

function writes(doc: Y.Doc) {
  let count = 0;
  doc.on("update", () => count++);
  return () => count;
}

function provider(doc: Y.Doc) {
  return {
    doc,
    state: () => ({ status: "live" }),
    subscribe: () => () => undefined,
  } as unknown as LiveProvider;
}

const page = {
  title: "Trip",
  properties: [],
  markdown: "Packing list",
  large: false,
  editable: true,
  textScale: 1,
};

let rootEl: FakeElement;
let docEl: FakeElement;

beforeEach(() => {
  hoisted.posted.length = 0;
  hoisted.payloads.length = 0;
  hoisted.copied.length = 0;
  hoisted.mounted.length = 0;
  hoisted.drawn.length = 0;
  hoisted.adapter = null;
  rootEl = new FakeElement();
  docEl = new FakeElement();
  docEl.clientHeight = 740;
  vi.stubGlobal("document", {
    getElementById: () => rootEl,
    createElement: () => new FakeElement(),
    createElementNS: () => new FakeElement(),
    documentElement: docEl,
    activeElement: null,
    addEventListener: () => undefined,
  });
  vi.stubGlobal("window", {
    getSelection: () => null,
  });
  vi.stubGlobal("requestAnimationFrame", () => 0);
});
afterEach(() => vi.unstubAllGlobals());

const OLD_OR_UNKNOWN = [
  ["format 1", 1],
  ["no format, which is format 1", undefined],
  ["a format it doesn't know", 3],
] as const;

describe("the text the app read", () => {
  it.each(OLD_OR_UNKNOWN)(
    "binds no editor to a note in %s, writes nothing, and tells the app",
    (_case, format) => {
      hoisted.readDoc = note(format);
      const written = writes(hoisted.readDoc);
      mountDocument(page);
      expect(hoisted.mounted).toHaveLength(0);
      expect(written()).toBe(0);
      expect(hoisted.posted).toContain("unsupportedFormat");
    },
  );

  it("binds the editor to a note in format 2", () => {
    hoisted.readDoc = sequenceNote();
    mountDocument(page);
    expect(hoisted.mounted).toHaveLength(1);
    expect(hoisted.mounted[0]?.doc).toBe(hoisted.readDoc);
    expect(yDocToMarkdown(hoisted.mounted[0]!.doc)).toBe("Packing list\n");
    expect(hoisted.posted).not.toContain("unsupportedFormat");
  });
});

describe("the live document", () => {
  const follow = () => {
    const endEditing = vi.fn();
    followLive({
      body: new FakeElement() as unknown as HTMLElement,
      readOnly: { destroy: () => undefined },
      label: "Trip",
      endEditing,
    });
    return { changed: hoisted.adapter!.changed, endEditing };
  };

  it.each(OLD_OR_UNKNOWN)(
    "binds no editor to a note in %s, writes nothing, and tells the app",
    (_case, format) => {
      const doc = note(format);
      const written = writes(doc);
      const { changed, endEditing } = follow();
      changed(provider(doc));
      changed(provider(doc));
      expect(hoisted.mounted).toHaveLength(0);
      expect(written()).toBe(0);
      expect(hoisted.posted.filter((kind) => kind === "unsupportedFormat")).toHaveLength(1);
      expect(endEditing).toHaveBeenCalled();
    },
  );

  it("binds the editor to a note in format 2 and tells the app why a change was not saved, unless the page refused it", () => {
    const doc = sequenceNote();
    const written = writes(doc);
    const { changed } = follow();
    changed(provider(doc));
    const [editor] = hoisted.mounted;
    expect(hoisted.mounted).toHaveLength(1);
    expect(editor?.doc).toBe(doc);
    expect(editor?.canEdit()).toBe(true);
    editor?.unwritten?.("guarded");
    editor?.unwritten?.("overtaken");
    expect(hoisted.posted.filter((kind) => kind === "unwritten")).toHaveLength(1);
    expect(hoisted.payloads[hoisted.posted.indexOf("unwritten")]).toEqual({ why: "overtaken" });
    expect(hoisted.posted).not.toContain("unsupportedFormat");
    expect(written()).toBe(0);
  });

  it.each([
    ["format 1", 1],
    ["a format it doesn't know", 3],
  ])(
    "unbinds the editor and takes no edits once another computer moves the note to %s",
    (_case, format) => {
      const doc = sequenceNote();
      const { changed } = follow();
      changed(provider(doc));
      const [editor] = hoisted.mounted;
      expect(editor?.canEdit()).toBe(true);

      const elsewhere = new Y.Doc();
      Y.applyUpdate(elsewhere, Y.encodeStateAsUpdate(doc));
      const before = Y.encodeStateVector(elsewhere);
      elsewhere.getMap("meta").set("schemaVersion", format);
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(elsewhere, before));

      const written = writes(doc);
      const change = vi.fn();
      expect(editor?.destroy).toHaveBeenCalled();
      expect(editor?.canEdit()).toBe(false);
      expect(editor?.edit(change)).toBe(false);
      expect(change).not.toHaveBeenCalled();
      expect(written()).toBe(0);
      expect(hoisted.posted).toContain("unsupportedFormat");
    },
  );

  const copy = () => {
    (window as unknown as { __dohcCopyMarkdown(): void }).__dohcCopyMarkdown();
    return hoisted.copied.at(-1);
  };

  it("binds the editor to the reopened provider's document, and the old editor and copying leave the old one", () => {
    const { changed } = follow();
    changed(provider(sequenceNote()));
    const [first] = hoisted.mounted;
    const next = markdownToYDoc("Converted list");
    changed(provider(next));
    const [, second] = hoisted.mounted;
    expect(hoisted.mounted).toHaveLength(2);
    expect(first?.destroy).toHaveBeenCalledOnce();
    expect(second?.doc).toBe(next);
    const change = vi.fn();
    expect(first?.canEdit()).toBe(false);
    expect(first?.edit(change)).toBe(false);
    expect(change).not.toHaveBeenCalled();
    expect(second?.canEdit()).toBe(true);
    expect(copy()).toBe("Converted list\n");
  });

  it("still copies the old document while the page stays stopped with typing unsent", () => {
    const { changed } = follow();
    const old = sequenceNote();
    changed(provider(old));
    changed({ ...provider(old), state: () => ({ status: "quarantined" }) } as LiveProvider);
    expect(hoisted.mounted).toHaveLength(1);
    expect(copy()).toBe("Packing list\n");
  });
});

describe("a newer read of the page", () => {
  const app = () =>
    window as unknown as {
      __dohcReplaceRead(markdown: string): void;
      __dohcCopyMarkdown(): void;
      __dohcSetEditable(value: boolean): void;
    };

  it("replaces the read text in the same page, and copying and editing follow the new text", () => {
    hoisted.readDoc = sequenceNote();
    mountDocument(page);
    hoisted.readDoc = sequenceNote("Packing list and passports");
    app().__dohcReplaceRead("Packing list and passports");
    const [first, second] = hoisted.mounted;
    expect(hoisted.mounted).toHaveLength(2);
    expect(first?.destroy).toHaveBeenCalledOnce();
    expect(second?.destroy).not.toHaveBeenCalled();

    app().__dohcSetEditable(false);
    expect(second?.refresh).toHaveBeenCalled();
    expect(first?.refresh).not.toHaveBeenCalled();
    app().__dohcCopyMarkdown();
    expect(hoisted.copied).toEqual(["Packing list and passports\n"]);
  });

  it("binds no editor to a newer read in a format it doesn't know, leaves no copy or edit bound, and tells the app", () => {
    hoisted.readDoc = sequenceNote();
    mountDocument(page);
    hoisted.readDoc = note(3);
    app().__dohcReplaceRead("Packing list");
    expect(hoisted.mounted).toHaveLength(1);
    expect(hoisted.mounted[0]?.destroy).toHaveBeenCalledOnce();
    expect(hoisted.posted).toContain("unsupportedFormat");
    expect(app().__dohcCopyMarkdown).toBeUndefined();
    expect(app().__dohcSetEditable).toBeUndefined();
  });
});

describe("a page that can't be edited here", () => {
  const app = () =>
    window as unknown as {
      __dohcCopyMarkdown(): void;
      __dohcSetEditable(value: boolean): void;
    };

  it("draws its text without an editor, copies its Markdown, and gets an editor once editing turns on", () => {
    hoisted.readDoc = sequenceNote();
    mountDocument({ ...page, editable: false, live: false });
    expect(hoisted.drawn).toEqual([{ label: "Trip" }]);
    expect(hoisted.mounted).toHaveLength(0);
    app().__dohcCopyMarkdown();
    expect(hoisted.copied).toEqual(["Packing list\n"]);

    hoisted.readDoc = sequenceNote();
    app().__dohcSetEditable(true);
    expect(hoisted.mounted).toHaveLength(1);
    expect(hoisted.mounted[0]!.canEdit()).toBe(true);
    app().__dohcSetEditable(false);
    expect(hoisted.mounted).toHaveLength(1);
    expect(hoisted.mounted[0]!.refresh).toHaveBeenCalled();
    expect(hoisted.mounted[0]!.canEdit()).toBe(false);
  });

  it("draws a live page's read text without an editor, and still follows the live document", () => {
    hoisted.readDoc = sequenceNote();
    mountDocument({ ...page, editable: false, live: true });
    expect(hoisted.drawn).toHaveLength(1);
    expect(hoisted.mounted).toHaveLength(0);
    expect(hoisted.adapter).not.toBeNull();
    app().__dohcSetEditable(true);
    expect(hoisted.mounted).toHaveLength(0);
    hoisted.adapter!.changed(provider(sequenceNote()));
    expect(hoisted.mounted).toHaveLength(1);
  });

  it("reports where its time to first text went", () => {
    // Fake timers draw frames too.
    vi.useFakeTimers();
    try {
      hoisted.readDoc = sequenceNote();
      mountDocument({ ...page, editable: false, live: false });
      vi.runAllTimers();
    } finally {
      vi.useRealTimers();
    }
    expect(hoisted.payloads[hoisted.posted.indexOf("painted")]).toMatchObject({
      phases: {
        parse: expect.any(Number),
        mount: expect.any(Number),
        paint: expect.any(Number),
      },
    });
  });
});

describe("the formatting toolbar and keyboard caret reveal", () => {
  const keyboard = () =>
    window as unknown as {
      __dohcKeyboard(height: number): void;
      __dohcSetEditable?(value: boolean): void;
    };

  function stubCaret(bottom: number) {
    (
      document as unknown as { activeElement: { closest(sel: string): object | null } }
    ).activeElement = {
      closest: (sel: string) => (sel === ".markdown" ? {} : null),
    };
    (window as unknown as { getSelection(): unknown }).getSelection = () => ({
      rangeCount: 1,
      focusNode: null,
      focusOffset: 0,
      getRangeAt: () => ({
        getBoundingClientRect: () => ({ bottom, height: 20 }),
      }),
    });
  }

  it("keeps the toolbar hidden on read-only pages and excludes toolbar height from caret scroll", () => {
    hoisted.readDoc = sequenceNote();
    mountDocument({ ...page, editable: false, live: false, touchSize: 48 });
    const bar = rootEl.siblings[0]!;
    bar.offsetHeight = 57;
    expect(docEl.props.get("--touch")).toBe("48px");

    stubCaret(380);
    keyboard().__dohcKeyboard(336);
    expect(bar.hidden).toBe(true);
    expect(rootEl.style.paddingBottom).toBe("max(40vh, 384px)");
    // visibleBottom = 740 - 336 = 404, bottom = 392, caret.bottom = 380 <= 392 -> no scroll.
    expect(rootEl.scrolled).toEqual([]);
  });

  it("shows the toolbar only once a live page is live with keyboard visible, and includes its height in caret reveal", () => {
    hoisted.readDoc = sequenceNote();
    mountDocument({ ...page, editable: false, live: true, touchSize: 44 });
    const bar = rootEl.siblings[0]!;
    bar.offsetHeight = 53;

    // While the live session has not opened yet, the toolbar stays hidden even if the keyboard is up.
    keyboard().__dohcKeyboard(336);
    expect(bar.hidden).toBe(true);

    // Once the live session becomes live, the toolbar appears and caret reveal clears both keyboard and toolbar.
    let status = "live";
    const subscribers: (() => void)[] = [];
    const liveDoc = sequenceNote();
    const liveProvider = {
      doc: liveDoc,
      state: () => ({ status }),
      subscribe: (fn: () => void) => {
        subscribers.push(fn);
        return () => undefined;
      },
    } as unknown as LiveProvider;

    stubCaret(380);
    hoisted.adapter!.changed(liveProvider);
    expect(bar.hidden).toBe(false);
    expect(bar.props.get("--keyboard")).toBe("336px");
    expect(rootEl.style.paddingBottom).toBe("max(40vh, 437px)");
    // visibleBottom = 740 - 336 = 404, toolbar = 53, margin = 12 -> bottom = 339 -> scrolls by 380 - 339 = 41.
    expect(rootEl.scrolled).toEqual([[0, 41]]);

    // Losing live status hides the toolbar immediately and drops toolbar height from paddingBottom.
    status = "disconnected";
    for (const fn of subscribers) fn();
    expect(bar.hidden).toBe(true);
    expect(rootEl.style.paddingBottom).toBe("max(40vh, 384px)");
  });

  it("falls back to the focused block element when a collapsed caret rect has zero height", () => {
    hoisted.readDoc = sequenceNote();
    mountDocument({ ...page, editable: true, live: false, touchSize: 44 });
    const bar = rootEl.siblings[0]!;
    bar.offsetHeight = 53;

    const block = Object.assign(new FakeElement(), {
      textContent: "Last paragraph",
      childNodes: [],
      getBoundingClientRect: () => ({ bottom: 390, height: 24 }),
    });
    vi.stubGlobal("Element", FakeElement);
    vi.stubGlobal("HTMLBRElement", class FakeBR {});
    (
      document as unknown as { activeElement: { closest(sel: string): object | null } }
    ).activeElement = {
      closest: (sel: string) => (sel === ".markdown" ? {} : null),
    };
    (window as unknown as { getSelection(): unknown }).getSelection = () => ({
      rangeCount: 1,
      focusNode: block,
      focusOffset: 1,
      getRangeAt: () => ({
        getBoundingClientRect: () => ({ bottom: 0, height: 0 }),
      }),
    });

    keyboard().__dohcKeyboard(336);
    // visibleBottom = 740 - 336 = 404, toolbar = 53, margin = 12 -> bottom = 339 -> scrolls by 390 - 339 = 51.
    expect(rootEl.scrolled).toEqual([[0, 51]]);
  });
});
