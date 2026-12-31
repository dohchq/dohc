import { memo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { Miso } from "./Miso";
import { empty, path, pens, simplify, type Face, type Line } from "./model";

function Stroke({ line }: { line: Line }) {
  return (
    <path
      d={path(line)}
      fill="none"
      stroke={pens[line[0]][1]}
      strokeWidth={line[1]}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  );
}

const Drawing = memo(function Drawing({ face }: { face: Face }) {
  return (
    <>
      {face.cat !== null && <Miso full={face.cat === 1} />}
      {face.lines.map((line, i) => (
        <Stroke key={i} line={line} />
      ))}
    </>
  );
});

export type Pen = {
  color: number;
  width: number;
  trace: boolean;
  add: (line: Line) => void;
};

const clamp = (n: number, max: number) => Math.max(0, Math.min(max, Math.round(n)));

function point(event: globalThis.PointerEvent, svg: SVGSVGElement) {
  const bounds = svg.getBoundingClientRect();
  return [
    clamp(((event.clientX - bounds.left) / bounds.width) * 400, 400),
    clamp(((event.clientY - bounds.top) / bounds.height) * 300, 300),
  ];
}

export function Pad({ pen }: { pen: Pen }) {
  const pointer = useRef<number | null>(null);
  const line = useRef<Line | null>(null);
  const preview = useRef<SVGPathElement>(null);
  const [cursor, move] = useState([200, 150]);
  const [down, lower] = useState(false);

  function extend([x, y]: number[]) {
    const current = line.current;
    if (!current || (current.at(-2) === x && current.at(-1) === y)) return;
    current.push(x, y);
  }

  function start(at: number[]) {
    line.current = [pen.color, pen.width, ...at];
    preview.current!.setAttribute("d", path(line.current));
  }

  function finish() {
    if (!line.current) return;
    pen.add(simplify(line.current));
    line.current = null;
    preview.current?.removeAttribute("d");
    pointer.current = null;
    lower(false);
  }

  function begin(event: PointerEvent<SVGSVGElement>) {
    if (!event.isPrimary || event.button !== 0 || pointer.current !== null) return;
    // Finish an in-progress turn before the first sample, even for very fast hands.
    event.currentTarget.parentElement
      ?.querySelector(".rotor")
      ?.getAnimations()
      .forEach((turn) => turn.finish());
    finish();
    pointer.current = event.pointerId;
    event.currentTarget.setPointerCapture(event.pointerId);
    start(point(event.nativeEvent, event.currentTarget));
  }

  function drag(event: PointerEvent<SVGSVGElement>) {
    if (pointer.current !== event.pointerId || !line.current) return;
    for (const sample of event.nativeEvent.getCoalescedEvents?.() ?? [])
      extend(point(sample, event.currentTarget));
    extend(point(event.nativeEvent, event.currentTarget));
    preview.current!.setAttribute("d", path(line.current));
  }

  function keys(event: KeyboardEvent<SVGSVGElement>) {
    if (pointer.current !== null) return;
    const step = event.shiftKey ? 24 : 6;
    const [x, y] = cursor;
    const directions: Record<string, number[]> = {
      ArrowLeft: [clamp(x - step, 400), y],
      ArrowRight: [clamp(x + step, 400), y],
      ArrowUp: [x, clamp(y - step, 300)],
      ArrowDown: [x, clamp(y + step, 300)],
    };
    if (event.key === " " || event.key === "Enter") {
      event.preventDefault();
      if (event.repeat) return;
      if (down) finish();
      else {
        start(cursor);
        lower(true);
      }
    } else if (event.key === "Escape") {
      finish();
    } else if (directions[event.key]) {
      event.preventDefault();
      move(directions[event.key]);
      if (!line.current) return;
      extend(directions[event.key]);
      preview.current!.setAttribute("d", path(line.current));
    }
  }

  return (
    <>
      <svg
        viewBox="0 0 400 300"
        role="application"
        aria-label="Drawing area"
        aria-describedby="directions"
        className="pad"
        tabIndex={0}
        onPointerDown={begin}
        onPointerMove={drag}
        onPointerUp={(event) => {
          if (pointer.current === event.pointerId) {
            drag(event);
            finish();
          }
        }}
        onLostPointerCapture={(event) => {
          if (pointer.current === event.pointerId) finish();
        }}
        onKeyDown={keys}
        onBlur={() => {
          if (pointer.current === null) finish();
        }}
      >
        <path
          ref={preview}
          fill="none"
          stroke={pens[pen.color][1]}
          strokeWidth={pen.width}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <g className="cursor" transform={`translate(${cursor[0]} ${cursor[1]})`}>
          <circle r="11" stroke="white" strokeWidth="5" fill="none" />
          <circle r="11" stroke="#252433" strokeWidth="2.5" fill="none" />
          <circle r={down ? 8 : 3} fill={pens[pen.color][1]} />
        </g>
      </svg>
      <span id="directions" className="hint" aria-live="polite">
        Arrows move · Space {down ? "lifts" : "lowers"} the pen
      </span>
    </>
  );
}

export function Ink({ face, ghost, pen }: { face: Face; ghost: Face; pen?: Pen }) {
  const tracing = pen?.trace && !empty(ghost);
  return (
    <span className="drawing">
      <svg viewBox="0 0 400 300" aria-hidden="true">
        {tracing && (
          <g opacity=".16">
            <Drawing face={ghost} />
          </g>
        )}
        <Drawing face={face} />
      </svg>
      {pen && !tracing && empty(face) && <span className="prompt">Draw here</span>}
    </span>
  );
}
