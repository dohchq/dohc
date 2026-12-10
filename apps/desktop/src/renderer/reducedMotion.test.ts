// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { animate, initReducedMotion } from "./reducedMotion";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete window.dohcDesktop;
  delete document.documentElement.dataset.systemReducedMotion;
});

function environment(matches: boolean, platform = "linux") {
  vi.useFakeTimers();
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const media = { matches, addEventListener: vi.fn(), removeEventListener: vi.fn() };
  vi.stubGlobal("matchMedia", () => media);
  const getSystemReducedMotion = vi.fn<() => Promise<boolean>>().mockResolvedValue(false);
  vi.stubGlobal("dohcDesktop", { platform, getSystemReducedMotion });
  return { visibility, media, getSystemReducedMotion };
}

it("does not animate under either reduced-motion source, or where the element cannot", () => {
  const el = document.createElement("div");
  expect(animate(el, [{ opacity: 0 }], "exit")).toBeNull();
  const run = vi.fn(() => ({}) as Animation);
  el.animate = run;
  document.documentElement.dataset.systemReducedMotion = "true";
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  expect(animate(el, [{ opacity: 0 }], "exit")).toBeNull();
  delete document.documentElement.dataset.systemReducedMotion;
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  expect(animate(el, [{ opacity: 0 }], "move")).toBeNull();
  expect(run).not.toHaveBeenCalled();
});

it("does not overlap reads or apply an answer after disposal", async () => {
  const { getSystemReducedMotion } = environment(false);
  let resolve!: (value: boolean) => void;
  getSystemReducedMotion.mockImplementation(
    () =>
      new Promise((answer) => {
        resolve = answer;
      }),
  );
  const stop = initReducedMotion();
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(10000);
  expect(getSystemReducedMotion).toHaveBeenCalledTimes(1);
  stop();
  resolve(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(document.documentElement.dataset.systemReducedMotion).toBeUndefined();
});
