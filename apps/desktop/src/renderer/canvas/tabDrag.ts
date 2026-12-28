import { useLayoutEffect, useRef, type MouseEvent, type PointerEvent } from "react";
import { flushSync } from "react-dom";

// Moving farther than this is a drag, not a click.
const CLICK_PX = 4;
// Within this much of either end the row scrolls, faster the nearer the pointer is.
const EDGE_PX = 40;
const EDGE_SPEED = 0.9;
const FRAME_MS = 1000 / 60;

interface TabDrag {
  tab: HTMLElement;
  button: HTMLElement;
  // The tabs it can trade places with, itself included, and its place among them.
  group: HTMLElement[];
  from: number;
  to: number;
  pointerId: number;
  startX: number;
  startY: number;
  x: number;
  // The pointer's place on the tab, so the tab stays under it while the row scrolls.
  grab: number;
  held: boolean;
  // The farthest left and right the pointer has been.
  low: number;
  high: number;
  frame: number;
  at: number;
  // The part of a pixel the row still has to scroll.
  rest: number;
}

const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(value, high));
const shift = (tab: HTMLElement, x: number) => {
  tab.style.transform = x ? `translateX(${x}px)` : "";
};

// Drags a tab along its row. Only styles change until the drop, which reorders
// the canvases once. Every other tab slides with the buttons' own transition,
// which reduced motion turns off.
export function useTabDrag(order: string, move: (from: string, to: string) => void) {
  const drag = useRef<TabDrag | null>(null);
  const release = useRef<(() => void) | null>(null);
  // How far this press strayed, so letting go of a drag is not a click.
  const travel = useRef(0);

  function place(d: TabDrag) {
    const { tab, group, from } = d;
    const first = group[0]!;
    const last = group.at(-1)!;
    const gap = group[1]!.offsetLeft - first.offsetLeft - first.offsetWidth;
    const width = tab.offsetWidth;
    const left = clamp(
      d.x + tab.parentElement!.scrollLeft - d.grab,
      first.offsetLeft,
      last.offsetLeft + last.offsetWidth - width,
    );
    const middle = (i: number) => group[i]!.offsetLeft + group[i]!.offsetWidth / 2;
    let to = from;
    while (to > 0 && left < middle(to - 1)) to--;
    while (to < group.length - 1 && to >= from && left + width > middle(to + 1)) to++;
    shift(tab, left - tab.offsetLeft);
    if (to === d.to) return;
    d.to = to;
    for (const [i, other] of group.entries()) {
      if (i === from) continue;
      const aside = i > from && i <= to ? -1 : i < from && i >= to ? 1 : 0;
      shift(other, aside * (width + gap));
    }
  }

  // Runs while the pointer is held at an end of the row that hides more of the group.
  function scroll(time: number) {
    const d = drag.current;
    if (!d) return;
    const nav = d.tab.parentElement!;
    const box = nav.getBoundingClientRect();
    const depth = Math.min(0, d.x - box.left - EDGE_PX) + Math.max(0, d.x - box.right + EDGE_PX);
    const elapsed = d.at ? time - d.at : FRAME_MS;
    d.frame = 0;
    d.at = 0;
    // A tab picked up near an end waits until it is taken toward that end.
    const toward = depth < 0 ? d.high - d.x : d.x - d.low;
    if (!depth || toward <= CLICK_PX) return;
    const before = nav.scrollLeft;
    const first = d.group[0]!;
    const last = d.group.at(-1)!;
    const next = before + d.rest + clamp(depth / EDGE_PX, -1, 1) * EDGE_SPEED * elapsed;
    const start = first.offsetLeft - nav.offsetLeft;
    const end = last.offsetLeft + last.offsetWidth - nav.offsetLeft - nav.clientWidth;
    const to =
      depth < 0 ? Math.max(next, Math.min(before, start)) : Math.min(next, Math.max(before, end));
    nav.scrollLeft = to;
    d.rest = to - nav.scrollLeft;
    place(d);
    // The row is at its end.
    if (to !== next || Math.abs(d.rest) >= 1) return;
    d.at = time;
    d.frame = requestAnimationFrame(scroll);
  }

  function finish(drop: boolean) {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    cancelAnimationFrame(d.frame);
    release.current?.();
    release.current = null;
    const { tab, group, from, to } = d;
    if (d.button.hasPointerCapture?.(d.pointerId)) d.button.releasePointerCapture(d.pointerId);
    if (!d.held) return;
    const nav = tab.parentElement;
    const shown = group.map((item) => item.getBoundingClientRect().left);
    const { scrollLeft } = nav ?? { scrollLeft: 0 };
    delete tab.dataset.cvHeld;
    for (const item of group) {
      item.style.transition = "none";
      shift(item, 0);
    }
    if (drop && to !== from) flushSync(() => move(tab.dataset.cvSlot!, group[to]!.dataset.cvSlot!));
    // Showing the current tab must not move the row out from under the drop.
    if (nav) nav.scrollLeft = scrollLeft;
    // Each tab is home now. Slide it there from where it was on screen.
    const home = group.map((item) => item.getBoundingClientRect().left);
    for (const [i, item] of group.entries()) shift(item, shown[i]! - home[i]!);
    void nav?.offsetWidth;
    for (const item of group) {
      item.style.transition = "";
      shift(item, 0);
    }
  }

  // The tabs changed under the drag, so it has no place to drop.
  useLayoutEffect(() => () => finish(false), [order]);

  return {
    // Whether this click ends a drag. A key's click has no press.
    dragged: (event: MouseEvent) => event.detail > 0 && travel.current > CLICK_PX,
    cancel: () => finish(false),
    press(event: PointerEvent<HTMLElement>, group: HTMLElement[]) {
      finish(false);
      travel.current = 0;
      // A finger scrolls the row.
      if (event.button !== 0 || event.pointerType === "touch" || group.length < 2) return;
      // Slide the badge with its tab, keeping the original button as the click target.
      const button = event.currentTarget;
      const tab = button.parentElement!;
      const nav = tab.parentElement!;
      const from = group.indexOf(tab);
      const x = event.clientX;
      const row = (tab.offsetParent ?? nav).getBoundingClientRect().left;
      drag.current = {
        tab,
        button,
        group,
        from,
        to: from,
        pointerId: event.pointerId,
        startX: x,
        startY: event.clientY,
        x,
        grab: x - tab.getBoundingClientRect().left + row,
        held: false,
        low: x,
        high: x,
        frame: 0,
        at: 0,
        rest: 0,
      };
      button.setPointerCapture?.(event.pointerId);
      const key = (e: KeyboardEvent) => {
        if (e.key !== "Escape" || !drag.current?.held) return;
        e.preventDefault();
        e.stopPropagation();
        finish(false);
      };
      const cancel = () => finish(false);
      const scrolled = () => {
        if (drag.current?.held) place(drag.current);
      };
      window.addEventListener("keydown", key, true);
      window.addEventListener("blur", cancel);
      nav.addEventListener("scroll", scrolled);
      release.current = () => {
        window.removeEventListener("keydown", key, true);
        window.removeEventListener("blur", cancel);
        nav.removeEventListener("scroll", scrolled);
      };
    },
    track(event: PointerEvent<HTMLElement>) {
      const d = drag.current;
      if (!d || event.pointerId !== d.pointerId) return;
      if (event.type !== "pointermove") return finish(event.type === "pointerup");
      d.x = event.clientX;
      d.low = Math.min(d.low, d.x);
      d.high = Math.max(d.high, d.x);
      travel.current = Math.max(
        travel.current,
        Math.hypot(d.x - d.startX, event.clientY - d.startY),
      );
      if (!d.held) {
        if (travel.current <= CLICK_PX) return;
        d.held = true;
        d.tab.dataset.cvHeld = "";
      }
      place(d);
      d.frame ||= requestAnimationFrame(scroll);
    },
  };
}
