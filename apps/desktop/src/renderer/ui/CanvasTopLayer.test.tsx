// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { useEffect, useState } from "react";
import { afterEach, expect, it } from "vitest";
import { Overlay, PortalOverlays } from "../Overlay";
import { CanvasTopLayer } from "./CanvasTopLayer";

afterEach(cleanup);

it("holds its popovers in the top layer on the canvas, and leaves them in place elsewhere", () => {
  const page = render(
    <div data-testid="pane">
      <CanvasTopLayer>
        <div data-testid="slash-menu" />
      </CanvasTopLayer>
    </div>,
  );
  expect(screen.getByTestId("slash-menu").parentElement).toBe(screen.getByTestId("pane"));
  page.unmount();

  render(
    <PortalOverlays.Provider value>
      <div data-testid="pane">
        <CanvasTopLayer>
          <div data-testid="slash-menu" />
        </CanvasTopLayer>
      </div>
    </PortalOverlays.Provider>,
  );
  const layer = screen.getByTestId("slash-menu").parentElement!;
  expect(layer.getAttribute("popover")).toBe("manual");
  // Still inside the editor's own box, so its focus and press checks still see it.
  expect(layer.parentElement).toBe(screen.getByTestId("pane"));
});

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
