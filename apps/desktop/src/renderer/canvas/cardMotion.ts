import { useEffect, useRef, type RefObject } from "react";
import { MOTION, animate, prefersReducedMotion } from "../reducedMotion";
import type { Bounds, Camera, Placement, Point } from "./types";

type Slide = { from: Point; at: Point; to: Bounds; start?: number };
type Jump = { id: string; by: Point; motion: Animation };
type Grow = { id: string; from: Bounds; to: Bounds; motion: Animation };

const FRAME_MS = 1000 / 60;
// How much faster than its average a slide starts.
export const SLIDE_START = 4;
const settle = (progress: number) => 1 - (1 - progress) ** SLIDE_START;
const between = (a: number, b: number, k: number) => a + (b - a) * k;
const samePlace = (a: Point, b: Point) => Math.abs(a.x - b.x) < 0.01 && Math.abs(a.y - b.y) < 0.01;
const translate = ({ x, y }: Point) => `translate(${x}px, ${y}px)`;

const onScreen = (b: Bounds, c: Camera): Bounds => ({
  x: c.x + b.x * c.zoom,
  y: c.y + b.y * c.zoom,
  width: b.width * c.zoom,
  height: b.height * c.zoom,
});

// `share` of `to` about its own center, moved to the center of `from`.
function shrunk(from: Bounds, to: Bounds) {
  const share = Math.min(from.width / to.width, from.height / to.height);
  return {
    share,
    dx: from.x + from.width / 2 - (to.x + to.width / 2),
    dy: from.y + from.height / 2 - (to.y + to.height / 2),
  };
}

interface Options {
  cards: RefObject<Map<string, HTMLElement>>;
  placements: readonly Placement[];
  expandedId: string | null;
  // A hidden canvas, or one still loading its widgets, takes every change as given.
  still: boolean;
  view(): { width: number; height: number };
  camera(): Camera;
  onFrame(): void;
}

