// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChangeGlow } from "./ChangeGlow";
import { SeenCanvas, keepSeenCanvases } from "./seen";

type Light = {
  frames: Keyframe[];
  ms: number;
  currentTime: number;
  playState: string;
  onfinish: (() => void) | null;
  cancel(): void;
  play(): void;
};
let lights: Light[] = [];
let views: { ratio(value: number, window?: number): void; watching: boolean }[] = [];
let hidden = false;

beforeEach(() => {
  localStorage.clear();
  lights = [];
  views = [];
  hidden = false;
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  Element.prototype.animate = function (frames: Keyframe[], options: { duration: number }) {
    const light: Light = {
      frames,
      ms: options.duration,
      currentTime: 0,
      playState: "running",
      onfinish: null,
      cancel: () => void (light.playState = "idle"),
      play: () => void (light.playState = "running"),
    };
    lights.push(light);
    return light;
  } as never;
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      view = {
        watching: false,
        ratio: (value: number, window = 0) =>
          act(() =>
            this.heard([
              {
                intersectionRatio: value,
                intersectionRect: { width: 1000 * window, height: 1000 },
                rootBounds: { width: 1000, height: 1000 },
              },
            ]),
          ),
      };
      constructor(readonly heard: (entries: unknown[]) => void) {
        views.push(this.view);
      }
      observe() {
        this.view.watching = true;
      }
      disconnect() {
        this.view.watching = false;
      }
    },
  );
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (Element.prototype as Partial<Element>).animate;
  delete document.documentElement.dataset.systemReducedMotion;
});

const canvas = () => new SeenCanvas("home", "canvas");
const saved = () => act(async () => {});
const change = (seen: SeenCanvas, value: string, own = false) =>
  act(async () => seen.show("a", "file", value, own));
const finish = (at = -1) =>
  act(() => {
    const light = lights.at(at)!;
    light.playState = "finished";
    light.onfinish?.();
  });
const hide = (value: boolean) =>
  act(() => {
    hidden = value;
    document.dispatchEvent(new Event("visibilitychange"));
  });

function draw(seen: SeenCanvas, open = true) {
  const at = (now: boolean) => <ChangeGlow seen={seen} id="a" open={now} />;
  const { rerender, unmount } = render(at(open));
  return { open: (now: boolean) => rerender(at(now)), unmount };
}

it("lights once when the widget shows something else, and not for the first or the same content", async () => {
  const seen = canvas();
  draw(seen);
  await change(seen, "1");
  await change(seen, "1");
  expect(views).toHaveLength(0);
  await change(seen, "2");
  views.at(-1)!.ratio(1);
  expect(lights).toHaveLength(1);
  finish();
  await change(seen, "2");
  expect(lights).toHaveLength(1);
  expect(views.every(({ watching }) => !watching)).toBe(true);
});

it("stays quiet for this widget's own change, and compares the next one with it", async () => {
  const seen = canvas();
  draw(seen);
  await change(seen, "1");
  await change(seen, "2", true);
  expect(views).toHaveLength(0);
  await change(seen, "1");
  views.at(-1)!.ratio(1);
  expect(lights).toHaveLength(1);
});

it("waits until the widget is in view, on the open canvas and in a visible window", async () => {
  const seen = canvas();
  const view = draw(seen, false);
  await change(seen, "1");
  await change(seen, "2");
  await change(seen, "3");
  hide(true);
  view.open(true);
  views.at(-1)!.ratio(1);
  expect(lights).toHaveLength(0);
  views.at(-1)!.ratio(0);
  hide(false);
  expect(lights).toHaveLength(0);
  views.at(-1)!.ratio(0.5);
  expect(lights).toHaveLength(1);
  finish();
  view.open(false);
  view.open(true);
  expect(lights).toHaveLength(1);
});

it("keeps a missed change across a restart, and shows it once", async () => {
  const first = canvas();
  await change(first, "1");
  await change(first, "2");
  const after = canvas();
  draw(after);
  await change(after, "2");
  views.at(-1)!.ratio(1);
  expect(lights).toHaveLength(1);
  finish();
  const last = canvas();
  await change(last, "2");
  expect(last.beat("a")).toBe(0);
});

it("shows nothing when the content is back to what was last shown", async () => {
  const seen = canvas();
  draw(seen, false);
  await change(seen, "1");
  await change(seen, "2");
  await change(seen, "1");
  expect(seen.beat("a")).toBe(0);
});

