import { ArrowRight, ChevronsLeftRight, RotateCcw } from "lucide-react";
import { useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent } from "react";
import { GhostButton, PrimaryButton, SecondaryButton } from "../ui/controls";
import { crossedCards } from "./lastLightModel";
import type { PortableStory, StoryStop } from "./portableStory";
import type { Point } from "./types";
import "./lastLight.css";

export type LightCut = { order: number[]; end: number };

type Props = {
  story: PortableStory;
  initial?: LightCut;
  back(cut: LightCut): void;
  review(cut: LightCut): void;
};

function Page({ stop, number }: { stop: StoryStop; number?: number }) {
  const { title, body } = stop;
  return (
    <span className="cv-light-page">
      {body.kind === "image" ? (
        <img draggable={false} src={body.url} alt="" />
      ) : (
        <span className="font-serif" dir="auto">
          {body.markdown.slice(0, 320).trim().replace(/^#\s+/, "") || title}
        </span>
      )}
      <bdi>
        {number !== undefined && <strong>{String(number).padStart(2, "0")}</strong>}
        {title}
      </bdi>
    </span>
  );
}

type Stroke = {
  id: number;
  last: Point;
  cards: DOMRect[];
  origin: DOMRect;
  touched: Set<number>;
};

function LightTable({
  stops,
  order,
  change,
}: {
  stops: StoryStop[];
  order: number[];
  change(next: number[]): void;
}) {
  const stroke = useRef<Stroke | null>(null);
  const thread = useRef<SVGPolylineElement>(null);
  const [preview, setPreview] = useState<number[]>();
  const lit = new Map((preview ?? order).map((index, i) => [index, i + 1]));

  function toggle(index: number) {
    change(order.includes(index) ? order.filter((i) => i !== index) : [...order, index]);
  }

  function append(touched: Set<number>) {
    return [...new Set([...order, ...touched])];
  }

  function start(event: PointerEvent<HTMLDivElement>) {
    if (!event.isPrimary || event.button !== 0 || stroke.current) return;
    // Native focus would scroll a clipped button into view after we measure
    // the stroke, moving every card out from under the pointer.
    event.preventDefault();
    if (event.target instanceof Element)
      event.target.closest("button")?.focus({ preventScroll: true });
    const field = event.currentTarget;
    // Capture carries the pointer outside the scroller. A stroke leaving
    // the sheet must not collect an unseen row underneath the footer.
    const view = field.closest("section")!.getBoundingClientRect();
    const cards = [...field.querySelectorAll("button")].map((button) => {
      const box = button.getBoundingClientRect();
      const y = Math.max(box.top, view.top);
      return new DOMRect(box.x, y, box.width, Math.max(0, Math.min(box.bottom, view.bottom) - y));
    });
    const last = { x: event.clientX, y: event.clientY };
    field.setPointerCapture(event.pointerId);
    stroke.current = {
      id: event.pointerId,
      origin: field.getBoundingClientRect(),
      cards,
      last,
      touched: new Set(),
    };
    trace(event);
  }

  function trace(event: PointerEvent<HTMLDivElement>) {
    const pen = stroke.current;
    if (!pen || pen.id !== event.pointerId) return;
    const { cards, touched, last, origin } = pen;
    const field = event.currentTarget.getBoundingClientRect();
    if (
      field.y !== origin.y ||
      field.x !== origin.x ||
      field.width !== origin.width ||
      field.height !== origin.height
    ) {
      cancel();
      return;
    }
    const point = { x: event.clientX, y: event.clientY };
    const before = touched.size;
    for (const i of crossedCards(cards, last, point)) touched.add(i);
    if (touched.size !== before) setPreview(append(touched));
    pen.last = point;
    const points = [...touched].map((index) => {
      const card = cards[index]!;
      return `${card.x + card.width / 2 - origin.x},${card.y + card.height / 2 - origin.y}`;
    });
    points.push(`${point.x - origin.x},${point.y - origin.y}`);
    thread.current?.setAttribute("points", points.join(" "));
  }

  function cancel() {
    stroke.current = null;
    setPreview(undefined);
    thread.current?.removeAttribute("points");
  }

  function release(event: PointerEvent<HTMLDivElement>) {
    const pen = stroke.current;
    if (!pen || pen.id !== event.pointerId) return;
    trace(event);
    if (!stroke.current) return;
    cancel();
    if (pen.touched.size > 1) change(append(pen.touched));
    else if (pen.touched.size) toggle([...pen.touched][0]!);
  }

  return (
    <div
      className="cv-light-field"
      role="group"
      aria-label="Story cards"
      data-lit={lit.size > 0 || undefined}
      onPointerDown={start}
      onPointerMove={trace}
      onPointerUp={release}
      onPointerCancel={cancel}
      onLostPointerCapture={cancel}
    >
      {stops.map((stop, i) => (
        <button
          key={i}
          type="button"
          aria-pressed={lit.has(i)}
          aria-label={stop.title}
          aria-description={lit.has(i) ? `Stop ${lit.get(i)}` : undefined}
          title={stop.title}
          onClick={(event) => {
            // Pointer presses are captured by the field. Keep native keyboard
            // and assistive activation equivalent to tapping one card.
            if (event.detail === 0) toggle(i);
          }}
        >
          <Page stop={stop} number={lit.get(i)} />
        </button>
      ))}
      <svg aria-hidden="true">
        <polyline ref={thread} />
      </svg>
    </div>
  );
}

// This is the opening spread the offline reader already makes when a note
// is followed by two pictures. The divider is a preview, never saved state.
function Spread({ left, right }: { left: StoryStop; right: StoryStop }) {
  const [split, setSplit] = useState(50);
  if (left.body.kind !== "image" || right.body.kind !== "image") return null;
  return (
    <div className="cv-light-spread">
      <img draggable={false} src={right.body.url} alt={right.title} />
      <img
        draggable={false}
        src={left.body.url}
        alt={left.title}
        style={{ clipPath: `inset(0 ${100 - split}% 0 0)` }}
      />
      <input
        type="range"
        aria-label="Preview the opening comparison"
        aria-valuetext={`${split}% ${left.title}, ${100 - split}% ${right.title}`}
        value={split}
        onChange={(event) => setSplit(event.currentTarget.valueAsNumber)}
      />
      <span style={{ left: split + "%" }} aria-hidden="true">
        <ChevronsLeftRight size={16} />
      </span>
      <bdi>02 · {left.title}</bdi>
      <bdi>03 · {right.title}</bdi>
    </div>
  );
}

export function LastLight({ story, initial, back, review }: Props) {
  const [cut, setCut] = useState<LightCut>(initial ?? { order: [], end: 0 });
  const [undo, setUndo] = useState<LightCut>();
  const { order, end } = cut;
  const gathered = end > 0;
  const stage = useRef<HTMLElement>(null);
  const reset = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    // Keep the keyboard on Undo when Start over brings back the cards.
    if (!reset.current?.matches(":focus")) stage.current?.focus();
    if (stage.current) stage.current.scrollTop = 0;
  }, [gathered]);

  function editPath(order: number[]) {
    setUndo(undefined);
    setCut({ order, end: 0 });
  }

  const pages = order.slice(0, end).map((index) => story.stops[index]!);
  const light = gathered && order.length > 1 ? (end - 1) / (order.length - 1) : 1;
  const spread =
    pages[0]?.body.kind === "note" &&
    pages[1]?.body.kind === "image" &&
    pages[2]?.body.kind === "image";

  function hint() {
    if (spread)
      return "Try the divider. Your reader starts with the pictures split down the middle.";
    if (gathered)
      return order.length > 1
        ? "Slide the sun left to shorten the story, or right to bring the ending back."
        : "Check the full copy on the next screen.";
    if (undo) return "Undo to bring your path back before picking another card.";
    if (!order.length) {
      const pictures = story.stops.filter((stop) => stop.body.kind === "image").length;
      if (pictures >= 2 && pictures < story.stops.length)
        return "Start with a note and two pictures to open with a sliding comparison.";
    }
    return "Scroll between strokes. Pick a lit card to remove it. Gather when ready.";
  }

  return (
    <>
      <section ref={stage} tabIndex={-1} aria-label={gathered ? "Your story" : "Draw a path"}>
        <div className="cv-light-sky" style={{ "--light": light } as CSSProperties}>
          <div className="cv-light-folio">
            <bdi>{story.title}</bdi>
            <span role="status">
              {gathered
                ? `${end} of ${story.stops.length} in the copy`
                : order.length
                  ? `${order.length} on your path`
                  : undo
                    ? "Path cleared"
                    : "Drag across cards, tap or use Tab and Space"}
            </span>
          </div>
          {gathered ? (
            <div className="cv-light-book">
              {pages.map((stop, i) =>
                spread && i === 1 ? (
                  <Spread key="spread" left={stop} right={pages[2]!} />
                ) : spread && i === 2 ? null : (
                  <Page key={order[i]} stop={stop} number={i + 1} />
                ),
              )}
            </div>
          ) : (
            <LightTable stops={story.stops} order={order} change={editPath} />
          )}
        </div>
      </section>
      {gathered && order.length > 1 && (
        <label className="cv-light-sunset">
          End after
          <input
            type="range"
            aria-label="Last stop in the copy"
            aria-valuetext={`${end} of ${order.length} · ${pages.at(-1)!.title}`}
            min={1}
            max={order.length}
            value={end}
            onChange={(event) => setCut({ order, end: event.currentTarget.valueAsNumber })}
          />
          <bdi>
            {end} · {pages.at(-1)!.title}
          </bdi>
        </label>
      )}
      <p>{hint()}</p>
      <footer>
        {gathered ? (
          <SecondaryButton onClick={() => editPath(order.slice(0, end))}>Edit path</SecondaryButton>
        ) : (
          <SecondaryButton onClick={() => back(cut)}>Back</SecondaryButton>
        )}
        <GhostButton
          ref={reset}
          disabled={!order.length && !undo}
          onClick={() => {
            setUndo(undo ? undefined : cut);
            setCut(undo ?? { order: [], end: 0 });
          }}
        >
          <RotateCcw size={14} /> {undo ? "Undo" : "Start over"}
        </GhostButton>
        {gathered ? (
          <PrimaryButton onClick={() => review(cut)}>
            Review copy <ArrowRight size={16} />
          </PrimaryButton>
        ) : (
          <PrimaryButton
            disabled={!order.length}
            onClick={() => setCut({ order, end: order.length })}
          >
            Gather {order.length || ""} <ArrowRight size={16} />
          </PrimaryButton>
        )}
      </footer>
    </>
  );
}
