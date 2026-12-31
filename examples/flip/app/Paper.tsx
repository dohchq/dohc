import { useRef, type MouseEvent, type PointerEvent } from "react";
import { Ink, Pad, type Pen } from "./Ink";
import { empty, other, type Drawing, type Side } from "./model";

// Lifting a corner previews the ink without writing. A long pull commits once
// on release. Chromium also dispatches a click after a drag, which we consume.
export function usePeek(side: Side, locked: boolean, flip: () => Promise<void>) {
  const start = useRef<{ x: number; id: number; pulled: boolean } | null>(null);
  const dragged = useRef(false);

  function release(event: PointerEvent<HTMLButtonElement>, cancelled: boolean) {
    const held = start.current;
    if (!held || event.pointerId !== held.id) return;
    start.current = null;
    const leaf = event.currentTarget;
    const putDown = () => {
      delete leaf.dataset.peek;
      leaf.style.removeProperty("--angle");
    };
    if (held.pulled && !cancelled && leaf.dataset.peek === "mark") {
      void flip().finally(() => requestAnimationFrame(putDown));
    } else putDown();
  }

  return {
    onPointerDown(event: PointerEvent<HTMLButtonElement>) {
      if (locked || !event.isPrimary || event.button !== 0) return;
      dragged.current = false;
      event.currentTarget.setPointerCapture(event.pointerId);
      start.current = { x: event.clientX, id: event.pointerId, pulled: false };
    },
    onPointerMove(event: PointerEvent<HTMLButtonElement>) {
      const held = start.current;
      if (!held || event.pointerId !== held.id) return;
      const leaf = event.currentTarget;
      const dx = event.clientX - held.x;
      if (!held.pulled && Math.abs(dx) < 7) return;
      dragged.current = held.pulled = true;
      const distance = Math.abs(dx) / leaf.offsetWidth;
      const progress = Math.min(1, distance * 2);
      leaf.dataset.peek = distance > 0.38 ? "mark" : "peek";
      leaf.style.setProperty("--direction", dx < 0 !== !!side ? "-1" : "1");
      leaf.style.setProperty("--angle", `${180 * (side ? 1 - progress : progress)}deg`);
    },
    onPointerUp: (event: PointerEvent<HTMLButtonElement>) => release(event, false),
    onLostPointerCapture: (event: PointerEvent<HTMLButtonElement>) => release(event, true),
    onClick(event: MouseEvent<HTMLButtonElement>) {
      if (!locked && (event.detail === 0 || !dragged.current)) void flip();
    },
  };
}

export function Paper({ drawing, side, pen }: { drawing: Drawing; side: Side; pen?: Pen }) {
  return (
    <>
      <span className={`rotor${side ? " turned" : ""}`}>
        {([0, 1] as const).map((i) => {
          const label = i ? drawing.back : drawing.front;
          const textOnly = !pen && empty(drawing.art[i]);
          const size = textOnly
            ? Math.min(15, 48 / Math.sqrt(label.length))
            : Math.min(8, 125 / label.length);
          return (
            <span
              key={i}
              className={`paper${i ? " reverse" : ""}${textOnly ? " words" : ""}`}
              aria-hidden={pen ? side !== i : true}
            >
              <Ink
                face={drawing.art[i]}
                ghost={drawing.art[other(i)]}
                pen={i === side ? pen : undefined}
              />
              {!pen && (
                <>
                  <span className="letter">{i ? "B" : "A"}</span>
                  <span className="caption" style={{ fontSize: `${size}cqw` }}>
                    {label}
                  </span>
                  <svg className="curl" viewBox="0 0 50 50" fill="none">
                    <path fill="#d6b273" d="M2 50Q12 22 6 6Q28 13 50 2Z" />
                    <path fill="#f1d69c" d="M2 50Q18 28 11 11Q32 16 50 2Z" />
                    <path stroke="#b28b52" strokeWidth="1.2" d="M2 49Q16 24 10 10Q28 15 49 2" />
                  </svg>
                </>
              )}
            </span>
          );
        })}
      </span>
      {pen && <Pad key={side} pen={pen} />}
    </>
  );
}
