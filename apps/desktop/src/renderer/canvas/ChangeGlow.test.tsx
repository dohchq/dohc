// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentLightsContext } from "./AgentLight";
import { ImageView } from "../ImageView";
import { PendingState } from "../ui/PendingState";
import { createAgentLights } from "./agentLights";
import { ChangeGlow, clearNow, SeenWidgetProvider } from "./ChangeGlow";
import {
  SeenCanvas,
  keepSeenCanvases,
  keepSeenHomes,
  seenCanvas,
  seenHome,
  seenAs,
  useSeenCanvas,
  useStandIns,
  seenOrStandIn,
} from "./seen";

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
  vi.useRealTimers();
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (Element.prototype as Partial<Element>).animate;
  delete document.documentElement.dataset.systemReducedMotion;
});

const canvas = () => new SeenCanvas("home", "canvas");
const saved = () => act(async () => {});

it("carries one quiet return cue through restart without marking unseen content read", async () => {
  const seen = canvas();
  seen.show("a", "file", "before");
  seen.show("b", "file", "before");
  await saved();
  expect(seen.changed()).toBe(false);
  const notify = vi.fn();
  const stop = seen.onChange(notify);
  seen.show("a", "file", "after");
  seen.show("a", "file", "later");
  seen.show("b", "file", "after");
  seen.show("b", "file", "before");
  await saved();
  expect(notify).toHaveBeenCalledTimes(1);
  expect(seen.changed()).toBe(true);
  const back = canvas();
  expect(back.changed()).toBe(true);
  expect(new SeenCanvas("other", "canvas").changed()).toBe(false);
  back.keep(new Set(["a", "b"]));
  back.show("a", "file", "later");
  expect(back.beat("a")).toBeGreaterThan(0);
  expect(back.changed()).toBe(true);
  back.seen("a");
  await saved();
  expect(canvas().changed()).toBe(false);
  stop();
  seen.show("a", "file", "before");
  expect(seen.changed()).toBe(false);
  seen.show("a@other", "file", "before");
  seen.show("a@other", "file", "later");
  expect(seen.changed()).toBe(false);
});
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

/** Puts the widget and its canvas on screen, and `over` it something else. */
function place(card: DOMRect, stage: DOMRect, over: () => Element | null) {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return this.classList.contains("cv-stage") ? stage : card;
  });
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(card.width / 2);
  document.elementFromPoint = over;
}
const onStage = (seen: SeenCanvas) =>
  render(
    <div className="cv-stage">
      <article className="cv-card" data-testid="card">
        <ChangeGlow seen={seen} id="a" open />
      </article>
      <article className="cv-card" data-testid="other" />
    </div>,
  );

it("goes around the part of the widget that is on screen", async () => {
  place(new DOMRect(-100, 50, 400, 300), new DOMRect(0, 0, 200, 1000), () => null);
  const seen = canvas();
  const view = onStage(seen);
  await change(seen, "1");
  await change(seen, "2");
  views.at(-1)!.ratio(1);
  // The canvas is drawn at twice its size.
  const light = view.container.querySelector<HTMLElement>(".cv-glow")!;
  expect(light.style.inset).toBe("0px 50px 0px 50px");
  finish();
  expect(light.style.inset).toBe("");
});

/** Stands in the widget for a file that has not opened yet. */
function unopened(card: HTMLElement) {
  const placeholder = document.createElement("div");
  placeholder.setAttribute("data-cv-waiting", "");
  card.append(placeholder);
  return placeholder;
}

