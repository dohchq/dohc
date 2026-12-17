// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef, useState } from "react";
import { useFocusSurface } from "../../../../desktop/src/renderer/ui/focusReturn";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorTabs } from "./EditorTabs";

beforeEach(() => {
  // jsdom doesn't implement pointer capture, which the scrollbar thumb drag
  // uses.
  Element.prototype.setPointerCapture = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  Object.defineProperty(document, "elementFromPoint", {
    configurable: true,
    value: vi.fn(),
  });
});
afterEach(cleanup);

const noop = () => {};
const tabs = [{ path: "a.md" }, { path: "b.md" }, { path: "c.md" }];

describe("EditorTabs strip scrolling", () => {
  it("names the folder of two tabs with the same name in their tab, close, and All tabs row", () => {
    render(
      <EditorTabs
        groupId="left"
        groupNumber={1}
        tabs={[{ path: "Lisbon/plan.md" }, { path: "Porto/plan.md" }]}
        activeTab="Lisbon/plan.md"
        activeTabDirty={false}
        recoveryPaths={new Set<string>()}
        onActivate={noop}
        onClose={noop}
        onContextMenu={noop}
        onMove={noop}
        onMoveToGroup={noop}
        onCreateGroupRight={noop}
      />,
    );
    fireEvent.click(screen.getByTestId("tabs-overflow"));
    for (const folder of ["Lisbon", "Porto"]) {
      expect(screen.getByRole("tab", { name: new RegExp(`^plan ?${folder}$`, "u") })).toBeTruthy();
      expect(screen.getByRole("button", { name: `Close plan ${folder}` })).toBeTruthy();
      expect(screen.getByRole("menuitem", { name: `plan ${folder}` })).toBeTruthy();
    }
  });

  it("distinguishes a file's version in the strip and menu without losing its unsaved mark", () => {
    const prefix = "Volunteers for Saturday at the garden and spring fundraiser ";
    const history = "tab://moment-diff/one";
    const files = ["12A", "12B"].map((version) => ({
      path: prefix + "roster-" + version + ".csv",
    }));
    render(
      <EditorTabs
        groupId="left"
        groupNumber={1}
        tabs={[...files, { path: history }]}
        tabLabels={new Map([[history, prefix + "Edition 12B.md"]])}
        activeTab={files[1]!.path}
        activeTabDirty
        recoveryPaths={new Set()}
        onActivate={noop}
        onClose={noop}
        onContextMenu={noop}
        onMove={noop}
        onMoveToGroup={noop}
        onCreateGroupRight={noop}
      />,
    );
    const chosen = screen.getByRole("tab", { selected: true });
    expect(chosen.querySelector("[data-name-end]")?.textContent).toMatch(/12B[.]csv$/);
    const change = screen.getByRole("tab", { name: /Edition 12B/ });
    expect(change.querySelector("[data-name-end]")?.textContent).toMatch(/12B$/);
    expect(screen.getByRole("tab", { name: /12B[.]csv.*Unsaved changes/ })).toBe(chosen);
    fireEvent.click(screen.getByTestId("tabs-overflow"));
    const other = screen.getByRole("menuitem", { name: files[0]!.path });
    expect(other.querySelector("[data-name-end]")?.textContent).toMatch(/12A[.]csv$/);
    expect(screen.queryByRole("menuitem", { name: /^Share/ })).toBeNull();
  });

  describe("revealing the active tab", () => {
    // jsdom has no layout: five 100px tabs at 100px steps, then the strip's
    // 16px of trailing hairline, in a strip `width.current` wide.
    const fiveTabs = ["a.md", "b.md", "c.md", "d.md", "e.md"].map((path) => ({ path }));
    const width = { current: 250 };
    const scrollTo = vi.fn(function (this: HTMLElement, options: ScrollToOptions) {
      this.scrollLeft = options.left ?? 0;
    });
    // jsdom has no ResizeObserver: this one reports a resize when told to.
    const observers = new Set<ResizeObserverCallback>();
    class TestResizeObserver {
      callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
      }
      observe() {
        observers.add(this.callback);
      }
      unobserve() {}
      disconnect() {
        observers.delete(this.callback);
      }
    }
    beforeEach(() => {
      width.current = 250;
      observers.clear();
      vi.stubGlobal("ResizeObserver", TestResizeObserver);
      vi.spyOn(HTMLElement.prototype, "offsetLeft", "get").mockImplementation(function (
        this: HTMLElement,
      ) {
        return (
          Math.max(
            0,
            fiveTabs.findIndex((tab) => this.dataset.testid === `tab-${tab.path}`),
          ) * 100
        );
      });
      vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(100);
      vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => width.current);
      vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(516);
      HTMLElement.prototype.scrollTo = scrollTo as unknown as HTMLElement["scrollTo"];
      scrollTo.mockClear();
    });
    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      delete (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo;
    });

    function renderStrip(activeTab: string, activeTabDirty = false) {
      return (
        <EditorTabs
          groupId="left"
          groupNumber={1}
          tabs={fiveTabs}
          activeTab={activeTab}
          activeTabDirty={activeTabDirty}
          recoveryPaths={new Set<string>()}
          onActivate={noop}
          onClose={noop}
          onContextMenu={noop}
          onMove={noop}
          onMoveToGroup={noop}
          onCreateGroupRight={noop}
        />
      );
    }

    // Only the strip scrolls: scrollIntoView would scroll every scrolling
    // ancestor too, the window included. A revealed tab stops 49px from a
    // faded edge: the 40px fade and its 9px join.
    it("reveals the active tab clear of the fades when activation changes by any means, scrolling only the strip", () => {
      const scrollIntoView = vi.fn();
      Element.prototype.scrollIntoView = scrollIntoView;
      const windowScroll = vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
      const { rerender } = render(renderStrip("a.md"));
      const strip = screen.getByRole("tablist");
      expect(scrollTo).not.toHaveBeenCalled();

      rerender(renderStrip("b.md"));
      expect(scrollTo).not.toHaveBeenCalled();

      // d.md ends at 400px: its end 49px inside the view.
      rerender(renderStrip("d.md"));
      expect(scrollTo).toHaveBeenCalledTimes(1);
      expect(scrollTo).toHaveBeenLastCalledWith({ left: 199, behavior: "smooth" });
      expect(scrollTo.mock.contexts[0]).toBe(strip);

      rerender(renderStrip("b.md"));
      expect(scrollTo).toHaveBeenLastCalledWith({ left: 51, behavior: "smooth" });

      // e.md is last: the strip scrolls to its end, which has no fade.
      rerender(renderStrip("e.md"));
      expect(scrollTo).toHaveBeenLastCalledWith({ left: 266, behavior: "smooth" });

      rerender(renderStrip("a.md"));
      expect(scrollTo).toHaveBeenCalledTimes(4);
      expect(scrollTo).toHaveBeenLastCalledWith({ left: 0, behavior: "smooth" });
      expect(scrollIntoView).not.toHaveBeenCalled();
      expect(windowScroll).not.toHaveBeenCalled();
    });
  });
});

