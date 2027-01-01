import { useLayoutEffect, useMemo, useState } from "react";
import { fileDisplayName, fileKindForPath } from "@dohc/workspace-contracts/kinds";
import { truncateName } from "@dohc/workspace-contracts/names";
import { AccountGate } from "../AccountGate";
import { bridge } from "../bridge";
import { pageFileStem } from "../workbench/new-file-name";
import { ipcErrorMessage } from "../ipcError";
import { useListAccount } from "../listAccount";
import { KindGlyph } from "../ui/KindGlyph";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { BoardPicture } from "./BoardPicture";
import { isImage } from "./canvasImageCompareModel";
import { fileDetails } from "./fileScope";
import { ImportList, MakingBoard } from "./ImportList";
import {
  boardProblem,
  boardRows,
  checklistCards,
  fileColumns,
  fileItems,
  isNote,
  statuses,
  type BoardItem,
} from "./fileBoard";
import type { PlacedFile } from "./storyFiles";
import type { CanvasContext } from "./types";
import { verifyCanvasFiles } from "./verifyCanvasFiles";
import "./makeBoard.css";

type Props = {
  ctx: CanvasContext;
  files: readonly PlacedFile[];
  // Opens the choices instead of making the board at once.
  choose?: boolean;
  change(): void;
  close(): void;
};

export function CanvasMakeBoard(props: Props) {
  const { phase } = useListAccount();
  useLayoutEffect(() => {
    if (phase === "closing") props.close();
  }, [phase, props.close]);
  return (
    <AccountGate pending={<MakingBoard stop={props.close} />}>
      <BoardPreview {...props} />
    </AccountGate>
  );
}

type Mode = { kind: "files" | "columns" } | { kind: "checklists"; sources: readonly PlacedFile[] };

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

