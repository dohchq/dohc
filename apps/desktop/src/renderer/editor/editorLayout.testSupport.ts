import { vi } from "vitest";
import { ResizeObserverStub } from "../layout.testSupport";

// vitest.projects.ts isolates suites that import this helper. Shared workers
// do not reset Range.prototype between files.
export function stubRangeRects() {
  Object.defineProperty(Range.prototype, "getClientRects", {
    configurable: true,
    value: () => [],
  });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {
    configurable: true,
    value: () => new DOMRect(),
  });
}

export function stubEditorLayout() {
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  stubRangeRects();
}