describe("EditorTabs pointer drag", () => {
  const frames: FrameRequestCallback[] = [];
  const flushFrames = () => {
    for (const frame of frames.splice(0)) frame(0);
  };
  // jsdom has no Web Animations: the settle returns an inert animation. The
  // prototype assignment is not a Vitest stub, so it is restored by hand.
  const inertAnimation = () =>
    ({ cancel: vi.fn(), commitStyles: vi.fn(), addEventListener: vi.fn() }) as unknown as Animation;
  const animateDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, "animate");
  beforeEach(() => {
    vi.stubGlobal("requestAnimationFrame", (frame: FrameRequestCallback) => frames.push(frame));
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      frames.splice(id - 1, 1);
    });
    Element.prototype.animate = vi.fn(inertAnimation);
  });
  afterEach(() => {
    frames.length = 0;
    vi.unstubAllGlobals();
    if (animateDescriptor) {
      Object.defineProperty(Element.prototype, "animate", animateDescriptor);
    } else {
      delete (Element.prototype as { animate?: unknown }).animate;
    }
  });

  // jsdom has no layout: lay the tabs out as 100px slots and give the strip
  // a 600px viewport, which is what the drag geometry reads.
  function layOut(paneWidth = 600) {
    Object.defineProperty(screen.getByRole("tablist"), "clientWidth", {
      configurable: true,
      value: paneWidth,
    });
    Object.defineProperty(screen.getByTestId("editor-tabs"), "clientWidth", {
      configurable: true,
      value: paneWidth,
    });
    screen.getAllByRole("tab").forEach((tab, index) => {
      Object.defineProperty(tab, "offsetLeft", { configurable: true, value: index * 100 });
      Object.defineProperty(tab, "offsetWidth", { configurable: true, value: 100 });
      Object.defineProperty(tab, "getBoundingClientRect", {
        configurable: true,
        value: () => ({ left: index * 100, width: 100 }),
      });
    });
  }

  function renderGroup(order = tabs) {
    const onMove = vi.fn();
    const onMoveToGroup = vi.fn();
    const onPress = vi.fn();
    const strip = (current: typeof tabs) => (
      <div data-editor-group-id="left">
        <EditorTabs
          groupId="left"
          groupNumber={1}
          tabs={current}
          activeTab="a.md"
          activeTabDirty={false}
          recoveryPaths={new Set<string>()}
          onActivate={noop}
          onClose={noop}
          onContextMenu={noop}
          onMove={onMove}
          onMoveToGroup={onMoveToGroup}
          onPress={onPress}
          onCreateGroupRight={noop}
        />
      </div>
    );
    const view = render(strip(order));
    layOut();
    return {
      onMove,
      onMoveToGroup,
      onPress,
      unmount: view.unmount,
      reorder: (current: typeof tabs) => view.rerender(strip(current)),
    };
  }

  function dragTab(tab: HTMLElement, pointerId: number, toX: number) {
    vi.mocked(document.elementFromPoint).mockReturnValue(tab);
    fireEvent.pointerDown(tab, { button: 0, pointerId, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(tab, { pointerId, buttons: 1, clientX: toX, clientY: 10 });
    flushFrames();
  }

  it("moves the pressed tab under the pointer and shifts the tabs it passes", () => {
    const { onMove } = renderGroup();
    const first = screen.getByTestId("tab-a.md");
    const second = screen.getByTestId("tab-b.md");
    const third = screen.getByTestId("tab-c.md");

    dragTab(first, 4, 260);
    expect(first.style.transform).toBe("translateX(250px)");
    expect(first.dataset.dragging).toBe("");
    expect(second.style.transform).toBe("translateX(-100px)");
    expect(third.style.transform).toBe("translateX(-100px)");
    expect(onMove).not.toHaveBeenCalled();

    fireEvent.pointerMove(first, { pointerId: 4, buttons: 1, clientX: 120, clientY: 10 });
    flushFrames();
    expect(first.style.transform).toBe("translateX(110px)");
    expect(second.style.transform).toBe("translateX(-100px)");
    expect(third.style.transform).toBe("");

    fireEvent.pointerUp(first, { pointerId: 4, clientX: 120, clientY: 10 });
    expect(onMove).toHaveBeenCalledOnce();
    expect(onMove).toHaveBeenCalledWith("left", "a.md", 1);
    expect(first.dataset.dragging).toBeUndefined();
    expect(second.style.transform).toBe("");
    expect(third.style.transform).toBe("");
  });

  it("cancels a drag on Escape: nothing moves, the neighbours slide home and the release does nothing", () => {
    const { onMove, onPress } = renderGroup();
    const first = screen.getByTestId("tab-a.md");
    const second = screen.getByTestId("tab-b.md");
    const third = screen.getByTestId("tab-c.md");
    const outside = vi.fn();
    window.addEventListener("keydown", outside);
    try {
      dragTab(first, 4, 260);
      expect(second.style.transform).toBe("translateX(-100px)");
      const escape = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      first.dispatchEvent(escape);
      expect(escape.defaultPrevented).toBe(true);
      expect(outside).not.toHaveBeenCalled();
      expect(first.dataset.dragging).toBeUndefined();
      expect(first.style.transition).toBe("none");
      expect(first.animate).toHaveBeenCalledWith(
        [{ transform: "translateX(250px)" }, { transform: "none" }],
        expect.objectContaining({ duration: 160 }),
      );
      expect([second, third].map((tab) => [tab.style.transform, tab.style.transition])).toEqual([
        ["", ""],
        ["", ""],
      ]);
      fireEvent.pointerUp(first, { pointerId: 4, clientX: 260, clientY: 10 });
      expect(onMove).not.toHaveBeenCalled();
      expect(onPress).not.toHaveBeenCalled();

      fireEvent.pointerDown(first, { button: 0, pointerId: 5, clientX: 10, clientY: 10 });
      const early = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      first.dispatchEvent(early);
      expect(early.defaultPrevented).toBe(false);
      expect(outside).toHaveBeenCalledOnce();
      fireEvent.pointerUp(first, { pointerId: 5, clientX: 10, clientY: 10 });
    } finally {
      window.removeEventListener("keydown", outside);
    }
  });
});

