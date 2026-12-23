// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { afterEach, expect, it } from "vitest";
import { MODAL_CLASS, Overlay, PortalOverlays } from "../Overlay";
import { CanvasTopLayer, CanvasVisible } from "./CanvasTopLayer";

afterEach(cleanup);

it("hides its popovers under a dialog the editor is not in, and brings them back when it closes", () => {
  // jsdom has no popover API: a stand-in that records whether the layer shows.
  const proto = HTMLElement.prototype as {
    showPopover?: () => void;
    togglePopover?: (force?: boolean) => boolean;
  };
  const shown = new WeakMap<HTMLElement, boolean>();
  proto.togglePopover = function (this: HTMLElement, force?: boolean) {
    shown.set(this, force ?? !shown.get(this));
    return shown.get(this)!;
  };
  proto.showPopover = function (this: HTMLElement) {
    shown.set(this, true);
  };
  let open: (value: boolean) => void = () => {};
  function Canvas() {
    const [dialog, setDialog] = useState(false);
    open = setDialog;
    return (
      <PortalOverlays.Provider value>
        <CanvasTopLayer>
          <div data-testid="picker" />
        </CanvasTopLayer>
        {dialog ? (
          <Overlay onClose={() => setDialog(false)}>
            <CanvasTopLayer>
              <div data-testid="dialog-picker" />
            </CanvasTopLayer>
          </Overlay>
        ) : null}
      </PortalOverlays.Provider>
    );
  }
  try {
    render(<Canvas />);
    const box = screen.getByTestId("picker").parentElement!;
    const layer = () => box;
    expect(shown.get(layer())).toBe(true);
    act(() => open(true));
    expect(shown.get(layer())).toBe(false);
    // An editor inside the dialog keeps its popovers.
    expect(shown.get(screen.getByTestId("dialog-picker").parentElement!)).toBe(true);
    act(() => open(false));
    expect(shown.get(layer())).toBe(true);
  } finally {
    delete proto.togglePopover;
    delete proto.showPopover;
  }
});

it("lets the first Escape close a dialog over a hidden picker", () => {
  const proto = HTMLElement.prototype as { togglePopover?: (force?: boolean) => boolean };
  proto.togglePopover = () => true;
  // Like the link picker: it answers Escape for the whole window while it is open.
  function Picker() {
    useEffect(() => {
      const key = (e: KeyboardEvent) => {
        if (e.key === "Escape") e.stopPropagation();
      };
      window.addEventListener("keydown", key, true);
      return () => window.removeEventListener("keydown", key, true);
    }, []);
    return <div data-testid="picker" />;
  }
  function Canvas() {
    const [dialog, setDialog] = useState(true);
    return (
      <PortalOverlays.Provider value>
        <CanvasTopLayer>
          <Picker />
        </CanvasTopLayer>
        {dialog ? (
          <Overlay onClose={() => setDialog(false)}>
            <div data-testid="library" />
          </Overlay>
        ) : null}
      </PortalOverlays.Provider>
    );
  }
  try {
    render(<Canvas />);
    act(() => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(screen.queryByTestId("library")).toBeNull();
    // The picker comes back where it was.
    expect(screen.getByTestId("picker")).toBeTruthy();
  } finally {
    delete proto.togglePopover;
  }
});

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

it("sends its popovers away while a box around the editor is inert, and back after", async () => {
  const proto = HTMLElement.prototype as { togglePopover?: (force?: boolean) => boolean };
  proto.togglePopover = () => true;
  let setInert: (value: boolean) => void = () => {};
  function Card() {
    const [inert, set] = useState(false);
    setInert = set;
    return (
      <PortalOverlays.Provider value>
        <div inert={inert}>
          <CanvasTopLayer>
            <div data-testid="picker" />
          </CanvasTopLayer>
        </div>
      </PortalOverlays.Provider>
    );
  }
  try {
    render(<Card />);
    expect(screen.getByTestId("picker")).toBeTruthy();
    act(() => setInert(true));
    await waitFor(() => expect(screen.queryByTestId("picker")).toBeNull());
    act(() => setInert(false));
    await waitFor(() => expect(screen.getByTestId("picker")).toBeTruthy());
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
