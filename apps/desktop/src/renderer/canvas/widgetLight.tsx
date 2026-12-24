import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ACK_MS, MOTION, animate, prefersReducedMotion } from "../reducedMotion";
import "./widgetLight.css";

const PULSE_MS = MOTION.move * 4;
/** Zoomed out, the ring grows on the canvas so it stays as wide on screen, up to this. */
const WIDEST = 4;

/** One lap takes as long as the turn in widgetLight.css. The light then rests, still lit. */
const LAP_MS = 12_000;
const REST_MS = 18_000;
let shownLights = 0;
let lapTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * Every light travels and rests together, since any one moving makes the window
 * draw. A rest always runs its length, so lights that come and go in quick
 * succession cost no more than one that stays.
 */
function lap() {
  document.documentElement.toggleAttribute("data-cv-light-lap", true);
  lapTimer = setTimeout(() => {
    document.documentElement.toggleAttribute("data-cv-light-lap", false);
    lapTimer = setTimeout(() => {
      lapTimer = undefined;
      if (shownLights > 0) lap();
    }, REST_MS);
  }, LAP_MS);
}

function joinLaps() {
  shownLights += 1;
  if (lapTimer === undefined) lap();
  return () => {
    shownLights -= 1;
  };
}

/**
 * The light around a widget an agent is working in. However many agents work
 * there, a card draws one. `succeeded` is read when the light goes out: a run
 * that finished ends with one pulse, and anything else fades.
 */
export function WidgetLight(props: { lit: boolean; succeeded: boolean; zoom: number }) {
  const { lit, succeeded } = props;
  const [shown, setShown] = useState(lit);
  const ring = useRef<HTMLDivElement>(null);
  // A light already on when the card first draws was on before, so it has no entrance.
  const enters = useRef(!lit);
  if (lit && !shown) setShown(true);

  useLayoutEffect(() => (shown ? joinLaps() : undefined), [shown]);

  useLayoutEffect(() => {
    if (!lit || !ring.current) return;
    if (enters.current) animate(ring.current, [{ opacity: 0 }, {}], "enter");
    enters.current = true;
  }, [lit, shown]);

  useEffect(() => {
    if (lit || !shown) return;
    const el = ring.current;
    const still = prefersReducedMotion() || typeof el?.animate !== "function";
    const ending = still
      ? null
      : succeeded
        ? animate(el!, [{}, { opacity: 1, offset: 0.35 }, { opacity: 0 }], "move", {
            duration: PULSE_MS,
            fill: "forwards",
          })
        : animate(el!, [{}, { opacity: 0 }], "exit");
    const ms = still ? (succeeded ? ACK_MS : 0) : succeeded ? PULSE_MS : MOTION.exit;
    // A timer, because a hidden window may never say that an animation finished.
    const gone = setTimeout(() => setShown(false), ms);
    return () => {
      clearTimeout(gone);
      ending?.cancel();
    };
  }, [lit, shown, succeeded]);

  if (!shown) return null;
  const scale = Math.min(WIDEST, Math.max(1, 1 / props.zoom));
  return (
    <div
      ref={ring}
      className="cv-light"
      aria-hidden
      style={{ "--cv-light-scale": scale } as React.CSSProperties}
    >
      <div className="cv-light-path" />
    </div>
  );
}
