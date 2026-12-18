// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { animate } from "./reducedMotion";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete window.dohcDesktop;
  delete document.documentElement.dataset.systemReducedMotion;
});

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