it("waits while its file is unopened or loading, or another widget or a dialog covers it, also one that came during the light", async () => {
  vi.useFakeTimers();
  let over: Element | null = null;
  place(new DOMRect(0, 0, 400, 300), new DOMRect(0, 0, 1000, 1000), () => over);
  const seen = canvas();
  const view = onStage(seen);
  await change(seen, "1");
  await change(seen, "2");
  over = view.getByTestId("other");
  views.at(-1)!.ratio(1);
  act(() => vi.advanceTimersByTime(5_000));
  expect(lights).toHaveLength(0);
  over = document.body;
  act(() => vi.advanceTimersByTime(1_000));
  expect(lights).toHaveLength(0);
  over = view.getByTestId("card");
  act(() => vi.advanceTimersByTime(1_000));
  expect(lights).toHaveLength(1);
  over = view.getByTestId("other");
  finish();
  expect(seen.beat("a")).toBeGreaterThan(0);
  over = null;
  act(() => vi.advanceTimersByTime(1_000));
  expect(lights).toHaveLength(2);
  finish();
  expect(seen.beat("a")).toBe(0);
  const placeholder = unopened(view.getByTestId("card"));
  await change(seen, "3");
  views.at(-1)!.ratio(1);
  act(() => vi.advanceTimersByTime(5_000));
  expect(lights).toHaveLength(2);
  expect(seen.beat("a")).toBeGreaterThan(0);
  // It opens, but its text takes a while to come.
  placeholder.removeAttribute("data-cv-waiting");
  placeholder.className = "cv-file";
  const reading = render(<PendingState label="Loading…" />, { container: placeholder });
  act(() => vi.advanceTimersByTime(5_000));
  expect(lights).toHaveLength(2);
  expect(seen.beat("a")).toBeGreaterThan(0);
  reading.rerender(<p>Its text</p>);
  act(() => vi.advanceTimersByTime(1_000));
  expect(lights).toHaveLength(3);
  finish();
  expect(seen.beat("a")).toBe(0);
});

it("takes a picture as unread until it loads or fails, and a note never for a class in it", () => {
  place(new DOMRect(0, 0, 400, 300), new DOMRect(0, 0, 1000, 1000), () => null);
  const view = render(
    <article className="cv-card cv-file" data-testid="card">
      <code className="language-js cv-waiting cv-doc-state cv-pdf" />
      <ImageView path="orbit.png" url="orbit.png" />
    </article>,
  );
  const clear = () => clearNow(view.getByTestId("card"));
  expect(clear()).toBe(false);
  fireEvent.load(screen.getByRole("img", { hidden: true }));
  expect(clear()).toBe(true);
  fireEvent.error(screen.getByRole("img"));
  expect(clear()).toBe(true);
});

it("keeps its record to a size, and drops the widgets saved longest ago first", async () => {
  for (let i = 0; i < 5; i += 1) {
    const seen = canvas();
    seen.show(`w${i}`, "file", "x".repeat(600_000));
    await saved();
  }
  const kept = Object.keys(localStorage).filter((key) => key.startsWith("dohc:seen:"));
  expect(kept.map((key) => key.split(":").at(-1)).toSorted()).toEqual(["w2", "w3", "w4"]);
});

it("keeps each account's record of a home apart, also after signing out and back in", async () => {
  expect(seenHome("synced", null)).toBe("synced");
  const sam = seenCanvas(seenHome("synced", "sam"), "c");
  expect(seenCanvas("synced", "c")).toBe(sam);
  await change(sam, "1");
  await change(sam, "2");
  const alex = seenCanvas(seenHome("synced", "alex"), "c");
  await change(alex, "2");
  expect(alex.beat("a")).toBe(0);
  await change(alex, "3");
  expect(alex.beat("a")).toBeGreaterThan(0);
  alex.seen("a");
  expect(seenCanvas(seenHome("synced", "sam"), "c")).toBe(sam);
  expect(sam.beat("a")).toBeGreaterThan(0);
  expect(JSON.stringify(localStorage)).not.toMatch(/sam|alex/);
  keepSeenCanvases("synced", new Set());
  expect(Object.keys(localStorage)).toEqual(["dohc:seen:synced@by"]);
});

it("lights nothing until it is known who looks, and then compares what apps and lists said", async () => {
  const known = seenCanvas("late", "c");
  known.app("a", read(1, "x"));
  known.show("a", "file", "1");
  function Page({ home }: { home: string | null }) {
    const seen = useSeenCanvas("ws", home, "c");
    const app = useRef(false);
    if (!app.current) seen.app("a", read(2, "y"));
    app.current = true;
    return (
      <SeenWidgetProvider seen={seen} id="a">
        <ChangeGlow seen={seen} id="a" open />
        <input aria-label="kept" />
      </SeenWidgetProvider>
    );
  }
  const view = render(<Page home={null} />);
  const input = view.getByLabelText("kept");
  expect(known.beat("a")).toBe(0);
  expect(views).toHaveLength(0);
  await act(async () => view.rerender(<Page home="late" />));
  expect(known.beat("a")).toBeGreaterThan(0);
  expect(view.getByLabelText("kept")).toBe(input);
});

