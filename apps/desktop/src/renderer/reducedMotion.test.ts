// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { animate, initReducedMotion, prefersReducedMotion } from "./reducedMotion";
import css from "./styles.css?raw";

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

it("animates with the token's duration and curve, and holds only an exit's last frame", () => {
  const el = document.createElement("div");
  const run = vi.fn(() => ({}) as Animation);
  el.animate = run;
  animate(el, [{ opacity: 0 }], "exit");
  animate(el, [{ opacity: 0 }], "enter");
  expect(run.mock.calls).toEqual([
    [[{ opacity: 0 }], { duration: 120, easing: "cubic-bezier(0.4, 0, 1, 1)", fill: "forwards" }],
    [[{ opacity: 0 }], { duration: 130, easing: "cubic-bezier(0.2, 0.8, 0.3, 1)", fill: "none" }],
  ]);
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

it("honors live native changes in both directions when the media query is stale", async () => {
  const { media, getSystemReducedMotion } = environment(false);
  const stop = initReducedMotion();
  await vi.advanceTimersByTimeAsync(0);
  expect(prefersReducedMotion()).toBe(false);
  getSystemReducedMotion.mockResolvedValue(true);
  await vi.advanceTimersByTimeAsync(1000);
  expect(media.matches).toBe(false);
  expect(prefersReducedMotion()).toBe(true);
  expect(document.documentElement.dataset.systemReducedMotion).toBe("true");
  media.matches = true;
  getSystemReducedMotion.mockResolvedValue(false);
  await vi.advanceTimersByTimeAsync(1000);
  expect(prefersReducedMotion()).toBe(false);
  expect(document.documentElement.dataset.systemReducedMotion).toBe("false");
  stop();
});

it("writes the native value only when it changes", async () => {
  const { getSystemReducedMotion } = environment(false);
  const records: MutationRecord[] = [];
  const observer = new MutationObserver((batch) => records.push(...batch));
  observer.observe(document.documentElement, {
    attributeFilter: ["data-system-reduced-motion"],
    attributeOldValue: true,
  });
  const stop = initReducedMotion();
  await vi.advanceTimersByTimeAsync(3000);
  getSystemReducedMotion.mockResolvedValue(true);
  await vi.advanceTimersByTimeAsync(3000);
  records.push(...observer.takeRecords());
  observer.disconnect();
  expect(getSystemReducedMotion.mock.calls.length).toBeGreaterThanOrEqual(6);
  expect(records.map((record) => record.oldValue)).toEqual([null, "false"]);
  stop();
});

it("stops polling while hidden, refreshes on return, and releases its timer", async () => {
  const { visibility, getSystemReducedMotion } = environment(false);
  const stop = initReducedMotion();
  await vi.advanceTimersByTimeAsync(0);
  visibility.mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(10000);
  expect(getSystemReducedMotion).toHaveBeenCalledTimes(1);
  visibility.mockReturnValue("visible");
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(0);
  expect(getSystemReducedMotion).toHaveBeenCalledTimes(2);
  stop();
  await vi.advanceTimersByTimeAsync(10000);
  expect(getSystemReducedMotion).toHaveBeenCalledTimes(2);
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

it("uses the media query on other platforms and when a native read fails", async () => {
  const native = environment(true, "darwin");
  const stop = initReducedMotion();
  await vi.advanceTimersByTimeAsync(10000);
  expect(native.getSystemReducedMotion).not.toHaveBeenCalled();
  expect(prefersReducedMotion()).toBe(true);
  stop();
  const linux = environment(true);
  linux.getSystemReducedMotion.mockRejectedValue(new Error("Unavailable"));
  const stopLinux = initReducedMotion();
  await vi.advanceTimersByTimeAsync(1000);
  expect(prefersReducedMotion()).toBe(true);
  expect(document.documentElement.dataset.systemReducedMotion).toBeUndefined();
  stopLinux();
});

// A transition of any length starts on every colour change, because every
// element transitions `all`. An animation keeps a tiny length so menus and
// dialogs still get animationend. The e2e reduced-motion spec reads the
// computed values in the real renderer.
it("ends transitions at once and keeps a tiny animation in both reduced-motion rules", () => {
  const rule = (selector: string) => {
    const start = css.indexOf(`${selector} {
`);
    expect(start, selector).toBeGreaterThan(-1);
    const body = css.slice(
      css.indexOf("{", css.indexOf("&, &::before", start)) + 1,
      css.indexOf("}", start),
    );
    return Object.fromEntries(
      [...body.matchAll(/([a-z-]+): ([^;]+);/g)].map(([, name, value]) => [name, value]),
    );
  };
  const media = ":where(:root:not([data-system-reduced-motion='false']))";
  expect(css).toContain(`@media (prefers-reduced-motion: reduce) {
  ${media} {`);
  for (const selector of [media, ":where(:root[data-system-reduced-motion='true'])"]) {
    const declarations = rule(selector);
    expect(declarations["transition-duration"], "reduced-motion transition").toBe("0s !important");
    expect(declarations["animation-duration"], "reduced-motion animation").toBe(
      "0.001ms !important",
    );
  }
});
