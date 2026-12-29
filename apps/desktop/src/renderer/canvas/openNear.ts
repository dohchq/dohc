import { useEffect, useEffectEvent, useState, type RefObject } from "react";

// How far outside the view a card starts to open, as a share of the view.
const NEAR = "25%";
// Cards that open together. Showing many at once must not freeze the canvas.
const TOGETHER = 8;

const waiting = new Map<Element, { stage: Element; open: () => void }>();
let turn: number | null = null;

// Opens the cards nearest the middle of the view first. The next ones wait until the window is idle.
// Without that pause, editors that load one after another reach React's limit of 50 updates in a row,
// and a card shows an error instead of its file.
function openNext() {
  turn = null;
  const middle = (box: DOMRect) => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
  const next = [...waiting]
    .map(([card, { stage, open }]) => {
      const a = middle(card.getBoundingClientRect());
      const b = middle(stage.getBoundingClientRect());
      return { card, open, away: Math.hypot(a.x - b.x, a.y - b.y) };
    })
    .sort((a, b) => a.away - b.away)
    .slice(0, TOGETHER);
  for (const { card, open } of next) {
    waiting.delete(card);
    open();
  }
  if (waiting.size) turn = requestIdleCallback(openNext);
}

/**
 * True once `card` has been on or near the screen, or once `now` was true. It never goes back, so an
 * open editor keeps its edits, undo and cursor.
 */
export function useOpenNear(card: RefObject<Element | null>, now: boolean): boolean {
  const [opened, setOpened] = useState(now || typeof IntersectionObserver === "undefined");
  if (now && !opened) setOpened(true);
  const open = useEffectEvent(() => setOpened(true));
  useEffect(() => {
    const element = card.current;
    if (opened || !element) return;
    const stage = element.closest(".cv-stage") ?? document.documentElement;
    const observer = new IntersectionObserver(
      (entries) => {
        // One that has left again, as in a fast pan, gives up its turn.
        if (!entries.at(-1)!.isIntersecting) return void waiting.delete(element);
        waiting.set(element, { stage, open: () => open() });
        turn ??= requestIdleCallback(openNext);
      },
      { root: stage, rootMargin: NEAR },
    );
    observer.observe(element);
    return () => {
      observer.disconnect();
      waiting.delete(element);
    };
  }, [card, opened]);
  return opened;
}