// Shows where widgets came from. The page already holds every final place, so
// a motion only delays what the eye sees and can end at any frame.
export function useCardMotion(options: Options) {
  // The last place each widget was given, by a render or by this stage's own move.
  const known = useRef<Map<string, Bounds> | null>(null);
  const slides = useRef(new Map<string, Slide>());
  const frame = useRef<number | null>(null);
  const wasStill = useRef(true);
  const expanded = useRef<{ id: string; left: number; top: number; right: number; bottom: number }>(
    undefined,
  );
  const grown = useRef<Grow>(undefined);
  const jumps = useRef<Jump[]>([]);
  useEffect(
    () => () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      frame.current = null;
    },
    [],
  );

  function step(time: number) {
    frame.current = null;
    for (const [id, slide] of slides.current) {
      // The first frame already moves.
      slide.start ??= time - FRAME_MS;
      const progress = Math.max(0, time - slide.start) / MOTION.move;
      const { from, to } = slide;
      const k = settle(Math.min(1, progress));
      slide.at = progress < 1 ? { x: between(from.x, to.x, k), y: between(from.y, to.y, k) } : to;
      if (progress >= 1) slides.current.delete(id);
      const element = options.cards.current.get(id);
      if (element) element.style.transform = translate(slide.at);
    }
    if (slides.current.size) frame.current = requestAnimationFrame(step);
    options.onFrame();
  }

  function land() {
    if (!slides.current.size) return;
    for (const id of slides.current.keys()) {
      const element = options.cards.current.get(id);
      const to = known.current?.get(id);
      if (element && to && id !== options.expandedId) element.style.transform = translate(to);
    }
    slides.current.clear();
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
    options.onFrame();
  }

  // Within a screen of the view, so a widget can come from or go to just outside it.
  function near(b: Bounds) {
    const { width, height } = options.view();
    const s = onScreen(b, options.camera());
    return (
      s.x < 2 * width && s.y < 2 * height && s.x + s.width > -width && s.y + s.height > -height
    );
  }

  function pop(element: HTMLElement) {
    animate(element, [{ transform: "scale(0.9)" }, { transform: "scale(1)" }], "enter", {
      composite: "add",
    });
    animate(element, [{ opacity: 0 }, { opacity: 1 }], "enter");
  }

  // One scale for both axes, so nothing inside looks stretched. `zoom` is the
  // scale the widget already has at the end of the motion.
  function grow(id: string, element: HTMLElement, from: Bounds, to: Bounds, zoom: number) {
    const running = grown.current;
    if (running?.id === id && running.motion.playState === "running") {
      const k = running.motion.effect?.getComputedTiming().progress ?? 1;
      const { share, dx, dy } = shrunk(running.from, running.to);
      const size = between(share, 1, k);
      const width = running.to.width * size;
      const height = running.to.height * size;
      from = {
        x: running.to.x + running.to.width / 2 + dx * (1 - k) - width / 2,
        y: running.to.y + running.to.height / 2 + dy * (1 - k) - height / 2,
        width,
        height,
      };
    }
    running?.motion.cancel();
    const { share, dx, dy } = shrunk(from, to);
    const motion = animate(
      element,
      [
        { transform: `translate(${dx / zoom}px, ${dy / zoom}px) scale(${share})` },
        { transform: "translate(0px, 0px) scale(1)" },
      ],
      "move",
      { composite: "add" },
    );
    grown.current = motion ? { id, from, to, motion } : undefined;
  }

  function endJumps() {
    for (const { motion } of jumps.current) motion.cancel();
    jumps.current = [];
  }

  // Expanding turns the plane's transform off, so both ends are measured on the stage.
  function resize(still: boolean) {
    const { cards, placements, expandedId } = options;
    const before = expanded.current;
    if (before?.id === expandedId || (!before && !expandedId)) return;
    expanded.current = undefined;
    endJumps();
    const id = expandedId ?? before!.id;
    const element = cards.current.get(id);
    const bounds = placements.find((p) => p.id === id)?.bounds;
    if (!element || !bounds) return;
    const view = options.view();
    const camera = options.camera();
    const small = onScreen({ ...bounds, ...slides.current.get(id)?.at }, camera);
    if (expandedId) {
      const { offsetLeft: x, offsetTop: y, offsetWidth: width, offsetHeight: height } = element;
      if (!width || !height) return;
      expanded.current = {
        id,
        left: x,
        top: y,
        right: view.width - x - width,
        bottom: view.height - y - height,
      };
      if (!still) grow(id, element, small, { x, y, width, height }, 1);
    } else if (!still && before) {
      const { left: x, top: y, right, bottom } = before;
      const large = { x, y, width: view.width - x - right, height: view.height - y - bottom };
      if (large.width > 0 && large.height > 0) grow(id, element, large, small, camera.zoom);
    }
  }

  return {
    // Where a sliding widget is on screen.
    at(id: string): Point | undefined {
      const slide = slides.current.get(id)?.at;
      const place = slide ?? known.current?.get(id);
      const left = jumps.current.filter((j) => j.id === id && j.motion.playState === "running");
      if (!place || !left.length) return slide;
      let { x, y } = place;
      for (const { by, motion } of left) {
        const k = 1 - (motion.effect?.getComputedTiming().progress ?? 1);
        x += by.x * k;
        y += by.y * k;
      }
      return { x, y };
    },
    sliding: () => slides.current as ReadonlyMap<string, Slide>,
    // Ends a restore and says how far a slide still has to go, to measure where the widget will be.
    // Until its first frame, a slide leaves the widget at the end, where the render put it.
    ahead(id: string): Point {
      if (grown.current?.id === id) grown.current.motion.cancel();
      endJumps();
      const slide = slides.current.get(id);
      if (slide?.start === undefined) return { x: 0, y: 0 };
      return { x: slide.to.x - slide.at.x, y: slide.to.y - slide.at.y };
    },
    // The stage takes the widget from here, wherever it is.
    stop(id: string) {
      slides.current.delete(id);
      if (grown.current?.id === id) grown.current.motion.cancel();
      endJumps();
    },
    // Slides a dragged widget over a jump the stage just made with it. Added to its place, so
    // the drag goes on and another jump can turn it around at any frame.
    jump(id: string, from: Point, to: Point) {
      const element = options.cards.current.get(id);
      if (!element || samePlace(from, to)) return;
      const by = { x: from.x - to.x, y: from.y - to.y };
      const frames = [{ transform: translate(by) }, { transform: "translate(0px, 0px)" }];
      const motion = animate(element, frames, "move", { composite: "add" });
      if (motion) jumps.current.push({ id, by, motion });
    },
    // The stage shows this place itself, so arriving there isn't a move.
    place: (id: string, bounds: Bounds) => void known.current?.set(id, bounds),
    // Call after each render.
    arrive() {
      const { cards, placements, expandedId } = options;
      const still = options.still || wasStill.current;
      wasStill.current = options.still;
      resize(still);
      const before = known.current;
      known.current = new Map(placements.map((p) => [p.id, p.bounds]));
      if (still || !before || expandedId) return land();
      for (const id of slides.current.keys()) if (!known.current.has(id)) slides.current.delete(id);
      const reduced = prefersReducedMotion();
      for (const { id, bounds } of placements) {
        const was = before.get(id);
        const slide = slides.current.get(id);
        if (slide && samePlace(slide.to, bounds)) {
          slide.to = bounds;
          continue;
        }
        slides.current.delete(id);
        const element = cards.current.get(id);
        if (!element || (was && samePlace(was, bounds))) continue;
        if (!was) {
          if (near(bounds)) pop(element);
          continue;
        }
        // Only the place. The size is already the new one.
        const { x, y } = slide?.at ?? was;
        const from = { x, y };
        if (reduced || !(near(bounds) || near({ ...bounds, ...from }))) continue;
        slides.current.set(id, { from, at: from, to: bounds });
        frame.current ??= requestAnimationFrame(step);
      }
    },
  };
}
