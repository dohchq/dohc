import { isSharedWithMePath } from "@dohc/workspace-contracts/workspace-paths";
import {
  AppWindow,
  LayoutGrid,
  MessageCircle,
  StickyNote,
  ArrowLeft,
  CalendarDays,
  ChevronRight,
  Eye,
  Files,
  Folder,
  FolderPlus,
  HardDrive,
  PanelsTopLeft,
  Plus,
  Search,
  SquareKanban,
  Table2,
  X,
} from "lucide-react";
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { bridge } from "../bridge";
import {
  KEEPABLE_COLLECTIONS_REFUSALS,
  readCollectionsRefusal,
  USE_THIS_COMPUTER,
} from "../../ipc/errorWords";
import { useRequestSequence } from "../useRequestSequence";
import { ipcErrorMessage } from "../ipcError";
import { dialogPanel, Overlay } from "../Overlay";
import { basenameOf, dirnameOf } from "../path";
import { CanvasArtwork, CanvasFileIcon } from "./CanvasArtwork";
import { createSticky } from "./CanvasFooter";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { importCanvasFiles } from "./canvasImport";
import {
  containingFolder,
  isCanvasFolder,
  readApps,
  readTables,
  type LibraryItem,
} from "./canvasLibrary";
import type { CanvasContext, Source } from "./types";
import "./add.css";

const sections = [
  { name: "Files", icon: Files },
  { name: "Apps", icon: AppWindow },
  { name: "Table", icon: Table2 },
  { name: "Board", icon: SquareKanban },
  { name: "Calendar", icon: CalendarDays },
] as const;

type Section = (typeof sections)[number]["name"] | "Library";
type PickerProps = {
  ctx: CanvasContext;
  close: () => void;
  search?: boolean;
  initialSection?: Section;
  onOpenCanvas?: (folder: string) => void;
  filePath?: string;
  preview?: (path: string) => ReactNode;
};

function NewFolder({
  ctx,
  folder,
  done,
}: {
  ctx: CanvasContext;
  folder: string;
  done: (path?: string) => void;
}) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const active = useRef(false);
  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  async function create() {
    const leaf = name.trim();
    if (!leaf || busy) return;
    if (leaf === "." || leaf === ".." || /[\\/]/.test(leaf)) {
      setError("Enter a single folder name.");
      return;
    }
    setBusy(true);
    try {
      const result = await bridge().createWorkspaceFolder({
        workspaceId: ctx.workspaceId,
        relativePath: folder ? `${folder}/${leaf}` : leaf,
        exclusive: true,
      });
      ctx.refresh();
      if (active.current) done(result.path);
    } catch (cause) {
      if (!active.current) {
        ctx.report("Could not create the folder.", cause);
        return;
      }
      setError(ipcErrorMessage(cause, "Could not create the folder."));
      setBusy(false);
    }
  }
  return (
    <form
      className="cv-folder-form"
      onSubmit={(event) => {
        event.preventDefault();
        void create();
      }}
    >
      <div className="flex items-center gap-2">
        <input
          autoFocus
          aria-label="Folder name"
          placeholder="Folder name"
          value={name}
          disabled={busy}
          onChange={(event) => {
            setName(event.target.value);
            setError("");
          }}
        />
        <button type="button" disabled={busy} onClick={() => done()}>
          Cancel
        </button>
        <button type="submit" disabled={busy || !name.trim()}>
          Create
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
    </form>
  );
}

export function KeepTablesHere({ ctx, onKept }: { ctx: CanvasContext; onKept: () => void }) {
  const requests = useRequestSequence([ctx.workspaceId]);
  const [busy, setBusy] = useState(false);
  async function keep() {
    const token = requests.next();
    setBusy(true);
    try {
      const { kept } = await bridge().keepCollectionsHere({ workspaceId: ctx.workspaceId });
      if (kept && requests.isCurrent(token)) onKept();
    } catch (error) {
      if (requests.isCurrent(token))
        ctx.report("Couldn't keep the tables on this computer.", error, keep);
    } finally {
      if (requests.isCurrent(token)) setBusy(false);
    }
  }
  return (
    <button disabled={busy} onClick={keep}>
      {USE_THIS_COMPUTER}
    </button>
  );
}

