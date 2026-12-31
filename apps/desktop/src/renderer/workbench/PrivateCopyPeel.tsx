import { buildUnifiedDiffLines, computeTextDiff } from "@dohc/workspace-contracts/text-diff";
import { Check, ChevronLeft, ChevronRight, ChevronsLeftRight } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { IconButton, SecondaryButton } from "../ui/controls";
import { isComposingKey } from "../ui/keys";
import { CONFLICT_PREVIEW_MAX_CHARS, CONFLICT_PREVIEW_MAX_LINES } from "./conflictPane";
import { alignPeel, type PeelRow } from "./privateCopyPeelRows";
import "./privateCopyPeel.css";

type Props = {
  name: string;
  move?: { from: string; to: string };
  before: string | null;
  after: string | null;
  others: number;
  linked: string[];
  chosen: boolean;
  disabled: boolean;
  onChoose: (merge: boolean) => void;
};

function page(before: string | null, after: string | null) {
  // Never pair two independently truncated pages. A missing tail could look
  // like a real deletion. Current and Proposed can still show them in windows.
  for (const [side, text] of [
    ["Current", before],
    ["Proposed", after],
  ] as const) {
    if (!text) continue;
    if (text.length > CONFLICT_PREVIEW_MAX_CHARS)
      return `Peel fits ${CONFLICT_PREVIEW_MAX_CHARS.toLocaleString("en-US")} characters per side. ${side} has ${text.length.toLocaleString("en-US")}.`;
    const lines = (text.match(/\r\n?|\n/gu)?.length ?? 0) + Number(!/[\r\n]$/u.test(text));
    if (lines > CONFLICT_PREVIEW_MAX_LINES)
      return `Peel fits ${CONFLICT_PREVIEW_MAX_LINES.toLocaleString("en-US")} lines per side. ${side} has ${lines.toLocaleString("en-US")}.`;
  }
  const diff = computeTextDiff(
    before ?? undefined,
    after ?? undefined,
    CONFLICT_PREVIEW_MAX_LINES * 2,
  );
  return { ...alignPeel(before, after, buildUnifiedDiffLines(diff)), degraded: diff.degraded };
}

function Line({ row, side }: { row: PeelRow; side: "current" | "proposed" }) {
  const line = row[side];
  if (!line)
    return (
      <span className="pc-peel-gap">
        <span className="sr-only">
          {side === "current" ? "New line in proposal" : "Line removed"}
        </span>
      </span>
    );
  const { text, ending, change } = line;
  const parts = [];
  let start = 0;
  for (const [from, to] of change?.words ?? []) {
    parts.push(text.slice(start, from), <mark key={from}>{text.slice(from, to)}</mark>);
    start = to;
  }
  return (
    <span className="pc-peel-line" data-changed={row.changed || undefined}>
      {parts}
      {text.slice(start)}
      {row.showEnding && (
        <small>
          {ending === "\r\n"
            ? "CRLF"
            : ending === "\r"
              ? "CR"
              : ending === "\n"
                ? "LF"
                : "No newline"}
        </small>
      )}
    </span>
  );
}

function Paper(props: {
  side: "current" | "proposed";
  shown: boolean;
  text: string | null;
  rows: PeelRow[];
}) {
  const { side, rows, text } = props;
  const lines = useMemo(
    () => (text ? rows.map((row, index) => <Line key={index} row={row} side={side} />) : null),
    [rows, side, text],
  );
  return (
    <span className="pc-peel-paper" data-side={side} aria-hidden={!props.shown}>
      {lines ?? (
        <span className="pc-peel-empty">
          {text === ""
            ? "Empty file"
            : side === "current"
              ? "This file isn’t in the workspace."
              : "This file would be deleted."}
        </span>
      )}
    </span>
  );
}

