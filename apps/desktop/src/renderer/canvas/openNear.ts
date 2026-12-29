import { useEffect, useEffectEvent, useRef, useState, type RefObject } from "react";

// How far outside the view a card starts to open, as a share of the view.
const NEAR = "25%";
// Cards that open together when a pan or zoom reveals them, so that it does not freeze.
const TOGETHER = 24;
// The longest a card waits for the window to be idle.
const WAIT_MS = 1_000;

type Waiting = { stage: Element; first: boolean; open: () => void };
const waiting = new Map<Element, Waiting>();
let turn: number | null = null;

const middle = (element: Element) => {
  const box = element.getBoundingClientRect();
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
};

function wait(card: Element, entry: Waiting) {
  waiting.set(card, entry);
  turn ??= requestIdleCallback(openNext, { timeout: WAIT_MS });
}

function leave(card: Element) {
  waiting.delete(card);
  if (waiting.size || turn === null) return;
  cancelIdleCallback(turn);
  turn = null;
}

// Cards in view when the canvas appears all open at once: small batches there take far longer in total.
// Ones revealed later open from the middle of the view outwards, and each batch waits until the window
// is idle. Without that pause, editors that load one after another can reach React's limit of 50 updates
// in a row, and a card shows an error instead of its file.
function openNext() {
  turn = null;
  const next = [...waiting].filter(([, { first }]) => first);
  const revealed = [...waiting].filter(([, { first }]) => !first);
  if (revealed.length > TOGETHER) {
    // Only the canvas on screen has cards waiting.
    const view = middle(revealed[0]![1].stage);
    const away = new Map(
      revealed.map(([card]) => {
        const { x, y } = middle(card);
        return [card, Math.hypot(x - view.x, y - view.y)];
      }),
    );
    revealed.sort(([a], [b]) => away.get(a)! - away.get(b)!);
  }
  next.push(...revealed.slice(0, TOGETHER));
  for (const [card] of next) waiting.delete(card);
  for (const [, { open }] of next) open();
  if (waiting.size) turn ??= requestIdleCallback(openNext, { timeout: WAIT_MS });
}

/**
 * True once `card` has been on or near the screen, or once `now` was true. It never goes back, so an
 * open editor keeps its edits, undo and cursor. `showing`: its canvas is on screen and no expanded
 * widget covers it. Until then where the card lies says nothing about what can be seen.
 */
export function useOpenNear(
  card: RefObject<Element | null>,
  now: boolean,
  showing: boolean,
): boolean {
  const [opened, setOpened] = useState(now || typeof IntersectionObserver === "undefined");
  if (now && !opened) setOpened(true);
  const open = useEffectEvent(() => setOpened(true));
  const first = useRef(true);
  useEffect(() => {
    const element = card.current;
    if (opened || !showing || !element) return;
    const stage = element.closest(".cv-stage") ?? document.documentElement;
    const observer = new IntersectionObserver(
      (entries) => {
        const { isIntersecting, rootBounds } = entries.at(-1)!;
        // The canvas has no size yet, as in a window that is still opening. Ask again.
        if (rootBounds && !(rootBounds.width && rootBounds.height)) {
          observer.unobserve(element);
          return observer.observe(element);
        }
        // One that has left again, as in a fast pan, gives up its turn.
        if (isIntersecting) wait(element, { stage, first: first.current, open: () => open() });
        else leave(element);
        first.current = false;
      },
      { root: stage, rootMargin: NEAR },
    );
    observer.observe(element);
    return () => {
      observer.disconnect();
      leave(element);
    };
  }, [card, opened, showing]);
  return opened;
}
