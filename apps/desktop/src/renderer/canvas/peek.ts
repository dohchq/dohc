import { useCallback, useRef } from "react";
import { CANVAS_MOVED } from "../editor/floatingMenuPosition";
import { HOVER_INTENT_MS } from "../reducedMotion";
import type { Point } from "./types";

// Moving less than this leaves the pointer where it was when the peek began.
const MOVED_PX = 4;
const PRESSES = ["pointerdown", "click", "contextmenu"] as const;

interface Options {
  /** Shows the whole canvas without changing the saved view, or refuses. */
  out(): boolean;
  /** Shows the saved view again. */
  back(): void;
  /** Goes to a widget and saves that view. */
  go(id: string): void;
  /** The widget on screen at a place in the window. */
  under(at: Point): string | undefined;
  mark(id: string | undefined): void;
  /** Runs once whenever a shown peek ends, before anything moves. */
  end(): void;
}

interface Peek {
  code: string;
  shown: boolean;
  from?: Point;
  // Where the pointer is, once it has moved. Nowhere while it is outside the window.
  at?: Point;
  id?: string;
  end(): void;
}

// Holding a key shows the whole canvas until it is let go.
export function usePeek(options: Options) {
  const latest = useRef(options);
  latest.current = options;
  const peek = useRef<Peek | null>(null);
  // Forgets the peek and leaves the view to whoever asked.
  const stop = useCallback(() => {
    const p = peek.current;
    peek.current = null;
    p?.end();
    if (!p?.shown) return;
    if (p.id) latest.current.mark(undefined);
    latest.current.end();
  }, []);
  // The canvas and its widgets move under a pointer that stays put, too.
  function aim() {
    const p = peek.current;
    const id = p?.at && latest.current.under(p.at);
    if (!p || id === p.id) return;
    p.id = id;
    latest.current.mark(id);
  }
  function finish(go = false) {
    if (go) aim();
    const p = peek.current;
    stop();
    if (!p?.shown) return;
    if (go && p.id) latest.current.go(p.id);
    else latest.current.back();
  }

  function press(event: KeyboardEvent) {
    const p: Peek = { code: event.code, shown: false, end };
    peek.current = p;
    const timer = setTimeout(() => {
      p.shown = latest.current.out();
      if (!p.shown) stop();
    }, HOVER_INTENT_MS);
    function key(e: KeyboardEvent) {
      if (e.type === "keyup") {
        if (e.code === p.code) finish(true);
        return;
      }
      const held = e.code === p.code && e.repeat;
      const { shown } = p;
      if (!held) finish();
      // Only a shortcut, such as switching canvases, goes on past a peek.
      if (!shown || e.ctrlKey || e.metaKey || e.altKey) return;
      e.preventDefault();
      e.stopPropagation();
    }
    function move(e: PointerEvent) {
      if (!p.shown) return;
      const at = { x: e.clientX, y: e.clientY };
      p.from ??= at;
      if (!p.at && Math.hypot(at.x - p.from.x, at.y - p.from.y) <= MOVED_PX) return;
      p.at = at;
      aim();
    }
    function out(e: PointerEvent) {
      if (e.relatedTarget) return;
      p.at = undefined;
      aim();
    }
    function pressed(e: MouseEvent) {
      const target = e.target as Element;
      if (!p.shown || !target.closest("[data-cv-peek]") || target.closest(".cv-ink-tools"))
        return finish();
      // The canvas is only a picture until the key is let go.
      e.preventDefault();
      e.stopPropagation();
    }
    const cancel = () => finish();
    window.addEventListener("keydown", key, true);
    window.addEventListener("keyup", key, true);
    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerout", out, true);
    for (const type of PRESSES) window.addEventListener(type, pressed, true);
    window.addEventListener(CANVAS_MOVED, aim);
    window.addEventListener("focusin", cancel, true);
    window.addEventListener("blur", cancel);
    function end() {
      clearTimeout(timer);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("keyup", key, true);
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerout", out, true);
      for (const type of PRESSES) window.removeEventListener(type, pressed, true);
      window.removeEventListener(CANVAS_MOVED, aim);
      window.removeEventListener("focusin", cancel, true);
      window.removeEventListener("blur", cancel);
    }
  }
  return { press, stop, shown: () => !!peek.current?.shown };
}
