import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { glow } from "../reducedMotion";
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
/** Whether enough of a widget's edge shows, with no other widget or dialog over it. */
export const clearNow = (card: HTMLElement) => !veiled(card) && edge(card) !== null;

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
 */
export function ChangeGlow({ seen, id, open }: { seen: SeenCanvas; id: string; open: boolean }) {
  const light = useRef<HTMLDivElement>(null);
  const [inView, setInView] = useState(false);
  const [awake, setAwake] = useState(!document.hidden);
  const [clear, setClear] = useState(true);
  const playing = useRef<{ light: Animation; beat: number } | null>(null);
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
  const shown = ready && clear;
  useEffect(() => {
    if (!shown) return;
    const ring = light.current!;
    const inset = edge(ring.parentElement!);
    if (inset === null || veiled(ring.parentElement!)) return;
    ring.style.inset = inset;
    const animation = glow(ring);
    if (!animation) return seen.seen(id);
    const now = { light: animation, beat: seen.beat(id) };
    playing.current = now;
    // A change this light has not covered yet stays due.
    const done = () => {
      if (seen.beat(id) === now.beat) seen.seen(id);
    };
    animation.onfinish = () => {
      // Covered by the time it ended, so it waits to be seen.
      if (!veiled(ring.parentElement!) && edge(ring.parentElement!) === null) setClear(false);
      else done();
    };
    return () => {
      playing.current = null;
      animation.onfinish = null;
      if (animation.playState === "running" && Number(animation.currentTime) >= SHOWN_MS) done();
      animation.cancel();
      ring.style.inset = "";
    };
  }, [seen, id, shown]);
  // Another change while the light is up brings it back to full, so it is not lost in the fade.
  useEffect(() => {
    const now = playing.current;
    if (!now || now.beat === beat) return;
    now.beat = beat;
    now.light.currentTime = 0;
    now.light.play();
  }, [beat]);
  return <div ref={light} className="cv-glow" aria-hidden />;
}