it("keeps what a widget draws when its record comes", () => {
  const at = (seen?: SeenCanvas) => (
    <SeenWidgetProvider seen={seen} id="a">
      <input aria-label="kept" />
    </SeenWidgetProvider>
  );
  const view = render(at());
  const input = view.getByLabelText("kept");
  view.rerender(at(canvas()));
  expect(view.getByLabelText("kept")).toBe(input);
});

it("keeps an edit made elsewhere right after a light, if dohc closes before it can light again", async () => {
  vi.useFakeTimers();
  const seen = canvas();
  seen.edited("a", false);
  seen.seen("a");
  vi.advanceTimersByTime(1_000);
  seen.edited("a", false);
  await saved();
  expect(seen.beat("a")).toBe(0);
  expect(canvas().beat("a")).toBeGreaterThan(0);
  vi.advanceTimersByTime(2_000);
  expect(seen.beat("a")).toBeGreaterThan(0);
});

it("starts a widget over when the person points it at another source", async () => {
  const seen = canvas();
  await change(seen, "1");
  await change(seen, "gone");
  seen.restart("a");
  expect(seen.beat("a")).toBe(0);
  await change(seen, "7");
  expect(seen.beat("a")).toBe(0);
  await change(seen, "8");
  expect(seen.beat("a")).toBeGreaterThan(0);
  // Undo points it back. A step that only moves it starts nothing over.
  const at = (reference: string) => [{ id: "a", reference }, { id: "b" }];
  seen.repointed(at("new"), at("new"));
  expect(seen.beat("a")).toBeGreaterThan(0);
  seen.repointed(at("new"), at("old"));
  await change(seen, "1");
  expect(seen.beat("a")).toBe(0);
});

it("waits while the canvas is moved by hand or peeked, and does not repeat a light that ends then", async () => {
  vi.useFakeTimers();
  const seen = canvas();
  const at = (hand: boolean) => (
    <div className="cv-stage" {...(hand ? { "data-cv-hand": "" } : {})}>
      <article className="cv-card">
        <ChangeGlow seen={seen} id="a" open />
      </article>
    </div>
  );
  const view = render(at(true));
  await change(seen, "1");
  await change(seen, "2");
  views.at(-1)!.ratio(1);
  expect(lights).toHaveLength(0);
  view.rerender(at(false));
  act(() => vi.advanceTimersByTime(1_000));
  expect(lights).toHaveLength(1);
  view.rerender(at(true));
  finish();
  expect(seen.beat("a")).toBe(0);
});

it("lights an outside edit once when its note opens again before its file is checked", () => {
  vi.useFakeTimers();
  const seen = new SeenCanvas("home", "canvas");
  seen.file("a", "0".repeat(32), true);
  let close = seen.editing("a");
  const again = (text: string) => {
    seen.edited("a", false, text.repeat(64));
    expect(seen.beat("a")).toBeGreaterThan(0);
    seen.seen("a");
    close();
    close = seen.editing("a");
    vi.advanceTimersByTime(300);
  };
  again("1");
  seen.file("a", "1".repeat(32));
  vi.advanceTimersByTime(5_000);
  expect(seen.beat("a")).toBe(0);
  // Another change came as it opened again, so nothing here has said it.
  again("2");
  seen.file("a", "3".repeat(32));
  vi.advanceTimersByTime(5_000);
  expect(seen.beat("a")).toBeGreaterThan(0);
});

it("saves nothing more for a home that is gone", async () => {
  const seen = seenCanvas("left", "c");
  await change(seen, "1");
  keepSeenHomes([]);
  await change(seen, "2");
  expect(Object.keys(localStorage).filter((key) => key.includes("left"))).toEqual([]);
});

