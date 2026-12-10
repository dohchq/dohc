// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ImageView } from "./ImageView";

afterEach(cleanup);

describe("ImageView", () => {
  it("shows a danger EmptyState when the image fails to load, and tries the file again", () => {
    render(<ImageView url="dohc-file://ws/assets/broken.png?v=0" path="assets/broken.png" />);
    fireEvent.error(screen.getByRole("img", { name: "broken.png" }));
    expect(screen.getByText("dohc could not load this image.")).toBeTruthy();
    expect(screen.queryByTestId("image-zoom-toggle")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    const img = screen.getByRole("img", { name: "broken.png" });
    expect(img.getAttribute("src")).toBe("dohc-file://ws/assets/broken.png?v=0&r=1");
    expect(document.activeElement).toBe(
      screen.getByRole("region", { name: "Image preview: broken.png" }),
    );
  });

  it("scopes plain zoom keys to the focused viewport without hijacking Ctrl/Cmd app zoom", () => {
    render(<ImageView url="blob:test-image" path="assets/icon.png" />);
    const img = screen.getByRole("img", { name: "icon.png" });
    Object.defineProperty(img, "naturalWidth", { configurable: true, value: 100 });
    Object.defineProperty(img, "naturalHeight", { configurable: true, value: 100 });
    img.getBoundingClientRect = () => ({
      width: 100,
      height: 100,
      top: 0,
      left: 0,
      right: 100,
      bottom: 100,
      x: 0,
      y: 0,
      toJSON: () => {},
    });
    fireEvent.load(img);

    const toggle = screen.getByTestId("image-zoom-toggle");
    const viewport = screen.getByRole("region", { name: "Image preview: icon.png" });
    expect(viewport.className).not.toContain("items-center");
    expect(viewport.className).not.toContain("outline-none");
    expect(viewport.className).toContain("focus-visible:-outline-offset-2");
    expect(screen.getByTestId("image-backdrop-frame").className).toContain("m-auto");

    // Ctrl+= must not be intercepted by ImageView so Electron app zoom remains intact.
    fireEvent.keyDown(window, { key: "=", ctrlKey: true });
    fireEvent.keyDown(viewport, { key: "=", ctrlKey: true });
    expect(toggle.textContent).toBe("Fit");

    // Plain + / - / 0 on the focused image viewport or zoom buttons steps zoom cleanly.
    fireEvent.keyDown(viewport, { key: "+" });
    expect(toggle.textContent).toBe("150%");
    fireEvent.keyDown(screen.getByTestId("image-zoom-in"), { key: "-" });
    expect(toggle.textContent).toBe("100%");
    fireEvent.keyDown(screen.getByTestId("image-zoom-out"), { key: "0" });
    expect(toggle.textContent).toBe("Fit");
  });
});
