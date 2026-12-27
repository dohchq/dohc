// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { ImageView } from "./ImageView";

afterEach(cleanup);

it("claims modified wheel zoom before the canvas handles it and leaves normal scroll alone", () => {
  const view = render(<ImageView path="orbit.png" url="orbit.png" />);
  const viewport = screen.getByRole("region", { name: "Image preview: orbit.png" });
  const claimed: boolean[] = [];
  view.container.addEventListener("wheel", (event) => claimed.push(event.defaultPrevented));
  fireEvent.wheel(viewport, { deltaY: -40, ctrlKey: true, cancelable: true });
  expect(screen.getByTestId("image-zoom-toggle").textContent).toBe("150%");
  fireEvent.wheel(viewport, { deltaY: 40, metaKey: true, cancelable: true });
  expect(screen.getByTestId("image-zoom-toggle").textContent).toBe("100%");
  fireEvent.wheel(viewport, { deltaY: 40, cancelable: true });
  expect(claimed).toEqual([true, true, false]);
  expect(screen.getByTestId("image-zoom-toggle").textContent).toBe("100%");
});

it("returns focus to the preview when the zoom control reaches its limit", () => {
  render(<ImageView path="orbit.png" url="orbit.png" />);
  const viewport = screen.getByRole("region", { name: "Image preview: orbit.png" });
  const out = screen.getByRole("button", { name: "Zoom out" });
  out.focus();
  fireEvent.click(out);
  fireEvent.keyDown(out, { key: "-" });
  expect(document.activeElement).toBe(out);
  fireEvent.click(out);
  expect(document.activeElement).toBe(viewport);
  expect(screen.getByTestId("image-zoom-toggle").textContent).toBe("25%");
  fireEvent.keyDown(viewport, { key: "0" });
  expect(screen.getByTestId("image-zoom-toggle").textContent).toBe("Fit");
});
