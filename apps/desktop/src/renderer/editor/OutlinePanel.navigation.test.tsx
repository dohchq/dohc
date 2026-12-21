// @vitest-environment jsdom
import { Editor, Extension } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { act, cleanup, render } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FLASH_CLASS,
  makeHeadingFlashPlugin,
  OutlinePanel,
  resolveOutlineHeadingTarget,
} from "./OutlinePanel";

// Every `moveCursorTo` the editor asked for. The block seam must ask for
// none — an external jump reveals a passage, it does not take the caret.
const revealCalls: Array<number | undefined> = [];
vi.mock("./OutlinePanel", async (importActual) => {
  const actual = await importActual<typeof import("./OutlinePanel")>();
  return {
    ...actual,
    revealDocPosition: (
      editor: Parameters<typeof actual.revealDocPosition>[0],
      pos: Parameters<typeof actual.revealDocPosition>[1],
      resolveElement: () => HTMLElement | null,
      moveCursorTo?: number,
    ) => {
      revealCalls.push(moveCursorTo);
      return actual.revealDocPosition(editor, pos, resolveElement, moveCursorTo);
    },
  };
});

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Object.defineProperty(Range.prototype, "getClientRects", {
    configurable: true,
    value: () => [],
  });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {
    configurable: true,
    value: () => ({
      bottom: 0,
      height: 0,
      left: 0,
      right: 0,
      top: 0,
      width: 0,
      x: 0,
      y: 0,
      toJSON: () => {},
    }),
  });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
    Number(setTimeout(() => callback(performance.now()), 0)),
  );
  vi.stubGlobal("cancelAnimationFrame", (handle: number) => clearTimeout(handle));
});

