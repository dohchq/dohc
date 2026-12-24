import { animate } from "../reducedMotion";

// Shows a widget's copy going to the canvas behind a tab. Only an outline flies
// there, so a running app or web page is never copied or moved.
export function flyToTab(card: HTMLElement, tab: HTMLElement) {
  const at = (el: HTMLElement) => {
    const { left, top, width, height } = el.getBoundingClientRect();
    return {
      transform: `translate(${left}px, ${top}px)`,
      width: `${width}px`,
      height: `${height}px`,
    };
  };
  const outline = document.createElement("div");
  outline.className = "cv-flight";
  outline.setAttribute("aria-hidden", "true");
  // The colors are the shell's, and the tabs are inside it.
  (tab.closest(".cv-shell") ?? document.body).append(outline);
  const land = () => outline.remove();
  const flight = animate(outline, [at(card), at(tab)], "move");
  if (!flight) return land();
  flight.oncancel = land;
  flight.onfinish = () => {
    land();
    const sizes = [1, 0.92, 1].map((size) => ({ transform: `scale(${size})` }));
    animate(tab, sizes, "enter", { composite: "add" });
  };
}