it("lights a note changed back to an earlier version by someone else", () => {
  vi.useFakeTimers();
  const seen = canvas();
  const [a, b, c] = ["a", "b", "c"].map((text) => text.repeat(32)) as [string, string, string];
  seen.file("a", a, true);
  const close = seen.editing("a");
  seen.edited("a", false, b.repeat(2));
  seen.file("a", b);
  seen.seen("a");
  close();
  seen.file("a", c, true);
  seen.seen("a");
  expect(seen.beat("a")).toBe(0);
  seen.file("a", b, true);
  expect(seen.beat("a")).toBeGreaterThan(0);
  // Its editor read c and then b again before the file was checked.
  seen.seen("a");
  const end = seen.editing("a");
  seen.edited("a", false, c.repeat(2));
  seen.edited("a", false, b.repeat(2));
  seen.file("a", b);
  vi.advanceTimersByTime(5_000);
  seen.seen("a");
  end();
  seen.file("a", c, true);
  expect(seen.beat("a")).toBeGreaterThan(0);
});

it("hears a read and a write that began before it was known who looks", () => {
  const list = (seen: SeenCanvas, revision: number, name: string, version: number) =>
    seen.list(
      "a",
      { operationId: "read", input: {} },
      { result: { rows: [{ id: 1, version, name }], nextCursor: null }, revision },
    );
  const known = seenCanvas("began", "c");
  list(known, 4, "x", 1);
  const early = new SeenCanvas(null, "c");
  const ended = early.writing("a");
  known.takeOver(early);
  list(known, 5, "y", 2);
  expect(known.beat("a")).toBe(0);
  ended([{ result: { id: 1, version: 2 }, revision: 5 }]);
  expect(known.beat("a")).toBe(0);
  list(early, 6, "z", 3);
  expect(known.beat("a")).toBeGreaterThan(0);
});

it("starts a new stand-in each time the account changes", async () => {
  const stands: SeenCanvas[] = [];
  function Page({ home }: { home: string | null }) {
    const seen = useSeenCanvas("ws", home, "c", true);
    if (stands.at(-1) !== seen) stands.push(seen);
    return null;
  }
  const view = render(<Page home={null} />);
  view.rerender(<Page home="one" />);
  view.rerender(<Page home={null} />);
  stands.at(-1)!.markUnseen("a");
  view.rerender(<Page home="two" />);
  expect(new Set(stands).size).toBe(4);
  expect(seenCanvas("one", "c").beat("a")).toBe(0);
  expect(seenCanvas("two", "c").beat("a")).toBeGreaterThan(0);
  expect(seenCanvas("two", "c").local).toBe(true);
});

it("takes an earlier revision for a restored Collection only in a home on this computer", () => {
  const lit = (local: boolean) => {
    const seen = seenCanvas(`restored-${local}`, "c");
    seen.local = local;
    seen.app("a", { ...read(9, "x"), back: false });
    seen.app("a", { ...read(4, "y"), back: true });
    return seen.beat("a") > 0;
  };
  expect([lit(true), lit(false)]).toEqual([true, false]);
});

it("keeps what an unreadable record was over a restart", async () => {
  const seen = canvas();
  seen.items("a", "records", { one: "1", two: "2" });
  await saved();
  const again = canvas();
  again.items("a", "records", { one: "1", two: null });
  expect(again.beat("a")).toBe(0);
  again.items("a", "records", { one: "3", two: null });
  expect(again.beat("a")).toBeGreaterThan(0);
});

it("does not take its own write for a restored Collection when a read came while it was out", () => {
  const seen = seenCanvas("own-write", "c");
  seen.local = true;
  const app = (revision: number, answer: string) => seen.app("a", read(revision, answer));
  app(4, "x");
  seen.app("a", { kind: "write", id: "w" });
  app(4, "x");
  seen.app("a", { kind: "wrote", id: "w", saved: { dataset: "d", revision: 5 } });
  app(5, "y");
  expect(seen.beat("a")).toBe(0);
  const list = (revision: number, name: string, version: number) =>
    seen.list(
      "b",
      { operationId: "read", input: {} },
      {
        result: { rows: [{ id: 1, version, name }], nextCursor: null },
        revision,
        asked: performance.now() + 1,
      },
    );
  list(4, "x", 1);
  const ended = seen.writing("b");
  list(4, "x", 1);
  ended([{ result: { id: 1, version: 2 }, revision: 5 }]);
  list(5, "y", 2);
  expect(seen.beat("b")).toBe(0);
});

