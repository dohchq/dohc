import { ChevronLeft, ChevronRight, Columns3, Maximize, Plus, ScanLine, X } from "lucide-react";
import { useLayoutEffect, useMemo, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useExtraTools } from "../extraTools";
import type { Layout, Source } from "../../canvasLayout";
import type { CanvasStageHandle } from "./CanvasStage";
import { gapCount, setCount } from "./FileSetPicker";
import {
  aligned,
  column,
  gapCandidate,
  lineUp,
  rememberLineUp,
  rowFrame,
  rowKey,
  type FileSets,
  type LineUp,
} from "./fileSets";
import { insideFolders } from "./fileScope";
import { viewport } from "./stageGeometry";
import { ordinaryFile, startingFile } from "./StartWithFiles";
import type { CanvasContext } from "./types";

type Desk = {
  root: RefObject<HTMLDivElement | null>;
  stage: RefObject<CanvasStageHandle | null>;
  ctx: CanvasContext;
  deletedFolders: ReadonlySet<string>;
};

type Cursor = { key: string; type: string };

export type FileSetView = {
  picked?: FileSets;
  arranged?: readonly LineUp[];
  hidden?: boolean;
  cursor?: Cursor;
};

export function CanvasFileSets({
  suppressed,
  view = {},
  remember,
  layout,
  sources,
  slot,
  arrange,
  ...desk
}: Desk & {
  suppressed: boolean;
  view?: FileSetView;
  remember: (view: FileSetView) => void;
  layout: Layout;
  sources: ReadonlyMap<string, Source> | undefined;
  slot: HTMLSpanElement;
  arrange: (plan: LineUp) => boolean;
}) {
  const extra = useExtraTools();
  const { hidden, picked, arranged, cursor = { key: "", type: "" } } = view;
  const plan = useMemo(() => {
    if (!extra || !sources || (!picked && !arranged && layout.cards.length < 2)) return null;
    const files = [];
    for (const { id, reference, bounds } of layout.cards) {
      const source = sources.get(reference);
      if (source?.kind !== "file" || !ordinaryFile(source.path)) return null;
      files.push({ id, path: source.path, bounds });
    }
    return lineUp(files, picked, arranged);
  }, [extra, layout.cards, sources, picked, arranged]);
  if (suppressed || !plan) return null;
  if (hidden)
    return createPortal(
      <button
        type="button"
        className="cv-icon"
        aria-label="Show file sets"
        title="Show file sets"
        onClick={() => remember({ ...view, hidden: false })}
      >
        <Columns3 size={17} />
      </button>,
      slot,
    );
  function close() {
    remember({ ...view, hidden: true });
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
      {aligned(layout.cards, plan) ? (
        <BrowseSets
          plan={plan}
          cursor={cursor}
          setCursor={(cursor) => remember({ ...view, cursor, arranged: arranged ?? [plan] })}
          {...desk}
        />
      ) : (
        <button
          type="button"
          className="cv-btn cv-set-arrange"
          title="Move all widgets into rows. Undo restores the previous layout and view."
          onClick={() => {
            if (arrange(plan)) remember({ ...view, arranged: rememberLineUp(plan, arranged) });
          }}
        >
          <Columns3 size={16} />
          Line up {setCount(plan)}
        </button>
      )}
      <button type="button" className="cv-icon" aria-label="Hide file sets" onClick={close}>
        <X size={15} />
      </button>
    </div>
  );
}

function BrowseSets({
  plan,
  root,
  stage,
  ctx,
  deletedFolders,
  cursor,
  setCursor,
}: Desk & { plan: LineUp; cursor: Cursor; setCursor: (cursor: Cursor) => void }) {
  const { rows, gaps } = plan;
  const index = useMemo(
    () => (cursor.key ? rows.findIndex((_, i) => rowKey(plan, i) === cursor.key) : -1),
    [plan, rows, cursor.key],
  );
  const type = plan.columns.includes(cursor.type) ? cursor.type : "";
  const row = rows[index];
  const holes = plan.holes.get(index);
  // Place the selected row's guides on the same moving plane as its widgets.
  // They disappear with the browser and never become cards in the layout.
  const [plane, setPlane] = useState<Element | null>(null);
  useLayoutEffect(() => {
    setPlane(root.current?.querySelector(":scope > .cv-stage > .cv-plane") ?? null);
  }, [root]);
  const candidate = useMemo(() => {
    if (!plan.holes.has(index) || plan.rows[index]!.folder) return;
    const paths = ctx.files
      .filter((file) => startingFile(file) && !insideFolders(deletedFolders, file.path))
      .map((file) => file.path);
    return gapCandidate(plan, index, paths, type);
  }, [plan, index, type, ctx.files, deletedFolders]);
  function add() {
    if (candidate) ctx.open({ kind: "file", path: candidate.path }, candidate.at);
  }
  function show(next: number, follow = type, gap = false) {
    const frame = rowFrame(plan, next, gap ? "" : follow);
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
    setCursor({ key: rowKey(plan, next), type: follow });
  }
  function step(direction: number, gap = false) {
    let next = index < 0 && direction < 0 ? 0 : index;
    do {
      next = (next + direction + rows.length) % rows.length;
    } while (gap && !rows[next]!.missing.length);
    show(next, type, gap);
  }
  return (
    <>
      {plane &&
        holes &&
        createPortal(
          [...holes].map(([kind, { x, y, width, height }]) => (
            <div key={kind} className="cv-set-slot" style={{ left: x, top: y, width, height }}>
              <span>
                {row!.label} · {kind}
              </span>
              {candidate && column(candidate.path) === kind && (
                <button className="cv-btn cv-glass" title={candidate.path} onClick={add}>
                  <Plus size={18} />
                  <span>Place {candidate.path}</span>
                </button>
              )}
            </div>
          )),
          plane,
        )}
      {candidate && (
        <button
          className="cv-btn cv-set-add cv-glass"
          title={candidate.path + "\nLinks the original. Undo removes the widget."}
          onClick={add}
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
          {row ? row.label : setCount(plan)}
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
      <select
        aria-label="Follow file type"
        title="Follow one type from row to row"
        value={type}
        onChange={(event) => show(row ? index : 0, event.target.value)}
      >
        <option value="">Whole row</option>
        {plan.columns.map((kind) => (
          <option key={kind}>{kind}</option>
        ))}
      </select>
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
          setCursor({ key: "", type });
          stage.current?.fit();
        }}
      >
        <Maximize size={15} />
      </button>
    </>
  );
}
