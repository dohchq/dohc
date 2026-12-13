// @vitest-environment jsdom
import { act, lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DemoChunkBoundary } from "./DemoChunkBoundary";

describe("DemoChunkBoundary", () => {
  let host: HTMLElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("offers explicit Reload page and Close actions when a lazy chunk fails", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const Broken = lazy(async () => {
      throw new Error("network aborted");
    });
    const onReload = vi.fn();
    const onClose = vi.fn();
    const onError = vi.fn();

    try {
      await act(async () => {
        root.render(
          <DemoChunkBoundary onReload={onReload} onClose={onClose} onError={onError}>
            <Suspense fallback={null}>
              <Broken />
            </Suspense>
          </DemoChunkBoundary>,
        );
      });

      expect(onError).toHaveBeenCalledOnce();
      expect(host.textContent).toContain("This view could not load.");
      const reloadBtn = [...host.querySelectorAll("button")].find(
        (b) => b.textContent === "Reload page",
      );
      const closeBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === "Close");
      expect(reloadBtn).toBeDefined();
      expect(closeBtn).toBeDefined();

      act(() => reloadBtn!.click());
      act(() => closeBtn!.click());
      expect(onReload).toHaveBeenCalledOnce();
      expect(onClose).toHaveBeenCalledOnce();
    } finally {
      consoleError.mockRestore();
    }
  });
});
