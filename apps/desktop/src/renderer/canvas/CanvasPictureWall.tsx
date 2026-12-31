import { ArrowRight, ChevronLeft, ChevronRight, Eye, Grid2X2, Search, X } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, PointerEvent } from "react";
import { assetUrl } from "../editor/imageSrc";
import { dialogPanel, Overlay, PortalOverlays } from "../Overlay";
import { basenameOf, dirnameOf } from "../path";
import { IconButton, PrimaryButton, SecondaryButton } from "../ui/controls";
import { useFocusSurface } from "../ui/focusReturn";
import { isComposingKey } from "../ui/keys";
import { foldCase } from "../workbench/quick-open-rank";
import { useShownWorkspaceId } from "../workspace/workspaceSession";
import { pictureWall, samePicture, wallView, type Picture } from "./pictureWall";
import { enclosingBounds } from "./stageGeometry";
import type { Bounds, CanvasContext, Placement } from "./types";
import { usePictureTrial, type KeepPicture } from "./usePictureTrial";
import "./pictureWall.css";

type Props = {
  ctx: CanvasContext;
  placements: readonly Placement[];
  cards: readonly Pick<Placement, "id" | "z">[];
  start: Picture;
  deletedFolders: ReadonlySet<string>;
  keep: KeepPicture;
  close(): void;
};

const pageSize = 48;
const arrangementsPerPage = 6;

export function CanvasPictureWall(props: Props) {
  const { ctx } = props;
  const shown = useShownWorkspaceId();
  if (
    shown !== ctx.workspaceId ||
    ctx.openVersion ||
    ctx.channel.roomShared ||
    ctx.channel.fileLinks?.kind !== "any"
  )
    return null;
  return (
    <PortalOverlays.Provider value>
      <Wall
        key={JSON.stringify([shown, ctx.folder, ctx.channel.id, ctx.versionEpoch])}
        {...props}
      />
    </PortalOverlays.Provider>
  );
}

// Fit the pictures as one composition, including the gaps the owner left between them.
function place(b: Bounds, box: Bounds) {
  return {
    left: ((b.x - box.x) / box.width) * 100 + "%",
    top: ((b.y - box.y) / box.height) * 100 + "%",
    width: (b.width / box.width) * 100 + "%",
    height: (b.height / box.height) * 100 + "%",
  };
}

function fit(box: Bounds) {
  return {
    aspectRatio: box.width / box.height,
    width: "min(100cqw, " + (100 * box.width) / box.height + "cqh)",
  };
}

function usePictureLoad(src: string | undefined) {
  const [loaded, setLoaded] = useState<boolean>();
  useLayoutEffect(() => setLoaded(undefined), [src]);
  return {
    loaded,
    onLoad: () => setLoaded(true),
    onError: () => setLoaded(false),
  };
}

