import { animate, popMark, prefersReducedMotion } from "../../reducedMotion";

function center(node: Element) {
  const rect = node.getBoundingClientRect();
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
}

// Focus mode, horizontal scrolling and small windows can all hide a tab.
function visible(node: Element) {
  const { x, y } = center(node);
  return node.contains(document.elementFromPoint?.(x, y) ?? null);
}

function tabIn(footer: Element, id: string) {
  return footer.querySelector(`[data-cv-tab="${CSS.escape(id)}"]`);
}

export function announceQuestions(total: HTMLElement, origins: (string | undefined)[]) {
  if (prefersReducedMotion()) return;
  const footer = total.closest(".cv-footer");
  const badges = new Set<Element>();
  for (const id of new Set(origins)) {
    const badge = id && footer && tabIn(footer, id)?.nextElementSibling;
    badges.add(badge && badge.matches(".cv-needs-badge") && visible(badge) ? badge : total);
  }
  for (const badge of badges) {
    const mark = badge.querySelector("b");
    if (mark) popMark(mark);
  }
}

export function openFromBadge(panel: HTMLElement, button: HTMLElement) {
  if (!panel.closest(".cv-footer") || prefersReducedMotion()) return;
  const rect = panel.getBoundingClientRect();
  const x = Math.max(0, Math.min(rect.width, center(button).x - rect.left));
  panel.style.transformOrigin = `${x}px 100%`;
  const enter = animate(
    panel,
    [
      // Toast clearance can be measured on the first frame. Keep the top edge
      // within its 12px gap even at the panel's maximum height of 620px.
      { opacity: 0.35, transform: "translateY(3px) scale(.96, .99)" },
      { opacity: 1, transform: "none" },
    ],
    "move",
  );
  return () => enter?.cancel();
}

/** Send only a check back to the question's canvas. The receipt and next card stay put. */
export function returnAnswer(panel: HTMLElement, id: string | undefined) {
  if (prefersReducedMotion()) return;
  const check = panel.querySelector(".cv-needs-sent > svg");
  if (!check) return;
  popMark(check);
  const footer = panel.closest(".cv-footer");
  const swatch = id && footer && tabIn(footer, id)?.querySelector("[data-swatch]");
  if (!swatch || !visible(swatch)) return;
  const to = center(swatch);
  // Start at the sending edge, clear of whatever the person is already reading next.
  const { right, bottom } = panel.getBoundingClientRect();
  const from = { x: right - 48, y: bottom - 22 };
  const dot = check.cloneNode(true) as SVGElement;
  dot.classList.add("cv-answer-flight");
  dot.setAttribute("aria-hidden", "true");
  footer.append(dot);
  const flight = animate(
    dot,
    [
      { transform: `translate(${from.x}px,${from.y}px) scale(.7)`, opacity: 0 },
      { transform: `translate(${(from.x + to.x) / 2}px,${from.y - 14}px)`, opacity: 1 },
      { transform: `translate(${to.x}px,${to.y}px) scale(.75)`, opacity: 1 },
    ],
    "move",
    { duration: 310 },
  );
  if (!flight) return dot.remove();
  const strip = swatch.closest(".cv-tabs");
  const clear = () => {
    strip?.removeEventListener("scroll", clear);
    window.removeEventListener("resize", clear);
    flight.cancel();
    dot.remove();
  };
  strip?.addEventListener("scroll", clear);
  window.addEventListener("resize", clear);
  flight.onfinish = () => {
    clear();
    const now = center(swatch);
    if (Math.hypot(now.x - to.x, now.y - to.y) < 2 && visible(swatch)) popMark(swatch);
  };
  return clear;
}