it("starts a widget over that was pointed elsewhere before it was known who looks, on screen or not", async () => {
  const known = seenCanvas("pointed", "p");
  const other = seenCanvas("pointed", "q");
  await change(known, "old");
  await change(other, "old");
  function Desk({ home, canvas }: { home: string | null; canvas: string }) {
    useStandIns("ws", home);
    return <Page key={canvas} home={home} canvas={canvas} />;
  }
  function Page({ home, canvas }: { home: string | null; canvas: string }) {
    useSeenCanvas("ws", home, canvas);
    return null;
  }
  const view = render(<Desk home={null} canvas="p" />);
  const early = seenOrStandIn("ws", null, "p");
  early.restart("a");
  // An app there goes on reading meanwhile.
  for (let read = 0; read < 300; read += 1) early.app("b", { kind: "work", id: read });
  view.rerender(<Desk home={null} canvas="r" />);
  seenOrStandIn("ws", null, "q").restart("a");
  view.rerender(<Desk home="pointed" canvas="r" />);
  await change(known, "new");
  await change(other, "new");
  expect([known.beat("a"), other.beat("a")]).toEqual([0, 0]);
  // What stood in for someone who left says nothing to whoever comes next.
  view.rerender(<Desk home={null} canvas="p" />);
  seenOrStandIn("ws", null, "p").markUnseen("a");
  view.unmount();
  render(<Desk home="pointed" canvas="p" />);
  expect(known.beat("a")).toBe(0);
});

it("keeps what each version shows apart, so opening another one lights nothing", async () => {
  const seen = seenCanvas("versions", "c");
  const file = { kind: "file", path: "a.md" } as const;
  const there = seenAs("a", file, "v1");
  expect([seenAs("a", file, "main"), seenAs("a", file, undefined)]).toEqual(["a", "a"]);
  seen.file("a", "main text");
  seen.file(there, "its text");
  seen.file("a", "main text");
  await saved();
  expect([seen.beat("a"), seen.beat(there)]).toEqual([0, 0]);
  // What an agent changes in either is news there alone.
  seen.file(there, "new text");
  expect(seen.beat("a")).toBe(0);
  expect(seen.beat(there)).toBeGreaterThan(0);
  // A canvas or widget that only one of them has stays known while the other is open.
  await saved();
  seen.keep(new Set(["b"]));
  keepSeenCanvases("versions", new Set());
  const again = seenCanvas("versions", "c");
  again.file(there, "newer text");
  expect(again.beat(there)).toBeGreaterThan(0);
  again.file("a", "main text");
  await saved();
  again.keep(new Set([seenAs("b", file, "v1")]), "v1");
  expect(Object.keys(localStorage).filter((key) => key.includes("versions"))).toEqual([
    "dohc:seen:versions:c:a",
  ]);
});

it("has one record of what every version shares", () => {
  const table = { kind: "table", path: "t", tableId: "t", datasetId: "d" } as const;
  for (const source of [table, { kind: "room" }] as const)
    expect(seenAs("a", source, "v1")).toBe("a");
  expect(seenAs("thread:a", undefined, "v1")).toBe("thread:a");
  // Each version's canvas has an address of its own for a web page.
  expect(
    seenAs("a", { kind: "browser", url: "https://example.com", profile: "default" }, "v1"),
  ).not.toBe("a");
});

const listed = (seen: SeenCanvas, revision: number, name: string, asked = performance.now()) =>
  seen.list(
    "b",
    { operationId: "read", input: {} },
    { result: { rows: [{ id: 1, version: 1, name }], nextCursor: null }, revision, asked },
  );