function KeyboardTabs({ focusableSurface = true }: { focusableSurface?: boolean } = {}) {
  const [paths, setPaths] = useState(tabs);
  const [active, setActive] = useState("a.md");
  const surface = useRef<HTMLElement>(null);
  useFocusSurface(surface, () => surface.current);
  return (
    <section
      ref={surface}
      tabIndex={focusableSurface ? -1 : undefined}
      data-focus-surface="editor"
      data-active="true"
      data-testid="editor-surface"
    >
      <EditorTabs
        groupId="left"
        groupNumber={1}
        tabs={paths}
        activeTab={active}
        activeTabDirty={false}
        recoveryPaths={new Set<string>()}
        onActivate={(_group, path) => setActive(path)}
        onClose={(_group, path) => {
          const next = paths.filter((tab) => tab.path !== path);
          setPaths(next);
          if (path === active) setActive(next[0]?.path ?? "");
        }}
        onContextMenu={noop}
        onMove={noop}
        onMoveToGroup={noop}
        onCreateGroupRight={noop}
      />
    </section>
  );
}
it("uses one tab stop and arrow, Home and End activation", () => {
  render(<KeyboardTabs />);
  screen.getByTestId("tab-a.md").focus();
  expect(screen.getAllByRole("tab").map((tab) => tab.tabIndex)).toEqual([0, -1, -1]);
  expect(screen.getByRole("button", { name: "Close a" }).tabIndex).toBe(-1);
  for (const [key, path] of [
    ["ArrowRight", "b.md"],
    ["End", "c.md"],
    ["Home", "a.md"],
    ["ArrowLeft", "c.md"],
  ]) {
    fireEvent.keyDown(document.activeElement!, { key });
    expect(document.activeElement).toBe(screen.getByTestId(`tab-${path}`));
    expect(document.activeElement?.getAttribute("aria-selected")).toBe("true");
  }
});
