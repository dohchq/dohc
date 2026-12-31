import { isCanvasBackground } from "@dohc/workspace-contracts/canvas";
import { fileDisplayName, fileKindForPath } from "@dohc/workspace-contracts/kinds";
import { isSharedWithMePath } from "@dohc/workspace-contracts/workspace-paths";
import { ArrowRight, Check, Search, X } from "lucide-react";
import { useMemo, useState } from "react";
import { dirnameOf } from "../path";
import { foldCase } from "../workbench/quick-open-rank";
import { CanvasFileIcon } from "./CanvasArtwork";
import { FileSetPicker, setCount } from "./FileSetPicker";
import { fileSets, gapSelection, toggleFiles, type FileSets, type PickEvidence } from "./fileSets";
import type { CanvasContext } from "./types";
import "./startWithFiles.css";

type FilePick = { paths: string[]; evidence?: PickEvidence };

// A shortcut to the work a person can read on a canvas. Browse files still
// covers app sources, settings, received mounts and everything else.
export function ordinaryFile(path: string) {
  return (
    !isSharedWithMePath(path) &&
    !isCanvasBackground(path) &&
    !path.startsWith(".") &&
    !path.includes("/.")
  );
}

export function startingFile({ path, kind }: CanvasContext["files"][number]) {
  if (kind !== "file" || !ordinaryFile(path)) return false;
  switch (fileKindForPath(path).displayKind) {
    case "markdown":
    case "pdf":
    case "image":
    case "text":
    case "audio":
    case "drawing":
    case "csv":
      return true;
    default:
      return false;
  }
}

export function StartWithFiles({
  files,
  titles,
  offerSets,
  start,
}: {
  files: CanvasContext["files"];
  titles: CanvasContext["canvasTitles"];
  offerSets: boolean;
  start(paths: string[], sets?: FileSets): void;
}) {
  const [filter, setFilter] = useState("");
  const [pick, setPick] = useState<FilePick>({ paths: [] });
  const [before, setBefore] = useState<FilePick>();
  const picked = pick.paths;
  const [grouped, setGrouped] = useState(false);
  const [shown, setShown] = useState(50);
  const paths = useMemo(
    () =>
      new Map(
        files.map(({ path }) => {
          const folder = dirnameOf(path);
          const parent = titles?.get(folder) ?? folder;
          return [path, { parent, search: foldCase(path + " " + parent) }] as const;
        }),
      ),
    [files, titles],
  );
  const needle = foldCase(filter.trim());
  const found = useMemo(
    () => [...paths].filter(([, file]) => !needle || file.search.includes(needle)),
    [paths, needle],
  );
  const sets = useMemo(
    () => (offerSets ? fileSets(found.map(([path]) => path)) : null),
    [offerSets, found],
  );
  const chosen = new Set(picked);
  const missing = picked.some((path) => !paths.has(path));
  const toggle = (group: string[], offered?: FileSets) => {
    setBefore(offered ? pick : undefined);
    const paths = toggleFiles(picked, group);
    // A manual pick in Files can finish a row chosen in the grouped view.
    const { evidence } = gapSelection(paths, pick.evidence, offered ?? (pick.evidence && sets));
    setPick({ paths, evidence });
  };
  return (
    <section className="cv-start-files">
      <p>Pick notes, pictures and other files to see together. Edits here change the originals.</p>
      <label className="cv-form">
        <Search size={17} />
        <input
          type="search"
          autoFocus
          aria-label="Find files"
          placeholder="Find a file or folder"
          value={filter}
          onChange={(event) => {
            setFilter(event.target.value);
            setShown(50);
          }}
        />
      </label>
      {sets && (
        <div className="cv-set-modes">
          <button className="cv-btn" aria-pressed={!grouped} onClick={() => setGrouped(false)}>
            Files
          </button>
          <button
            className="cv-btn"
            aria-pressed={grouped}
            onClick={() => {
              // Files picked individually can already cover a whole row here.
              const { evidence } = gapSelection(picked, pick.evidence, sets);
              setPick({ paths: picked, evidence });
              setGrouped(true);
            }}
          >
            {setCount(sets)}
          </button>
        </div>
      )}
      {grouped && sets ? (
        <FileSetPicker
          key={needle}
          sets={sets}
          chosen={chosen}
          toggle={(paths) => toggle(paths, sets)}
          undo={
            before
              ? () => {
                  setPick(before);
                  setBefore(undefined);
                }
              : undefined
          }
        />
      ) : (
        <div className="cv-start-list" role="group" aria-label="Files" key={needle}>
          {found.slice(0, shown).map(([path, { parent }]) => (
            <button
              type="button"
              className="cv-btn"
              key={path}
              aria-pressed={chosen.has(path)}
              aria-label={path}
              title={path}
              onClick={() => toggle([path])}
            >
              <CanvasFileIcon path={path} />
              <span>
                {fileDisplayName(path)}
                <small>{parent}</small>
              </span>
              {chosen.has(path) && <Check size={16} />}
            </button>
          ))}
          {!found.length && <p role="status">No matching files</p>}
          {found.length > shown && (
            <button className="cv-btn" onClick={() => setShown(shown + 50)}>
              Show more
            </button>
          )}
        </div>
      )}
      {picked.length > 0 && (
        <div className="cv-picked" role="group" aria-label="Selected files">
          {picked.map((path) => (
            <button
              key={path}
              className="cv-btn"
              aria-label={"Remove " + path}
              title={path}
              onClick={() => toggle([path])}
            >
              <span>
                {paths.get(path)?.parent && paths.get(path)?.parent + " / "}
                {fileDisplayName(path)}
              </span>
              {!paths.has(path) && " · Missing"} <X size={13} />
            </button>
          ))}
        </div>
      )}
      {missing && (
        <p role="alert">A file moved or is no longer available. Remove it to continue.</p>
      )}
      <button
        className="cv-primary"
        disabled={!picked.length || missing}
        onClick={() => {
          const selection = offerSets
            ? gapSelection(picked, pick.evidence, grouped ? sets : null).selection
            : undefined;
          // A lone folder can't be inferred again once its siblings stay behind.
          // For a partial series of named pairs, let removing one file reveal a new gap.
          const partial =
            selection?.by === "name" && !selection.gaps && selection.rows.length > selection.sets;
          start(picked, partial ? undefined : selection);
        }}
      >
        {picked.length
          ? `Start with ${picked.length} ${picked.length === 1 ? "file" : "files"}`
          : "Start canvas"}
        <ArrowRight size={16} />
      </button>
    </section>
  );
}