export function CanvasAdd({
  ctx,
  close,
  filePath,
  preview,
  search: spotlight,
  initialSection,
  onOpenCanvas,
}: PickerProps) {
  const [section, setSection] = useState<Section>(
    filePath ? "Files" : (initialSection ?? "Library"),
  );
  const [folder, setFolder] = useState(filePath ? dirnameOf(filePath) : "");
  const [selected, select] = useState(filePath);
  const [choosing, choose] = useState<Extract<Source, { kind: "table" }>>();
  const [filter, setFilter] = useState("");
  const [creating, setCreating] = useState(false);
  const [limit, setLimit] = useState(60);
  const session = useWorkspaceSession();
  const search = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const apps = useWorkspaceQuery(session, {
    key: `apps:${ctx.revision}`,
    load: () => readApps(ctx.workspaceId),
  });
  const tables = useWorkspaceQuery(session, {
    key: `tables:${ctx.revision}`,
    load: (signal) => readTables(ctx.workspaceId, signal),
  });
  const covers = useMemo(
    () => new Set(ctx.files.filter((f) => f.path.endsWith("/cover.png")).map((f) => f.path)),
    [ctx.files],
  );
  const needle = filter.trim().toLowerCase();
  const browsing = section === "Files";
  const library = section === "Library";
  const layout = section === "Board" ? "board" : section === "Calendar" ? "calendar" : null;
  const choosingFor =
    choosing &&
    tables.value?.find(
      ({ source }) =>
        source.kind === "table" &&
        source.datasetId === choosing.datasetId &&
        source.tableId === choosing.tableId,
    );
  const folderTitle =
    ctx.canvasTitles?.get(folder) ??
    (folder === ctx.folder ? ctx.title : basenameOf(folder) || "All files");
  const list = useMemo(() => {
    const items: (LibraryItem | { folder: string; title: string; canvas?: boolean })[] = [];
    const matches = (path: string, label: string) =>
      (!browsing ||
        (needle ? !folder || path.startsWith(`${folder}/`) : dirnameOf(path) === folder)) &&
      (!needle || `${label} ${path}`.toLowerCase().includes(needle));
    if (spotlight && onOpenCanvas) {
      for (const [path, title] of ctx.canvasTitles ?? []) {
        if (matches(path, title)) items.push({ folder: path, title, canvas: true });
      }
    }
    if (browsing) {
      for (const path of ctx.folders) {
        const title =
          ctx.canvasTitles?.get(path) ?? (path === ctx.folder ? ctx.title : basenameOf(path));
        if (path && path !== "." && matches(path, title)) items.push({ folder: path, title });
      }
      items.sort(
        (a, b) =>
          Number("folder" in b && b.folder === ctx.folder) -
            Number("folder" in a && a.folder === ctx.folder) || a.title.localeCompare(b.title),
      );
    }
    for (const item of [...(apps.value ?? []), ...(tables.value ?? [])]) {
      if (section === "Apps" && item.source.kind !== "app") continue;
      if ((section === "Table" || layout) && item.source.kind !== "table") continue;
      if (layout && item.source.kind === "table") {
        const fields =
          item.fields?.filter((field) => layout === "board" || field.type === "date") ?? [];
        if (!fields.length) continue;
        if (choosingFor) {
          if (item !== choosingFor) continue;
          for (const field of fields) {
            if (!matches("", field.name)) continue;
            items.push({
              title: field.name,
              detail: item.title,
              source: { ...item.source, view: { kind: layout, field: field.fieldId } },
            });
          }
          continue;
        }
        if (matches(item.source.path, `${item.title} ${item.detail}`)) {
          items.push({
            ...item,
            source: {
              ...item.source,
              view: { kind: layout, field: fields.length === 1 ? fields[0]!.fieldId : undefined },
            },
          });
        }
        continue;
      }
      if (browsing && !needle && containingFolder(item) !== folder) continue;
      if (needle && !matches(item.source.path, `${item.title} ${item.detail}`)) continue;
      items.push(item);
    }
    if (browsing || library) {
      for (const { path } of ctx.files) {
        const title = basenameOf(path);
        const parent = dirnameOf(path);
        if (title === "canvas.dohc.json" && isCanvasFolder(parent)) continue;
        if (library && !spotlight && !needle && parent !== ctx.folder && parent) continue;
        const detail =
          ctx.canvasTitles?.get(parent) ?? (parent === ctx.folder ? ctx.title : parent);
        if (!matches(path, `${title} ${detail}`)) continue;
        items.push({
          title,
          detail,
          source: { kind: "file", path },
        });
      }
    }
    return items;
  }, [
    apps.value,
    tables.value,
    spotlight,
    onOpenCanvas,
    ctx.canvasTitles,
    section,
    layout,
    choosingFor,
    browsing,
    library,
    needle,
    ctx.files,
    ctx.folders,
    ctx.title,
    ctx.folder,
    folder,
  ]);

  function navigate(next: Section, path = "") {
    choose(undefined);
    setSection(next);
    setFolder(path);
    setFilter("");
    select(undefined);
    setCreating(false);
    setLimit(60);
  }
  useLayoutEffect(() => {
    if (!creating) search.current?.focus();
  }, [section, folder, selected, creating, choosing]);

  function add(source: Source) {
    if (layout && source.kind === "table" && !source.view?.field) {
      choose(source);
      setFilter("");
      setLimit(60);
      return;
    }
    ctx.open(source);
    close();
  }
  const refusal = readCollectionsRefusal(tables.error);
  const canKeep = refusal && KEEPABLE_COLLECTIONS_REFUSALS.includes(refusal.kind);
  const queries = [
    ...(section === "Table" || layout ? [] : [apps]),
    ...(section === "Apps" && !canKeep ? [] : [tables]),
  ];
  const pending = queries.some((query) => query.pending);
  const heading = choosingFor
    ? layout === "board"
      ? `Group ${choosingFor.title} by`
      : `Date for ${choosingFor.title}`
    : selected
      ? basenameOf(selected)
      : spotlight
        ? "Search"
        : library
          ? "Add to canvas"
          : browsing && folder
            ? folderTitle
            : section;
  const placeholder = choosingFor
    ? "Search fields"
    : spotlight
      ? "Search canvases, files, apps and tables"
      : browsing
        ? `Search ${folderTitle}`
        : "Search library";
  return (
    <Overlay
      onClose={close}
      panelProps={{
        ...dialogPanel(spotlight ? "Search" : "Add to canvas"),
        className: spotlight || selected ? "cv-add" : "cv-add cv-library",
      }}
    >
      {(!spotlight || selected) && (
        <div className="cv-add-head">
          {(choosingFor || selected || (browsing && folder)) && (
            <button
              aria-label="Back"
              onClick={() => {
                if (choosingFor) navigate(section);
                else if (selected) select(undefined);
                else if (browsing && folder) navigate("Files", dirnameOf(folder));
                else navigate("Library");
              }}
            >
              <ArrowLeft size={17} />
            </button>
          )}
          <h2 title={selected || folder}>{heading}</h2>
          <button aria-label="Close" onClick={close}>
            <X size={17} />
          </button>
        </div>
      )}
      {!spotlight && !selected && (
        <nav className="cv-categories" aria-label="Categories">
          {[{ name: "Library" as const, icon: LayoutGrid }, ...sections].map(
            ({ name, icon: Icon }) => (
              <button key={name} aria-pressed={section === name} onClick={() => navigate(name)}>
                <Icon size={17} />
                {name}
              </button>
            ),
          )}
          <button
            onClick={() => {
              close();
              void importCanvasFiles(ctx);
            }}
          >
            <HardDrive size={17} />
            Import files
          </button>
        </nav>
      )}
      {selected ? (
        <>
          <div className="cv-add-preview" key={selected}>
            {preview?.(selected) ?? selected}
          </div>
          <div className="cv-add-footer">
            <span title={selected}>{selected}</span>
            <button autoFocus onClick={() => add({ kind: "file", path: selected })}>
              <Plus size={15} />
              Add to canvas
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="cv-add-body">
            <div className="cv-add-search">
              <Search size={16} />
              <input
                ref={search}
                data-framed-input
                aria-label={placeholder}
                placeholder={placeholder}
                value={filter}
                onChange={(event) => {
                  setFilter(event.target.value);
                  setLimit(60);
                }}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return;
                  const first = results.current?.querySelector<HTMLButtonElement>(".cv-add-entry");
                  if (event.key === "ArrowDown") {
                    event.preventDefault();
                    first?.focus();
                  }
                  if (event.key === "Enter" && first && (needle || spotlight)) {
                    event.preventDefault();
                    first.click();
                  }
                }}
              />
              {filter && (
                <button
                  aria-label="Clear search"
                  onClick={() => {
                    setFilter("");
                    search.current?.focus();
                  }}
                >
                  <X size={14} />
                </button>
              )}
              {spotlight && !filter && (
                <button aria-label="Close" onClick={close}>
                  <X size={14} />
                </button>
              )}
            </div>
            {browsing && (
              <>
                <div className="cv-add-device">
                  <button
                    onClick={() => {
                      close();
                      void importCanvasFiles(ctx);
                    }}
                  >
                    <HardDrive size={16} />
                    From device
                  </button>
                  <span title={ctx.folder}>Copy to {ctx.title}</span>
                </div>
                <div className="cv-add-folders">
                  <span title={folder}>
                    {ctx.canvasTitles?.get(folder) ?? (folder || "All files")}
                  </span>
                  {!creating && !isSharedWithMePath(folder) && (
                    <button onClick={() => setCreating(true)}>
                      <FolderPlus size={15} />
                      New folder
                    </button>
                  )}
                </div>
                {creating && (
                  <NewFolder
                    ctx={ctx}
                    folder={folder}
                    done={(path) => (path ? navigate("Files", path) : setCreating(false))}
                  />
                )}
              </>
            )}
            <div
              ref={results}
              className="cv-add-results"
              key={JSON.stringify([section, folder, needle])}
              onKeyDown={(event) => {
                if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
                const entries = [
                  ...event.currentTarget.querySelectorAll<HTMLButtonElement>(".cv-add-entry"),
                ];
                const index = entries.findIndex((entry) => entry === event.target);
                if (index < 0) return;
                event.preventDefault();
                if (event.key === "ArrowUp") (entries[index - 1] ?? search.current)?.focus();
                else entries[index + 1]?.focus();
              }}
            >
              {library && !spotlight && "sticky note".includes(needle) && (
                <button
                  className="cv-add-entry"
                  onClick={() => {
                    close();
                    void createSticky(ctx);
                  }}
                >
                  <span className="cv-art" data-art="note" aria-hidden>
                    <i />
                  </span>
                  <span>Sticky note</span>
                  <small>
                    <StickyNote size={13} />
                    New note
                  </small>
                </button>
              )}
              {library && !spotlight && "room".includes(needle) && (
                <button className="cv-add-entry" onClick={() => add({ kind: "room" })}>
                  <span className="cv-art" data-art="room" aria-hidden />
                  <span>Room</span>
                  <small>
                    <MessageCircle size={13} />
                    Canvas chat
                  </small>
                </button>
              )}
              {list.slice(0, limit).map((item) => {
                if ("folder" in item)
                  return (
                    <button
                      key={`folder:${item.folder}`}
                      title={item.folder}
                      className="cv-add-entry"
                      onClick={() => {
                        if (item.canvas) {
                          close();
                          onOpenCanvas?.(item.folder);
                        } else navigate("Files", item.folder);
                      }}
                    >
                      {!spotlight ? (
                        <span className="cv-art" data-art="folder" aria-hidden />
                      ) : item.canvas ? (
                        <PanelsTopLeft size={17} />
                      ) : (
                        <Folder size={17} />
                      )}
                      <span>{item.title}</span>
                      {item.canvas ? <small>Canvas</small> : <ChevronRight size={14} />}
                    </button>
                  );
                const { source, title, detail } = item;
                const showPreview = spotlight && source.kind === "file" && preview;
                return (
                  <div key={JSON.stringify(source)} className="cv-add-row">
                    <button
                      className="cv-add-entry"
                      title={source.path}
                      aria-label={[
                        `${showPreview ? "Preview" : "Add"} ${title}`,
                        source.kind,
                        detail,
                      ]
                        .filter(Boolean)
                        .join(", ")}
                      onClick={() => (showPreview ? select(source.path) : add(source))}
                    >
                      {!spotlight ? (
                        <CanvasArtwork
                          item={item}
                          workspaceId={ctx.workspaceId}
                          cover={
                            source.kind === "app" && covers.has(source.path + "/cover.png")
                              ? source.path + "/cover.png"
                              : undefined
                          }
                        />
                      ) : source.kind === "app" ? (
                        <AppWindow size={17} />
                      ) : layout === "board" ? (
                        <SquareKanban size={17} />
                      ) : layout === "calendar" ? (
                        <CalendarDays size={17} />
                      ) : source.kind === "table" ? (
                        <Table2 size={17} />
                      ) : (
                        <CanvasFileIcon path={source.path} />
                      )}
                      <span>{title}</span>
                      <small>
                        {spotlight || choosingFor
                          ? detail
                          : source.kind === "app"
                            ? "App"
                            : source.kind === "table"
                              ? (layout === "calendar"
                                  ? "Calendar"
                                  : layout === "board"
                                    ? "Board"
                                    : "Table") +
                                " · " +
                                detail
                              : detail}
                      </small>
                    </button>
                    {source.kind === "file" && preview && !spotlight && (
                      <button
                        aria-label={`Preview ${title}`}
                        title="Preview"
                        onClick={() => {
                          setSection("Files");
                          setFolder(dirnameOf(source.path));
                          select(source.path);
                        }}
                      >
                        <Eye size={15} />
                      </button>
                    )}
                  </div>
                );
              })}
              {list.length > limit && (
                <button onClick={() => setLimit(limit + 60)}>Show more</button>
              )}
              {pending && <p role="status">Loading…</p>}
              {queries.map(
                (query, i) =>
                  query.error !== null && (
                    <div key={i} role="alert">
                      {query === tables && canKeep ? (
                        <>
                          {refusal.kind === "elsewhere"
                            ? refusal.words
                            : "Choose where to keep this workspace's tables."}
                          <KeepTablesHere ctx={ctx} onKept={tables.retry} />
                        </>
                      ) : (
                        <>
                          {ipcErrorMessage(
                            query.error,
                            `Could not load ${query === apps ? "apps" : "tables"}.`,
                          )}
                          <button onClick={() => void query.retry()}>Try again</button>
                        </>
                      )}
                    </div>
                  ),
              )}
              {!list.length &&
                !(
                  library &&
                  !spotlight &&
                  ["sticky note", "room"].some((t) => t.includes(needle))
                ) &&
                !pending &&
                queries.every((query) => !query.error) && (
                  <p role="status">
                    {needle
                      ? "No matches"
                      : browsing
                        ? "This folder is empty."
                        : library
                          ? "Add a file from your device to get started."
                          : section === "Apps"
                            ? "No apps in this folder yet."
                            : layout === "calendar"
                              ? "Calendar needs a list with a date field."
                              : layout === "board"
                                ? "Board needs a list with a field to group by."
                                : "No approved tables yet."}
                  </p>
                )}
            </div>
          </div>
        </>
      )}
    </Overlay>
  );
}
