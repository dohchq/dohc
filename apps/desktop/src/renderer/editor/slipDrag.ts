import { useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { animate, prefersReducedMotion } from "../reducedMotion";
import { moveSlip, type Slip } from "./slipDraft";

type Lift = {
  pointer: number;
  from: number;
  to: number;
  x: number;
  y: number;
  startX: number;
  grabY: number;
  maxTop: number;
  paper: HTMLElement;
  midpoints: number[];
  frame?: number;
};

// Let the paper follow the hand, and let its slot (and the preview) follow
// the insertion point. The list keeps pointer capture even as React moves
// the gripped button in the DOM.
export function useSlipDrag(
  slips: Slip[],
  place: (from: number, to: number) => void,
  visible: boolean,
) {
  const list = useRef<HTMLOListElement>(null);
  const lift = useRef<Lift | null>(null);
  const [slot, setSlot] = useState<{ from: number; to: number } | null>(null);
  const shown = slot ? moveSlip(slips, slot.from, slot.to) : slips;
  const lifted = slot ? slips[slot.from]?.id : undefined;
  const previous = useRef(new Map<Element, number>());

  function follow(drag: Lift) {
    const desk = list.current!;
    const row = drag.paper.parentElement!;
    const box = desk.getBoundingClientRect();
    // A translated child can extend a scroller. Clamp at the original end
    // so holding the pointer below the list can't scroll into blank space.
    const top = Math.max(0, Math.min(drag.maxTop, drag.y - box.top + desk.scrollTop - drag.grabY));
    const tug = Math.max(-12, Math.min(12, (drag.x - drag.startX) / 4));
    drag.paper.style.translate = `${tug}px ${top - row.offsetTop}px`;
    // Measurements exclude the gap. Opening it under the pointer cannot
    // change which side of another slip's middle the hand is on.
    let to = 0;
    while (to < drag.midpoints.length && top > drag.midpoints[to]!) to++;
    if (to !== drag.to) {
      drag.to = to;
      setSlot({ from: drag.from, to });
    }
    const edge = Math.min(52, box.height / 4);
    const near = Math.min(0, drag.y - box.top - edge) + Math.max(0, drag.y - box.bottom + edge);
    if (near && drag.frame === undefined) {
      drag.frame = requestAnimationFrame(() => {
        drag.frame = undefined;
        const before = desk.scrollTop;
        desk.scrollTop += Math.max(-18, Math.min(18, near * 0.3));
        if (desk.scrollTop !== before) follow(drag);
      });
    }
  }

  function start(event: PointerEvent<HTMLButtonElement>, from: number) {
    if (event.button !== 0 || !event.isPrimary || lift.current) return;
    const desk = list.current!;
    const rows = Array.from(desk.children) as HTMLElement[];
    const row = rows[from]!;
    const paper = row.firstElementChild as HTMLElement;
    const rect = paper.getBoundingClientRect();
    const gap = parseFloat(getComputedStyle(desk).rowGap) || 0;
    const midpoints = rows.flatMap((other, i) =>
      i === from
        ? []
        : [other.offsetTop + other.offsetHeight / 2 - (i > from ? row.offsetHeight + gap : 0)],
    );
    desk.setPointerCapture(event.pointerId);
    lift.current = {
      pointer: event.pointerId,
      from,
      to: from,
      x: event.clientX,
      y: event.clientY,
      startX: event.clientX,
      grabY: event.clientY - rect.top,
      maxTop: desk.scrollHeight - row.offsetHeight,
      paper,
      midpoints,
    };
    setSlot({ from, to: from });
  }

  function move(event: PointerEvent) {
    const drag = lift.current;
    if (!drag || drag.pointer !== event.pointerId) return;
    drag.x = event.clientX;
    drag.y = event.clientY;
    follow(drag);
  }

  function finish(commit: boolean) {
    const drag = lift.current;
    if (!drag) return;
    if (drag.frame !== undefined) cancelAnimationFrame(drag.frame);
    lift.current = null;
    const translate = drag.paper.style.translate;
    drag.paper.style.translate = "";
    if (translate) animate(drag.paper, [{ translate }, { translate: "0px 0px" }], "move");
    setSlot(null);
    if (commit) place(drag.from, drag.to);
  }

  useLayoutEffect(() => {
    const cancel = () => finish(false);
    if (!visible) {
      cancel();
      previous.current.clear();
      return;
    }
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("blur", cancel);
      if (lift.current?.frame !== undefined) cancelAnimationFrame(lift.current.frame);
    };
  }, [visible]);

  const order = shown.map((slip) => slip.id).join(",");
  useLayoutEffect(() => {
    if (!visible) return;
    const desk = list.current!;
    const drag = lift.current;
    if (drag) follow(drag);
    if (prefersReducedMotion()) return;
    const rows = Array.from(desk.children) as HTMLElement[];
    const positions = new Map(rows.map((row) => [row, row.offsetTop]));
    for (const [row, top] of positions) {
      const was = previous.current.get(row);
      if (
        row === drag?.paper.parentElement ||
        top === was ||
        top + row.offsetHeight < desk.scrollTop ||
        top > desk.scrollTop + desk.clientHeight
      )
        continue;
      if (was === undefined) {
        // A stack opening into individual strips.
        animate(
          row,
          [
            { opacity: 0, transform: `translate(22px, ${-Math.min(74, top / 3)}px) rotate(2deg)` },
            { opacity: 1, transform: "translate(-2px, 2px)", offset: 0.78 },
            { transform: "none" },
          ],
          "move",
          { duration: 280 },
        );
      } else {
        animate(
          row,
          [
            { transform: `translateY(${was - top}px)` },
            { transform: `translateY(${Math.sign(top - was) * 2}px)`, offset: 0.76 },
            { transform: "none" },
          ],
          "move",
          { duration: 210 },
        );
      }
    }
    previous.current = positions;
  }, [order, visible]);

  return {
    list,
    shown,
    lifted,
    start,
    cancel: () => finish(false),
    handlers: {
      onPointerMove: move,
      onPointerUp: (event: PointerEvent) => {
        if (lift.current?.pointer !== event.pointerId) return;
        move(event);
        finish(true);
      },
      onLostPointerCapture: (event: PointerEvent) => {
        if (event.target === event.currentTarget && lift.current?.pointer === event.pointerId)
          finish(false);
      },
      onPointerCancel: (event: PointerEvent) => {
        if (lift.current?.pointer === event.pointerId) finish(false);
      },
    },
  };
}
