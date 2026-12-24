/** What an effect says: a value changed, an action finished, or an action was refused. */
export type Effect = "changed" | "done" | "refused";

const STILL_MS = 1500;
const SETTLE = "cubic-bezier(0.2, 0.8, 0.3, 1)";
// These hold no box after their content to tint, so the box around them is marked.
const NO_TINT = "input, select, textarea, progress, meter, img, svg, svg *, video, canvas, iframe";

const EFFECTS = {
  changed: { frames: [{ opacity: 0.22 }, { opacity: 0 }], still: { opacity: 0.22 }, ms: 900 },
  done: {
    // No last frame, so it ends at whatever size and opacity the app gives the element. Without
    // its offset, a lone frame is the last one.
    frames: [{ offset: 0, scale: "0.86", opacity: 0.5 }],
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

// Changes whose element has not been seen yet, with who to tell when one is.
const due = new Map<Element, Set<() => void>>();
let arrivals: IntersectionObserver | undefined;

function drop(element: Element) {
  due.delete(element);
  arrivals?.unobserve(element);
}

function watch(): IntersectionObserver {
  const observer = new IntersectionObserver(
    (entries) => {
      // A hidden page shows nothing. Each element is asked about again when it is visible.
      if (document.hidden) return;
      for (const { target, isIntersecting, intersectionRatio } of entries) {
        const told = due.get(target);
        // An element that only touches the edge of the view has nothing on screen.
        if (!told || !isIntersecting || intersectionRatio === 0) continue;
        drop(target);
        play(target, "changed");
        for (const tell of told) tell();
      }
    },
    { threshold: [0, 0.0001] },
  );
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    for (const element of [...due.keys()]) {
      observer.unobserve(element);
      if (element.isConnected) observer.observe(element);
      else due.delete(element);
    }
  });
  return observer;
}

/**
 * Marks a change once its element can be seen: at once, or when its tab opens, it scrolls into view,
 * or the page shows. Returns a way to take the mark back while it still waits.
 */
export function markWhenSeen(element: Element, seen: () => void = () => {}): () => void {
  if (typeof element.animate !== "function") return () => {};
  for (const waiting of [...due.keys()]) if (!waiting.isConnected) drop(waiting);
  const known = due.get(element);
  const told = known ?? new Set();
  told.add(seen);
  if (!known) {
    due.set(element, told);
    (arrivals ??= watch()).observe(element);
  }
  return () => {
    told.delete(seen);
    if (told.size === 0 && due.get(element) === told) drop(element);
  };
}

/**
 * Plays one short effect on the thing it is about. Call it only for something that really happened.
 * With reduced motion the element is marked without moving.
 */
export function playEffect(target: Element | null, effect: Effect): void {
  if (!target?.isConnected || typeof target.animate !== "function") return;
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
