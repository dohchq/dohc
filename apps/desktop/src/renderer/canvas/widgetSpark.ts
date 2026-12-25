import { useEffect, useRef, type RefObject } from "react";
import { bridge } from "../bridge";
import { flash, prefersReducedMotion } from "../reducedMotion";
import { clearNow } from "./ChangeGlow";
import type { Placement } from "./types";
import type { SeenCanvas } from "./seen";
import { createSparks, type Sparks } from "./sparks";
import "./widgetSpark.css";

const LEAVE_MS = 200;
const TRAVEL_MS = 400;
const ALL_MS = 480;
/** Without motion, both edges are lit this long instead. */
const STILL_MS = 500;
/** The spark's own length, in screen pixels. */
const LENGTH = 56;
/** A widget has a bar of this height above its box, which the lights leave out. */
const BAR = 46;
/** How much of a widget has to be on screen, in pixels each way. A smaller one has to be there whole. */
const IN_VIEW = 24;

type Box = { x: number; y: number; width: number; height: number };

/** The nearest points of two stretches of one axis. Where they overlap, the middle of that. */
function nearest(a: number, aSize: number, b: number, bSize: number): [number, number] {
  if (a + aSize < b) return [a + aSize, b];
  if (b + bSize < a) return [a, b + bSize];
  const middle = (Math.max(a, b) + Math.min(a + aSize, b + bSize)) / 2;
  return [middle, middle];
}

function inView(card: Element, stage: DOMRect): boolean {
  const box = card.getBoundingClientRect();
  // Half a pixel less, since a whole widget can measure a hair under its own size.
  const enough = (seen: number, size: number) => seen > 0 && seen >= Math.min(IN_VIEW, size) - 0.5;
  return (
    enough(Math.min(box.right, stage.right) - Math.max(box.left, stage.left), box.width) &&
    enough(Math.min(box.bottom, stage.bottom) - Math.max(box.top, stage.top), box.height)
  );
}

/**
 * A light that leaves one widget's edge and arrives at another's. It lies behind every widget, so it
 * never covers one, and it goes by itself. Nothing is drawn unless both widgets can be seen.
 */
