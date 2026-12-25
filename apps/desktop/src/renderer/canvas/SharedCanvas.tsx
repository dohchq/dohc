import { canvasBackground } from "@dohc/workspace-contracts/canvas";
import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
import {
  AppWindow,
  Globe,
  History,
  LockKeyhole,
  MessageCircle,
  Play,
  Square,
  Table2,
} from "lucide-react";
import {
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  browserCardSource,
  canvasFolder,
  isBrowserCard,
  isKnownCard,
  isWorkCard,
  sharedSource,
  type Layout,
  workReferences,
  type SharedList,
} from "../../canvasLayout";
import { placement } from "../../canvasPlacement";
import type { WorkspaceFileEntry } from "../../ipc/bridgeContract";
import { documentCollectionFolder } from "../collections/useCreateCollectionRecord";
import type { HeadingTarget } from "../MarkdownView";
import { basenameOf } from "../path";
import { useReducedMotion } from "../useReducedMotion";
import type { RefreshCauses } from "../refreshCauses";
import type { PathAllows } from "../shell/pathAllows";
import { LazySharedCanvasList } from "../shell/lazyViews";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { CanvasFileIcon } from "./CanvasArtwork";
import { backgroundPictureUrl, CanvasBackground } from "./CanvasBackground";
import { CanvasFile, type FileContext } from "./CanvasFile";
import { CanvasStage, type CanvasStageHandle } from "./CanvasStage";
import { AccountGate } from "../AccountGate";
import { CanvasZoom } from "./CanvasZoom";
import { useCanvasListChanges, type CanvasListChangeReports } from "./canvasListChanges";
import { sourceName } from "./canvasReport";
import { readLayout, resolveCards } from "./canvasStore";
import { SharedCanvasApp } from "./SharedCanvasApp";
import { SharedRoomPanel } from "./SharedRoomPanel";
import { isActionRefused, readError } from "../../ipc/errorWords";
import { RetryRow } from "../ui/controls";
import { bridge } from "../bridge";
import { keepSeenCanvases, seenShare, useSeenCanvas, useStandIns } from "./seen";
import { useSeenStart } from "./CanvasBrowser";
import { SeenFolder } from "./seenFile";
import type { Camera, Placement, Report, Source } from "./types";
import { CanvasHistory } from "./CanvasHistory";
import { useSharedMoves } from "./useSharedMoves";
import "./shell.css";

type Props = {
  // The received share's own copy. Nothing here opens it as a home.
  workspaceId: string;
  canvasId: string;
  files: readonly WorkspaceFileEntry[];
  folders: readonly string[];
  // Who the share is for. Null while it shows a saved version, which says nothing about changes.
  viewer: string | undefined | null;
  // Moves when a pull or a version change may have changed what the canvas shows.
  revision: number;
  // Moves on every manual Refresh, sign-in and changed level, and soon after files change: the Room
  // and apps check their access again.
  checks: number;
  // Moves with it except as files change, so a list reads its grant again. Each read counts against
  // the few requests the owner's server gives this person and their agent for a list.
  listRevision: number;
  // When what last moved it began.
  listSince: number;
  // Moves soon after files change. A list that couldn't be shown reads again.
  looked: number;
  // Whether the owner's server knows this person now.
  signedIn: boolean;
  // What the server last said each list gives this person, by its id. A list whose entry changes reads again.
  listGrants: ReadonlyMap<string, string>;
  // Moves when following the canvas's Room failed, or works again.
  roomChecks: number;
  // What the share's own Files view refreshes on, and whether access ended.
  refreshCauses: RefreshCauses;
  accessEnded: boolean;
  allowsFor: (path: string) => PathAllows;
  // Whether this person has Edit on the canvas itself, so may move its widgets.
  canArrange: boolean;
  // Brings the owner's latest copy in now.
  pull: () => Promise<unknown>;
  // `heading`: the section a link names, where the file opens.
  onOpenFile: (path: string, heading?: HeadingTarget) => void;
  // The Document Collections this share includes. A file widget on one's
  // definition shows its records. Any other file shows as itself.
  collectionFolders: readonly string[];
  renderCollection: (folder: string) => ReactNode;
  report: Report;
  notice: (message: string, undo?: () => void) => void;
  // Where a granted list's changes report once its card has closed.
  changeReports: CanvasListChangeReports;
};