it("starts the light again for a change that lands while it is up", async () => {
  const seen = canvas();
  draw(seen);
  await change(seen, "1");
  await change(seen, "2");
  views.at(-1)!.ratio(1);
  lights[0]!.currentTime = 850;
  await change(seen, "3");
  expect(lights).toHaveLength(1);
  expect(lights[0]!.currentTime).toBe(0);
  finish();
  expect(seen.beat("a")).toBe(0);
});

it("does not count a change as shown when it lands as the light ends", async () => {
  const seen = canvas();
  draw(seen);
  await change(seen, "1");
  await change(seen, "2");
  views.at(-1)!.ratio(1);
  act(() => {
    seen.show("a", "file", "3");
    lights[0]!.playState = "finished";
    lights[0]!.onfinish!();
  });
  expect(seen.beat("a")).toBeGreaterThan(0);
  expect(lights[0]).toMatchObject({ playState: "running", currentTime: 0 });
  finish();
  expect(seen.beat("a")).toBe(0);
});

it("shows it again when the canvas closed before the light could be noticed, and not after", async () => {
  const seen = canvas();
  const view = draw(seen);
  await change(seen, "1");
  await change(seen, "2");
  views.at(-1)!.ratio(1);
  lights[0]!.currentTime = 100;
  view.open(false);
  view.open(true);
  views.at(-1)!.ratio(1);
  expect(lights).toHaveLength(2);
  lights[1]!.currentTime = 400;
  view.open(false);
  expect(seen.beat("a")).toBe(0);
});

it("holds still with reduced motion", async () => {
  document.documentElement.dataset.systemReducedMotion = "true";
  const seen = canvas();
  draw(seen);
  await change(seen, "1");
  await change(seen, "2");
  views.at(-1)!.ratio(1);
  expect(lights[0]).toMatchObject({ frames: [{ opacity: 1 }, { opacity: 1 }], ms: 1500 });
});

it("keeps a mark with nothing to compare until it is shown", async () => {
  const seen = canvas();
  seen.markUnseen("a");
  await saved();
  const after = canvas();
  draw(after);
  views.at(-1)!.ratio(1);
  expect(lights).toHaveLength(1);
  finish();
  expect(canvas().beat("a")).toBe(0);
});

it.each(["{", '{"shown":[]}', '{"shown":{"file":1}}'])(
  "starts quietly on a damaged record: %s",
  async (record) => {
    localStorage.setItem("dohc:seen:home:canvas:a", record);
    const seen = canvas();
    await change(seen, "1");
    expect(seen.beat("a")).toBe(0);
    await change(seen, "2");
    expect(seen.beat("a")).toBeGreaterThan(0);
  },
);

it("keeps marking when the store is full or closed", async () => {
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("full");
  });
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error("closed");
  });
  const seen = canvas();
  draw(seen);
  await change(seen, "1");
  await change(seen, "2");
  views.at(-1)!.ratio(1);
  finish();
  expect(lights).toHaveLength(1);
  expect(seen.beat("a")).toBe(0);
});

it("forgets removed widgets and canvases, and no other home", async () => {
  const keys = ["home:canvas:a", "home:canvas:b", "home:gone:a", "other:gone:a"];
  for (const key of keys) localStorage.setItem("dohc:seen:" + key, '{"shown":{}}');
  localStorage.setItem("dohc:canvas:home", "{}");
  canvas().keep(new Set(["a"]));
  keepSeenCanvases("home", new Set(["canvas"]));
  expect(Object.keys(localStorage).toSorted()).toEqual([
    "dohc:canvas:home",
    "dohc:seen:home:canvas:a",
    "dohc:seen:other:gone:a",
  ]);
});

it("lights a widget larger than the window, whose shown part is a small share of it", async () => {
  const seen = canvas();
  await change(seen, "1");
  render(<ChangeGlow seen={seen} id="a" open />);
  await change(seen, "2");
  views[0]!.ratio(0.01, 0.01);
  expect(lights).toHaveLength(0);
  views[0]!.ratio(0.01, 0.6);
  expect(lights).toHaveLength(1);
});

const read = (revision: number, answer: string) =>
  ({ kind: "read", dataset: "d", read: "r", answer, revision }) as const;

