import { Check, ChevronLeft, ChevronRight, Columns3, Undo2 } from "lucide-react";
import { useState, type CSSProperties } from "react";
import { column, type FileSets } from "./fileSets";
import "./fileSets.css";

export function setCount(sets: FileSets) {
  const label = sets.sets + (sets.sets === 1 ? " set" : " sets");
  return label + " by " + sets.by + (sets.gaps ? " · " + gapCount(sets.gaps) : "");
}

export const gapCount = (n: number) => n + (n === 1 ? " gap" : " gaps");

export function FileSetPicker({
  sets,
  chosen,
  toggle,
  undo,
}: {
  sets: FileSets;
  chosen: Set<string>;
  toggle: (paths: string[]) => void;
  undo?: () => void;
}) {
  const [page, setPage] = useState(0);
  const [gapsOnly, setGapsOnly] = useState(false);
  const size = 6;
  const gaps = gapsOnly && sets.gaps > 0;
  const matches = gaps ? sets.rows.filter((row) => row.missing.length) : sets.rows;
  const count = gaps ? matches.length : sets.sets;
  const pages = Math.ceil(count / size);
  const current = Math.min(page, pages - 1);
  const start = current * size;
  const rows = matches.slice(start, Math.min(start + size, count));
  const batch = rows.flatMap((row) => row.paths);
  const all = batch.every((path) => chosen.has(path));
  return (
    <>
      <div className="cv-set-picks">
        <button type="button" className="cv-btn" onClick={() => toggle(batch)}>
          <Columns3 size={15} /> {all ? "Deselect" : "Pick"} {batch.length}{" "}
          {batch.length === 1 ? "file" : "files"}
          {pages > 1 && " on this page"}
        </button>
        {undo && (
          <button type="button" className="cv-btn" onClick={undo}>
            <Undo2 size={15} /> Undo pick
          </button>
        )}
        {sets.gaps > 0 && (
          <button
            type="button"
            className="cv-btn"
            aria-pressed={gaps}
            onClick={() => {
              setGapsOnly(!gaps);
              setPage(0);
            }}
          >
            Gaps only
          </button>
        )}
        {pages > 1 && (
          <>
            <button
              type="button"
              className="cv-icon"
              aria-label="Previous sets"
              disabled={!current}
              onClick={() => setPage(current - 1)}
            >
              <ChevronLeft size={16} />
            </button>
            {current + 1} / {pages}
            <button
              type="button"
              className="cv-icon"
              aria-label="Next sets"
              disabled={current + 1 === pages}
              onClick={() => setPage(current + 1)}
            >
              <ChevronRight size={16} />
            </button>
          </>
        )}
      </div>
      <div
        className="cv-set-rows"
        role="group"
        aria-label="Matching sets"
        key={String(gaps) + current}
        style={{ "--cv-set-columns": sets.columns.length } as CSSProperties}
      >
        {rows.map(({ label, paths, missing }) => {
          const cells = Map.groupBy(paths, column);
          const count = paths.filter((path) => chosen.has(path)).length;
          return (
            <button
              key={paths[0]}
              type="button"
              className="cv-btn"
              aria-pressed={count === paths.length || (count ? "mixed" : false)}
              title={paths.join("\n")}
              onClick={() => toggle(paths)}
            >
              <span>
                {label}
                <small>
                  {paths.length} {paths.length === 1 ? "file" : "files"}
                  {count > 0 && " · " + count + " picked"}
                </small>
              </span>
              {sets.columns.map((type) => {
                const members = cells.get(type);
                return (
                  <em key={type} data-gap={missing.includes(type) || undefined}>
                    {members
                      ? type + (members.length > 1 ? " ×" + members.length : "")
                      : missing.includes(type)
                        ? "No " + type
                        : ""}
                  </em>
                );
              })}
              {count === paths.length && <Check size={15} />}
            </button>
          );
        })}
        <p>
          Matched by {sets.by} in these results. Gaps mark a type most sets have. Switch to Files to
          pick individually.
        </p>
      </div>
    </>
  );
}