function Wall({ ctx, placements, cards, start, deletedFolders, keep, close }: Props) {
  const { frames, choices } = useMemo(
    () => pictureWall(placements, ctx.files, deletedFolders, start),
    [placements, ctx.files, deletedFolders, start],
  );
  const [target, aim] = useState(start);
  const [picked, pick] = useState<string>();
  const [search, filter] = useState("");
  const [original, showOriginal] = useState(false);
  const [held, peek] = useState(false);
  const [all, showAll] = useState(false);
  const before = original || held;
  const panel = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const board = useRef<HTMLDivElement>(null);
  const focusGroup = useRef<HTMLDivElement | null>(null);
  const [drag, setDrag] = useState<{ id: number; path: string; from: Picture }>();
  const swept = useRef(false);
  const help = useId();
  useFocusSurface(panel, () => panel.current);

  const needle = foldCase(search.trim());
  const matches = useMemo(
    () => (path: string, term: string) =>
      foldCase(path + " " + (ctx.canvasTitles?.get(dirnameOf(path)) ?? "")).includes(term),
    [ctx.canvasTitles],
  );
  const found = useMemo(
    () => (needle ? choices.filter((path) => matches(path, needle)) : choices),
    [choices, needle, matches],
  );
  const index = frames.findIndex((p) => samePicture(target, p));
  const path = picked ?? found[0];
  // A new file sorting ahead of this one must not change the picture being tried.
  if (path && !picked) pick(path);
  const at = path ? found.indexOf(path) : -1;
  const first = Math.floor(Math.max(0, at) / pageSize) * pageSize;
  const valid = index >= 0 && at >= 0;
  const pictures = useMemo(
    () => new Set([...choices, ...frames.map((p) => p.source.path)]),
    [choices, frames],
  );
  const trial = usePictureTrial(ctx, target, valid ? path : undefined, pictures, keep, close);
  const url = (file: string, id?: string) =>
    assetUrl(ctx.workspaceId, file, id) + (id === undefined ? "?" : "&") + "read=" + trial.read;
  // Never share a browser cache entry with an unverified neighbour or thumbnail.
  const preview = valid && path && trial.candidateChecked ? url(path) + "&trial=1" : undefined;
  const originalUrl = (frame: Picture) => {
    const src = url(frame.source.path, frame.source.expectedObjectId);
    if (!valid || frame !== frames[index]) return src;
    return trial.originalChecked ? src + "&trial=1" : undefined;
  };
  const opened = usePictureLoad(valid ? originalUrl(frames[index]!) : undefined);
  const decoded = usePictureLoad(preview);
  // The stage temporarily lifts the active card. Preview the saved stack
  // instead, with layout order breaking ties independently of reading order.
  const stack = useMemo(
    () => new Map(cards.toSorted((a, b) => a.z - b.z).map((card, i) => [card.id, i])),
    [cards],
  );
  const position = (frame: Picture, area: Bounds) => ({
    ...place(frame.bounds, area),
    zIndex: stack.get(frame.id),
  });
  const whole = useMemo(() => enclosingBounds(frames.map((p) => p.bounds)), [frames]);
  const current = frames[Math.max(index, 0)];
  // Keep the wall still under the pointer. Recenter only after release.
  const anchor = drag && frames.includes(drag.from) ? drag.from : current;
  const { box, visible } = useMemo(
    () => (anchor ? wallView(frames, whole, anchor) : { box: whole, visible: [] }),
    [frames, whole, anchor],
  );
  const problem =
    index < 0
      ? "That place changed. Select a picture on the wall again."
      : picked && at < 0
        ? "That picture is no longer available. Choose another."
        : opened.loaded === false || decoded.loaded === false
          ? "Couldn’t open both pictures."
          : trial.error;
  const ready =
    opened.loaded && decoded.loaded && trial.ready && !before && !problem && !trial.busy;
  const overview = all && valid && !!path && frames.length > 1;
  const offset = Math.floor(Math.max(index, 0) / arrangementsPerPage) * arrangementsPerPage;
  const places = useMemo(
    () =>
      overview
        ? frames.slice(offset, offset + arrangementsPerPage).map((frame) => ({
            frame,
            ...wallView(frames, whole, frame),
          }))
        : [],
    [frames, whole, overview, offset],
  );
  const paging = overview && frames.length > arrangementsPerPage;

  useEffect(() => {
    const release = () => {
      peek(false);
      setDrag(undefined);
    };
    window.addEventListener("blur", release);
    return () => window.removeEventListener("blur", release);
  }, []);
  useLayoutEffect(() => {
    const selected = (group: HTMLDivElement | null) =>
      group?.querySelector<HTMLButtonElement>('[aria-pressed="true"]:not([hidden] *)');
    const thumb = selected(strip.current);
    thumb?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    const active = document.activeElement;
    // Crossing a page boundary or a large gap can unmount the focused
    // button. In that case the browser has already moved focus to body.
    const group = active === document.body ? focusGroup.current : active;
    if (strip.current?.contains(group)) thumb?.focus({ preventScroll: true });
    if (board.current?.contains(group) || (overview && active === panel.current))
      selected(board.current)?.focus({ preventScroll: true });
  }, [target, path, overview, first, offset]);

  function overviewMode(show: boolean) {
    showAll(show);
    showOriginal(false);
    panel.current?.focus({ preventScroll: true });
  }

  function tryAt(frame: Picture, choice = path) {
    if (trial.busy) return;
    aim(frame);
    pick(choice);
    showOriginal(false);
  }
  function step(places: boolean, by: number) {
    const count = places ? frames.length : found.length;
    if (!count) return;
    const next = ((places ? index : at) + by + count) % count;
    if (places) tryAt(frames[next]!);
    else tryAt(target, found[next]);
  }
  function turn(by: number) {
    if (!paging) return step(true, by);
    const page = offset / arrangementsPerPage;
    const count = Math.ceil(frames.length / arrangementsPerPage);
    tryAt(frames[((page + by + count) % count) * arrangementsPerPage]!);
  }
  function key(event: KeyboardEvent<HTMLDivElement>) {
    if (
      event.defaultPrevented ||
      event.metaKey ||
      event.altKey ||
      event.ctrlKey ||
      event.shiftKey ||
      isComposingKey(event) ||
      event.target instanceof HTMLInputElement ||
      drag ||
      trial.busy
    )
      return;
    const onWall =
      event.target === panel.current ||
      board.current?.contains(event.target as Node) ||
      strip.current?.contains(event.target as Node);
    if (event.key === "ArrowLeft") step(false, -1);
    else if (event.key === "ArrowRight") step(false, 1);
    else if (event.key === "ArrowUp") step(true, -1);
    else if (event.key === "ArrowDown") step(true, 1);
    else if (event.key === "Home" || event.key === "End") {
      const end = event.key === "End";
      if (strip.current?.contains(event.target as Node))
        tryAt(target, end ? found.at(-1) : found[0]);
      else if (frames.length) tryAt(end ? frames.at(-1)! : frames[0]!);
    } else if (paging && event.key === "PageDown") turn(1);
    else if (paging && event.key === "PageUp") turn(-1);
    else if (event.key.toLowerCase() === "g" && frames.length > 1 && valid) {
      if (!event.repeat) overviewMode(!overview);
    } else if (onWall && event.key === " ") peek(true);
    else if (onWall && event.key === "Enter") {
      if (!event.repeat && overview) overviewMode(false);
      else if (ready && !event.repeat) void trial.commit();
    } else return;
    event.preventDefault();
    event.stopPropagation();
  }

  // This is a local pointer gesture. No drag payload, file copy or canvas move.
  function begin(event: PointerEvent<HTMLButtonElement>, file?: string) {
    swept.current = false;
    if (!file || !current || trial.busy || event.button !== 0 || !event.isPrimary || overview)
      return;
    event.currentTarget.setPointerCapture(event.pointerId);
    setDrag({ id: event.pointerId, path: file, from: current });
  }
  function scrub(event: PointerEvent<HTMLDivElement>) {
    if (drag?.id !== event.pointerId) return;
    const frame = document
      .elementFromPoint(event.clientX, event.clientY)
      ?.closest<HTMLElement>("[data-picture-place]");
    if (!frame || !board.current?.contains(frame)) return;
    const next = frames.find((p) => p.id === frame.dataset.picturePlace);
    if (next && (next.id !== target.id || drag.path !== path)) {
      swept.current = true;
      tryAt(next, drag.path);
    }
  }

  return (
    <Overlay
      panelRef={panel}
      onClose={close}
      panelProps={{
        ...dialogPanel("Try another picture"),
        "aria-describedby": help,
        className: "pw-wall dohc-elevated rounded-xl border border-line bg-panel text-ink",
        onFocusCapture: (event) => {
          focusGroup.current =
            [strip.current, board.current].find((group) => group?.contains(event.target)) ?? null;
        },
        onKeyDown: key,
        onKeyUp: (event) => {
          if (event.key === " ") peek(false);
        },
        onPointerMove: scrub,
        onLostPointerCapture: () => setDrag(undefined),
      }}
    >
      <header>
        <div className="pw-heading">
          <strong>Try another picture</strong>
          <small>Both files stay in their folders.</small>
        </div>
        {frames.length > 1 && (
          <SecondaryButton
            aria-pressed={overview}
            aria-keyshortcuts="G"
            disabled={!valid || trial.busy}
            onClick={() => overviewMode(!overview)}
          >
            <Grid2X2 size={15} aria-hidden /> All places
          </SecondaryButton>
        )}
        <SecondaryButton
          aria-keyshortcuts="Space"
          aria-pressed={before}
          disabled={!valid || trial.busy}
          onClick={() => showOriginal(!original)}
        >
          <Eye size={15} aria-hidden /> Original
        </SecondaryButton>
        <PrimaryButton
          aria-keyshortcuts={overview ? undefined : "Enter"}
          aria-disabled={!ready || overview}
          aria-busy={trial.busy}
          onClick={() => ready && !overview && void trial.commit()}
        >
          {trial.busy ? "Checking…" : "Keep change"}
        </PrimaryButton>
        <IconButton className="size-8" aria-label="Cancel" title="Cancel (Esc)" onClick={close}>
          <X size={17} aria-hidden />
        </IconButton>
      </header>
      <div className="pw-paper" ref={board}>
        {!!frames.length && (
          <div
            hidden={overview}
            className="pw-board"
            role="group"
            aria-label="Pictures on this canvas"
            style={fit(box)}
          >
            {visible.map((frame) => (
              <button
                type="button"
                key={frame.id}
                data-picture-place={frame.id}
                aria-label={"Try in place of " + frame.source.path}
                title={frame.source.path}
                tabIndex={frame === current ? 0 : -1}
                aria-pressed={frame === frames[index]}
                style={position(frame, box)}
                onPointerDown={(event) => begin(event, path)}
                onClick={(event) => {
                  // Pointer capture sends a drag's final click back to the starting frame.
                  if (!event.detail || !swept.current) tryAt(frame);
                }}
              >
                <img
                  key={originalUrl(frame)}
                  draggable={false}
                  hidden={valid && frame === current && !trial.originalChecked}
                  alt={basenameOf(frame.source.path)}
                  src={originalUrl(frame)}
                  onLoad={valid && frame === current ? opened.onLoad : undefined}
                  onError={valid && frame === current ? opened.onError : undefined}
                />
              </button>
            ))}
            {preview && (
              <img
                key={preview}
                className="pw-preview"
                style={position(target, box)}
                hidden={before || !decoded.loaded}
                alt={path}
                draggable={false}
                src={preview}
                onLoad={decoded.onLoad}
                onError={decoded.onError}
              />
            )}
            {index >= 0 && current && (
              <span
                aria-hidden
                className="pw-cursor"
                style={{ ...place(current.bounds, box), zIndex: cards.length }}
              />
            )}
          </div>
        )}
        {overview && (
          <div
            className="pw-options"
            role="group"
            aria-label="Choose an arrangement"
            data-count={places.length}
          >
            {places.map(({ frame: placeHere, box, visible }, i) => (
              <button
                key={placeHere.id}
                type="button"
                aria-pressed={i + offset === index}
                aria-label={"See " + path + " in place of " + placeHere.source.path}
                title={placeHere.source.path}
                tabIndex={i + offset === index ? 0 : -1}
                onClick={() => {
                  tryAt(placeHere);
                  overviewMode(false);
                }}
              >
                <span style={fit(box)}>
                  {visible.map((frame) => {
                    const here = frame === placeHere;
                    return (
                      <img
                        alt=""
                        draggable={false}
                        key={frame.id}
                        className={here && !before ? "pw-replacement" : undefined}
                        style={position(frame, box)}
                        src={here && !before ? preview : originalUrl(frame)}
                      />
                    );
                  })}
                  <span
                    aria-hidden
                    className="pw-cursor"
                    style={{ ...place(placeHere.bounds, box), zIndex: cards.length }}
                  />
                </span>
                <small>
                  {i + offset + 1}
                  {box !== whole && " · " + basenameOf(placeHere.source.path)}
                </small>
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="pw-current">
        <IconButton
          aria-label={paging ? "Previous arrangements" : "Previous place"}
          onClick={() => turn(-1)}
        >
          <ChevronLeft size={16} />
        </IconButton>
        <span>
          {!overview && box !== whole && "Nearby · "}
          {paging ? `${offset + 1}–${offset + places.length}` : index + 1} / {frames.length}
        </span>
        <IconButton
          aria-label={paging ? "Next arrangements" : "Next place"}
          onClick={() => turn(1)}
        >
          <ChevronRight size={16} />
        </IconButton>
        {problem ? (
          <span role="alert">
            {problem}
            {valid && (
              <SecondaryButton size="compact" onClick={trial.refresh}>
                Refresh
              </SecondaryButton>
            )}
          </span>
        ) : (
          <span role="status">
            <span title={target.source.path}>{target.source.path}</span>
            {before ? (
              <strong>Original</strong>
            ) : path ? (
              <>
                <ArrowRight size={15} aria-hidden />
                <span className="sr-only">replaced by</span>
                <strong title={path}>{path}</strong>
              </>
            ) : null}
          </span>
        )}
      </div>
      <div className="pw-choices">
        <label>
          <Search size={15} aria-hidden />
          <input
            type="search"
            placeholder="Find a picture"
            aria-label="Find a picture or folder"
            value={search}
            disabled={trial.busy}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !isComposingKey(event)) {
                event.preventDefault();
                panel.current?.focus();
              }
            }}
            onChange={(event) => {
              filter(event.target.value);
              if (at < 0 || !path || !matches(path, foldCase(event.target.value.trim())))
                pick(undefined);
              showOriginal(false);
            }}
          />
        </label>
        <IconButton aria-label="Previous picture" onClick={() => step(false, -1)}>
          <ChevronLeft size={16} />
        </IconButton>
        <div className="pw-strip" ref={strip} role="group" aria-label="Other pictures in this home">
          {found.slice(first, first + pageSize).map((file, i) => (
            <button
              type="button"
              key={file}
              aria-label={"Try " + file}
              title={file}
              tabIndex={first + i === Math.max(at, 0) ? 0 : -1}
              aria-pressed={file === path}
              onClick={() => tryAt(target, file)}
              onPointerDown={(event) => begin(event, file)}
            >
              <img src={url(file)} loading="lazy" alt="" draggable={false} />
              <span>{basenameOf(file)}</span>
            </button>
          ))}
          {!found.length && (
            <span role="status">
              {choices.length
                ? "No matching pictures"
                : "Add another picture to this home to try it here."}
            </span>
          )}
        </div>
        <IconButton aria-label="Next picture" onClick={() => step(false, 1)}>
          <ChevronRight size={16} />
        </IconButton>
        {!!found.length && (
          <span>
            {at + 1} / {found.length}
          </span>
        )}
      </div>
      <p id={help}>
        {overview ? "Choose one to see it larger." : "Drag a picture or click a place."}
        <kbd>← →</kbd> pictures <kbd>↑ ↓</kbd> places <kbd>Space</kbd> hold for original
        {paging && (
          <>
            <kbd>PgUp PgDn</kbd> pages
          </>
        )}
        {frames.length > arrangementsPerPage && (
          <>
            <kbd>Home End</kbd> first / last
          </>
        )}
        {frames.length > 1 && (
          <>
            <kbd>G</kbd> {overview ? "see larger" : "all places"}
          </>
        )}
        <kbd>Enter</kbd> {overview ? "see larger" : "keep"}
      </p>
    </Overlay>
  );
}
