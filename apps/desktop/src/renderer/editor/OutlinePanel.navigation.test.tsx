// @vitest-environment jsdom
import { createElement } from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MarkdownEditor } from "./MarkdownEditor";
import { OutlinePanel, resolveOutlineHeadingTarget } from "./OutlinePanel";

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

describe("MarkdownEditor block navigation", () => {
  const VALUE = "# Intro\n\nFirst para\n\nSecond para\n\nThird para";

  function renderEditor(blockTarget?: { index: number; nonce: number }) {
    return createElement(MarkdownEditor, {
      value: VALUE,
      onDirty: vi.fn(),
      workspaceId: "workspace-1",
      path: "notes/plan.md",
      knownFiles: [],
      blockTarget,
    });
  }

  it("scrolls to and flashes the named block, and repeats on a new nonce", async () => {
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });

    const view = render(renderEditor({ index: 2, nonce: 1 }));
    await screen.findByTestId("markdown-editor");

    await waitFor(() =>
      expect(
        scrollIntoView,
        "drop the blockTarget effect -> nothing scrolls, and an engine-backed search result opens at the top of the document again.",
      ).toHaveBeenCalledTimes(1),
    );
    await waitFor(() =>
      expect(view.container.querySelector(".dohc-target-flash")?.textContent).toBe("Second para"),
    );

    // Retiring a consumed target must not clear the visible landing cue. The
    // flash owns its own lifetime; the target effect's cleanup owns only its
    // queued frame and listeners.
    view.rerender(renderEditor());
    expect(view.container.querySelector(".dohc-target-flash")?.textContent).toBe("Second para");

    view.rerender(renderEditor({ index: 3, nonce: 2 }));
    await waitFor(() => expect(scrollIntoView).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(view.container.querySelector(".dohc-target-flash")?.textContent).toBe("Third para"),
    );
  });
});

describe("OutlinePanel destroyed-editor guard", () => {
  it("does not access editor.view when mounted with an already-destroyed Tiptap editor", () => {
    const scrollHost = document.createElement("div");
    scrollHost.style.overflowY = "auto";
    document.body.append(scrollHost);
    const containerRef = { current: scrollHost };
    const destroyedEditor = {
      isDestroyed: true,
      state: { doc: { content: { size: 0 }, descendants() {} } },
      on: vi.fn(),
      off: vi.fn(),
      get view() {
        throw new Error("[tiptap error]: The editor view is not available.");
      },
    };
    try {
      expect(() =>
        render(
          createElement(OutlinePanel, {
            editor: destroyedEditor as never,
            containerRef,
          }),
        ),
      ).not.toThrow();
    } finally {
      scrollHost.remove();
    }
  });
});
