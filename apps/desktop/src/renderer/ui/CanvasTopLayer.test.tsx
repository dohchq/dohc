// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { PortalOverlays } from "../Overlay";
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
