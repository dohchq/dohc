import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import { isSharedWithMePath } from "@dohc/workspace-contracts/workspace-paths";
import { File, FolderOpen, Headphones, ImagePlus, Video } from "lucide-react";
import { memo, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { LargeFileSync } from "../../ipc/bridgeContract";
import { largeFileNote } from "./largeFileSyncWords";
import { revealInFileManagerLabel } from "../../workspaces/explorerMenu";
import { bridge } from "../bridge";
import { documentVersionKey } from "../documentVersionKey";
import { assetUrl } from "../editor/imageSrc";
import { NoteName } from "../editor/FirstLine";
import { PrivatePaper, type PaperSource } from "../editor/useSlipHost";
import type { HeadingTarget, PageEditor, ScrollTarget } from "../MarkdownView";
import { MediaFile } from "../MediaFile";
import { ImageView } from "../ImageView";
import { useOrphanedDrafts } from "../orphanedDrafts";
import { basenameOf, isHtmlPath } from "../path";
import { NO_REFRESH_CAUSES, type RefreshCauses } from "../refreshCauses";
import { useRequestSequence } from "../useRequestSequence";
import { CanvasReadable, useOpenNear } from "./openNear";
import { useSeenFile } from "./seenFile";
import { chatFileLook } from "../workbench/chatFileLook";
import type { PathAllows } from "../shell/pathAllows";
import { canvasPages, sameStringList } from "./canvasPages";
import { DocumentPreview } from "./DocumentPreview";
import { OfficeActions } from "./OfficeEditor";
import { CanvasFileInspector } from "./useHtmlAppCheck";
import type { CanvasContext } from "./types";
import { WidgetActions } from "./WidgetSettings";

// What a file widget reads of its canvas. A received share's canvas has no Room or settings.
export type FileContext = Pick<
  CanvasContext,
  | "workspaceId"
  | "files"
  | "folders"
  | "canvasTitles"
  | "open"
  | "openToEditFor"
  | "report"
  | "notice"
  | "sharePath"
  | "mountContentEpoch"
  | "versionEpoch"
>;

type Props = {
  ctx: FileContext;
  path: string;
  revision: number;
  // What this window may do with the file. Left out: the home's own file.
  allows?: PathAllows;
  // A received share's own refresh signals. Left out: built from the canvas revision.
  refreshCauses?: RefreshCauses;
  accessEnded?: boolean;
  onSwitchAccount?: () => void;
  onEditorReady?: (page: PageEditor | null) => void;
  // Where a link that opened this Page lands.
  headingTarget?: HeadingTarget;
  // Where a Search match that opened this file lands, until it says it has landed.
  scrollTarget?: ScrollTarget;
  onScrollConsumed?: (nonce: number) => void;
  // The file is over 10 MB, and other computers don't have it yet.
  sync?: LargeFileSync;
  // The caller already follows the file's changes for its widget.
  followed?: boolean;
};

type Listing = FileContext["files"];

// Cards share immutable listing snapshots. Compare each pair once without keeping either alive.
const markdownComparisons = new WeakMap<Listing, WeakMap<Listing, boolean>>();

function sameMarkdownFiles(a: Listing, b: Listing) {
  if (a === b) return true;
  let comparisons = markdownComparisons.get(a);
  if (!comparisons) {
    comparisons = new WeakMap();
    markdownComparisons.set(a, comparisons);
  }
  const cached = comparisons.get(b);
  if (cached !== undefined) return cached;
  const same = compareMarkdownFiles(a, b);
  comparisons.set(b, same);
  return same;
}

function compareMarkdownFiles(a: Listing, b: Listing) {
  let i = 0;
  let j = 0;
  for (;;) {
    while (i < a.length && fileKindForPath(a[i]!.path).displayKind !== "markdown") i += 1;
    while (j < b.length && fileKindForPath(b[j]!.path).displayKind !== "markdown") j += 1;
    if (i === a.length || j === b.length) return i === a.length && j === b.length;
    if (a[i]!.path !== b[j]!.path || a[i]!.kind !== b[j]!.kind) return false;
    i += 1;
    j += 1;
  }
}

// Re-render only for what a file reads, not for every desk revision, title or settings change.
const sameFile = (a: Props, b: Props) =>
  a.path === b.path &&
  a.revision === b.revision &&
  a.allows === b.allows &&
  a.refreshCauses === b.refreshCauses &&
  a.accessEnded === b.accessEnded &&
  a.onSwitchAccount === b.onSwitchAccount &&
  a.onEditorReady === b.onEditorReady &&
  a.headingTarget === b.headingTarget &&
  a.scrollTarget === b.scrollTarget &&
  a.onScrollConsumed === b.onScrollConsumed &&
  (
    [
      "workspaceId",
      "mountContentEpoch",
      "versionEpoch",
      "report",
      "notice",
      "open",
      "sharePath",
      "openToEditFor",
    ] as const
  ).every((key) => a.ctx[key] === b.ctx[key]) &&
  (fileKindForPath(b.path).displayKind !== "markdown" ||
    (a.ctx.canvasTitles === b.ctx.canvasTitles &&
      sameStringList(a.ctx.folders, b.ctx.folders) &&
      sameMarkdownFiles(a.ctx.files, b.ctx.files)));

export const CanvasFile = memo(function CanvasFile({
  ctx,
  path,
  revision,
  allows,
  refreshCauses,
  accessEnded,
  onSwitchAccount,
  onEditorReady,
  headingTarget,
  scrollTarget,
  onScrollConsumed,
  followed,
}: Props) {
  const { workspaceId, files, open, openToEditFor } = ctx;
  const kind = fileKindForPath(path).displayKind;
  const mount = ctx.mountContentEpoch ?? 0;
  const version = ctx.versionEpoch ?? 0;
  const own = useMemo<RefreshCauses>(
    () => ({ ...NO_REFRESH_CAUSES, version, history: revision, mount }),
    [version, revision, mount],
  );
  const causes = refreshCauses ?? own;
  const media = kind === "audio" || chatFileLook(path) === "video";
  const sharedMedia = media && !!refreshCauses;
  // Shared players report the same token they read to decide whether to reload.
  useSeenFile(workspaceId, sharedMedia || followed ? null : path, causes);
  const onOpenToEdit = useMemo(() => openToEditFor?.(path), [openToEditFor, path]);
  const onOpenPath = useCallback(
    (next: string, heading?: HeadingTarget) =>
      open({ kind: "file", path: next }, undefined, undefined, undefined, heading),
    [open],
  );
  const { folders, canvasTitles } = ctx;
  const pages = useMemo(
    () => (kind === "markdown" ? canvasPages(files, folders, path, canvasTitles) : undefined),
    [files, folders, path, canvasTitles, kind],
  );
  if (/\.(docx?|xlsx?|pptx|pdf)$/i.test(path))
    return <DocumentPreview workspaceId={workspaceId} path={path} revision={revision} />;
  if (media) {
    const player = (url: string) => (
      <Player key={url} ctx={ctx} path={path} url={url} audio={kind === "audio"} />
    );
    if (sharedMedia)
      return (
        <MediaFile
          key={documentVersionKey(workspaceId, path, refreshCauses.version)}
          workspaceId={workspaceId}
          path={path}
          revision={revision}
        >
          {player}
        </MediaFile>
      );
    return player(assetUrl(workspaceId, path) + "?v=" + revision);
  }
  if (/\.(avif|bmp)$/i.test(path))
    return <ImageView path={path} url={assetUrl(workspaceId, path) + "?v=" + revision} />;
  if (kind === "binary") return <FileDetails ctx={ctx} path={path} />;
  return (
    <CanvasFileInspector
      workspaceId={workspaceId}
      path={path}
      siteRevision={revision}
      autoFocus={false}
      onEditorReady={onEditorReady}
      onButtonError={ctx.report}
      {...(onSwitchAccount ? { onSwitchAccount } : {})}
      onButtonNotice={ctx.notice}
      knownMarkdownFiles={pages}
      refreshCauses={causes}
      onOpenPath={onOpenPath}
      {...(headingTarget ? { headingTarget } : {})}
      {...(scrollTarget ? { scrollTarget } : {})}
      {...(onScrollConsumed ? { onScrollConsumed } : {})}
      {...(allows ? { allows } : {})}
      {...(accessEnded ? { accessEnded } : {})}
      {...(ctx.sharePath ? { onSharePath: ctx.sharePath } : {})}
      {...(onOpenToEdit ? { onOpenToEdit } : {})}
    />
  );
}, sameFile);

function useRevealFile(ctx: FileContext, path: string) {
  const requests = useRequestSequence([ctx.workspaceId, path]);
  return function reveal() {
    const token = requests.next();
    void bridge()
      .revealExplorerPath({ workspaceId: ctx.workspaceId, path })
      .catch((error) => {
        if (requests.isCurrent(token))
          ctx.report("Could not show this file in its folder.", error, reveal);
      });
  };
}

// Only the home's file widgets have this menu. Previews and received canvases render CanvasFile directly.
// `inUse` opens the file even while its card is out of view. `showing`: see `useOpenNear`. An open file
// never closes again, so it keeps its edits, undo and cursor.
export function FileWidget({
  inUse,
  showing,
  onTryPicture,
  paper,
  onNoteName,
  ...props
}: Props & {
  inUse: boolean;
  showing: boolean;
  onTryPicture?: () => void;
  paper?: PaperSource;
  onNoteName?: (name: string) => void;
}) {
  const { ctx, path } = props;
  const reveal = useRevealFile(ctx, path);
  // The title someone gave the page comes before its first line.
  const hearName = useMemo(() => {
    if (!onNoteName) return null;
    const parts = { title: "", line: "" };
    return (part: "title" | "line", text: string) => {
      parts[part] = text;
      onNoteName(parts.title || parts.line);
    };
  }, [onNoteName]);
  const [opened, setOpened] = useState(typeof IntersectionObserver === "undefined");
  const onOpen = useCallback(() => setOpened(true), []);
  if (!opened && (inUse || isHtmlPath(path))) setOpened(true);
  // Followed from here, so the canvas can count and point to a change in a file that is not open yet.
  const { versionEpoch = 0, mountContentEpoch = 0 } = ctx;
  const office = !isSharedWithMePath(path) && /\.(docx|xlsx|pptx)$/i.test(path);
  useSeenFile(ctx.workspaceId, path, `${versionEpoch}:${props.revision}:${mountContentEpoch}`);
  return (
    <>
      {!isSharedWithMePath(path) && (
        <WidgetActions
          items={[
            ...(onTryPicture
              ? [
                  {
                    id: "try-picture",
                    label: "Try another picture",
                    icon: <ImagePlus size={15} />,
                    onSelect: onTryPicture,
                  },
                ]
              : []),
            {
              id: "reveal",
              label: revealInFileManagerLabel(window.dohcDesktop?.platform),
              icon: <FolderOpen size={15} />,
              onSelect: reveal,
            },
          ]}
        />
      )}
      {props.sync && <p className="cv-file-sync">{largeFileNote(props.sync)}</p>}
      {opened && office && <OfficeActions ctx={ctx} path={path} />}
      {opened ? (
        <PrivatePaper.Provider value={paper ?? null}>
          <NoteName.Provider value={hearName}>
            <CanvasFile {...props} followed />
          </NoteName.Provider>
        </PrivatePaper.Provider>
      ) : (
        <WaitingFile workspaceId={ctx.workspaceId} path={path} showing={showing} onOpen={onOpen} />
      )}
    </>
  );
}

// Stands in for a file until its card is first near the screen.
function WaitingFile(props: {
  workspaceId: string;
  path: string;
  showing: boolean;
  onOpen: () => void;
}) {
  const { workspaceId, path, showing, onOpen } = props;
  const card = useRef<HTMLDivElement>(null);
  const page = fileKindForPath(path).displayKind === "markdown";
  // Zoomed out too far to read, a page stays closed. Pictures and other files still say something.
  const readable = useContext(CanvasReadable) || !page;
  useOpenNear(card, showing, readable, onOpen);
  const unsaved = useOrphanedDrafts(workspaceId, path).length > 0;
  useLayoutEffect(() => {
    if (unsaved) onOpen();
  }, [unsaved, onOpen]);
  return (
    <div ref={card} className="cv-waiting" data-cv-waiting="" onDragEnter={onOpen}>
      <span className="sr-only">Not open yet. Opens when you go to it.</span>
      {page && <div className="cv-waiting-text" aria-hidden />}
    </div>
  );
}

function FileDetails({ ctx, path, retry }: Pick<Props, "ctx" | "path"> & { retry?: () => void }) {
  const name = basenameOf(path);
  const Icon = retry ? (chatFileLook(path) === "video" ? Video : Headphones) : File;
  const reveal = useRevealFile(ctx, path);
  return (
    <div className="cv-empty overflow-auto px-4 py-3">
      <Icon size={26} strokeWidth={1.6} aria-hidden />
      <strong className="max-w-full font-medium text-ink wrap-anywhere">{name}</strong>
      {retry && <span role="alert">Could not play this file.</span>}
      <div className="flex flex-wrap justify-center">
        {retry && (
          <button type="button" className="cv-btn" onClick={retry}>
            Try again
          </button>
        )}
        <button type="button" className="cv-btn" onClick={reveal}>
          <FolderOpen size={15} aria-hidden /> Show in folder
        </button>
      </div>
    </div>
  );
}

function Player({
  ctx,
  path,
  url,
  audio,
}: Pick<Props, "ctx" | "path"> & { url: string; audio: boolean }) {
  const [failed, fail] = useState(false);
  const [retry, retrying] = useState(0);
  const element = useRef<HTMLMediaElement | null>(null);
  useLayoutEffect(() => {
    const player = element.current;
    if (!player || failed) return;
    const release = () => {
      if (!player.hasAttribute("src")) return;
      player.pause();
      player.removeAttribute("src");
      player.load();
    };
    const sync = () => {
      if (document.hidden || player.closest("[hidden],[inert]")) release();
      else if (!player.hasAttribute("src")) player.src = url + "&r=" + retry;
    };
    const visibility = new MutationObserver(sync);
    for (let node = player.parentElement; node; node = node.parentElement)
      visibility.observe(node, { attributeFilter: ["hidden", "inert"] });
    document.addEventListener("visibilitychange", sync);
    sync();
    return () => {
      visibility.disconnect();
      document.removeEventListener("visibilitychange", sync);
      release();
    };
  }, [url, failed, retry]);

  if (failed)
    return (
      <FileDetails
        ctx={ctx}
        path={path}
        retry={() => {
          retrying((n) => n + 1);
          fail(false);
        }}
      />
    );
  const name = basenameOf(path);
  const attributes = {
    controls: true,
    preload: "metadata",
    "aria-label": name,
    ref: (node: HTMLMediaElement | null) => {
      element.current = node;
    },
    onError: () => {
      if (element.current?.hasAttribute("src")) fail(true);
    },
  };
  if (!audio)
    return <video {...attributes} playsInline className="h-full min-h-0 w-full object-contain" />;
  return (
    <div className="cv-empty overflow-auto p-4">
      <Headphones size={25} strokeWidth={1.6} aria-hidden />
      <span className="max-w-full wrap-anywhere">{name}</span>
      <audio {...attributes} className="w-full max-w-sm shrink-0" />
    </div>
  );
}
