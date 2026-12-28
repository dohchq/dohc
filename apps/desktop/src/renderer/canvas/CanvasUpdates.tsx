import { ArrowRight, CornerUpLeft, ScanEye, X } from "lucide-react";
import { useEffect, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { ACK_MS } from "../reducedMotion";
import type { CanvasPosition, CanvasStageHandle } from "./CanvasStage";
import type { SeenCanvas } from "./seen";
import type { Placement } from "./types";
import "./updates.css";

type Stop = { key: string; reference: unknown };
type Visit = {
  origin: CanvasPosition | null;
  active: string | null;
  stops: Stop[];
  index: number;
};

const keyOf = (p: Placement) => p.seenAs ?? p.id;
const reference = (p: Placement) => ("reference" in p ? p.reference : undefined);

// Give the widget's own light first chance. Work already on screen doesn't
// need a direction, even when reduced motion holds the light still.
function useWaiting(seen: SeenCanvas, placements: readonly Placement[]) {
  const [waiting, setWaiting] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    const ids = placements.map(keyOf);
    const due = new Set<string>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const publish = () => {
      timer = undefined;
      setWaiting((old) => {
        if (old.size === due.size && [...old].every((id) => due.has(id))) return old;
        return new Set(due);
      });
    };
    const stops = ids.map((id) => {
      if (seen.beat(id)) due.add(id);
      return seen.subscribe(id, () => {
        if (!seen.beat(id)) {
          due.delete(id);
          setWaiting((old) => {
            if (!old.has(id)) return old;
            const next = new Set(old);
            next.delete(id);
            return next;
          });
        } else if (!due.has(id)) {
          due.add(id);
          timer ??= setTimeout(publish, ACK_MS + 100);
        }
      });
    });
    if (due.size) timer = setTimeout(publish, ACK_MS + 100);
    else publish();
    return () => {
      clearTimeout(timer);
      for (const stop of stops) stop();
    };
  }, [placements, seen]);
  return waiting;
}

export function CanvasUpdates(props: {
  slot: HTMLElement;
  hidden: boolean;
  placements: readonly Placement[];
  seen: SeenCanvas;
  stage: RefObject<CanvasStageHandle | null>;
  position: RefObject<CanvasPosition | null>;
  active: string | null;
  focus(id: string | null): void;
  title(p: Placement): string;
}) {
  const { placements, seen, stage, title } = props;
  const waiting = useWaiting(seen, placements);
  const [visit, setVisit] = useState<Visit>();
  if (props.hidden || (!visit && !waiting.size)) return null;

  // Freeze the route when the person sets off. Other marks may clear on
  // the way. Follow moved widgets, skipping removed or repointed ones.
  const stops =
    visit?.stops ??
    placements
      .filter((p) => waiting.has(keyOf(p)) && seen.beat(keyOf(p)))
      .sort((a, b) => a.bounds.y - b.bounds.y || a.bounds.x - b.bounds.x)
      .map((p) => ({ key: keyOf(p), reference: reference(p) }));
  if (!visit && !stops.length) return null;
  const byKey = new Map(placements.map((p) => [keyOf(p), p]));
  const at = (stop: Stop) => {
    const p = byKey.get(stop.key);
    if (p && reference(p) === stop.reference) return p;
  };
  const index = stops.findIndex((s, i) => i > (visit?.index ?? -1) && at(s));
  const next = index < 0 ? undefined : at(stops[index]!);
  const current = visit && at(stops[visit.index]!);
  const progress = visit && `${visit.index + 1} of ${stops.length}`;
  const back = "Back to previous view";
  function goBack() {
    if (!visit || !stage.current || stage.current.moving()) return;
    stage.current.restore(visit.origin, "glide");
    props.focus(placements.some((p) => p.id === visit.active) ? visit.active : null);
    setVisit(undefined);
  }
  function advance() {
    if (!next || !stage.current || stage.current.moving()) return;
    const start = visit ?? { origin: props.position.current, active: props.active, stops };
    setVisit({ ...start, index });
    props.focus(next.id);
    stage.current.reveal(next.bounds, "read");
  }
  const action = !next
    ? back
    : visit
      ? "Next change"
      : `Show ${stops.length} changed widget${stops.length === 1 ? "" : "s"}`;
  return createPortal(
    <span className="cv-updates" role="group" aria-label="Canvas changes">
      {visit && next && (
        <button className="cv-icon" aria-label={back} title={back} onClick={goBack}>
          <CornerUpLeft size={16} />
        </button>
      )}
      <button
        key="go"
        className="cv-btn"
        onClick={next ? advance : goBack}
        aria-label={action}
        title={next ? action + " · " + title(next) : back}
      >
        {!visit && <ScanEye size={16} />}
        <span aria-live="polite" aria-atomic="true">
          {progress ?? stops.length}
          {!visit && <span className="cv-updates-word"> changed</span>}
          {visit && (
            <span className="sr-only"> · {current ? title(current) : "Widget removed"}</span>
          )}
        </span>
        {visit && (next ? <ArrowRight size={15} /> : <CornerUpLeft size={15} />)}
      </button>
      {visit && (
        <button
          className="cv-icon"
          aria-label="Stay here"
          title="Stay here"
          onClick={() => setVisit(undefined)}
        >
          <X size={15} />
        </button>
      )}
    </span>,
    props.slot,
  );
}
