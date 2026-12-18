import { FileText, Plus, Search, X } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { WorkspaceFileEntry } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { ipcErrorMessage } from "../ipcError";
import { dialogPanel, Overlay } from "../Overlay";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { foldCase } from "../workbench/quick-open-rank";
import { CanvasFileIcon } from "./CanvasArtwork";

// One collator for every comparison; same order as default localeCompare.
const pathCollator = new Intl.Collator();
// Rows rendered at first and added per step, so a large home opens quickly
// while every file stays reachable by scrolling or Show more.
const INITIAL_VISIBLE_FILES = 200;
const VISIBLE_FILES_STEP = 200;
const LOAD_MORE_THRESHOLD_PX = 240;

export function CanvasHomeFilesModal(props: {
  workspaceId: string;
  files: readonly WorkspaceFileEntry[];
  revision: number;
  initialQuery?: string;
  onOpenFile: (path: string) => void;
  onRefreshFiles: () => void;
  onClose: () => void;
}) {
  const session = useWorkspaceSession();
  const [errorEpoch, setErrorEpoch] = useState(0);
  const listed = useWorkspaceQuery(session, {
    key: `home-files:${props.workspaceId}:${errorEpoch}`,
    load: () => bridge().listWorkspaceFiles({ workspaceId: props.workspaceId, allowCached: true }),
  });
  // A file change reads again but keeps the shown list, so the open list does
  // not flash back to the desk's files and rebuild every row. If the previous
  // read failed, bump the key epoch instead so a pending retry stays on the
  // desk's files rather than flashing the stale pre-error result.
  const readRevision = useRef(props.revision);
  const listedFailed = useRef(false);
  listedFailed.current = Boolean(listed.error);
  const { retry: retryListed } = listed;
  useEffect(() => {
    if (readRevision.current === props.revision) return;
    readRevision.current = props.revision;
    if (listedFailed.current) setErrorEpoch((epoch) => epoch + 1);
    else void retryListed();
  }, [props.revision, retryListed]);
  // A failed read falls back to the desk's files, which keep up with changes,
  // rather than holding the last good list.
  const liveFiles = listed.error ? props.files : (listed.value?.files ?? props.files);
  const [query, setQuery] = useState(props.initialQuery ?? "");
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const indexedFiles = useMemo(
    () =>
      liveFiles
        .filter((entry) => entry.kind === "file" && !entry.path.endsWith("/canvas.dohc.json"))
        .sort((a, b) => pathCollator.compare(a.path, b.path))
        .map((entry) => ({ entry, folded: foldCase(entry.path) })),
    [liveFiles],
  );
  const visibleFiles = useMemo(() => {
    const needle = foldCase(query.trim());
    return !needle ? indexedFiles : indexedFiles.filter((item) => item.folded.includes(needle));
  }, [indexedFiles, query]);

  // Rows shown belong to one home and filter, so a new filter paints from the
  // first rows on its first frame instead of an earlier filter's expanded list.
  const scope = `${props.workspaceId}\0${query}`;
  const [limitState, setLimitState] = useState({ scope, limit: INITIAL_VISIBLE_FILES });
  const visibleLimit = limitState.scope === scope ? limitState.limit : INITIAL_VISIBLE_FILES;
  const hiddenCount = Math.max(0, visibleFiles.length - visibleLimit);
  const showMore = () =>
    setLimitState((current) => ({
      scope,
      limit: (current.scope === scope ? current.limit : INITIAL_VISIBLE_FILES) + VISIBLE_FILES_STEP,
    }));
  const listRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [scope]);

  async function createNote() {
    const trimmed = newName.trim();
    if (!trimmed || busy) return;
    const relativePath = trimmed.endsWith(".md") ? trimmed : `${trimmed}.md`;
    setBusy(true);
    setError(null);
    const createdFor = props.workspaceId;
    try {
      const created = await bridge().createWorkspaceFile({
        workspaceId: createdFor,
        relativePath,
        initialText: "",
        exclusive: true,
      });
      if (!mountedRef.current) return;
      props.onRefreshFiles();
      props.onOpenFile(created.path);
    } catch (cause) {
      if (!mountedRef.current) return;
      setError(ipcErrorMessage(cause, "Could not create that note."));
      setBusy(false);
    }
  }

  return (
    <Overlay
      onClose={props.onClose}
      panelProps={{
        ...dialogPanel("Files"),
        "data-testid": "canvas-home-files-modal",
        className:
          "dohc-elevated flex max-h-[min(80vh,680px)] w-[min(560px,calc(100vw-32px))] flex-col overflow-hidden rounded-xl border border-line bg-bg text-ink",
      }}
    >
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-line px-4 py-3">
        <h2 className="m-0 text-base font-semibold text-ink">Files</h2>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            data-testid="home-new-note"
            onClick={() => {
              setCreating((open) => !open);
              setError(null);
            }}
            className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border border-line px-2 text-[12px] text-ink transition-colors hover:bg-hover"
          >
            <Plus size={13} aria-hidden />
            New note
          </button>
          <button
            type="button"
            aria-label="Close"
            onClick={props.onClose}
            className="grid size-7 place-items-center rounded-md text-subtle transition-colors hover:bg-hover hover:text-ink"
          >
            <X size={16} aria-hidden />
          </button>
        </div>
      </header>

      {creating ? (
        <form
          className="flex shrink-0 flex-col gap-2 border-b border-line bg-panel-2 px-4 py-3"
          onSubmit={(event) => {
            event.preventDefault();
            void createNote();
          }}
        >
          <div className="flex items-center gap-2">
            <FileText size={14} aria-hidden className="shrink-0 text-subtle" />
            <input
              type="text"
              autoFocus
              aria-label="New note name"
              placeholder="Note name (for example Trip or notes/plan)"
              value={newName}
              disabled={busy}
              onChange={(event) => {
                setNewName(event.target.value);
                setError(null);
              }}
              className="h-8 min-w-0 flex-1 rounded-md border border-line bg-bg px-2.5 text-[13px] text-ink dohc-focus-input"
            />
            <button
              type="submit"
              disabled={busy || !newName.trim()}
              className="h-8 cursor-pointer rounded-md bg-ink px-3 text-[12px] font-medium text-bg disabled:opacity-50"
            >
              {busy ? "Creating…" : "Create"}
            </button>
          </div>
          {error ? (
            <p role="alert" className="m-0 text-[12px] text-danger">
              {error}
            </p>
          ) : null}
        </form>
      ) : null}

      <div className="flex shrink-0 items-center gap-2 border-b border-line px-4 py-2">
        <Search size={14} aria-hidden className="shrink-0 text-subtle" />
        <input
          type="search"
          autoFocus={!creating}
          aria-label="Filter files"
          placeholder="Find a file…"
          value={query}
          onChange={(event) => {
            const next = event.target.value;
            setQuery(next);
            setLimitState({ scope: `${props.workspaceId}\0${next}`, limit: INITIAL_VISIBLE_FILES });
          }}
          className="h-7 min-w-0 flex-1 border-0 bg-transparent text-[13px] text-ink outline-none placeholder:text-subtle"
        />
      </div>

      <div
        ref={listRef}
        className="min-h-0 flex-1 overflow-y-auto p-2"
        onScroll={(event) => {
          if (hiddenCount === 0) return;
          const list = event.currentTarget;
          if (list.scrollTop + list.clientHeight >= list.scrollHeight - LOAD_MORE_THRESHOLD_PX) {
            showMore();
          }
        }}
      >
        {visibleFiles.length === 0 ? (
          <p className="m-0 px-3 py-8 text-center text-[13px] text-muted">
            {query.trim() ? "No files match that search." : "No files yet."}
          </p>
        ) : (
          <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
            {visibleFiles.slice(0, visibleLimit).map(({ entry }) => (
              <li
                key={entry.path}
                style={{ contentVisibility: "auto", containIntrinsicSize: "auto 32px" }}
              >
                <button
                  type="button"
                  data-testid="home-file-row"
                  data-path={entry.path}
                  onClick={() => props.onOpenFile(entry.path)}
                  className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[13px] text-ink transition-colors hover:bg-hover"
                >
                  <CanvasFileIcon path={entry.path} />
                  <span className="min-w-0 flex-1 truncate">{entry.path}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
        {hiddenCount > 0 ? (
          <button
            type="button"
            data-testid="home-files-show-more"
            onClick={showMore}
            className="mt-1 w-full cursor-pointer rounded-md px-2.5 py-1.5 text-center text-[12px] text-muted transition-colors hover:bg-hover hover:text-ink"
          >
            {`Show more (${hiddenCount} more)`}
          </button>
        ) : null}
      </div>
    </Overlay>
  );
}
