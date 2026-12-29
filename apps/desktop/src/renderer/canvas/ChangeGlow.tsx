import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { Placement } from "../../canvasPlacement";
import { ACK_MS, EASE, flash, glow, prefersReducedMotion } from "../reducedMotion";
import { useAgentSaves } from "./AgentLight";
import { hash, SeenWidgetContext, SHOWN_MS, type SeenCanvas, type SeenWidget } from "./seen";

// How much of the widget has to be in view, or of the window it has to fill when it is larger than
// that. A widget that only touches the edge shows nothing.
const IN_VIEW = 0.05;
const STEPS = Array.from({ length: 21 }, (_, step) => step / 400);

function fills({ intersectionRatio, intersectionRect, rootBounds }: IntersectionObserverEntry) {
  const root = rootBounds ? rootBounds.width * rootBounds.height : 0;
  return (
    intersectionRatio >= IN_VIEW ||
    (root > 0 && (intersectionRect.width * intersectionRect.height) / root >= IN_VIEW)
  );
}

/**
 * Where the widget's edge is on screen, in its own pixels, so the light goes around the part that is
 * in view. Null while other widgets or a dialog cover nearly all of that edge.
 */
function edge(card: HTMLElement): string | null {
  const box = card.getBoundingClientRect();
  const stage = stageOf(card).getBoundingClientRect();
  const left = Math.max(box.left, stage.left);
  const right = Math.min(box.right, stage.right);
  const top = Math.max(box.top, stage.top);
  const bottom = Math.min(box.bottom, stage.bottom);
  if (box.width > 0 && (right - left <= 2 * INSIDE || bottom - top <= 2 * INSIDE)) return null;
  const xs = [left + INSIDE, (left + right) / 2, right - INSIDE];
  const ys = [top + INSIDE, (top + bottom) / 2, bottom - INSIDE];
  let clear = 0;
  for (const [column, x] of xs.entries())
    for (const [row, y] of ys.entries()) {
      if (column === 1 && row === 1) continue;
      const above = document.elementFromPoint?.(x, y);
      const covered =
        above &&
        !card.contains(above) &&
        (above.closest(".cv-card") || !above.closest(".cv-stage"));
      if (!covered) clear += 1;
    }
  if (clear < CLEAR) return null;
  const scale = box.width / card.offsetWidth || 1;
  return [top - box.top, box.right - right, box.bottom - bottom, left - box.left]
    .map((gap) => `${Math.max(0, gap) / scale}px`)
    .join(" ");
}
// How far inside the edge to look, on how many of its eight points nothing may lie, and how often to
// look again while a light waits for that.
const INSIDE = 2;
const CLEAR = 3;
const LOOK_MS = 1_000;

const stageOf = (card: HTMLElement) => card.closest(".cv-stage") ?? document.documentElement;
/** Whether the pointer is kept off the widgets, as the canvas is moved or peeked. Then nothing says what covers them. */
const veiled = (card: HTMLElement) => stageOf(card).matches("[data-cv-hand], [data-cv-peek]");
/** Whether its file has not opened or is still loading, so its content has not been on screen. A code block in a note can carry any class, so each of these needs an attribute. */
const unread = (card: HTMLElement) =>
  card.querySelector(
    "[data-cv-waiting], .cv-file :is([data-pending-state], .cv-doc-state[role=status], .cv-pdf[aria-busy=true])",
  ) !== null;
/** Whether enough of an open widget's edge shows, with no other widget or dialog over it. */
export const clearNow = (card: HTMLElement) =>
  !unread(card) && !veiled(card) && edge(card) !== null;

/** The same as `fills`, measured now. */
function fillsNow(card: HTMLElement): boolean {
  const box = card.getBoundingClientRect();
  const stage = stageOf(card).getBoundingClientRect();
  const width = Math.min(box.right, stage.right) - Math.max(box.left, stage.left);
  const height = Math.min(box.bottom, stage.bottom) - Math.max(box.top, stage.top);
  const least = IN_VIEW * Math.min(box.width * box.height, stage.width * stage.height);
  return Math.max(0, width) * Math.max(0, height) >= least;
}

const SAVE_MS = 700;
/** When the line of a save has come to rest on the widget's edge, and when it lets go. */
const LANDS_MS = 210;
const LETS_GO_MS = 420;
/** How far outside the edge that line starts, and how wide it is, in screen pixels. */
const OUTSIDE = 7;
const LINE = 2;
/** Zoomed out, both grow on the canvas to stay that size on screen, up to this. */
const WIDEST = 4;

/** A line that lands on the widget's edge, rests and goes: an agent's work here is saved. */
function land(ring: HTMLElement): Animation | null {
  const { offsetWidth: width, offsetHeight: height } = ring;
  const zoom = ring.getBoundingClientRect().width / width || 1;
  const scale = Math.min(WIDEST, Math.max(1, 1 / zoom));
  ring.style.borderWidth = `${LINE * scale}px`;
  const from = (size: number) => 1 + (2 * OUTSIDE * scale) / (size || 1);
  const rest = { transform: "scale(1, 1)", opacity: 1 };
  return flash(
    ring,
    [
      { transform: `scale(${from(width)}, ${from(height)})`, opacity: 0, easing: EASE.settle },
      { ...rest, offset: LANDS_MS / SAVE_MS },
      { ...rest, offset: LETS_GO_MS / SAVE_MS },
      { ...rest, opacity: 0 },
    ],
    SAVE_MS,
    ACK_MS,
  );
}

