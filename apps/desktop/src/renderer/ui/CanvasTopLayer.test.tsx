// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { afterEach, expect, it } from "vitest";
import { MODAL_CLASS, Overlay, PortalOverlays } from "../Overlay";
import { CanvasTopLayer, CanvasVisible } from "./CanvasTopLayer";

afterEach(cleanup);

it("keeps a hidden canvas's pickers unmounted, even after a dialog elsewhere closes", () => {
  const proto = HTMLElement.prototype as { togglePopover?: (force?: boolean) => boolean };
  const shown = new WeakMap<HTMLElement, boolean>();
  proto.togglePopover = function (this: HTMLElement, force?: boolean) {
    shown.set(this, force ?? !shown.get(this));
    return shown.get(this)!;
  };
  // Like the link picker: it answers Enter for the whole window while it is mounted.
  let answered = 0;
  function Picker(props: { testId: string }) {
    useEffect(() => {
      const key = (e: KeyboardEvent) => {
        if (e.key === "Enter") answered += 1;
      };
      window.addEventListener("keydown", key, true);
      return () => window.removeEventListener("keydown", key, true);
    }, []);
    return <div data-testid={props.testId} />;
  }
  let open: (value: boolean) => void = () => {};
  let switchTo: (canvas: "a" | "b") => void = () => {};
  function Desk() {
    const [dialog, setDialog] = useState(false);
    const [current, setCurrent] = useState<"a" | "b">("a");
    open = setDialog;
    switchTo = setCurrent;
    return (
      <PortalOverlays.Provider value>
        {(["a", "b"] as const).map((canvas) => (
          <div key={canvas} data-testid={"canvas-" + canvas} hidden={canvas !== current}>
            <CanvasVisible.Provider value={canvas === current}>
              <CanvasTopLayer>
                <Picker testId={"picker-" + canvas} />
              </CanvasTopLayer>
            </CanvasVisible.Provider>
          </div>
        ))}
        {dialog ? (
          <Overlay onClose={() => setDialog(false)}>
            <div data-testid="library" />
          </Overlay>
        ) : null}
      </PortalOverlays.Provider>
    );
  }
  try {
    render(<Desk />);
    expect(screen.getByTestId("picker-a")).toBeTruthy();
    expect(screen.queryByTestId("picker-b")).toBeNull();
    const hiddenLayer = screen.getByTestId("canvas-b").firstElementChild as HTMLElement;
    expect(shown.get(hiddenLayer)).toBe(false);

    act(() => open(true));
    act(() => open(false));
    expect(screen.getByTestId("picker-a")).toBeTruthy();
    expect(screen.queryByTestId("picker-b")).toBeNull();
    expect(shown.get(hiddenLayer)).toBe(false);
    answered = 0;
    act(() => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(answered).toBe(1);

    // Switching brings the other canvas's pickers back and sends these away.
    act(() => switchTo("b"));
    expect(screen.queryByTestId("picker-a")).toBeNull();
    expect(screen.getByTestId("picker-b")).toBeTruthy();
    expect(shown.get(hiddenLayer)).toBe(true);
  } finally {
    delete proto.togglePopover;
  }
});

it("follows each dialog, even when one opens and closes in the same turn", () => {
  const proto = HTMLElement.prototype as { togglePopover?: (force?: boolean) => boolean };
  proto.togglePopover = () => true;
  let set: (dialogs: { outer?: boolean; inner?: boolean; added?: boolean }) => void = () => {};
  const Editor = (props: { name: string }) => (
    <CanvasTopLayer>
      <div data-testid={props.name} />
    </CanvasTopLayer>
  );
  function Canvas() {
    const [dialogs, setDialogs] = useState<Parameters<typeof set>[0]>({});
    set = setDialogs;
    return (
      <PortalOverlays.Provider value>
        <Editor name="page" />
        {/* A diagram in a note can name its own classes. It is no dialog. */}
        <svg className={MODAL_CLASS} />
        {dialogs.added ? <Editor name="added" /> : null}
        {dialogs.outer ? (
          <Overlay>
            <Editor name="outer" />
            {dialogs.inner ? (
              <Overlay>
                <p>Sure?</p>
              </Overlay>
            ) : null}
          </Overlay>
        ) : null}
      </PortalOverlays.Provider>
    );
  }
  const showing = () => ["page", "added", "outer"].filter((name) => screen.queryByTestId(name));
  try {
    render(<Canvas />);
    expect(showing()).toEqual(["page"]);
    act(() => set({ outer: true }));
    expect(showing()).toEqual(["outer"]);
    act(() => set({ outer: true, inner: true }));
    expect(showing()).toEqual([]);
    act(() => set({ outer: true }));
    expect(showing()).toEqual(["outer"]);
    act(() => set({}));
    expect(showing()).toEqual(["page"]);

    act(() => {
      flushSync(() => set({ outer: true }));
      flushSync(() => set({}));
    });
    expect(showing()).toEqual(["page"]);
    act(() => {
      flushSync(() => set({ outer: true }));
      flushSync(() => set({ added: true }));
      flushSync(() => set({ added: true, outer: true }));
    });
    expect(showing()).toEqual(["outer"]);
    act(() => set({ added: true }));
    expect(showing()).toEqual(["page", "added"]);
  } finally {
    delete proto.togglePopover;
  }
});