it("lights an app whose answer an outside change made different, and not again after", async () => {
  const seen = canvas();
  seen.app("a", read(4, "x"));
  seen.app("a", read(5, "x"));
  expect(seen.beat("a")).toBe(0);
  seen.app("a", read(6, "y"));
  expect(seen.beat("a")).toBeGreaterThan(0);
  seen.seen("a");
  seen.app("a", read(6, "y"));
  // Time alone changed the answer.
  seen.app("a", read(6, "z"));
  expect(seen.beat("a")).toBe(0);
});

it("stays quiet as a list turns overdue at midnight, and lights for the next outside edit", async () => {
  const seen = canvas();
  seen.app("a", read(4, "nothing overdue"));
  seen.app("a", read(4, "one overdue"));
  expect(seen.beat("a")).toBe(0);
  seen.app("a", read(5, "two overdue"));
  expect(seen.beat("a")).toBeGreaterThan(0);
  seen.seen("a");
  seen.app("a", read(5, "two overdue"));
  expect(seen.beat("a")).toBe(0);
});

it("lights for an outside edit made during a reload that also crosses midnight", async () => {
  vi.useFakeTimers();
  canvas().app("a", read(4, "monday"));
  vi.runAllTimers();
  vi.useRealTimers();
  const seen = canvas();
  seen.app("a", { kind: "files", digest: "1" });
  seen.app("a", read(5, "tuesday, edited"));
  expect(seen.beat("a")).toBeGreaterThan(0);
});

it("never lights an app with a clock in its answer while nothing else changes", async () => {
  const seen = canvas();
  for (let tick = 0; tick < 50; tick += 1) seen.app("a", read(4, `at ${tick}`));
  expect(seen.beat("a")).toBe(0);
});

it("lights once for new work in a summary, whichever arrivals the app asks for", async () => {
  const seen = canvas();
  seen.app("a", { kind: "work", id: 0 });
  seen.app("a", { kind: "work", id: 3 });
  expect(seen.beat("a")).toBeGreaterThan(0);
  seen.seen("a");
  for (const id of [2, 0, 3]) seen.app("a", { kind: "work", id });
  expect(seen.beat("a")).toBe(0);
});

it("judges what an app read once it restarts with a write still out", async () => {
  const seen = canvas();
  seen.app("a", { kind: "files", digest: "1" });
  seen.app("a", read(4, "x"));
  seen.app("a", { kind: "write", id: "lost" });
  seen.app("a", read(5, "y"));
  expect(seen.beat("a")).toBe(0);
  seen.app("a", { kind: "files", digest: "1" });
  expect(seen.beat("a")).toBeGreaterThan(0);
});

it("waits for an app's own write before it judges what the app read meanwhile", async () => {
  const seen = canvas();
  seen.app("a", read(4, "x"));
  seen.app("a", { kind: "write", id: "w1" });
  seen.app("a", read(5, "y"));
  expect(seen.beat("a")).toBe(0);
  seen.app("a", { kind: "wrote", id: "w1", saved: { dataset: "d", revision: 5 } });
  expect(seen.beat("a")).toBe(0);
  // This one was refused, so the change is someone else's.
  seen.app("a", { kind: "write", id: "w2" });
  seen.app("a", read(6, "z"));
  // A write sent after the answer can't be in it.
  seen.app("a", { kind: "write", id: "w3" });
  seen.app("a", { kind: "wrote", id: "w2" });
  expect(seen.beat("a")).toBeGreaterThan(0);
});

it("keeps an app's answers and a waiting light over a restart", async () => {
  vi.useFakeTimers();
  const seen = canvas();
  seen.app("a", read(4, "x"));
  vi.runAllTimers();
  const next = canvas();
  next.app("a", read(5, "y"));
  vi.runAllTimers();
  vi.useRealTimers();
  const last = canvas();
  expect(last.beat("a")).toBeGreaterThan(0);
  last.seen("a");
  expect(canvas().beat("a")).toBe(0);
});

it("lights an app once for new files, and starts its answers over", async () => {
  const seen = canvas();
  seen.app("a", { kind: "files", digest: "1" });
  seen.app("a", read(4, "x"));
  seen.app("a", { kind: "files", digest: "2" });
  seen.seen("a");
  seen.app("a", read(9, "other"));
  expect(seen.beat("a")).toBe(0);
});
