import { ChevronLeft, ChevronRight, Columns3, Maximize, Plus, ScanLine, X } from "lucide-react";
import { useMemo, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { Layout, Source } from "../../canvasLayout";
import type { CanvasStageHandle } from "./CanvasStage";
import { gapCount, setCount } from "./FileSetPicker";
import { gapCandidate, lineUp, rowFrame, type LineUp } from "./fileSets";
import { insideFolders } from "./fileScope";
import { viewport } from "./stageGeometry";
import { ordinaryFile, startingFile } from "./StartWithFiles";
import type { CanvasContext } from "./types";

type Desk = {
  stage: RefObject<CanvasStageHandle | null>;
  ctx: CanvasContext;
  deletedFolders: ReadonlySet<string>;
};

export function CanvasFileSets({
  layout,
  sources,
  slot,
  arrange,
  ...desk
}: Desk & {
  layout: Layout;
  sources: ReadonlyMap<string, Source>;
  slot: HTMLSpanElement;
  arrange: (plan: LineUp) => void;
}) {
  const [hidden, setHidden] = useState(false);
  const plan = useMemo(() => {
    if (layout.cards.length < 2) return null;
    const files = [];
    for (const { id, reference, bounds } of layout.cards) {
      const source = sources.get(reference);
      if (source?.kind !== "file" || !ordinaryFile(source.path)) return null;
      files.push({ id, path: source.path, bounds });
    }
    return lineUp(files);
  }, [layout.cards, sources]);
  if (!plan) return null;
  if (hidden)
    return createPortal(
      <button
        type="button"
        className="cv-icon"
        aria-label="Show file sets"
        title="Show file sets"
        onClick={() => setHidden(false)}
      >
        <Columns3 size={17} />
      </button>,
      slot,
    );
  const aligned = layout.cards.every(({ id, bounds }) => {
    const next = plan.places.get(id)!;
    return bounds.x === next.x && bounds.y === next.y;
  });
  function close() {
    setHidden(true);
    desk.stage.current?.focusStage();
  }
  return (
    <div
      className="cv-file-sets cv-glass"
      role="group"
      aria-label="File sets"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          close();
        }
      }}
    >
      {aligned ? (
        <BrowseSets plan={plan} {...desk} />
      ) : (
        <button
          type="button"
          className="cv-btn cv-set-arrange"
          title="Move all widgets into rows. Undo restores the previous layout and view."
          onClick={() => arrange(plan)}
        >
          <Columns3 size={16} />
          {plan.sets ? "Line up " + setCount(plan) : "Line up by file type"}
        </button>
      )}
      <button type="button" className="cv-icon" aria-label="Hide file sets" onClick={close}>
        <X size={15} />
      </button>
    </div>
  );
}

function BrowseSets({ plan, stage, ctx, deletedFolders }: Desk & { plan: LineUp }) {
  const [index, setIndex] = useState(-1);
  const [type, setType] = useState("");
  const { rows, gaps } = plan;
  const row = rows[index];
  const candidate = useMemo(() => {
    if (!plan.holes.has(index) || plan.by !== "name") return;
    const paths = ctx.files
      .filter((file) => startingFile(file) && !insideFolders(deletedFolders, file.path))
      .map((file) => file.path);
    return gapCandidate(plan, index, paths);
  }, [plan, index, ctx.files, deletedFolders]);
  function show(next: number, follow = type) {
    const frame = rowFrame(plan, next, follow);
    const area = viewport({ width: window.innerWidth, height: window.innerHeight });
    // Leave space for these controls below the files, even in a short window.
    const zoom = Math.max(
      0.1,
      Math.min(1, area.width / frame.width, (area.height - 60) / frame.height),
    );
    stage.current?.restore(
      {
        center: { x: frame.x + frame.width / 2, y: frame.y + frame.height / 2 + 30 / zoom },
        zoom,
      },
      "glide",
    );
    setIndex(next);
  }
  function step(direction: number, gap = false) {
    let next = index < 0 && direction < 0 ? 0 : index;
    do {
      next = (next + direction + rows.length) % rows.length;
    } while (gap && !rows[next]!.missing.length);
    show(next);
  }
  return (
    <>
      {candidate && (
        <button
          className="cv-btn cv-set-add cv-glass"
          title={candidate.path + "\nLinks the original. Undo removes the widget."}
          onClick={() => ctx.open({ kind: "file", path: candidate.path }, candidate.at)}
        >
          <Plus size={15} />
          <span>Add {candidate.path}</span>
        </button>
      )}
      {rows.length > 1 && (
        <button className="cv-icon" aria-label="Previous row" onClick={() => step(-1)}>
          <ChevronLeft size={16} />
        </button>
      )}
      <button
        className="cv-btn cv-set-row"
        title={row?.paths.join("\n")}
        onClick={() => show(row ? index : 0)}
      >
        <span aria-live="polite">
          {row ? row.label : plan.sets ? setCount(plan) : "Files by type"}
          <small>
            {row
              ? `${index + 1} / ${rows.length}` +
                (row.missing.length ? " · No " + row.missing.join(", ") + " here" : "")
              : "Show first row"}
          </small>
        </span>
      </button>
      {rows.length > 1 && (
        <button className="cv-icon" aria-label="Next row" onClick={() => step(1)}>
          <ChevronRight size={16} />
        </button>
      )}
      {plan.sets > 0 && (
        <select
          aria-label="Follow file type"
          title="Follow one type from row to row"
          value={type}
          onChange={(event) => {
            setType(event.target.value);
            show(row ? index : 0, event.target.value);
          }}
        >
          <option value="">Whole row</option>
          {plan.columns.map((kind) => (
            <option key={kind}>{kind}</option>
          ))}
        </select>
      )}
      {gaps > 0 && (
        <button
          className="cv-btn cv-set-gap"
          aria-label="Next gap"
          title="Show the next row with a gap"
          onClick={() => step(1, true)}
        >
          <ScanLine size={16} /> {gapCount(gaps)}
        </button>
      )}
      <button
        className="cv-icon"
        aria-label="Show all rows"
        title="Show all rows"
        onClick={() => {
          setIndex(-1);
          stage.current?.fit();
        }}
      >
        <Maximize size={15} />
      </button>
    </>
  );
}