const ICONS = { room: MessageCircle, app: AppWindow, browser: Globe, table: Table2 };
// Widgets a shared canvas doesn't open. A web page would load in this
// person's signed-in browser.
const LATER: Record<"room" | "browser", string> = {
  room: "This Room isn't open to you now.",
  browser: "Web pages don't open in shared canvases.",
};

// A received canvas. It reads the layout and looks up the widgets' sources in the
// share's copy, and writes to neither. A person with Edit moves and resizes the
// widgets open to them by asking the server, which changes the owner's layout.
/** A web page in a received canvas shows only its address. */
function SharedAddress({ source }: { source: { url: string; profile: string } }) {
  useSeenStart(source);
  return <p className="wrap-anywhere select-text">{source.url}</p>;
}

export function SharedCanvas(props: Props) {
  const { workspaceId, canvasId, files, folders, revision, allowsFor, onOpenFile } = props;
  const { checks, listRevision, listSince, looked, signedIn, listGrants, roomChecks } = props;
  const { refreshCauses, accessEnded, report, notice, changeReports } = props;
  const { canArrange, pull, viewer } = props;
  const { collectionFolders, renderCollection } = props;
  const collectionAt = useCallback(
    (path: string) => {
      const folder = documentCollectionFolder(path);
      return folder !== null && collectionFolders.includes(folder) ? folder : null;
    },
    [collectionFolders],
  );
  const session = useWorkspaceSession();
  // The newest layout read, there before it renders.
  const saved = useRef<Layout | null>(null);
  const canvas = useWorkspaceQuery(session, {
    key: `shared-canvas:${canvasId}`,
    manual: true,
    load: async (signal) => {
      const { layout } = await readLayout(workspaceId, canvasId);
      const references = workReferences(layout.cards);
      const sources = references.length
        ? await resolveCards(workspaceId, references, new Map(), sharedSource)
        : new Map<string, Source | SharedList>();
      if (!signal.aborted) saved.current = layout;
      return { layout, sources };
    },
  });
  const retry = canvas.retry;
  const reading = useRef<Promise<void>>(Promise.resolve());
  const reread = useCallback(() => (reading.current = retry()), [retry]);
  // A pull lists the files again, and can bring a new layout or sources.
  useEffect(() => void reread(), [reread, files, revision]);
  useEffect(() => {
    if (canvas.error)
      report(
        "dohc could not show this canvas.",
        canvas.error,
        () => void reread(),
        "shared-canvas",
      );
  }, [canvas.error, report, reread]);
  // Changing a granted list's records needs Edit on the share, while access lasts.
  const writable = allowsFor(canvasFolder(canvasId)).editable && !accessEnded;
  const [history, showHistory] = useState(false);
  useEffect(() => {
    if (!writable) showHistory(false);
  }, [writable]);
  // A granted list's changes report here, and go only while this person may make them.
  useCanvasListChanges(workspaceId, writable, changeReports);

  const stage = useRef<CanvasStageHandle>(null);
  // Widgets whose move was refused, which shake once they are back in their place.
  const [sentBack, setSentBack] = useState<readonly string[]>([]);
  useEffect(() => void stage.current?.refuse(sentBack), [sentBack]);
  const onScreen = useRef<readonly Placement[]>([]);
  const { held, move } = useSharedMoves({
    enabled: canArrange,
    shownBounds: (id) => onScreen.current.find((card) => card.id === id)?.bounds,
    savedBounds: (id) => saved.current?.cards.filter(isKnownCard).find((c) => c.id === id)?.bounds,
    send: async (moves) =>
      (await bridge().moveSharedWidgets({ workspaceId, canvasId, moves })).moved,
    refresh: async () => {
      await pull();
      const before = saved.current;
      void reread();
      // A pull that changed the canvas starts its own read, which replaces this one.
      let read;
      do await (read = reading.current);
      while (read !== reading.current);
      if (saved.current === before) throw new Error("The canvas could not be read again.");
    },
    onChanged: (ids) => {
      report("This widget changed before your move was saved. Move it again if you still want to.");
      setSentBack(ids);
    },
    onFailed: (error, ids) => {
      report("dohc could not move this widget.", error);
      if (isActionRefused(error)) setSentBack(ids);
    },
    onDropped: (ids, error) => {
      if (error === undefined || isActionRefused(error)) setSentBack(ids);
    },
  });

  const value = canvas.value;
  const { cards, lists, apps } = useMemo(() => {
    const lists = new Map<string, SharedList>();
    const apps = new Map<string, string>();
    const cards = (value?.layout.cards ?? []).filter(isKnownCard).map((card) => {
      if (isBrowserCard(card)) return placement(card, browserCardSource(card));
      if (card.reference === "room") return placement(card, { kind: "room" });
      const source = value?.sources.get(card.reference);
      if (!source || source.kind === "app") apps.set(card.id, card.reference);
      if (source?.kind !== "list") return placement(card, source);
      lists.set(card.id, { ...source, ...(isWorkCard(card) && { view: card.view }) });
      return placement(card, undefined);
    });
    return { cards, lists, apps };
  }, [value]);
  const placements = useMemo(
    () =>
      cards.map((card) => {
        const bounds = held.get(card.id);
        return bounds ? { ...card, bounds } : card;
      }),
    [cards, held],
  );
  useLayoutEffect(() => {
    onScreen.current = placements;
  }, [placements]);
  const seenIn = viewer === null ? null : seenShare(workspaceId, viewer);
  const seen = useSeenCanvas(workspaceId, seenIn, canvasId);
  useStandIns(workspaceId, seenIn);
  useEffect(() => {
    keepSeenCanvases(workspaceId, new Set([canvasId]));
  }, [workspaceId, canvasId]);
  useEffect(() => {
    if (value) seen.keep(new Set(value.layout.cards.map((card) => card.id)));
  }, [seen, value]);
  const [available, setAvailable] = useState(new Map<string, string>());
  const mark = useCallback((id: string, reference: string | null) => {
    setAvailable((previous) => {
      const next = new Map(previous);
      if (reference) next.set(id, reference);
      else next.delete(id);
      return next;
    });
  }, []);
  // The canvas's Room, under its own chat grant, asked again on each refresh
  // until access to the canvas ends.
  const hasRoom = placements.some(({ source }) => source?.kind === "room");
  const room = useWorkspaceQuery(session, {
    key: "shared-room",
    manual: true,
    load: async () => (await bridge().sharedRoom({ workspaceId })).room,
  });
  const askRoom = room.retry;
  useEffect(() => {
    if (hasRoom && !accessEnded) void askRoom();
  }, [askRoom, hasRoom, checks, roomChecks, accessEnded]);
  // A failed check holds until a later one succeeds, so a Try again posts nothing meanwhile.
  const [failure, setFailure] = useState<unknown>(null);
  useEffect(() => {
    if (room.error) setFailure(room.error);
    else if (!room.pending) setFailure(null);
  }, [room.error, room.pending]);
  const failed = room.error ?? failure;
  // Why the Room couldn't be checked just now. Until it can, nothing posts in it.
  const unchecked =
    hasRoom && failed ? (readError(failed).words ?? "dohc could not check this Room.") : null;
  const checked = hasRoom ? room.value : null;
  const linked = useMemo(
    () => (checked && unchecked ? { ...checked, access: "read-only" as const } : checked),
    [checked, unchecked],
  );
  // Only what opens here moves. The server refuses the rest.
  const canMove = useCallback(
    (id: string) => {
      const source = cards.find((card) => card.id === id)?.source;
      if (source?.kind === "room") return checked != null;
      const app = apps.get(id);
      return (
        source?.kind === "file" || lists.has(id) || (app !== undefined && available.get(id) === app)
      );
    },
    [cards, lists, apps, available, checked],
  );
  const roomUnchecked = unchecked ? (
    <RetryRow testId="shared-room-unchecked" onRetry={() => void askRoom()}>
      {unchecked}
    </RetryRow>
  ) : null;
  const [titles, setTitles] = useState<Record<string, string>>({});
  const zoomLabel = useRef<HTMLButtonElement>(null);
  const camera = useRef<Camera>({ x: 0, y: 0, zoom: 1 });
  const fitted = useRef(false);
  useLayoutEffect(() => {
    if (fitted.current || !placements.length) return;
    fitted.current = true;
    stage.current?.restore(null);
  }, [placements]);
  const [focused, setActive] = useState<string | null>(null);
  const [opened, setExpanded] = useState<string | null>(null);
  // The owner can remove a widget while it's focused or expanded here.
  const shown = (id: string | null) => (placements.some((p) => p.id === id) ? id : null);
  const active = shown(focused);
  const expanded = shown(opened);
  // Forget it too, so the owner undoing the removal doesn't reopen it here.
  useEffect(() => {
    if (focused !== active) setActive(null);
    if (opened !== expanded) setExpanded(null);
  }, [focused, active, opened, expanded]);

  const ctx = useMemo<FileContext>(
    () => ({
      workspaceId,
      files,
      folders,
      report,
      notice,
      // A link in a page opens its file in Files, at the section it names.
      open: (source, _at, _intent, _hold, heading) => {
        const first = Array.isArray(source) ? source[0] : source;
        if (first?.kind === "file") onOpenFile(first.path, heading);
      },
    }),
    [workspaceId, files, folders, report, notice, onOpenFile],
  );
  const renderTitle = useCallback(
    ({ id, source }: Placement) => {
      if (lists.has(id))
        return (
          <span className="cv-heading">
            <Table2 size={16} />
            <span>{titles[id] ?? ""}</span>
          </span>
        );
      if (!source && apps.has(id) && available.get(id) === apps.get(id))
        return (
          <span className="cv-heading">
            <AppWindow size={16} />
            <span>Shared app</span>
          </span>
        );
      if (!source)
        return (
          <span className="cv-heading">
            <LockKeyhole size={16} />
            <span>Not shared</span>
          </span>
        );
      const collection = source.kind === "file" ? collectionAt(source.path) : null;
      if (collection !== null)
        return (
          <span className="cv-heading">
            <Table2 size={16} />
            <span>{basenameOf(collection)}</span>
          </span>
        );
      if (source.kind === "file")
        return (
          <span className="cv-heading">
            <CanvasFileIcon path={source.path} />
            <span>{fileDisplayName(source.path)}</span>
          </span>
        );
      const Icon = ICONS[source.kind];
      return (
        <span className="cv-heading">
          <Icon size={16} />
          <span>{sourceName(source)}</span>
        </span>
      );
    },
    [apps, available, collectionAt, lists, titles],
  );
  const renderBody = useCallback(
    ({ id, source, bounds }: Placement) => {
      const list = lists.get(id);
      if (list)
        return (
          <AccountGate pending={<p role="status">Opening list…</p>}>
            <Suspense fallback={<p role="status">Opening list…</p>}>
              <LazySharedCanvasList
                workspaceId={workspaceId}
                placementId={id}
                datasetId={list.datasetId}
                tableId={list.tableId}
                view={list.view}
                writable={writable}
                compact={expanded !== id && bounds.width < 520}
                revision={listRevision}
                since={listSince}
                looked={looked}
                grant={listGrants.get(list.datasetId)}
                follows={signedIn && !accessEnded}
                report={report}
                onTitle={(title) =>
                  setTitles((old) => (old[id] === title ? old : { ...old, [id]: title }))
                }
              />
            </Suspense>
          </AccountGate>
        );
      const reference = apps.get(id);
      if (reference && !accessEnded)
        return (
          <SharedCanvasApp
            key={reference}
            workspaceId={workspaceId}
            placementId={id}
            reference={reference}
            knownApp={source?.kind === "app"}
            revision={checks}
            mark={mark}
          />
        );
      // Once access ends, the Room is closed whatever its last check said.
      if (source?.kind === "room" && !accessEnded) {
        if (linked)
          return (
            <SharedRoomPanel
              key={JSON.stringify([
                workspaceId,
                canvasId,
                linked.recipientUserId,
                linked.roomShareId,
                linked.channelWireId,
              ])}
              viewWorkspaceId={workspaceId}
              folder={canvasFolder(canvasId)}
              room={linked}
              {...(roomUnchecked ? { unchecked: roomUnchecked } : {})}
              onError={report}
            />
          );
        if (roomUnchecked) return <div className="cv-empty px-4">{roomUnchecked}</div>;
        if (room.pending)
          return (
            <p role="status" className="cv-empty">
              Opening Room…
            </p>
          );
      }
      const collection = source?.kind === "file" ? collectionAt(source.path) : null;
      if (source?.kind === "file" && collection !== null)
        return (
          <div className="cv-file">
            <SeenFolder
              workspaceId={workspaceId}
              schemaPath={source.path}
              files={files}
              revision={refreshCauses}
            />
            {renderCollection(collection)}
          </div>
        );
      return source?.kind === "file" ? (
        <div className="cv-file">
          <CanvasFile
            ctx={ctx}
            path={source.path}
            revision={revision}
            allows={allowsFor(source.path)}
            refreshCauses={refreshCauses}
            accessEnded={accessEnded}
          />
        </div>
      ) : (
        <div className="cv-empty px-4">
          <p>
            {source && source.kind !== "table" && source.kind !== "app"
              ? LATER[source.kind]
              : "This item isn't part of this share."}
          </p>
          {source?.kind === "browser" && <SharedAddress source={source} />}
        </div>
      );
    },
    [
      ctx,
      revision,
      checks,
      listRevision,
      listSince,
      looked,
      signedIn,
      listGrants,
      allowsFor,
      collectionAt,
      renderCollection,
      refreshCauses,
      accessEnded,
      apps,
      mark,
      lists,
      writable,
      expanded,
      workspaceId,
      report,
      linked,
      room.pending,
      roomUnchecked,
      canvasId,
    ],
  );

  const reduced = useReducedMotion();
  const found = useMemo(
    () =>
      canvasBackground(
        canvasFolder(canvasId),
        new Set(files.flatMap((file) => (file.kind === "file" ? [file.path] : []))),
      ),
    [files, canvasId],
  );
  const page = found?.page;
  // Someone else's code waits for this person to start it, each time they open
  // the canvas and each time it changes, is deleted or their access ends.
  const [playing, setPlaying] = useState(false);
  const stopPlaying = useCallback(() => setPlaying(false), []);
  const playable = !!page && !accessEnded;
  useEffect(() => {
    if (!playable) stopPlaying();
  }, [playable, stopPlaying]);
  const picture =
    found?.picture && backgroundPictureUrl(workspaceId, found.picture, String(revision));
  const background = useMemo(
    () =>
      page || picture ? (
        <CanvasBackground
          workspaceId={workspaceId}
          picture={picture}
          page={page}
          pageRevision={String(revision)}
          play={playing && playable}
          onScreen={!expanded}
          onReplaced={stopPlaying}
          report={report}
        />
      ) : undefined,
    [workspaceId, picture, page, revision, playing, playable, expanded, stopPlaying, report],
  );

  return (
    <div
      className="cv-shared"
      role="region"
      aria-labelledby={`cv-shared-${canvasId}`}
      data-cv-backdrop={background && (page ? "live" : "still")}
    >
      <h2 id={`cv-shared-${canvasId}`} className="cv-shared-title">
        {value?.layout.title ?? "Canvas"}
      </h2>
      {value && (
        <div className="cv-shared-actions">
          {playable && !reduced && !expanded && (
            <button type="button" className="cv-btn" onClick={() => setPlaying(!playing)}>
              {playing ? <Square size={15} aria-hidden /> : <Play size={15} aria-hidden />}
              {playing ? "Stop background" : "Play background"}
            </button>
          )}
          {writable && (
            <button type="button" className="cv-btn" onClick={() => showHistory(true)}>
              <History size={15} aria-hidden /> History
            </button>
          )}
        </div>
      )}
      {value && writable && history && (
        <CanvasHistory
          close={() => showHistory(false)}
          ctx={{ ...ctx, folder: canvasFolder(canvasId), title: value.layout.title }}
        />
      )}
      {value ? (
        <CanvasStage
          ref={stage}
          background={background}
          placements={placements}
          seen={seen}
          camera={camera.current}
          zoomLabel={zoomLabel}
          activeId={active}
          expandedId={expanded}
          onCamera={(next) => void (camera.current = next)}
          onFocus={setActive}
          onExpand={(id) => setExpanded(expanded === id ? null : id)}
          {...(canArrange ? { onMove: move, canMove } : {})}
          tabs={false}
          renderTitle={renderTitle}
          renderBody={renderBody}
        />
      ) : (
        <p role="status" className="cv-empty">
          {canvas.error ? "This canvas can't be shown. Its files are in Files." : "Opening…"}
        </p>
      )}
      {value && !expanded && (
        <footer className="cv-footer">
          <div className="cv-actions">
            <nav className="cv-dock" aria-label="Canvas tools">
              <div className="cv-zoom">
                <CanvasZoom stage={stage} label={zoomLabel} zoom={camera.current.zoom} />
              </div>
            </nav>
          </div>
        </footer>
      )}
    </div>
  );
}