it.each([
  ["answered before the write ends", true],
  ["answered after it", false],
])("marks a restored Collection while a write is out, %s", async (_, before) => {
  // Since dohc last closed, or while the app and the list are open.
  for (const restarted of [true, false]) {
    let seen = canvas();
    seen.local = true;
    const app = (revision: number, answer: string, back = false) =>
      seen.app("a", { ...read(revision, answer), back });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    app(4, "x");
    listed(seen, 4, "x");
    vi.runAllTimers();
    vi.useRealTimers();
    if (restarted) (seen = canvas()).local = true;
    const back = !restarted;
    seen.app("a", { kind: "write", id: "w" });
    const ended = seen.writing("b");
    const asked = performance.now();
    if (before) {
      app(0, "y", back);
      listed(seen, 0, "y", asked);
    }
    seen.app("a", {
      kind: "wrote",
      id: "w",
      saved: { dataset: "d", revision: 1, back: back && !before },
    });
    ended([{ result: { id: 2, version: 1 }, revision: 1 }]);
    if (!before) {
      app(1, "y");
      listed(seen, 1, "y", asked);
    }
    expect([seen.beat("a") > 0, seen.beat("b") > 0]).toEqual([true, true]);
    seen.seen("a");
    seen.seen("b");
    app(1, "y");
    listed(seen, 1, "y");
    expect([seen.beat("a"), seen.beat("b")]).toEqual([0, 0]);
    localStorage.clear();
  }
});

it("keeps the other records when one is too large to keep", async () => {
  const seen = canvas();
  await change(seen, "one");
  const kept = Object.keys(localStorage).filter((key) => key.startsWith("dohc:seen:"));
  seen.items("big", "records", { ["x".repeat(2_000_001)]: "1" });
  await saved();
  expect(kept.length).toBeGreaterThan(0);
  expect(Object.keys(localStorage)).toEqual(expect.arrayContaining(kept));
  // It goes without its records, and still knows what it last showed.
  const again = canvas();
  again.items("big", "records", { ["x".repeat(2_000_001)]: "1" });
  expect(again.beat("big")).toBe(0);
  again.items("big", "records", { one: "1" });
  expect(again.beat("big")).toBeGreaterThan(0);
});

it("does not take an app's retry after a restart for a restored Collection", async () => {
  let seen = canvas();
  seen.local = true;
  const app = (revision: number, answer: string) => seen.app("a", read(revision, answer));
  const wrote = (id: string, revision: number, replayed = false) => {
    seen.app("a", { kind: "write", id });
    seen.app("a", { kind: "wrote", id, saved: { dataset: "d", revision, replayed } });
  };
  vi.useFakeTimers();
  app(4, "x");
  vi.runAllTimers();
  vi.useRealTimers();
  (seen = canvas()).local = true;
  wrote("again", 4, true);
  wrote("next", 5);
  app(5, "y");
  expect(seen.beat("a")).toBe(0);
});

it("keeps an app that asks about very many times to its share of the store", async () => {
  const seen = canvas();
  await change(seen, "one");
  const kept = Object.keys(localStorage).filter((key) => key.startsWith("dohc:seen:"));
  const times = " now".repeat(1_000);
  vi.useFakeTimers();
  for (let read = 0; read < 512; read += 1)
    seen.app("big", { kind: "read", dataset: "d", read: read + times, answer: "x", revision: 4 });
  vi.runAllTimers();
  vi.useRealTimers();
  expect(kept.length).toBeGreaterThan(0);
  expect(Object.keys(localStorage)).toEqual(expect.arrayContaining(kept));
  expect(Math.max(...Object.values(localStorage).map((text) => text.length))).toBeLessThan(110_000);
});

const NOTE = { kind: "file", path: "a.md" } as const;
function drawForAgent(seen: SeenCanvas) {
  const agents = createAgentLights();
  const at = (open: boolean) => (
    <AgentLightsContext value={{ lights: agents, canvasId: "c", roomId: "r" }}>
      <div className="cv-stage">
        <article className="cv-card" data-testid="card">
          <ChangeGlow seen={seen} id="a" open={open} source={{ ...NOTE }} />
        </article>
        <article className="cv-card" data-testid="other" />
      </div>
    </AgentLightsContext>
  );
  const view = render(at(true));
  return {
    ...view,
    save: (path = "a.md", deleted = false) => act(() => agents.saved("file:" + path, deleted)),
    open: (now: boolean) => view.rerender(at(now)),
    ring: view.container.querySelector<HTMLElement>(".cv-glow")!,
  };
}
const landed = () => lights.filter(({ frames }) => frames.length === 4).length;

