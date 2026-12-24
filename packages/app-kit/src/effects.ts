/** What an effect says: a value changed, an action finished, or an action was refused. */
export type Effect = "changed" | "done" | "refused";

const STILL_MS = 1500;
const SETTLE = "cubic-bezier(0.2, 0.8, 0.3, 1)";
// These hold no box after their content to tint, so the box around them is marked.
const NO_TINT = "input, select, textarea, progress, meter, img, svg, svg *, video, canvas, iframe";

const EFFECTS = {
  changed: { frames: [{ opacity: 0.22 }, { opacity: 0 }], still: { opacity: 0.22 }, ms: 900 },
  done: {
    frames: [
      { scale: "0.86", opacity: 0.5 },
      { scale: "1", opacity: 1 },
    ],
    still: { outline: "2px solid var(--kit-success)" },
    ms: 160,
  },
  refused: {
    frames: ["0px", "-3px", "3px", "-2px", "0px"].map((translate) => ({ translate })),
    still: { outline: "2px solid var(--kit-danger)" },
    ms: 240,
  },
} satisfies Record<Effect, { frames: Keyframe[]; still: Keyframe; ms: number }>;

const playing = new WeakMap<Element, Partial<Record<Effect, Animation>>>();

let arrivals: IntersectionObserver | undefined;

/** Marks a change once its element can be seen: at once, or when its tab opens, it scrolls into view, or the page shows. */
function markWhenSeen(element: Element) {
  arrivals ??= new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) {
      if (!isIntersecting) continue;
      arrivals!.unobserve(target);
      if (document.hidden)
        document.addEventListener("visibilitychange", () => markWhenSeen(target), { once: true });
      else play(target, "changed");
    }
  });
  arrivals.observe(element);
}

/**
 * Plays one short effect on the thing it is about. Call it only for something that really happened.
 * With reduced motion the element is marked without moving.
 */
export function playEffect(target: Element | null, effect: Effect): void {
  if (!target || typeof target.animate !== "function") return;
  const changed = effect === "changed";
  let element = target;
  while (
    element.parentElement &&
    ((changed && element.matches(NO_TINT)) ||
      ["inline", "contents"].includes(getComputedStyle(element).display))
  )
    element = element.parentElement;
  if (!changed) return play(element, effect);
  // Safari can't place a tint on a table row, so its cells get one each.
  for (const part of element instanceof HTMLTableRowElement ? element.cells : [element])
    markWhenSeen(part);
}

function play(element: Element, effect: Effect) {
  const changed = effect === "changed";
  const running = playing.get(element) ?? {};
  playing.set(element, running);
  running[effect]?.cancel();

  const { frames, still, ms } = EFFECTS[effect];
  const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
  if (changed) element.setAttribute("data-kit-changed", "");
  const animation = element.animate(reduced ? [still, still] : frames, {
    duration: reduced ? STILL_MS : ms,
    easing: changed ? "ease-out" : SETTLE,
    ...(changed ? { pseudoElement: "::after" } : {}),
    // Moves from where the app's own `translate` puts it.
    ...(effect === "refused" && !reduced ? { composite: "add" } : {}),
  });
  running[effect] = animation;
  // The browser cancels a tint whose element is hidden.
  animation.onfinish = animation.oncancel = () => {
    if (running[effect] !== animation) return;
    delete running[effect];
    if (changed) element.removeAttribute("data-kit-changed");
  };
}
