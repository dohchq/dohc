// @vitest-environment jsdom
import { expect, it, vi } from "vitest";

const init = vi.hoisted(() => vi.fn());
vi.mock("posthog-js", () => ({ default: { init } }));

it("counts a page the browser got ready ahead only once someone opens it", async () => {
  vi.stubGlobal("requestIdleCallback", (run: () => void) => run());
  vi.stubGlobal(
    "PerformanceObserver",
    class {
      constructor(private painted: (entries: null, observer: unknown) => void) {}
      observe() {
        this.painted(null, this);
      }
      disconnect() {}
    },
  );
  Object.assign(document, { prerendering: true });
  await import("./analytics");
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(init).not.toHaveBeenCalled();
  document.dispatchEvent(new Event("prerenderingchange"));
  await vi.waitFor(() => expect(init).toHaveBeenCalledTimes(1));
});