/** Without `seen` its children are drawn the same way, so they stay when it comes. */
export function SeenWidgetProvider(props: {
  seen: SeenCanvas | undefined;
  id: string;
  children: ReactNode;
}) {
  const { seen, id } = props;
  const widget = useMemo((): SeenWidget | null => {
    if (!seen) return null;
    return {
      show: (part, value, own) => seen.show(id, part, value, own),
      markUnseen: () => seen.markUnseen(id),
      app: (event) => seen.app(id, event),
      list: (ask, answer) => seen.list(id, ask, answer),
      fields: (fields, rules) => seen.fields(id, fields, rules),
      writing: () => seen.writing(id),
      items: (part, items, slides) => seen.items(id, part, items, slides),
      mine: (...names) => seen.mine(id, names),
      editing: () => seen.editing(id),
      edited: (here, sha256) => seen.edited(id, here, sha256),
      here: () => {
        const card = document.activeElement?.closest<HTMLElement>("[data-cv-id]");
        return !card || card.dataset.cvId === id.split("@")[0];
      },
      typed: () => seen.typed(id),
      leaving: (end) => seen.leaving(id, end),
      begin: (part) => seen.begin(id, part),
      file: (token, first) => seen.file(id, token, first),
      links: (links) => seen.links(id, links),
      picture: (path, token) => seen.show(id, "picture:" + hash(path), token),
      failed: (part, run) => seen.failed(id, part, run),
      gone: () => seen.gone(id),
    };
  }, [seen, id]);
  return <SeenWidgetContext value={widget}>{props.children}</SeenWidgetContext>;
}

/**
 * Lights a widget's edge once when it shows something different from what it last showed here.
 * `open`: its canvas is on screen and no expanded widget covers it. Until then, while it is out of
 * view or while the window is hidden, the light waits.
 *
 * A change an agent saves while the widget can be seen gets its own light, in place of that one. It
 * never waits: what nobody saw is a change like any other.
 */
export function ChangeGlow(props: {
  seen: SeenCanvas;
  id: string;
  open: boolean;
  source?: Placement["source"];
}) {
  const { seen, id, open, source = null } = props;
  const light = useRef<HTMLDivElement>(null);
  const [inView, setInView] = useState(false);
  const [awake, setAwake] = useState(!document.hidden);
  const [clear, setClear] = useState(true);
  const playing = useRef<{ light: Animation; beat: number; from: number } | null>(null);
  const [saved, setSaved] = useState(false);
  const beat = useSyncExternalStore(
    useMemo(() => (listener: () => void) => seen.subscribe(id, listener), [seen, id]),
    () => seen.beat(id),
  );
  const due = beat > 0;
  // Nothing is watched while nothing is due.
  useEffect(() => {
    if (!due || !open) return;
    const wake = () => setAwake(!document.hidden);
    wake();
    document.addEventListener("visibilitychange", wake);
    const views = new IntersectionObserver((entries) => setInView(fills(entries.at(-1)!)), {
      threshold: STEPS,
    });
    views.observe(light.current!.parentElement!);
    return () => {
      document.removeEventListener("visibilitychange", wake);
      views.disconnect();
      setInView(false);
    };
  }, [due, open]);
  const ready = due && open && inView && awake;
  useEffect(() => {
    if (!ready) return;
    const look = () => {
      if (!playing.current) setClear(clearNow(light.current!.parentElement!));
    };
    look();
    const looking = setInterval(look, LOOK_MS);
    return () => clearInterval(looking);
  }, [ready]);
  useAgentSaves(source, open, () => {
    const card = light.current!.parentElement!;
    if (document.hidden || !fillsNow(card) || !clearNow(card)) return false;
    setSaved(true);
    return true;
  });
  useEffect(() => {
    if (!saved) return;
    const end = () => setSaved(false);
    document.addEventListener("visibilitychange", end);
    if (!open) end();
    return () => document.removeEventListener("visibilitychange", end);
  }, [saved, open]);
  const shown = !open ? null : saved ? "save" : ready && clear ? "change" : null;
  useEffect(() => {
    if (!shown) return;
    const ring = light.current!;
    const inset = edge(ring.parentElement!);
    if (inset === null || veiled(ring.parentElement!) || unread(ring.parentElement!))
      return setSaved(false);
    ring.style.inset = inset;
    const save = shown === "save";
    const animation = save ? land(ring) : glow(ring);
    if (!animation) {
      setSaved(false);
      return seen.seen(id);
    }
    // A line still on its way has not shown anything yet.
    const from = save && !prefersReducedMotion() ? LANDS_MS : 0;
    const now = { light: animation, beat: seen.beat(id), from };
    playing.current = now;
    // A change this light has not covered yet stays due.
    const done = () => {
      if (seen.beat(id) === now.beat) seen.seen(id);
    };
    animation.onfinish = () => {
      // Covered by the time it ended, so it waits to be seen.
      if (!veiled(ring.parentElement!) && edge(ring.parentElement!) === null) setClear(false);
      else done();
      setSaved(false);
    };
    return () => {
      playing.current = null;
      animation.onfinish = null;
      if (animation.playState === "running" && Number(animation.currentTime) >= from + SHOWN_MS)
        done();
      animation.cancel();
      ring.style.inset = ring.style.borderWidth = "";
    };
  }, [seen, id, shown]);
  // Another change while the light is up brings it back to full, so it is not lost in the fade.
  useEffect(() => {
    const now = playing.current;
    if (!now || !beat || now.beat === beat) return;
    now.beat = beat;
    now.light.currentTime = now.from;
    now.light.play();
  }, [beat]);
  return <div ref={light} className="cv-glow" data-cv-saved={saved || undefined} aria-hidden />;
}