function BoardPreview({ ctx, files, choose, change, close }: Props) {
  // The best first guess: each note's tasks, and one card for a file without any.
  const [mode, setMode] = useState<Mode>({ kind: "checklists", sources: files });
  const piles = useMemo(() => fileColumns(files), [files]);
  const [labels, setLabels] = useState(() => piles.map((_, i) => "Column " + (i + 1)));
  const [stages, setStages] = useState(statuses);
  const [excluded, setExcluded] = useState(new Set<string>());
  const [limit, setLimit] = useState(50);
  const checklists = mode.kind === "checklists";
  const spatial = mode.kind === "columns";
  const details = useMemo(
    () =>
      fileDetails(
        files.map((f) => f.source.path),
        ctx.canvasTitles,
      ),
    [files, ctx.canvasTitles],
  );
  const sources = checklists ? mode.sources : [];
  const read = useWorkspaceQuery(useWorkspaceSession(), {
    key: JSON.stringify([ctx.folder, mode.kind, sources.map((f) => [f.id, f.reference])]),
    manual: !checklists || !sources.length,
    load: (signal) => checklistCards(ctx, sources, signal),
  });
  const items = useMemo(
    () => (checklists ? (read.value ?? []) : fileItems(spatial ? piles : [files])),
    [read.value, checklists, spatial, piles, files],
  );
  const chosen = items.filter((item) => !excluded.has(item.key));
  const headings = spatial ? labels : stages;
  const names = headings.map((name) => name.trim());
  const rows = boardRows(chosen, names);
  const problem = boardProblem(rows.length, names);
  const groups = headings.map((): BoardItem[] => []);
  for (const item of items) groups[item.column]!.push(item);
  const pending = checklists && sources.length > 0 && !read.value;
  const tasks = chosen.filter((item) => item.key !== item.file.id).length;
  const whole = chosen.length - tasks;
  const message =
    "Board added with " +
    [tasks && count(tasks, "copied task"), whole && count(whole, "file")]
      .filter(Boolean)
      .join(" and ") +
    ".";
  const initialName =
    ctx.title === "Canvas"
      ? "File board"
      : pageFileStem(truncateName(ctx.title, 110), bridge().platform, "File") + " board";

  return (
    <ImportList
      ctx={ctx}
      close={close}
      board
      synced={false}
      initialName={initialName}
      rows={rows}
      columns={[
        { name: "Name", type: "text" },
        { name: "Status", type: "select", options: names },
        { name: "Source", type: "text" },
      ]}
      problem={problem}
      pending={pending}
      quick={!choose}
      stuck={read.error !== null}
      message={message}
      change={change}
      validate={async (signal) => {
        const sources = [...new Set(chosen.map((item) => item.file))];
        await verifyCanvasFiles(ctx, sources, signal, "board");
      }}
    >
      {(nameInput, reset) => (
        <>
          <div className="cv-table-options">
            {nameInput}
            <div className="cv-board-mode" role="group" aria-label="Make cards from">
              {(["files", "checklists", "columns"] as const).map((choice) => {
                if (choice === "checklists" && !files.some(isNote)) return null;
                if (choice === "columns" && piles.length < 2) return null;
                return (
                  <button
                    key={choice}
                    type="button"
                    aria-pressed={mode.kind === choice}
                    onClick={() => {
                      if (mode.kind === choice) return;
                      // Read only the chosen files. Changing an individual task must
                      // neither reread a note nor reset its other checkboxes.
                      setMode(
                        choice === "checklists"
                          ? {
                              kind: choice,
                              sources: files.filter((file) => !excluded.has(file.id)),
                            }
                          : { kind: choice },
                      );
                      setLimit(50);
                      reset();
                    }}
                  >
                    {
                      { files: "Files", checklists: "Checklist items", columns: "Canvas columns" }[
                        choice
                      ]
                    }
                  </button>
                );
              })}
            </div>
          </div>
          <div className="cv-board-hint">
            {checklists
              ? "Copy tasks once from the selected files. Files without tasks get one card."
              : spatial
                ? "Use the gaps between groups of files. Name each column below."
                : "Start with one card per file. You can rename the columns."}{" "}
            Cards link to the original files. Editing the board leaves the files unchanged.
          </div>
          {read.error !== null ? (
            <div role="alert">
              {ipcErrorMessage(read.error, "Couldn’t read these checklists.")}
              <button className="cv-btn" type="button" onClick={() => void read.retry()}>
                Try again
              </button>
            </div>
          ) : checklists && !sources.length ? (
            <div role="status">Choose at least one file under Files first.</div>
          ) : pending ? (
            <div role="status">Reading checklists…</div>
          ) : (
            <>
              <div className="cv-board-columns" role="group" aria-label="Board preview">
                {groups.map((cards, i) => (
                  <section key={i}>
                    <header>
                      <input
                        aria-label={"Column " + (i + 1) + " name"}
                        value={headings[i]}
                        onChange={(event) => {
                          const next = [...headings];
                          next[i] = event.target.value;
                          (spatial ? setLabels : setStages)(next);
                          reset();
                        }}
                      />
                      <span>{cards.filter((item) => !excluded.has(item.key)).length}</span>
                    </header>
                    {!cards.length && <small>Move cards here on the board</small>}
                    {cards.slice(0, limit).map((item) => {
                      const { path, expectedObjectId } = item.file.source;
                      const detail = details.get(path);
                      const task = item.key !== item.file.id;
                      return (
                        <label key={item.key} title={path}>
                          <input
                            type="checkbox"
                            aria-label={"Include " + item.title + (detail ? " · " + detail : "")}
                            checked={!excluded.has(item.key)}
                            onChange={() => {
                              const next = new Set(excluded);
                              if (!next.delete(item.key)) next.add(item.key);
                              setExcluded(next);
                              reset();
                            }}
                          />
                          <span>
                            {isImage(item.file.source) && (
                              <BoardPicture
                                workspaceId={ctx.workspaceId}
                                path={path}
                                expectedObjectId={expectedObjectId}
                              />
                            )}
                            {item.title}
                            {(task || detail) && (
                              <small>
                                <KindGlyph kind={fileKindForPath(path)} size={13} />
                                {[task && fileDisplayName(path), detail]
                                  .filter(Boolean)
                                  .join(" · ")}
                              </small>
                            )}
                          </span>
                        </label>
                      );
                    })}
                    {cards.length > limit && (
                      <button type="button" className="cv-btn" onClick={() => setLimit(limit + 50)}>
                        Show more
                      </button>
                    )}
                  </section>
                ))}
              </div>
              <div className="cv-table-count">
                <strong>
                  {rows.length} {rows.length === 1 ? "card" : "cards"} selected
                </strong>
                <button
                  type="button"
                  className="cv-btn"
                  onClick={() => {
                    const next = new Set(excluded);
                    for (const item of items) {
                      if (rows.length === items.length) next.add(item.key);
                      else next.delete(item.key);
                    }
                    setExcluded(next);
                    reset();
                  }}
                >
                  {rows.length < items.length ? "Select all" : "Clear selection"}
                </button>
              </div>
            </>
          )}
        </>
      )}
    </ImportList>
  );
}