afterEach(() => {
  revealCalls.length = 0;
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("resolveOutlineHeadingTarget", () => {
  const headings = [
    { level: 2, text: "Plan", pos: 2 },
    { level: 2, text: "Plan", pos: 20 },
    { level: 2, text: "Café plan", pos: 40 },
  ];

  it("uses workspace heading anchors and exact duplicate occurrences", () => {
    expect(resolveOutlineHeadingTarget(headings, { anchor: "plan", occurrence: 1 })).toEqual(
      headings[1],
    );
    expect(resolveOutlineHeadingTarget(headings, { anchor: "plan-1" })).toEqual(headings[1]);
  });
});

describe("OutlinePanel hidden lifecycle and typing efficiency", () => {
  function mountHost() {
    const scrollParent = document.createElement("div");
    scrollParent.style.overflowY = "auto";
    const container = document.createElement("div");
    scrollParent.appendChild(container);
    document.body.appendChild(scrollParent);
    const containerRef = createRef<HTMLDivElement>();
    (containerRef as { current: HTMLDivElement | null }).current = container;
    return {
      scrollParent,
      container,
      containerRef,
      cleanup() {
        scrollParent.remove();
      },
    };
  }

  it("mounts zero observers and skips word-count scans when hidden (< 2 headings), while preserving headingTarget jumps and 1 -> 2 -> 1 transitions", async () => {
    const host = mountHost();
    let moCount = 0;
    let roCount = 0;
    const OrigMO = window.MutationObserver;
    vi.stubGlobal(
      "MutationObserver",
      class TrackedMO extends OrigMO {
        constructor(cb: MutationCallback) {
          super(cb);
          moCount += 1;
        }
      },
    );
    vi.stubGlobal(
      "ResizeObserver",
      class TrackedRO {
        constructor() {
          roCount += 1;
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );

    const headingFlashExt = Extension.create({
      name: "headingFlash",
      addProseMirrorPlugins() {
        return [makeHeadingFlashPlugin()];
      },
    });
    const editor = new Editor({
      element: host.container,
      extensions: [StarterKit, headingFlashExt],
      content: "<h1>Only One</h1><p>Some body text</p>",
    });
    let fullDocWordScans = 0;
    const origTextBetween = editor.state.doc.constructor.prototype.textBetween;
    const tbSpy = vi
      .spyOn(editor.state.doc.constructor.prototype, "textBetween")
      .mockImplementation(function (this: { type?: { name?: string } }, ...args: unknown[]) {
        if (this.type?.name === "doc") fullDocWordScans += 1;
        return origTextBetween.apply(this, args);
      });

    moCount = 0;
    roCount = 0;
    fullDocWordScans = 0;

    const rafCallbacks: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {});

    const view = render(
      <OutlinePanel
        editor={editor}
        containerRef={host.containerRef}
        headingTarget={{ anchor: "only-one", nonce: 1 }}
      />,
    );
    expect(view.container.querySelector(".dohc-outline")).toBeNull();
    expect(moCount).toBe(0);
    expect(roCount).toBe(0);
    expect(fullDocWordScans).toBe(0);

    // Drain the two animation frames so the headingTarget jump fires on a 1-heading note
    act(() => {
      while (rafCallbacks.length) rafCallbacks.shift()!(performance.now());
    });
    expect(editor.view.dom.querySelector(`.${FLASH_CLASS}`)?.textContent).toBe("Only One");

    // Transition 1 -> 2 headings mounts the visible outline and its observers
    act(() => {
      editor.commands.setContent("<h1>Only One</h1><p>Body</p><h2>Second</h2>");
    });
    expect(view.container.querySelector(".dohc-outline")).not.toBeNull();
    expect(moCount).toBe(1);
    expect(roCount).toBe(1);
    expect(fullDocWordScans).toBeGreaterThan(0);

    // Transition 2 -> 1 headings hides the outline again
    act(() => {
      editor.commands.setContent("<h1>Only One</h1><p>Body</p>");
    });
    expect(view.container.querySelector(".dohc-outline")).toBeNull();

    view.unmount();
    tbSpy.mockRestore();
    editor.destroy();
    host.cleanup();
  });

  it("keeps active heading stable and avoids posAtCoords on typing mutations while active heading brackets the reading line", async () => {
    const host = mountHost();
    const rafCallbacks: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {});

    const editor = new Editor({
      element: host.container,
      extensions: [StarterKit],
      content: "<p>Lead</p><h1>First</h1><p>Body</p><h2>Second</h2><p>Tail</p>",
    });

    const view = render(<OutlinePanel editor={editor} containerRef={host.containerRef} />);
    act(() => {
      while (rafCallbacks.length) rafCallbacks.shift()!(performance.now());
    });

    const [h1, h2] = Array.from(editor.view.dom.querySelectorAll("h1, h2"));
    vi.spyOn(host.scrollParent, "getBoundingClientRect").mockReturnValue({
      top: 0,
      bottom: 500,
      left: 0,
      right: 500,
      width: 500,
      height: 500,
      x: 0,
      y: 0,
      toJSON() {},
    });
    vi.spyOn(editor.view.dom, "getBoundingClientRect").mockReturnValue({
      top: 0,
      bottom: 500,
      left: 0,
      right: 500,
      width: 500,
      height: 500,
      x: 0,
      y: 0,
      toJSON() {},
    });
    vi.spyOn(h1!, "getBoundingClientRect").mockReturnValue({
      top: 20,
      bottom: 50,
      left: 0,
      right: 500,
      width: 500,
      height: 30,
      x: 0,
      y: 0,
      toJSON() {},
    });
    vi.spyOn(h2!, "getBoundingClientRect").mockReturnValue({
      top: 240,
      bottom: 270,
      left: 0,
      right: 500,
      width: 500,
      height: 30,
      x: 0,
      y: 0,
      toJSON() {},
    });

    let posAtCoordsCalls = 0;
    vi.spyOn(editor.view, "posAtCoords").mockImplementation(() => {
      posAtCoordsCalls += 1;
      return { pos: 12, inside: 8 };
    });

    // Establish h1 as active heading
    act(() => {
      host.scrollParent.dispatchEvent(new Event("scroll"));
      while (rafCallbacks.length) rafCallbacks.shift()!(performance.now());
    });
    expect(view.container.querySelector(".dohc-outline-item.is-active")?.textContent).toBe("First");

    // Type before h1 and toggle a class attribute inside editor DOM
    posAtCoordsCalls = 0;
    act(() => {
      editor.view.dispatch(editor.state.tr.insertText("abc", 2));
      editor.view.dom.querySelector("p")?.classList.toggle("typing-mark");
    });
    await Promise.resolve();
    act(() => {
      while (rafCallbacks.length) rafCallbacks.shift()!(performance.now());
    });

    expect(view.container.querySelector(".dohc-outline-item.is-active")?.textContent).toBe("First");
    expect(posAtCoordsCalls).toBe(0);

    view.unmount();
    editor.destroy();
    host.cleanup();
  });
});
