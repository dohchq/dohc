import { vi } from "vitest";

// Call from vi.hoisted in each suite. The board reads ResizeObserver during import.
export function stubObservers() {
  class ObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords(): never[] {
      return [];
    }
  }
  Object.assign(globalThis, { ResizeObserver: ObserverStub, IntersectionObserver: ObserverStub });
}

export class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

export function stubEditorFrames(delay: number) {
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
    Number(setTimeout(() => callback(performance.now()), delay)),
  );
  vi.stubGlobal("cancelAnimationFrame", (handle: number) => clearTimeout(handle));
}

// A virtualized table needs a nonzero viewport to render its rows in jsdom.
export function stubTableViewport() {
  const height = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
  const width = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(900);
  return () => {
    height.mockRestore();
    width.mockRestore();
  };
}
