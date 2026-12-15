import { useId, useMemo, useRef, useState, type DragEvent, type ReactNode } from "react";
import { ArrowRight, Columns2, FilePlus2, Search, Share2, Upload } from "lucide-react";
import { FILE_KIND_RECORDS, type FileKindRecord } from "@dohc/workspace-contracts/kinds";
import type { WorkspaceFileEntry } from "../../ipc/bridgeContract";
import { shortcutAria, shortcutText } from "../../shortcuts/shortcutRegistry";
import { dirnameOf } from "../path";
import { cornerTime } from "../relativeTime";
import { EmptyState, ROW_PRESS, SecondaryButton } from "../ui/controls";
import { MiddleCutName } from "../ui/MiddleCutName";
import { FolderLabel } from "../ui/PathLine";
import { middleClick } from "../ui/middleClick";
import { FileGlyph, KindGlyph, listedFileKind, ObjectGlyph } from "../ui/KindGlyph";
import { fileName } from "./EditorTabs";
import { AppIconTile } from "./SidebarSections";
import type { HomeChangedItem } from "./homeChangesModel";
import { PageLandscape, START_TILE_ART, type StartKind } from "./StartTileArt";

// A kind's create action. One that returns a promise holds every tile until
// it settles.
type CreateAction = () => void | Promise<unknown>;
type ListedFile = { path: string; kind?: WorkspaceFileEntry["kind"]; icon?: string | undefined };

// Each kind keeps one hue. styles.css has no kind hues yet, so these borrow
// the identity hues.
const KIND_TONE: Record<StartKind, string> = {
  app: "text-hue-amber",
  markdown: "text-ink",
  collection: "text-hue-teal",
  drawing: "text-hue-plum",
};

// What a person can make, the first one offered leading. A drawing takes its
// name from the kind registry. A Markdown file is a Page, as the Explorer's
// Home calls it. The registry names no Collection, so that label lives only
// here.
const START_KINDS: readonly {
  kind: StartKind;
  label: string;
  glyph: ReactNode;
  detail: string;
  shortcut?: "new-file";
}[] = [
  {
    kind: "markdown",
    label: "New page",
    detail: "Write a note",
    shortcut: "new-file",
    glyph: <KindGlyph kind={FILE_KIND_RECORDS.markdown} size={16} className={KIND_TONE.markdown} />,
  },
  {
    kind: "app",
    label: "App",
    detail: "Make a form for a list",
    glyph: <ObjectGlyph kind="app" size={16} className={KIND_TONE.app} />,
  },
  {
    kind: "collection",
    label: "Collection",
    detail: "Track people or tasks",
    glyph: <ObjectGlyph kind="collection" size={16} className={KIND_TONE.collection} />,
  },
  {
    kind: "drawing",
    label: FILE_KIND_RECORDS.drawing.name,
    detail: "Draw on a blank canvas",
    glyph: <KindGlyph kind={FILE_KIND_RECORDS.drawing} size={16} className={KIND_TONE.drawing} />,
  },
];

const RECENT_LIMIT = 5;

const QUIET_ACTION = `dohc-focus-row flex h-8 items-center gap-2 rounded-md px-2 text-[13px] text-muted transition-colors hover:bg-hover hover:text-ink ${ROW_PRESS}`;

function recentFiles(recent: readonly string[], files: readonly ListedFile[]): ListedFile[] {
  if (recent.length === 0) return [];
  const wanted = new Set(recent);
  const listed = new Map<string, ListedFile>();
  for (const file of files) {
    if (wanted.has(file.path)) listed.set(file.path, file);
    if (listed.size === wanted.size) break;
  }
  return recent.flatMap((path) => listed.get(path) ?? []).slice(0, RECENT_LIMIT);
}

