/** Whether the person asked for less motion. */
export function prefersReducedMotion(): boolean {
  if (typeof document !== "undefined") {
    const native = document.documentElement.dataset.systemReducedMotion;
    if (native !== undefined) return native === "true";
  }
  return (
    typeof window !== "undefined" &&
    (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false)
  );
}

const SHAKE = ["0px", "-3px", "3px", "-2px", "0px"].map((translate) => ({ translate }));
const STILL = { outline: "2px solid var(--dohc-danger)", outlineOffset: "-2px" };
const shaking = new WeakMap<Element, Animation>();

/**
 * Shakes what the person just acted on, once, because dohc said no. With reduced motion its edge is
 * marked and nothing moves. Never call it for Escape, a cancelled drag, a slow or lost connection, or
 * something the person did not do.
 */
export function refuse(target: Element | null | undefined): void {
  let element = target;
  // These have no box of their own to move.
  while (element && ["inline", "contents"].includes(getComputedStyle(element).display))
    element = element.parentElement;
  if (!element?.isConnected || typeof element.animate !== "function") return;
  const still = prefersReducedMotion();
  const running = shaking.get(element);
  // One press can be refused twice, as when it leaves a value that cannot be saved. It shakes once.
  if (!still && running?.playState === "running") return;
  running?.cancel();
  shaking.set(
    element,
    element.animate(still ? [STILL, STILL] : SHAKE, {
      duration: still ? 1500 : 240,
      easing: "cubic-bezier(0.2, 0.8, 0.3, 1)",
      // Moves from wherever the element's own `translate` puts it.
      ...(still ? {} : { composite: "add" }),
    }),
  );
}

/**
 * Shakes `target` once the press that `down` began becomes a drag, for something that cannot be
 * dragged. A press that stays a click does nothing. `dragged` hears that it became one.
 */
export function refuseDrag(
  down: { button: number; pointerId: number; clientX: number; clientY: number },
  target: Element | null,
  dragged?: () => void,
): void {
  if (down.button !== 0 || !target) return;
  const events = new AbortController();
  const { signal } = events;
  const end = () => events.abort();
  const own = (then: (event: PointerEvent) => void) => (event: PointerEvent) => {
    if (event.pointerId === down.pointerId) then(event);
  };
  window.addEventListener(
    "pointermove",
    own((event) => {
      // Let go where the window does not hear it, as over a web page.
      if (!(event.buttons & 1)) return end();
      if (Math.hypot(event.clientX - down.clientX, event.clientY - down.clientY) < 5) return;
      end();
      dragged?.();
      refuse(target);
    }),
    { capture: true, signal },
  );
  window.addEventListener("pointerup", own(end), { capture: true, signal });
  window.addEventListener("pointercancel", own(end), { capture: true, signal });
  window.addEventListener("blur", end, { signal });
}

/** Shakes a value that a click would open for typing where the person may change it. */
export function refuseClick(event: { currentTarget: Element; target: EventTarget }): void {
  if ((event.target as Element).closest("a, button, input, [role=link]")) return;
  // Dragging over text to copy it ends in a click too.
  if (window.getSelection()?.isCollapsed !== false) refuse(event.currentTarget);
}
