import { prefersReducedMotion, refuse } from "@dohc/collection-views/motion";

// scrollIntoView's `behavior` is JS, not CSS, so the stylesheet's
// prefers-reduced-motion reset does not reach it: an explicit "smooth" must
// be downgraded by hand when the OS asks for less motion.
export {
  prefersReducedMotion,
  refuse,
  refuseClick,
  refuseDrag,
} from "@dohc/collection-views/motion";

/** Shakes the title bar of the widget `within` is in, for what has nothing nearer to shake. */
export function refuseWidget(within: Element | null | undefined): void {
  refuse(within?.closest(".cv-card")?.querySelector(".cv-head"));
}

export const MOTION = { quick: 100, enter: 130, exit: 120, move: 160 } as const;
export const EASE = {
  settle: "cubic-bezier(0.2, 0.8, 0.3, 1)",
  exit: "cubic-bezier(0.4, 0, 1, 1)",
} as const;
export const HOVER_INTENT_MS = 180;
export const ACK_MS = 1500;

export function animate(
  el: Element,
  keyframes: Keyframe[],
  token: keyof typeof MOTION,
  options?: Pick<KeyframeAnimationOptions, "composite" | "fill" | "duration">,
) {
  if (prefersReducedMotion() || typeof el.animate !== "function") return null;
  const exit = token === "exit";
  return el.animate(keyframes, {
    duration: MOTION[token],
    easing: exit ? EASE.exit : EASE.settle,
    fill: exit ? "forwards" : "none",
    ...options,
  });
}

/** Settle a small mark without moving its hit target. */
export function popMark(mark: Element) {
  return animate(
    mark,
    [
      { transform: "scale(.72)" },
      { transform: "scale(1.13)", offset: 0.62 },
      { transform: "scale(1)" },
    ],
    "move",
    { duration: 185 },
  );
}

const GLOW_MS = 900;
/** One light over `el`, fading once. With reduced motion it holds still, then goes. */
export function glow(el: Element) {
  return flash(el, [{ opacity: 1 }, { opacity: 0 }], GLOW_MS, ACK_MS);
}

/** A light that moves and fades as `frames` say. With reduced motion it is lit evenly, for `stillMs`. */
export function flash(el: Element, frames: Keyframe[], ms: number, stillMs: number) {
  if (typeof el.animate !== "function") return null;
  return prefersReducedMotion()
    ? el.animate([{ opacity: 1 }, { opacity: 1 }], { duration: stillMs })
    : el.animate(frames, { duration: ms });
}

// GTK updates Electron's native preference without notifying existing media
// queries. Read that preference only on visible Linux windows.
export function initReducedMotion(): () => void {
  const api = window.dohcDesktop;
  if (api?.platform !== "linux") return () => undefined;
  let stopped = false;
  let reading = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const visible = () => document.visibilityState !== "hidden";
  const refresh = async () => {
    clearTimeout(timer);
    if (stopped || reading || !visible()) return;
    reading = true;
    try {
      const reduced = String(await api.getSystemReducedMotion({}));
      // An unchanged write would still restyle every element the motion rules match.
      const root = document.documentElement;
      if (!stopped && root.dataset.systemReducedMotion !== reduced)
        root.dataset.systemReducedMotion = reduced;
    } catch {
      // Keep the last native value, or the media query before the first read.
    } finally {
      reading = false;
      if (!stopped && visible()) {
        timer = setTimeout(() => {
          void refresh();
        }, 1000);
      }
    }
  };
  document.addEventListener("visibilitychange", refresh);
  void refresh();
  return () => {
    stopped = true;
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", refresh);
    delete document.documentElement.dataset.systemReducedMotion;
  };
}