export function PrivateCopyPeel(props: Props) {
  const { name, before, after, chosen } = props;
  const comparison = useMemo(() => page(before, after), [before, after]);
  const [peek, setPeek] = useState(false);
  const [holding, setHolding] = useState(false);
  const [stop, setStop] = useState(0);
  const scroller = useRef<HTMLDivElement>(null);
  const handle = useRef<HTMLButtonElement>(null);
  const drag = useRef<{ id: number; start: number; left: number; width: number } | null>(null);
  const moved = useRef(false);
  const proposed = peek !== holding ? !chosen : chosen;
  const showing = proposed ? "Proposed" : "Current";
  const unlisted = props.others + 1 - props.linked.length;

  // A checkbox elsewhere can also change this whole group.
  useLayoutEffect(() => {
    setPeek(false);
    setHolding(false);
  }, [chosen]);
  useEffect(() => {
    if (!holding) return;
    const release = () => setHolding(false);
    window.addEventListener("blur", release);
    return () => window.removeEventListener("blur", release);
  }, [holding]);

  useLayoutEffect(() => {
    const box = scroller.current;
    if (!box || typeof comparison === "string") return;
    const index = comparison.stops[stop];
    if (index === undefined) return;
    const line = box.querySelector(".pc-peel-paper")?.children[index];
    if (!line) return;
    // Move only the paper, never the review or the window behind it.
    box.scrollTop += line.getBoundingClientRect().top - box.getBoundingClientRect().top - 66;
  }, [stop, comparison]);

  if (typeof comparison === "string")
    return (
      <p className="m-0 px-3 py-2 text-xs leading-5 text-muted">
        {comparison} Open Current or Proposed to read the full text.
      </p>
    );
  const { rows, stops } = comparison;

  function begin(event: PointerEvent<HTMLDivElement>) {
    if (!event.isPrimary || event.button !== 0 || drag.current) return;
    // Keep Space on the handle after a press on any line.
    if (event.pointerType === "mouse") event.preventDefault();
    handle.current?.focus({ preventScroll: true });
    setHolding(false);
    const { left, width } = event.currentTarget.getBoundingClientRect();
    if (width === 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { id: event.pointerId, start: event.clientX, left, width };
    moved.current = false;
  }

  // Move only the fold under the pointer. A release restores a whole page.
  function move(event: PointerEvent<HTMLDivElement>) {
    const active = drag.current;
    if (!active || active.id !== event.pointerId) return;
    if (!moved.current && Math.abs(active.start - event.clientX) < 4) return;
    moved.current = true;
    const position = Math.max(0, Math.min(1, (event.clientX - active.left) / active.width));
    event.currentTarget.style.setProperty("--peel-cut", position * 100 + "%");
    event.currentTarget.dataset.dragging = "";
  }

  function end(event: PointerEvent<HTMLDivElement>) {
    const active = drag.current;
    if (!active || active.id !== event.pointerId) return;
    drag.current = null;
    event.currentTarget.style.removeProperty("--peel-cut");
    delete event.currentTarget.dataset.dragging;
    if (moved.current && event.type === "pointerup") {
      const showProposal = event.clientX < active.left + active.width / 2;
      setPeek(showProposal !== chosen);
    }
  }

  return (
    <div className="pc-peel" role="group" aria-label={`Peel ${name}`}>
      <div className="pc-peel-scroll" ref={scroller}>
        <div
          className="pc-peel-page"
          data-showing={showing}
          onPointerDown={begin}
          onPointerMove={move}
          onPointerUp={end}
          onPointerCancel={end}
          onLostPointerCapture={end}
          onClick={(event) => {
            if (event.detail === 0 || !moved.current) setPeek(!peek);
          }}
        >
          <button
            type="button"
            ref={handle}
            className="pc-peel-tab focus-visible:-outline-offset-2"
            aria-label={`Show ${proposed ? "current" : "proposed"} version of ${name}`}
            title="Tap to flip, hold Space to peek, or use ← for current and → for proposed"
            onBlur={() => setHolding(false)}
            onKeyDown={(event) => {
              if (isComposingKey(event) || event.altKey || event.ctrlKey || event.metaKey) return;
              if (event.key === " ") {
                event.preventDefault();
                if (!event.repeat) setHolding(true);
              } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                event.preventDefault();
                setHolding(false);
                setPeek((event.key === "ArrowRight") !== chosen);
              }
            }}
            onKeyUp={(event) => {
              if (event.key === " ") {
                event.preventDefault();
                setHolding(false);
              }
            }}
          >
            <span>{showing}</span>
            <span>{proposed === chosen ? "Selected" : "Preview"}</span>
            <ChevronsLeftRight size={16} />
          </button>
          {props.move && (
            <div className="pc-peel-path">
              <span data-side="current" aria-hidden={proposed}>
                {props.move.from}
              </span>
              <span data-side="proposed" aria-hidden={!proposed}>
                {props.move.to}
              </span>
            </div>
          )}
          <span
            role="region"
            aria-label={`${showing} ${name}`}
            className="pc-peel-stack"
            style={{ gridTemplateRows: `repeat(${Math.max(1, rows.length)}, auto)` }}
          >
            <Paper side="current" shown={!proposed} rows={rows} text={before} />
            <Paper side="proposed" shown={proposed} rows={rows} text={after} />
          </span>
        </div>
      </div>
      {props.others > 0 && (
        <details className="px-3 pb-2 text-xs leading-5 text-muted [overflow-wrap:anywhere]">
          <summary className="cursor-pointer">
            Keep applies to {props.others + 1} files together
            {unlisted > 0 && ` · ${unlisted} unlisted`}
          </summary>
          <div className="max-h-28 overflow-auto pl-3 whitespace-pre-wrap">
            {props.linked.join("\n")}
          </div>
        </details>
      )}
      <div className="pc-peel-choices">
        <span className="flex items-center gap-1 tabular-nums" aria-live="polite">
          {stops.length > 1 && (
            <IconButton
              aria-label="Previous change"
              onClick={() => setStop((stop + stops.length - 1) % stops.length)}
            >
              <ChevronLeft size={14} />
            </IconButton>
          )}
          {stops.length > 0
            ? `Change ${stop + 1} of ${stops.length}`
            : before === after
              ? "Same text"
              : "Empty file"}
          {stops.length > 1 && (
            <IconButton aria-label="Next change" onClick={() => setStop((stop + 1) % stops.length)}>
              <ChevronRight size={14} />
            </IconButton>
          )}
        </span>
        <div className="ml-auto flex flex-wrap items-center gap-1">
          {[false, true].map((merge) => (
            <SecondaryButton
              key={String(merge)}
              size="row"
              aria-pressed={chosen === merge}
              disabled={props.disabled}
              onClick={() => {
                setPeek(false);
                props.onChoose(merge);
              }}
            >
              <Check size={13} aria-hidden className={chosen === merge ? "" : "invisible"} />
              {merge ? "Keep proposed" : "Keep current"}
            </SecondaryButton>
          ))}
        </div>
      </div>
      {comparison.degraded && (
        <p className="m-0 px-3 pb-2 text-xs text-muted">
          This page is long. The highlight spans the first change through the last.
        </p>
      )}
    </div>
  );
}