it("lands a line once for an agent's save, in place of the light for that change", async () => {
  const seen = canvas();
  const { save, ring } = drawForAgent(seen);
  save("b.md");
  expect(lights).toHaveLength(0);
  await change(seen, "1");
  await change(seen, "2");
  views.at(-1)!.ratio(1);
  expect(lights).toHaveLength(1);
  save();
  expect(lights[0]!.playState).toBe("idle");
  expect(landed()).toBe(1);
  expect(ring.hasAttribute("data-cv-saved")).toBe(true);
  expect(seen.beat("a")).toBeGreaterThan(0);
  finish();
  expect(seen.beat("a")).toBe(0);
  expect(ring.hasAttribute("data-cv-saved")).toBe(false);
  expect(lights).toHaveLength(2);
});

it("lands a line for a save whose change was shown before, and covers one that shows during it", async () => {
  const seen = canvas();
  const { save } = drawForAgent(seen);
  await change(seen, "1");
  save();
  expect(landed()).toBe(1);
  lights[0]!.currentTime = 600;
  await change(seen, "2");
  views.at(-1)!.ratio(1);
  // The line goes back to where it had landed, so that change is on screen for as long.
  expect(lights[0]!.currentTime).toBe(210);
  finish();
  expect(seen.beat("a")).toBe(0);
  expect(lights).toHaveLength(1);
});

it("keeps a change due when the line for it had not been up long enough", async () => {
  const seen = canvas();
  const { save, open } = drawForAgent(seen);
  await change(seen, "1");
  save();
  await change(seen, "2");
  lights[0]!.currentTime = 400;
  open(false);
  expect(seen.beat("a")).toBeGreaterThan(0);
  // Back again it is a change like any other. The save is not played twice.
  open(true);
  views.at(-1)!.ratio(1);
  expect(landed()).toBe(1);
  expect(lights).toHaveLength(2);
});

it("lands no line where nobody could see it, then or later", async () => {
  let over: Element | null = null;
  place(new DOMRect(0, 0, 400, 300), new DOMRect(0, 0, 1000, 1000), () => over);
  const { save, open, getByTestId, ring } = drawForAgent(canvas());
  const placeholder = unopened(ring.parentElement!);
  save();
  placeholder.remove();
  open(false);
  save();
  open(true);
  hide(true);
  save();
  hide(false);
  over = getByTestId("other");
  save();
  over = null;
  save("a.md", true);
  expect(lights).toHaveLength(0);
  place(new DOMRect(990, 0, 400, 300), new DOMRect(0, 0, 1000, 1000), () => null);
  save();
  expect(lights).toHaveLength(0);
  place(new DOMRect(0, 0, 400, 300), new DOMRect(0, 0, 1000, 1000), () => null);
  save();
  expect(landed()).toBe(1);
  // One that is up when the window goes away does not come back with it.
  hide(true);
  hide(false);
  expect(lights).toHaveLength(1);
});

it("lands a line as a run of saves begins and once more when it is over", () => {
  vi.useFakeTimers();
  const { save } = drawForAgent(canvas());
  for (let i = 0; i < 10; i += 1) {
    save();
    if (i === 0) finish();
    act(() => vi.advanceTimersByTime(1_000));
  }
  expect(landed()).toBe(1);
  act(() => vi.advanceTimersByTime(1_000));
  expect(landed()).toBe(2);
  finish();
  act(() => vi.advanceTimersByTime(60_000));
  expect(landed()).toBe(2);
});

it("holds the line of a save still with reduced motion", () => {
  document.documentElement.dataset.systemReducedMotion = "true";
  const { save } = drawForAgent(canvas());
  save();
  expect(lights[0]).toMatchObject({ frames: [{ opacity: 1 }, { opacity: 1 }], ms: 1500 });
});
