import { useEffect, useEffectEvent, useState, type RefObject } from "react";

// How far outside the view a card starts to open, as a share of the view.
const NEAR = "25%";
// Cards that open together when a pan or zoom reveals them, so that it does not freeze.
const TOGETHER = 16;

const waiting = new Map<Element, { stage: Element; first: boolean; open: () => void }>();
let turn: number | null = null;

// Cards in view when the canvas appears all open at once: small batches there take far longer in total.
// Ones revealed later open from the middle of the view outwards, and each batch waits until the window
// is idle. Without that pause, editors that load one after another reach React's limit of 50 updates in a row,
// and a card shows an error instead of its file.
function openNext() {
  turn = null;
  const middle = (box: DOMRect) => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
  const all = [...waiting].map(([card, wait]) => ({ card, ...wait }));
  const revealed = all
    .filter(({ first }) => !first)
    .map(({ card, stage, open }) => {
      const a = middle(card.getBoundingClientRect());
      const b = middle(stage.getBoundingClientRect());
      return { card, open, away: Math.hypot(a.x - b.x, a.y - b.y) };
    })
    .sort((a, b) => a.away - b.away)
    .slice(0, TOGETHER);
  for (const { card, open } of [...all.filter(({ first }) => first), ...revealed]) {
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
    let first = true;
    const observer = new IntersectionObserver(
      (entries) => {
        const atStart = first;
        first = false;
        // One that has left again, as in a fast pan, gives up its turn.
        if (!entries.at(-1)!.isIntersecting) return void waiting.delete(element);
        waiting.set(element, { stage, first: atStart, open: () => open() });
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
