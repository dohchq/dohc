import { ArrowRight, CornerUpLeft, ScanEye, X } from "lucide-react";
import { useCallback, useMemo, useState, useSyncExternalStore, type RefObject } from "react";
import { createPortal } from "react-dom";
import { ACK_MS } from "../reducedMotion";
import type { CanvasPosition, CanvasStageHandle } from "./CanvasStage";
import type { SeenCanvas } from "./seen";
import type { Placement } from "./types";
import "./updates.css";

type Stop = { key: string; reference: Placement["reference"] };
type Visit = {
  origin: CanvasPosition | null;
  active: string | null;
  stops: Stop[];
  index: number;
};

const keyOf = (p: Placement) => p.seenAs ?? p.id;
type ByKey = ReadonlyMap<string, { placement: Placement; order: number }>;

// Give the widget's own light first chance. Work already on screen doesn't
// need a direction, even when reduced motion holds the light still.
function changesFor(seen: SeenCanvas) {
  const pending = new Map<string, number>();
  const ready = new Set<string>();
  let revision = 0;
  function subscribe(byKey: ByKey, notify: () => void) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    function publish() {
      revision++;
      notify();
    }
    // Every first beat waits the same interval on a monotonic clock, so
    // insertion order is deadline order. Repeats never move a deadline.
    function wake() {
      timer = undefined;
      const now = performance.now();
      const before = ready.size;
      for (const [id, at] of pending) {
        if (at > now) {
          timer = setTimeout(wake, Math.ceil(at - now));
          break;
        }
        pending.delete(id);
        ready.add(id);
      }
      if (ready.size !== before) publish();
    }
    function update(id: string) {
      if (!seen.beat(id)) {
        if (pending.delete(id) && !pending.size) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (ready.delete(id)) publish();
      } else if (!pending.has(id) && !ready.has(id)) {
        pending.set(id, performance.now() + ACK_MS + 100);
        if (timer === undefined) wake();
      }
    }
    for (const id of pending.keys()) if (!byKey.has(id)) pending.delete(id);
    const before = ready.size;
    for (const id of ready) if (!byKey.has(id)) ready.delete(id);
    if (ready.size !== before) publish();
    const stops: (() => void)[] = [];
    for (const id of byKey.keys()) {
      update(id);
      stops.push(seen.subscribe(id, () => update(id)));
    }
    if (timer === undefined) wake();
    return () => {
      clearTimeout(timer);
      for (const stop of stops) stop();
    };
  }
  return { ready, subscribe, revision: () => revision };
}

function useWaiting(seen: SeenCanvas, byKey: ByKey) {
  const changes = useMemo(() => changesFor(seen), [seen]);
  // Track membership changes without copying the whole set on each acknowledgement.
  useSyncExternalStore(
    useCallback((notify: () => void) => changes.subscribe(byKey, notify), [changes, byKey]),
    changes.revision,
  );
  return changes.ready;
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
  const byKey = useMemo(
    () => new Map(placements.map((placement, order) => [keyOf(placement), { placement, order }])),
    [placements],
  );
  const waiting = useWaiting(seen, byKey);
  const [visit, setVisit] = useState<Visit>();
  if (props.hidden || (!visit && !waiting.size)) return null;

  // Freeze the route when the person sets off. Other marks may clear on
  // the way. Follow moved widgets, skipping removed or repointed ones.
  const stops =
    visit?.stops ??
    [...waiting]
      .filter((key) => byKey.has(key) && seen.beat(key))
      .map((key) => byKey.get(key)!)
      .sort((a, b) => {
        const left = a.placement.bounds;
        const right = b.placement.bounds;
        return left.y - right.y || left.x - right.x || a.order - b.order;
      })
      .map(({ placement }) => ({ key: keyOf(placement), reference: placement.reference }));
  if (!visit && !stops.length) return null;
  const at = (stop: Stop) => {
    const p = byKey.get(stop.key)?.placement;
    if (p && p.reference === stop.reference) return p;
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
    finish();
  }
  function finish() {
    stage.current?.focusStage();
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
        <button type="button" className="cv-icon" aria-label={back} title={back} onClick={goBack}>
          <CornerUpLeft size={16} />
        </button>
      )}
      <button
        type="button"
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
            <span className="cv-update-title">
              {" "}
              · {current ? title(current) : "Widget removed"}
            </span>
          )}
        </span>
        {visit && (next ? <ArrowRight size={15} /> : <CornerUpLeft size={15} />)}
      </button>
      {visit && (
        <button
          type="button"
          className="cv-icon"
          aria-label="Stay here"
          title="Stay here"
          onClick={finish}
        >
          <X size={15} />
        </button>
      )}
    </span>,
    props.slot,
  );
}