export function drawSpark(plane: HTMLElement, from: string, to: string): void {
  const card = (id: string) =>
    plane.querySelector<HTMLElement>(`:scope > .cv-card[data-cv-id="${CSS.escape(id)}"]`);
  const [source, target] = [card(from), card(to)];
  const stage = plane.parentElement?.getBoundingClientRect();
  if (!source || !target || !stage || document.hidden) return;
  if (plane.querySelector(":scope > [data-cv-expanded]")) return;
  if (!inView(source, stage) || !inView(target, stage)) return;
  // Nor from or to one under another widget, which would seem to be the one it is about.
  if (!clearNow(source) || !clearNow(target)) return;

  const origin = plane.getBoundingClientRect();
  const scale = origin.width / plane.offsetWidth || 1;
  const boxOf = (element: HTMLElement): Box => {
    const box = element.getBoundingClientRect();
    return {
      x: (box.left - origin.left) / scale,
      y: (box.top - origin.top) / scale + BAR,
      width: box.width / scale,
      height: box.height / scale - BAR,
    };
  };
  const [a, b] = [boxOf(source), boxOf(target)];
  const add = (className: string, box: Box, play: (light: HTMLElement) => Animation | null) => {
    const light = document.createElement("div");
    light.className = className;
    light.ariaHidden = "true";
    light.style.cssText = `left:${box.x}px;top:${box.y}px;width:${box.width}px;height:${box.height}px;--cv-spark-scale:${1 / scale}`;
    plane.append(light);
    const animation = play(light);
    if (animation) animation.onfinish = animation.oncancel = () => light.remove();
    else light.remove();
  };
  add("cv-spark-edge", a, (light) =>
    flash(light, [{ opacity: 1 }, { opacity: 0 }], LEAVE_MS, STILL_MS),
  );
  // Dark until the spark gets there.
  const arrive = [
    { opacity: 0 },
    { opacity: 0, offset: 0.4 },
    { opacity: 1, offset: 0.6 },
    { opacity: 0 },
  ];
  // The same edge as the change light, which comes on with it.
  const whole = { ...b, y: b.y - BAR, height: b.height + BAR };
  add("cv-spark-edge", whole, (light) => flash(light, arrive, ALL_MS, STILL_MS));
  if (prefersReducedMotion()) return;
  // Between the parts on screen, so it never passes out of sight.
  const [left, top] = [(stage.left - origin.left) / scale, (stage.top - origin.top) / scale];
  const inside = ({ x, y, width, height }: Box): Box => {
    const across = (at: number) => Math.min(Math.max(at, left), left + stage.width / scale);
    const down = (at: number) => Math.min(Math.max(at, top), top + stage.height / scale);
    const [x1, y1] = [across(x), down(y)];
    return { x: x1, y: y1, width: across(x + width) - x1, height: down(y + height) - y1 };
  };
  const [start, end] = [inside(a), inside(b)];
  const [x1, x2] = nearest(start.x, start.width, end.x, end.width);
  const [y1, y2] = nearest(start.y, start.height, end.y, end.height);
  const distance = Math.hypot(x2 - x1, y2 - y1);
  // Touching widgets have nothing between them to cross. Their edges say it.
  if (distance === 0) return;
  // No longer than the widgets it hides behind.
  const length = Math.min(LENGTH / scale, a.width, a.height, b.width, b.height);
  const thick = 4 / scale;
  // It starts and ends behind the widgets, so it comes out of one and goes into the other.
  const [dx, dy] = [((x2 - x1) / distance) * (length / 2), ((y2 - y1) / distance) * (length / 2)];
  const turn = `rotate(${Math.atan2(y2 - y1, x2 - x1)}rad)`;
  add(
    "cv-spark",
    { x: x1 - dx - length / 2, y: y1 - dy - thick / 2, width: length, height: thick },
    (light) =>
      // At an even speed. Slowing down would leave most of a short way too quick to see.
      flash(
        light,
        [
          { transform: turn, opacity: 1 },
          { opacity: 1, offset: 0.7 },
          {
            transform: `translate(${x2 - x1 + 2 * dx}px, ${y2 - y1 + 2 * dy}px) ${turn}`,
            opacity: 0,
          },
        ],
        TRAVEL_MS,
        STILL_MS,
      ),
  );
}

/** Draws a spark on the canvas inside `root` when an app on it changes a list on it. */
export function useSparks(
  root: RefObject<HTMLElement | null>,
  seen: SeenCanvas,
  workspaceId: string,
  placements: readonly Placement[],
  visible: boolean,
): void {
  const now = useRef(placements);
  now.current = placements;
  const current = useRef<Sparks>(undefined);
  useEffect(() => {
    if (!visible) return;
    // A widget is kept under another id where the canvas shows a version.
    const cardOf = (id: string) => now.current.find((p) => (p.seenAs ?? p.id) === id)?.id;
    const sparks = createSparks({
      api: bridge(),
      workspaceId,
      lists: () =>
        now.current.flatMap(({ id, seenAs, source }) =>
          source?.kind === "table" ? [{ ...source, id: seenAs ?? id }] : [],
        ),
      draw: (from, to) => {
        const plane = root.current?.querySelector<HTMLElement>(".cv-plane");
        const [source, target] = [cardOf(from), cardOf(to)];
        if (plane && source && target) drawSpark(plane, source, target);
      },
    });
    seen.sparks = current.current = sparks;
    return () => {
      sparks.clear();
      if (seen.sparks === sparks) delete seen.sparks;
    };
  }, [root, seen, workspaceId, visible]);
  useEffect(() => {
    current.current?.keep(new Set(placements.map((p) => p.seenAs ?? p.id)));
  }, [placements]);
}
