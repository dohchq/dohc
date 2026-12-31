import { prepareVisibilityPolicy } from "@dohc/security-contract/visibility-policy";
import { Plus, Search, X } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { WorkspaceFileEntry } from "../../ipc/bridgeContract";
import { isPathTaken, isUnanswered } from "../../ipc/errorWords";
import { refuse } from "../reducedMotion";
import { bridge } from "../bridge";
import { IconButton, SecondaryButton } from "../ui/controls";
import { ipcErrorMessage } from "../ipcError";
import { dialogPanel, Overlay } from "../Overlay";
import { useRevisionChange } from "../workspace/useRevisionChange";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { foldCase } from "../workbench/quick-open-rank";
import { nextPagePath } from "../workbench/new-file-name";
import { findContent, HomeUpdating } from "./canvasLibrary";
import { CanvasFileIcon } from "./CanvasArtwork";

// One collator for every comparison; same order as default localeCompare.
const pathCollator = new Intl.Collator();
// Rows rendered at first and added per step, so a large home opens quickly
// while every file stays reachable by scrolling or Show more.
const INITIAL_VISIBLE_FILES = 200;
const VISIBLE_FILES_STEP = 200;
const LOAD_MORE_THRESHOLD_PX = 240;
const MAX_CONTENT_QUERY = 1000;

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
  function refreshListing() {
    if (listed.error) setErrorEpoch((epoch) => epoch + 1);
    else void listed.retry();
  }
  useRevisionChange(props.revision, refreshListing);
  // A failed read falls back to the desk's files, which keep up with changes,
  // rather than holding the last good list.
  const liveFiles = listed.error ? props.files : (listed.value?.files ?? props.files);
  const [query, setQuery] = useState(props.initialQuery ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const newNote = useRef<HTMLButtonElement>(null);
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
  const filter = useRef<HTMLInputElement>(null);
  const phrase = query.trim();
  // Typing filters names. A change of words, home or files retires even an
  // unfinished content search without sending those words again.
  const content = useWorkspaceQuery(session, {
    key: JSON.stringify([props.workspaceId, props.revision, query]),
    manual: true,
    load: (signal) => findContent(props.workspaceId, phrase, signal),
  });
  // Remember the person's choice even if a file change retires the results.
  // A retired search must not look like an empty filename filter.
  const [inContents, setInContents] = useState(false);
  const matches = content.pending || content.error !== null ? undefined : content.value?.files;
  const visibility = listed.error ? undefined : listed.value?.visibility;
  const canSearch = visibility?.status === "ready";
  const visibleFiles = useMemo(() => {
    if (inContents) {
      if (!canSearch || !matches) return [];
      const policy = prepareVisibilityPolicy(visibility.rules, visibility.ignoresCase);
      return indexedFiles.filter(
        ({ entry }) => matches.has(entry.path) && policy(entry.path).visibility === "visible",
      );
    }
    const needle = foldCase(phrase);
    return !needle ? indexedFiles : indexedFiles.filter((item) => item.folded.includes(needle));
  }, [canSearch, inContents, indexedFiles, matches, phrase, visibility]);

  const [visibleLimit, setVisibleLimit] = useState(INITIAL_VISIBLE_FILES);
  const hiddenCount = Math.max(0, visibleFiles.length - visibleLimit);
  const showMore = () => setVisibleLimit((limit) => limit + VISIBLE_FILES_STEP);
  const listRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [query, inContents]);

  function filterFiles(value: string) {
    setQuery(value);
    setInContents(false);
    setVisibleLimit(INITIAL_VISIBLE_FILES);
  }

  function resultMessage() {
    if (content.pending) return "Searching file contents…";
    if (content.error instanceof HomeUpdating) return "dohc is still reading this home’s files.";
    if (content.error !== null)
      return ipcErrorMessage(content.error, "Couldn’t search file contents.");
    if (content.value?.notice)
      return visibleFiles.length
        ? content.value.notice
        : "No visible files in these results. " + content.value.notice;
    if (matches)
      return visibleFiles.length ? "Matches in file contents" : "No matches in file contents.";
    if (listed.pending) return "Loading files…";
    if (!phrase) return "No files yet.";
    if (phrase.length > MAX_CONTENT_QUERY)
      return `Content search accepts 1,000 characters. You entered ${phrase.length}.`;
    if (!canSearch) return "Couldn’t check which files are visible.";
    if (inContents) return "Files changed. Search again.";
    return visibleFiles.length ? "Matching file names and paths" : "No file names or paths match.";
  }

  async function createNote() {
    if (busy) return;
    // An untitled page at the home's top level, opened at once, as Library's Markdown makes.
    const used = new Set(liveFiles.map((entry) => entry.path.toLowerCase()));
    setBusy(true);
    setError(null);
    const createdFor = props.workspaceId;
    for (;;) {
      const relativePath = nextPagePath("", "Untitled", used, bridge().platform);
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
        return;
      } catch (cause) {
        if (!mountedRef.current) return;
        if (isPathTaken(cause)) {
          used.add(relativePath.toLowerCase());
          continue;
        }
        if (!isUnanswered(cause)) refuse(newNote.current);
        setError(ipcErrorMessage(cause, "Could not create that note."));
        setBusy(false);
        return;
      }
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
          <SecondaryButton
            size="compact"
            className="inline-flex items-center gap-1"
            ref={newNote}
            data-testid="home-new-note"
            disabled={busy}
            onClick={() => void createNote()}
          >
            <Plus size={13} aria-hidden />
            New note
          </SecondaryButton>
          <IconButton aria-label="Close" onClick={props.onClose} className="size-7 shrink-0">
            <X size={16} aria-hidden />
          </IconButton>
        </div>
      </header>

      {error ? (
        <p role="alert" className="m-0 border-b border-line px-4 py-2 text-[12px] text-danger">
          {error}
        </p>
      ) : null}

      <div className="flex shrink-0 items-center gap-2 border-b border-line px-4 py-2">
        <Search size={14} aria-hidden className="shrink-0 text-subtle" />
        <input
          ref={filter}
          type="search"
          autoFocus
          aria-label="Filter files"
          placeholder="Filter by file name or path…"
          value={query}
          onChange={(event) => filterFiles(event.target.value)}
          className="h-7 min-w-0 flex-1 border-0 bg-transparent text-[13px] text-ink outline-none placeholder:text-subtle"
        />
        {inContents && (
          <SecondaryButton
            size="compact"
            onClick={() => {
              filterFiles("");
              filter.current?.focus();
            }}
          >
            Show all files
          </SecondaryButton>
        )}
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
        {phrase || visibleFiles.length === 0 ? (
          <div className="flex flex-wrap items-center gap-2 px-2.5 py-2 text-[13px] text-muted">
            <span role={content.error !== null ? "alert" : "status"} className="flex-1">
              {resultMessage()}
            </span>
            {phrase && phrase.length <= MAX_CONTENT_QUERY ? (
              <SecondaryButton
                size="compact"
                aria-disabled={listed.pending || content.pending}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && event.repeat) event.preventDefault();
                }}
                onClick={(event) => {
                  if (listed.pending || content.pending || event.detail > 1) return;
                  if (!canSearch) return refreshListing();
                  setInContents(true);
                  void content.retry();
                }}
              >
                {content.error !== null || (!canSearch && !listed.pending)
                  ? "Try again"
                  : inContents
                    ? "Search again"
                    : "Search file contents"}
              </SecondaryButton>
            ) : null}
          </div>
        ) : null}
        {visibleFiles.length > 0 ? (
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
                  <span className="min-w-0 flex-1">
                    <span className="block truncate" title={entry.path}>
                      {entry.path}
                    </span>
                    {matches && (
                      <span className="block wrap-anywhere whitespace-normal text-[12px] text-muted">
                        {matches.get(entry.path)}
                      </span>
                    )}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        ) : null}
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
