import { animate } from "../reducedMotion";

// Shows a widget's copy going to the canvas behind a tab. Only an outline flies
// there, so a running app or web page is never copied or moved.
export function flyToTab(card: HTMLElement, tab: HTMLElement) {
  const shell = tab.closest(".cv-shell");
  const [from, to] = [card, tab].map((el) => el.getBoundingClientRect());
  // The tab closed meanwhile, or its row is hidden.
  if (!shell || !to!.width) return;
  const outline = document.createElement("div");
  outline.className = "cv-flight";
  shell.append(outline);
  const frames = [from!, to!].map(({ left, top, width, height }) => ({
    transform: `translate(${left}px, ${top}px)`,
    width: `${width}px`,
    height: `${height}px`,
  }));
  const flight = animate(outline, frames, "move");
  if (!flight) return outline.remove();
  flight.onfinish = () => {
    outline.remove();
    // The tab itself keeps its size, so a click at its edge still lands.
    const sizes = [1, 0.88, 1].map((size) => ({ transform: `scale(${size})` }));
    for (const part of tab.children) animate(part, sizes, "enter");
  };
}
