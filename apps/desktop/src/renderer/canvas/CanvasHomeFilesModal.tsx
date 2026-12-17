import { FileText, Plus, Search, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { WorkspaceFileEntry } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { ipcErrorMessage } from "../ipcError";
import { dialogPanel, Overlay } from "../Overlay";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { foldCase } from "../workbench/quick-open-rank";
import { CanvasFileIcon } from "./CanvasArtwork";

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
  const listed = useWorkspaceQuery(session, {
    key: `home-files:${props.workspaceId}:${props.revision}`,
    load: () => bridge().listWorkspaceFiles({ workspaceId: props.workspaceId, allowCached: true }),
  });
  const liveFiles = listed.value?.files ?? props.files;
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

  const visibleFiles = useMemo(() => {
    const needle = foldCase(query.trim());
    return liveFiles
      .filter((entry) => entry.kind === "file" && !entry.path.endsWith("/canvas.dohc.json"))
      .filter((entry) => !needle || foldCase(entry.path).includes(needle))
      .sort((a, b) => a.path.localeCompare(b.path));
  }, [liveFiles, query]);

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
          onChange={(event) => setQuery(event.target.value)}
          className="h-7 min-w-0 flex-1 border-0 bg-transparent text-[13px] text-ink outline-none placeholder:text-subtle"
        />
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {visibleFiles.length === 0 ? (
          <p className="m-0 px-3 py-8 text-center text-[13px] text-muted">
            {query.trim() ? "No files match that search." : "No files yet."}
          </p>
        ) : (
          <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
            {visibleFiles.map((entry) => (
              <li key={entry.path}>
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
      </div>
    </Overlay>
  );
}
