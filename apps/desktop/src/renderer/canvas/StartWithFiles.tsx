import { isCanvasBackground } from "@dohc/workspace-contracts/canvas";
import { fileDisplayName, fileKindForPath } from "@dohc/workspace-contracts/kinds";
import { isSharedWithMePath } from "@dohc/workspace-contracts/workspace-paths";
import { ArrowRight, Check, Search, X } from "lucide-react";
import { useMemo, useState } from "react";
import { dirnameOf } from "../path";
import { foldCase } from "../workbench/quick-open-rank";
import { CanvasFileIcon } from "./CanvasArtwork";
import type { CanvasContext } from "./types";
import "./startWithFiles.css";

// A shortcut to the work a person can read on a canvas. Browse files still
// covers app sources, settings, received mounts and everything else.
export function startingFile({ path, kind }: CanvasContext["files"][number]) {
  if (kind !== "file" || isSharedWithMePath(path) || isCanvasBackground(path)) return false;
  if (path.startsWith(".") || path.includes("/.")) return false;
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
  start,
}: {
  files: CanvasContext["files"];
  titles: CanvasContext["canvasTitles"];
  start(paths: string[]): void;
}) {
  const [filter, setFilter] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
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
  const chosen = new Set(picked);
  const missing = picked.some((path) => !paths.has(path));
  const toggle = (path: string) =>
    setPicked((before) =>
      before.includes(path) ? before.filter((p) => p !== path) : [...before, path],
    );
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
      <div className="cv-start-list" role="group" aria-label="Files" key={needle}>
        {found.slice(0, shown).map(([path, { parent }]) => (
          <button
            type="button"
            className="cv-btn"
            key={path}
            aria-pressed={chosen.has(path)}
            aria-label={path}
            title={path}
            onClick={() => toggle(path)}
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
      {picked.length > 0 && (
        <div className="cv-picked" role="group" aria-label="Selected files">
          {picked.map((path) => (
            <button
              key={path}
              className="cv-btn"
              aria-label={"Remove " + path}
              title={path}
              onClick={() => toggle(path)}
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
        onClick={() => start(picked)}
      >
        {picked.length
          ? `Start with ${picked.length} ${picked.length === 1 ? "file" : "files"}`
          : "Start canvas"}
        <ArrowRight size={16} />
      </button>
    </section>
  );
}
