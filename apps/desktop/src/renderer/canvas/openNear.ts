import {
  createContext,
  createElement,
  useEffect,
  useRef,
  useSyncExternalStore,
  useLayoutEffect,
  type ReactNode,
  type RefObject,
} from "react";
import type { CameraLink } from "./types";

// How far outside the view a card starts to open, as a share of the view.
const NEAR = "25%";
// Cards that open together when a pan or zoom reveals them, so that it does not freeze.
const TOGETHER = 16;
// The longest a card waits for the window to be idle.
const WAIT_MS = 1_000;
// Below this zoom a page's text, 15px at full size, is under 4px on screen.
const READABLE_ZOOM = 0.25;
// A canvas with this many cards or fewer opens its pages at any zoom.
const FEW_CARDS = 100;

/** Whether the canvas opens pages at this zoom. */
export const CanvasReadable = createContext(true);
export function CanvasReadableProvider(props: {
  camera: CameraLink;
  zoom: () => number;
  cards: number;
  children: ReactNode;
}) {
  const { camera, zoom, cards, children } = props;
  const value = useSyncExternalStore(
    camera.subscribe,
    () => cards <= FEW_CARDS || zoom() >= READABLE_ZOOM,
  );
  return createElement(CanvasReadable, { value }, children);
}

type Waiting = { stage: Element; first: boolean; open: () => void };
const waiting = new Map<Element, Waiting>();
let turn: number | null = null;

const middle = (element: Element) => {
  const box = element.getBoundingClientRect();
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
};

function takeTurn() {
  if (waiting.size) turn ??= requestIdleCallback(openNext, { timeout: WAIT_MS });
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
  try {
    for (const [card, { open }] of next) {
      // First, so one that keeps failing does not hold up the rest.
      waiting.delete(card);
      open();
    }
  } finally {
    takeTurn();
  }
}

// Cards of a canvas that has no size yet, as in a window that is still opening.
const sizeless = new Map<Element, { size: ResizeObserver; cards: Set<() => void> }>();
function onceSized(stage: Element, look: () => void) {
  let entry = sizeless.get(stage);
  if (!entry) {
    const cards = new Set<() => void>();
    const size = new ResizeObserver(([{ contentRect }]) => {
      if (!contentRect.width || !contentRect.height) return;
      size.disconnect();
      sizeless.delete(stage);
      for (const card of cards) card();
    });
    entry = { size, cards };
    sizeless.set(stage, entry);
    size.observe(stage);
  }
  entry.cards.add(look);
}
function stopWaitingForSize(stage: Element, look: () => void) {
  const entry = sizeless.get(stage);
  if (!entry?.cards.delete(look) || entry.cards.size) return;
  entry.size.disconnect();
  sizeless.delete(stage);
}

const openers = new WeakMap<Element, () => void>();
/** Opens the file still waiting in `card`, however far out the canvas is. */
export function openNow(card: Element) {
  const file = card.querySelector("[data-cv-waiting]");
  if (file) openers.get(file)?.();
}

/**
 * Calls `onOpen` once `card` is on or near the screen. `showing`: its canvas is on screen and no
 * expanded widget covers it. Until then where the card lies says nothing about what can be seen.
 * `readable`: the canvas is zoomed in far enough for what the card holds.
 */
export function useOpenNear(
  card: RefObject<Element | null>,
  showing: boolean,
  readable: boolean,
  onOpen: () => void,
) {
  useLayoutEffect(() => {
    if (card.current) openers.set(card.current, onOpen);
  }, [card, onOpen]);
  // Whether the canvas has only just appeared, so whatever is in view opens together.
  const first = useRef(true);
  useEffect(() => {
    first.current = true;
  }, [showing]);
  useEffect(() => {
    const element = card.current;
    if (!showing || !element) return;
    if (!readable) {
      first.current = false;
      return;
    }
    const stage = element.closest(".cv-stage") ?? document.documentElement;
    const look = () => observer.observe(element);
    const observer = new IntersectionObserver(
      (entries) => {
        const { isIntersecting, rootBounds } = entries.at(-1)!;
        if (rootBounds && !(rootBounds.width && rootBounds.height)) {
          observer.unobserve(element);
          return onceSized(stage, look);
        }
        // One that has left again, as in a fast pan, gives up its turn.
        if (isIntersecting) {
          waiting.set(element, { stage, first: first.current, open: onOpen });
          takeTurn();
        } else leave(element);
        first.current = false;
      },
      { root: stage, rootMargin: NEAR },
    );
    look();
    return () => {
      observer.disconnect();
      stopWaitingForSize(stage, look);
      leave(element);
    };
  }, [card, showing, readable, onOpen]);
}
