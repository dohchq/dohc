import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { glow } from "../reducedMotion";
import { textHash } from "../textHash";
import { SeenWidgetContext, type SeenCanvas, type SeenWidget } from "./seen";

// How much of the light has to have been on screen for the change to count as shown.
const SHOWN_MS = 300;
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

export function SeenWidgetProvider(props: { seen: SeenCanvas; id: string; children: ReactNode }) {
  const { seen, id } = props;
  const widget = useMemo(
    (): SeenWidget => ({
      show: (part, value, own) => seen.show(id, part, value, own),
      markUnseen: () => seen.markUnseen(id),
      app: (event) => seen.app(id, event),
      list: (ask, answer) => seen.list(id, ask, answer),
      fields: (fields, rules) => seen.fields(id, fields, rules),
      writing: () => seen.writing(id),
      items: (part, items, slides) => seen.items(id, part, items, slides),
      mine: (...names) => seen.mine(id, names),
      editing: () => seen.editing(id),
      edited: (here) => seen.edited(id, here),
      here: () => {
        const card = document.activeElement?.closest<HTMLElement>("[data-cv-id]");
        return !card || card.dataset.cvId === id;
      },
      file: (token) => seen.file(id, token),
      links: (links) => seen.links(id, links),
      picture: (path, token) => seen.show(id, `picture:${textHash(path).toString(36)}`, token),
    }),
    [seen, id],
  );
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
    views.observe(light.current!);
    return () => {
      document.removeEventListener("visibilitychange", wake);
      views.disconnect();
      setInView(false);
    };
  }, [due, open]);
  const shown = due && open && inView && awake;
  const playing = useRef<{ light: Animation; beat: number } | null>(null);
  useEffect(() => {
    if (!shown) return;
    const animation = glow(light.current!);
    if (!animation) return seen.seen(id);
    const now = { light: animation, beat: seen.beat(id) };
    playing.current = now;
    // A change this light has not covered yet stays due.
    const done = () => {
      if (seen.beat(id) === now.beat) seen.seen(id);
    };
    animation.onfinish = done;
    return () => {
      playing.current = null;
      animation.onfinish = null;
      if (animation.playState === "running" && Number(animation.currentTime) >= SHOWN_MS) done();
      animation.cancel();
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