export type HomeItem = { tabPath: string; name: string; icon?: string | undefined };
export type HomeApp = HomeItem & {
  root?: string | undefined;
  summary?: string | undefined;
  collections?: readonly HomeCollection[];
};
export type HomeCollection = HomeItem;
export type HomeAttention = {
  proposalCount: number;
  onReviewProposal?: () => void;
  conflictCount: number;
  onReviewConflicts?: () => void;
  heldCount: number;
  onReviewHeld?: () => void;
};
export type HomeChangesSinceLastSeen = {
  items: readonly HomeChangedItem[];
  moreCount: number;
  hasMoreUnknown?: boolean;
  onOpenItem: (item: HomeChangedItem) => void;
  onMarkAllSeen: () => void;
  onOpenHistory?: () => void;
};

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

export function fileTone(kind: FileKindRecord): string | undefined {
  return kind.displayKind === "markdown" || kind.displayKind === "drawing"
    ? KIND_TONE[kind.displayKind]
    : undefined;
}

// An editor group with no open tab shows what a person can make, and their
// recent work under it.
export function EmptyEditorGroup(props: {
  platform: string | undefined;
  // The create action of each kind the workspace offers. A kind without one
  // has no tile.
  create: Partial<Record<StartKind, CreateAction>>;
  onForm?: (() => void) | undefined;
  onPair?: ((app: string, collection: string) => void) | undefined;
  recent: readonly string[];
  files: readonly ListedFile[] | null;
  onOpen: (path: string) => void;
  // Adds dropped files. Absent where the workspace takes no import.
  onDropFiles?: (files: File[]) => void;
  // Opens the file picker when clicking the empty-workspace drop zone.
  onImportFiles?: () => void;
  onConnectAgent?: () => void;
  workspaceName?: string | undefined;
  onQuickOpen?: (() => void) | undefined;
  // Absent for a received share and wherever this person cannot share.
  onShare?: (() => void) | undefined;
  needsAttention?: HomeAttention | undefined;
  apps?: readonly HomeApp[] | undefined;
  collections?: readonly HomeCollection[] | undefined;
  changesSinceLastSeen?: HomeChangesSinceLastSeen | undefined;
  shareBanner?: { granter: string; accessLabel: string; ended?: boolean; damaged?: boolean } | null;
}) {
  const attentionId = useId();
  const changesId = useId();
  const objectsId = useId();
  const recentId = useId();
  // A press while an action runs does nothing, so a double click creates once.
  const running = useRef(false);
  const [busyKind, setBusyKind] = useState<StartKind | null>(null);
  const [over, setOver] = useState(false);
  const recent = useMemo(
    () => (props.files ? recentFiles(props.recent, props.files) : []),
    [props.recent, props.files],
  );
  const tiles = START_KINDS.flatMap((tile) => {
    const create = props.create[tile.kind];
    return create ? [{ ...tile, create }] : [];
  });
  const [lead, ...rest] = tiles;
  const onDropFiles = props.files?.length === 0 ? props.onDropFiles : undefined;
  const onImportFiles = props.files?.length === 0 ? props.onImportFiles : undefined;
  const onConnectAgent = props.files?.length === 0 ? props.onConnectAgent : undefined;

  const a = props.needsAttention;
  const attentionRows = [
    [a?.proposalCount ?? 0, "change proposal", "Review", a?.onReviewProposal] as const,
    [a?.conflictCount ?? 0, "sync conflict", "Review conflicts", a?.onReviewConflicts] as const,
    [a?.heldCount ?? 0, "held change", "Review", a?.onReviewHeld] as const,
  ].filter(([n]) => n > 0);
  const hasObjects = Boolean(props.apps?.length || props.collections?.length);
  const firstForm = props.files?.length === 0 && !hasObjects && props.onForm;
  const collectionButton = (item: HomeCollection, nested = false) => (
    <button
      key={item.tabPath}
      type="button"
      title={item.name}
      onClick={() => props.onOpen(item.tabPath)}
      {...middleClick(() => props.onOpen(item.tabPath))}
      className={`dohc-focus-row flex min-h-10 w-full min-w-0 items-center gap-2.5 rounded-md px-3 py-2 text-left text-[13px] text-ink transition-colors hover:bg-hover ${nested ? "" : "border border-line"} ${ROW_PRESS}`}
    >
      <ObjectGlyph kind="collection" icon={item.icon} size={16} className={KIND_TONE.collection} />
      <span className="min-w-0 truncate">{item.name}</span>
    </button>
  );
  const changes = props.changesSinceLastSeen;
  const changedItems = changes?.items ?? [];
  const banner = props.shareBanner;
  const onShare = banner ? undefined : props.onShare;
  const shareState = banner?.damaged ? "Damaged" : banner?.ended ? "Ended" : banner?.accessLabel;
  const home =
    Boolean(props.workspaceName) ||
    attentionRows.length > 0 ||
    hasObjects ||
    changedItems.length > 0;

  const findFile =
    props.onQuickOpen && props.files?.length ? (
      <button
        type="button"
        onClick={props.onQuickOpen}
        aria-keyshortcuts={shortcutAria("quick-open", props.platform)}
        className={`dohc-focus-row flex min-w-0 items-center gap-2 text-muted hover:text-ink hover:bg-hover transition-colors ${ROW_PRESS} ${recent.length ? "-mr-1.5 h-6 rounded-md px-1.5 text-[12px]" : "h-10 rounded-lg border border-line px-3 text-[13px]"}`}
      >
        <Search size={14} aria-hidden />
        <span className="truncate">Find a file</span>
        <kbd
          aria-hidden
          className="ml-auto hidden font-sans text-[12px] text-subtle @min-[18rem]:block"
        >
          {shortcutText("quick-open", props.platform)}
        </kbd>
      </button>
    ) : null;

  if (
    !findFile &&
    tiles.length === 0 &&
    recent.length === 0 &&
    !onDropFiles &&
    !onConnectAgent &&
    !home
  ) {
    return <EmptyState data-testid="start-surface" title="Select a file" />;
  }

  function busyTone(kind: StartKind): string {
    if (busyKind === null) return "";
    return busyKind === kind ? "cursor-wait opacity-75" : "opacity-50";
  }

  function run(kind: StartKind, create: CreateAction) {
    if (running.current) return;
    const pending = create();
    if (!(pending instanceof Promise)) return;
    running.current = true;
    setBusyKind(kind);
    const release = () => {
      running.current = false;
      setBusyKind(null);
    };
    void pending.then(release, release);
  }

  const dropProps = onDropFiles
    ? {
        onDragOver: (event: DragEvent) => {
          if (!hasFiles(event)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "copy";
          setOver(true);
        },
        onDragLeave: (event: DragEvent) => {
          if (
            !(
              event.relatedTarget instanceof Node &&
              event.currentTarget.contains(event.relatedTarget)
            )
          )
            setOver(false);
        },
        onDrop: (event: DragEvent) => {
          event.preventDefault();
          setOver(false);
          const files = [...event.dataTransfer.files];
          if (files.length > 0) onDropFiles(files);
        },
      }
    : {};

  return (
    <div
      data-testid="start-surface"
      {...dropProps}
      className="@container flex min-h-0 flex-1 flex-col overflow-y-auto"
    >
      {/* The cards sit at a share of the group's height, so what lands later
          grows below them and never moves them. */}
      <div aria-hidden className="max-h-24 min-h-5 shrink-0 basis-[calc(25%_-_9rem)]" />
      <div className="mx-auto flex w-full max-w-[44rem] flex-col gap-5 px-4 pb-6 @lg:gap-7 @lg:px-8">
        {props.workspaceName ? (
          <header className="flex min-w-0 items-center gap-3">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <h1
                title={props.workspaceName}
                className="truncate font-serif text-2xl font-medium tracking-tight text-ink @sm:text-3xl @lg:text-4xl"
              >
                {props.workspaceName}
              </h1>
              {banner ? (
                <p data-testid="start-share-banner" className="flex text-[13px] text-muted">
                  <span className="truncate" title={banner.granter}>
                    Shared by {banner.granter}
                  </span>
                  <span className="shrink-0 whitespace-pre"> · {shareState}</span>
                </p>
              ) : null}
            </div>
            {onShare ? (
              <SecondaryButton
                className="inline-flex shrink-0 items-center gap-2"
                onClick={onShare}
              >
                <Share2 size={14} aria-hidden />
                Share
              </SecondaryButton>
            ) : null}
          </header>
        ) : null}
        {attentionRows.length > 0 ? (
          <section aria-labelledby={attentionId} data-testid="start-attention">
            <h2
              id={attentionId}
              className="mb-1 border-b border-line pb-2 text-[13px] font-semibold text-ink"
            >
              Needs attention
            </h2>
            <ul className="flex flex-col gap-1">
              {attentionRows.map(([n, noun, action, run]) => (
                <li key={noun} className="flex h-8 items-center gap-2 text-[13px] text-ink">
                  <span className="size-1.5 shrink-0 rounded-full bg-warning" aria-hidden />
                  <span className="min-w-0 flex-1 truncate">{count(n, noun)}</span>
                  {run ? (
                    <SecondaryButton size="row" onClick={run}>
                      {action}
                    </SecondaryButton>
                  ) : null}
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        {firstForm && (
          <button
            type="button"
            aria-label="Form and responses"
            onClick={firstForm}
            className="group relative flex min-h-32 items-center gap-4 overflow-hidden rounded-2xl border border-hue-teal/25 bg-bg px-5 py-4 text-left shadow-sm hover:border-hue-teal/60 @lg:px-7"
          >
            <span className="relative z-10 flex w-full min-w-0 flex-col items-start gap-1 @min-[31rem]:w-1/2">
              <span className="text-lg font-semibold tracking-tight text-ink">
                Form and responses
              </span>
              <span className="text-[13px] leading-5 text-muted">
                Fill in a form and see each response in the Collection beside it.
              </span>
              <span className="mt-1 flex items-center gap-1 text-[13px] font-medium text-hue-teal">
                Create both <ArrowRight size={14} aria-hidden />
              </span>
            </span>
            <span
              aria-hidden
              className="absolute inset-y-0 right-0 hidden w-[46%] items-center justify-center @min-[31rem]:flex"
            >
              <span className="absolute inset-0 [background:radial-gradient(var(--dohc-line)_1px,transparent_1.3px)_0_0/14px_14px]" />
              <span className="relative w-[44%] -rotate-6 rounded-lg border border-line bg-bg p-3 shadow-sm transition-transform group-hover:rotate-0">
                <span className="block h-1.5 w-12 rounded bg-ink/60" />
                <span className="my-2 block h-4 rounded border border-line bg-panel" />
                <span className="block h-3 w-9 rounded bg-hue-teal" />
              </span>
              <span className="relative -ml-1.5 w-[45%] translate-y-2 rotate-3 rounded-lg border border-line bg-bg p-2 shadow-sm transition-transform group-hover:rotate-0">
                {[1, 2, 3, 4].map((row) => (
                  <span
                    key={row}
                    className="flex items-center gap-2 border-b border-line py-1.5 last:border-0"
                  >
                    <span className="size-1.5 rounded-full bg-hue-teal" />
                    <span className="h-1 w-1/2 rounded bg-ink/30" />
                    <span className="h-1 w-1/4 rounded bg-hue-amber/60" />
                  </span>
                ))}
              </span>
            </span>
          </button>
        )}
        {lead ? (
          <div className="flex flex-col gap-2 @min-[23rem]:gap-3">
            <button
              type="button"
              aria-busy={busyKind === lead.kind || undefined}
              aria-description={lead.detail}
              aria-keyshortcuts={
                lead.shortcut ? shortcutAria(lead.shortcut, props.platform) : undefined
              }
              onClick={() => run(lead.kind, lead.create)}
              aria-disabled={busyKind !== null || undefined}
              className={`group relative flex min-w-0 items-center overflow-hidden rounded-lg transition-colors hover:border-ink/40 @min-[23rem]:h-28 @min-[23rem]:rounded-xl @min-[23rem]:border @min-[23rem]:border-line @min-[23rem]:bg-panel @min-[23rem]:px-4 @lg:h-[clamp(6rem,25vh-4.5rem,8rem)] @lg:px-7 ${ROW_PRESS} ${busyTone(lead.kind)}`}
            >
              {lead.kind === "markdown" ? (
                <span
                  aria-hidden
                  className="absolute inset-0 hidden bg-linear-to-l from-hue-amber/10 via-hue-rust/5 to-transparent dark:from-hue-indigo/30 dark:via-hue-blue/10 @min-[23rem]:block"
                >
                  <span className="absolute inset-y-0 right-0 w-[76%]">
                    <PageLandscape />
                  </span>
                </span>
              ) : (
                <span aria-hidden className="absolute inset-y-0 right-0 hidden w-40 @sm:block">
                  {START_TILE_ART[lead.kind]}
                </span>
              )}
              <span className="relative inline-flex h-10 w-full min-w-0 items-center gap-2.5 rounded-lg bg-accent @min-[23rem]:h-auto @min-[23rem]:w-auto @min-[23rem]:gap-2 px-3 py-2 text-[13px] font-medium text-bg transition-opacity group-hover:opacity-90">
                {lead.kind === "markdown" ? <FilePlus2 size={16} aria-hidden /> : null}
                <span className="truncate">{lead.label}</span>
                {lead.shortcut ? (
                  <kbd
                    aria-hidden
                    className="ml-auto hidden font-sans text-[12px] font-normal @min-[14rem]:block @min-[23rem]:ml-1"
                  >
                    {shortcutText(lead.shortcut, props.platform)}
                  </kbd>
                ) : null}
              </span>
            </button>
            {rest.length > 0 ? (
              <div className="flex flex-col gap-2 @min-[35rem]:flex-row @min-[35rem]:gap-3">
                {rest.map((tile) => (
                  <button
                    key={tile.kind}
                    type="button"
                    aria-label={tile.label}
                    aria-description={tile.detail}
                    aria-busy={busyKind === tile.kind || undefined}
                    onClick={() => run(tile.kind, tile.create)}
                    aria-disabled={busyKind !== null || undefined}
                    className={`flex min-w-0 flex-col overflow-hidden rounded-lg border border-line bg-bg text-left shadow-sm transition-colors hover:border-ink/40 hover:bg-hover @min-[35rem]:flex-1 @min-[35rem]:rounded-xl ${ROW_PRESS} ${busyTone(tile.kind)}`}
                  >
                    <span
                      aria-hidden
                      className={`relative hidden h-18 w-full overflow-hidden border-b border-line bg-current/5 @min-[35rem]:block ${KIND_TONE[tile.kind]}`}
                    >
                      <span className="absolute top-0 left-1/2 h-28 w-40 origin-top -translate-x-1/2 scale-75">
                        {START_TILE_ART[tile.kind]}
                      </span>
                    </span>
                    <span className="flex w-full min-w-0 items-center gap-3 px-3 py-2 @min-[35rem]:items-start @min-[35rem]:gap-2 @min-[35rem]:py-3">
                      <span className="shrink-0 @min-[35rem]:mt-0.5">{tile.glyph}</span>
                      <span className="flex min-w-0 flex-col gap-0.5">
                        <span className="truncate text-[13px] font-medium leading-5 text-ink">
                          {tile.label}
                        </span>
                        <span className="text-[12px] leading-4 text-muted">{tile.detail}</span>
                      </span>
                    </span>
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
        {onDropFiles || onConnectAgent ? (
          <div className="-mt-2 flex flex-wrap justify-center gap-x-4 gap-y-1">
            {onDropFiles ? <DropTarget over={over} onImportFiles={onImportFiles} /> : null}
            {onConnectAgent ? (
              <button
                type="button"
                data-testid="start-connect-agent"
                onClick={onConnectAgent}
                className={QUIET_ACTION}
              >
                <ObjectGlyph kind="agent" size={16} />
                Connect an agent
              </button>
            ) : null}
          </div>
        ) : null}
        {recent.length > 0 ? (
          <section aria-labelledby={recentId}>
            <div className="mb-1 flex items-center justify-between gap-2 border-b border-line pb-1.5">
              <h2 id={recentId} className="text-[13px] font-semibold text-ink">
                Recent
              </h2>
              {findFile}
            </div>
            {/* A row's text starts on the cards' edge and its hover fill hangs outside it. */}
            <ul className="-mx-2">
              {recent.map((file) => {
                const kind = listedFileKind(file.path, file.kind);
                const folder = dirnameOf(file.path);
                const name = fileName(file.path);
                return (
                  <li key={file.path}>
                    <button
                      type="button"
                      aria-label={folder ? `${name} ${folder}` : name}
                      title={file.path}
                      onClick={() => props.onOpen(file.path)}
                      {...middleClick(() => props.onOpen(file.path))}
                      className={`dohc-focus-row flex h-9 w-full items-center gap-3 rounded-md px-2 text-left text-[13px] text-ink transition-colors hover:bg-hover @sm:h-10 ${ROW_PRESS}`}
                    >
                      <FileGlyph
                        kind={kind}
                        icon={file.icon}
                        size={16}
                        className={fileTone(kind)}
                      />
                      <MiddleCutName name={name} />
                      {folder ? (
                        <FolderLabel folder={folder} className="ml-auto max-w-[45%] text-muted" />
                      ) : null}
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        ) : (
          findFile
        )}
        {changedItems.length > 0 && changes ? (
          <section aria-labelledby={changesId} data-testid="start-changes">
            <div className="mb-1 flex items-center justify-between gap-2 border-b border-line pb-2">
              <h2 id={changesId} className="text-[13px] font-semibold text-ink">
                Since you last looked
              </h2>
              <button
                type="button"
                data-testid="home-mark-all-seen"
                onClick={changes.onMarkAllSeen}
                className={`dohc-focus-row -mr-1.5 rounded px-1.5 py-0.5 text-[12px] text-muted transition-colors hover:bg-hover hover:text-ink ${ROW_PRESS}`}
              >
                Mark all seen
              </button>
            </div>
            <ul className="-mx-2">
              {changedItems.map((item) => {
                const fileKind =
                  item.kind === "file"
                    ? listedFileKind(
                        item.openTarget.kind === "moment"
                          ? item.openTarget.path
                          : item.openTarget.kind === "tab"
                            ? item.openTarget.tabPath
                            : item.title,
                        item.fileKind,
                      )
                    : null;
                return (
                  <li key={item.key}>
                    <button
                      type="button"
                      onClick={() => changes.onOpenItem(item)}
                      {...middleClick(() => changes.onOpenItem(item))}
                      className={`dohc-focus-row flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-[13px] text-ink transition-colors hover:bg-hover ${ROW_PRESS}`}
                    >
                      {fileKind ? (
                        <FileGlyph
                          kind={fileKind}
                          icon={item.icon}
                          size={16}
                          className={fileTone(fileKind)}
                        />
                      ) : (
                        <ObjectGlyph
                          kind={item.kind === "app" ? "app" : "collection"}
                          icon={item.icon}
                          size={16}
                          className={KIND_TONE[item.kind === "app" ? "app" : "collection"]}
                        />
                      )}
                      <span
                        className={`min-w-0 truncate ${item.deleted ? "text-muted line-through" : ""}`}
                      >
                        {item.title}
                      </span>
                      {item.subtitle ? (
                        <span className="min-w-0 truncate text-[12px] text-subtle">
                          {item.subtitle}
                        </span>
                      ) : null}
                      <span className="ml-auto max-w-[45%] shrink-0 truncate text-[12px] tabular-nums text-subtle">
                        {item.authorLabel} · {cornerTime(item.recordedAtMs)}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
            {(changes.hasMoreUnknown || changes.moreCount > 0) && changes.onOpenHistory ? (
              <button
                type="button"
                data-testid="home-changes-more"
                onClick={changes.onOpenHistory}
                className={`dohc-focus-row -mx-2 mt-1 flex h-7 items-center rounded-md px-2 text-[12px] text-muted transition-colors hover:bg-hover hover:text-ink ${ROW_PRESS}`}
              >
                {changes.hasMoreUnknown
                  ? "More in History"
                  : `${changes.moreCount} more in History`}
              </button>
            ) : null}
          </section>
        ) : null}
        {hasObjects ? (
          <section aria-labelledby={objectsId} data-testid="start-objects">
            <h2
              id={objectsId}
              className="mb-1 border-b border-line pb-2 text-[13px] font-semibold text-ink"
            >
              Apps and Collections
            </h2>
            <div className="mt-2 grid grid-cols-1 items-start gap-2 @sm:grid-cols-2">
              {props.apps?.map((app) => (
                <div
                  key={app.tabPath}
                  role="group"
                  aria-label={app.name}
                  className="min-w-0 rounded-lg border border-line"
                >
                  <button
                    type="button"
                    title={app.summary ? `${app.name}\n${app.summary}` : app.name}
                    onClick={() => props.onOpen(app.tabPath)}
                    {...middleClick(() => props.onOpen(app.tabPath))}
                    className={`dohc-focus-row flex min-h-12 w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] text-ink transition-colors hover:bg-hover ${ROW_PRESS}`}
                  >
                    <AppIconTile root={app.root ?? app.tabPath} label={app.name} icon={app.icon} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium leading-4">{app.name}</span>
                      {app.summary ? (
                        <span className="mt-0.5 block truncate text-[12px] leading-4 text-muted">
                          {app.summary}
                        </span>
                      ) : null}
                    </span>
                  </button>
                  {app.collections?.length ? (
                    <div className="mx-1 border-t border-line">
                      {app.collections.map((c) => (
                        <div key={c.tabPath} className="flex items-center">
                          {collectionButton(c, true)}
                          {props.onPair && (
                            <button
                              type="button"
                              aria-label={`Open ${app.name} with ${c.name}`}
                              title={`Open ${app.name} with ${c.name}`}
                              className="flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-xs text-muted hover:bg-hover hover:text-ink"
                              onClick={() => props.onPair?.(app.tabPath, c.tabPath)}
                            >
                              <Columns2 size={14} aria-hidden />
                              Open together
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              ))}
              {props.collections?.map((c) => collectionButton(c))}
            </div>
          </section>
        ) : null}
      </div>
    </div>
  );
}

function hasFiles(event: DragEvent): boolean {
  return Array.from(event.dataTransfer.types).includes("Files");
}

// Files dropped anywhere on the start surface land at the workspace root, as
// on the Explorer's empty space.
function DropTarget(props: { over: boolean; onImportFiles?: () => void }) {
  const tone = `${QUIET_ACTION} ${props.over ? "bg-hover text-ink" : ""}`;
  if (props.onImportFiles) {
    return (
      <button type="button" data-testid="start-drop" onClick={props.onImportFiles} className={tone}>
        <Upload size={16} aria-hidden />
        {props.over ? "Drop to add files" : "Add files"}
      </button>
    );
  }
  return (
    <div data-testid="start-drop" className={tone}>
      <Upload size={16} aria-hidden />
      {props.over ? "Drop to add files" : "Drop files here to add them"}
    </div>
  );
}
