import {
  ArrowLeft,
  ArrowRight,
  CornerUpLeft,
  Download,
  FilePlus2,
  GitFork,
  RotateCcw,
  Route,
  X,
} from "lucide-react";
import {
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { useExtraTools } from "../extraTools";
import { dialogPanel, Overlay } from "../Overlay";
import { preloadableDialog } from "../DialogBoundary";
import { isComposingKey } from "../ui/keys";
import { useShownWorkspaceId } from "../workspace/workspaceSession";
import type { CanvasPosition, CanvasStageHandle } from "./CanvasStage";
import { playRoute, readingOrder, type PlayEdge, type PlayRoute } from "./canvasPlayModel";
import { pathChoices, type PlayPath } from "./canvasPlayPaths";
import { enclosingBounds, viewport } from "./stageGeometry";
import { canPack } from "./storyFiles";
import { LazyStoryExport } from "./lazyModals";
import { ownedPage } from "./timeLens";
import type { CanvasContext, Placement } from "./types";
import "./play.css";

const PathDialog = preloadableDialog(
  () => import("./FindPlayPath").then((m) => m.FindPlayPath),
  "Find a path",
);

const KeepDialog = preloadableDialog(
  () => import("./KeepPlayPath").then((m) => m.KeepPlayPath),
  "Keep this path",
);

type Props = {
  received?: boolean;
  exportFrom?: CanvasContext;
  ctx: Pick<CanvasContext, "title">;
  placements: readonly Placement[];
  stage: RefObject<CanvasStageHandle | null>;
  position: RefObject<CanvasPosition | null>;
  active: string | null;
  focus(id: string | null): void;
  title(p: Placement): string;
  edges: readonly PlayEdge[];
  close(): void;
};

// A page can be longer than its card. Move just that pane, never dispatch
// input into an editor, app or browser. Leave its reading place as we found it.
function usePageScroll(space: RefObject<HTMLElement | null>, current: Placement | undefined) {
  const saved = useRef<{ pane: HTMLElement; top: number } | null>(null);
  useLayoutEffect(() => {
    return () => {
      if (saved.current) saved.current.pane.scrollTop = saved.current.top;
      saved.current = null;
    };
  }, [current?.id]);
  return (delta: number, unit: number) => {
    if (current?.source?.kind !== "file") return;
    const canvas = space.current?.closest("[data-current-canvas], .cv-shared");
    const card = canvas?.querySelector<HTMLElement>(".cv-card[data-cv-active]");
    if (!card || card.dataset.cvId !== current.id) return;
    const pane = card.querySelector<HTMLElement>('[data-testid="view-markdown"]');
    if (!pane || pane.scrollHeight <= pane.clientHeight) return;
    if (saved.current?.pane !== pane) saved.current = { pane, top: pane.scrollTop };
    const pixels = unit === 2 ? pane.clientHeight * 0.85 : unit === 1 ? 20 : 1;
    pane.scrollTop += pixels * delta;
  };
}

// Leave room for the actual choices, including when they wrap. The stage's
// camera is relative to the centre between its usual toolbar and tabs.
function usePlayCamera({ stage, received }: Props, current: Placement | undefined) {
  const space = useRef<HTMLDivElement>(null);
  const bounds = current?.bounds;
  useLayoutEffect(() => {
    const element = space.current;
    if (!element) return;
    const panel = element.parentElement!;
    const share = received && panel.closest(".cv-shared");
    const frame = () => {
      // A received canvas sits below the share's own title bar and tabs.
      if (share) {
        const { left, top, width, height } = share.getBoundingClientRect();
        Object.assign(panel.style, {
          left: left + "px",
          top: top + "px",
          width: width + "px",
          height: height + "px",
        });
      }
      if (!bounds) return;
      const { x, y, width, height } = bounds;
      const area = element.getBoundingClientRect();
      if (!area.width || !area.height || !stage.current || stage.current.moving()) return;
      const view = panel.getBoundingClientRect();
      const { center } = viewport(view, !received);
      const zoom = Math.max(0.1, Math.min(area.width / width, area.height / height, 1.4));
      stage.current.restore(
        {
          zoom,
          center: {
            x: x + width / 2 + (view.left + center.x - area.left - area.width / 2) / zoom,
            y: y + height / 2 + (view.top + center.y - area.top - area.height / 2) / zoom,
          },
        },
        "glide",
      );
    };
    const observer = new ResizeObserver(frame);
    if (share) observer.observe(share);
    observer.observe(element);
    frame();
    return () => observer.disconnect();
  }, [stage, received, bounds?.x, bounds?.y, bounds?.width, bounds?.height]);
  return space;
}

// The little map is the layout itself. Trace the actual choices made, even
// after a jump. A remote cluster doesn't need thousands of DOM elements.
function RouteMap({
  route,
  trail,
  preview,
}: {
  route: PlayRoute;
  trail: string[];
  preview?: string;
}) {
  const { stops, index, paths } = route;
  const drawing = useMemo(() => {
    const box = enclosingBounds(stops.map((p) => p.bounds));
    const scale = Math.min(136 / box.width, 68 / box.height);
    const dots = new Map(
      stops.map(({ id, bounds: b }) => [
        id,
        [
          72 + (b.x + b.width / 2 - box.x - box.width / 2) * scale,
          38 + (b.y + b.height / 2 - box.y - box.height / 2) * scale,
        ],
      ]),
    );
    const links = [...paths.values()]
      .flatMap((edges) => edges.map((e) => `M${dots.get(e.from)}L${dots.get(e.to)}`))
      .join("");
    const points = [...dots.values()].map((p) => `M${p}h0.1`).join("");
    return { dots, links, points };
  }, [stops, paths]);
  const target = preview && index.has(preview) ? [...trail, preview] : trail;
  const line = target.map((id) => drawing.dots.get(id)).join("L");
  const [x, y] = drawing.dots.get(target.at(-1)!)!;
  return (
    <svg className="cv-play-map" viewBox="0 0 144 76" aria-hidden="true">
      <g fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round">
        <path d={drawing.links} strokeWidth="2" opacity=".28" />
        <path d={drawing.points} strokeWidth="7" opacity=".5" />
        <path d={`M${line}`} strokeWidth="3" stroke="var(--cv-accent)" />
      </g>
      <circle cx={x} cy={y} r="9" fill="var(--cv-accent)" opacity=".18" />
      <circle cx={x} cy={y} r="5" fill="var(--cv-accent)" stroke="var(--cv-card)" />
    </svg>
  );
}

export function CanvasPlay(props: Props) {
  const { ctx, placements, stage, edges, title } = props;
  const panel = useRef<HTMLDivElement>(null);
  const [origin] = useState(() => ({
    view: props.position.current,
    active: placements.find((p) => p.id === props.active),
    order: readingOrder(placements),
  }));
  const ordinary = useMemo(
    () => playRoute(origin.order, placements, edges),
    [origin, placements, edges],
  );
  const [history, setHistory] = useState<string[]>([]);
  const [showMap, setShowMap] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [finding, setFinding] = useState(false);
  const [keeping, setKeeping] = useState(false);
  const [guided, setGuided] = useState<{ key: string; path: PlayPath; forks: number[] }>();
  const files = useMemo(
    () => (!props.received && props.exportFrom ? ordinary.stops.filter(canPack) : []),
    [props.received, props.exportFrom, ordinary],
  );
  const shown = useShownWorkspaceId();
  const home =
    files.length && props.exportFrom?.workspaceId === shown ? props.exportFrom : undefined;
  // A note suggests steps between these specific cards for this visit only.
  // Never play its snapshot against a replacement or include it in a copy.
  const extra = useExtraTools();
  const canFind =
    home?.directOpen &&
    !home.openVersion &&
    files.length >= 4 &&
    files.filter((p) => ownedPage(p.source.path)).length >= 2;
  const pathKey =
    home && canFind && (finding || guided)
      ? JSON.stringify([
          home.workspaceId,
          home.folder,
          home.channel.id,
          home.versionEpoch,
          files.map((p) => [p.id, p.reference, p.source.path, p.source.expectedObjectId]),
        ])
      : undefined;
  const path = guided && pathKey === guided.key ? guided.path : undefined;
  if (guided && !path) {
    setGuided(undefined);
    setHistory([]);
    setExporting(false);
    setKeeping(false);
  }
  if (finding && !canFind) setFinding(false);
  const route = useMemo(
    () => (path ? playRoute(origin.order, placements, path.edges) : ordinary),
    [path, origin, placements, ordinary],
  );
  const { start, stops, paths, spatial, index } = route;
  const [preview, setPreview] = useState<string>();
  const trail = history.filter((id) => index.has(id));
  // Ink can arrive after Play opens. Until the first step, let it pick the start.
  if (!trail.length && start) trail.push(path?.from ?? start.id);
  const at = (id: string) => stops[index.get(id)!]!;
  const current = trail.length ? at(trail.at(-1)!) : undefined;
  const arrived = path && current?.id === path.destination;
  const map = showMap && !!current;
  const visited = new Set(trail);
  const exits = current ? (paths.get(current.id) ?? []) : [];
  const choices = path ? pathChoices(path.edges, exits, path.destination, visited) : exits;
  const fork = choices.length > 1;
  const ending = choices.every((edge) => visited.has(edge.to));
  const lastFork = ending
    ? guided
      ? (guided.forks.at(-1) ?? -1)
      : trail.findLastIndex((id) => paths.get(id)?.some((edge) => !visited.has(edge.to)))
    : -1;
  const space = usePlayCamera(props, current);
  const read = usePageScroll(space, current);
  const setActive = useEffectEvent(props.focus);
  useLayoutEffect(() => {
    setActive(current?.id ?? null);
  }, [current?.id]);

  function travel(next: string[]) {
    panel.current?.focus({ preventScroll: true });
    setShowMap(false);
    setPreview(undefined);
    setHistory(next);
    if (guided) {
      const forks = guided.forks.filter((i) => i < next.length - 1);
      if (fork && next.length > trail.length) forks.push(trail.length - 1);
      setGuided({ ...guided, forks });
    }
  }
  function choose(id: string) {
    // An arrow back into this path is an explicit return, never an auto-loop.
    const previous = trail.indexOf(id);
    travel(previous < 0 ? [...trail, id] : trail.slice(0, previous + 1));
  }
  function toggleMap() {
    if (path) return;
    panel.current?.focus({ preventScroll: true });
    setPreview(undefined);
    setShowMap(!map);
  }
  function exit() {
    stage.current?.restore(origin.view, "glide");
    const before = origin.active;
    props.focus(
      before && placements.some((p) => p.id === before.id && p.reference === before.reference)
        ? before.id
        : null,
    );
    props.close();
  }
  function back() {
    if (map) toggleMap();
    else if (trail.length > 1) travel(trail.slice(0, -1));
  }
  function stepFocus(direction: number) {
    const buttons = [...panel.current!.querySelectorAll<HTMLButtonElement>("[data-play-step]")];
    if (!buttons.length) return;
    const i = buttons.findIndex((b) => b === document.activeElement);
    const next = i < 0 ? (direction > 0 ? 0 : buttons.length - 1) : i + direction;
    buttons[(next + buttons.length) % buttons.length]?.focus();
  }
  function keyDown(event: KeyboardEvent) {
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || isComposingKey(event))
      return;
    const key = event.key;
    const action = key === "Enter" || key === " ";
    if (action && event.target !== panel.current) return;
    if (key === "ArrowLeft" || key === "Backspace") back();
    else if (!map && (key === "PageUp" || key === "PageDown")) read(key === "PageUp" ? -1 : 1, 2);
    else if (key === "Home") travel([]);
    else if (key.toLowerCase() === "m" && (map || stops.length > 1)) toggleMap();
    else if (key === "ArrowUp") stepFocus(-1);
    else if (key === "ArrowDown") stepFocus(1);
    else if (key === "ArrowRight" || action) {
      if (map || fork || ending) stepFocus(1);
      else if (!event.repeat) choose(choices[0]!.to);
    } else if (!map && fork && /^[1-9]$/.test(key)) {
      const choice = choices[Number(key) - 1];
      if (choice && !event.repeat) choose(choice.to);
    } else return;
    event.preventDefault();
    event.stopPropagation();
  }
  const count =
    current &&
    (spatial ? `${index.get(current.id)! + 1} of ${stops.length}` : `Stop ${trail.length}`);
  const hint =
    stops.length === 1
      ? "Add another widget to keep going."
      : "Draw arrows from one widget’s edge to others to create choices.";
  const highlight = (id: string) => ({
    onPointerEnter: () => setPreview(id),
    onPointerLeave: () => setPreview(undefined),
    onFocus: () => setPreview(id),
    onBlur: () => setPreview(undefined),
  });
  return (
    <>
      <Overlay
        scrim={false}
        panelRef={panel}
        panelProps={{
          ...dialogPanel(`Play ${ctx.title}`),
          "aria-description":
            "Use the arrow keys to move. Choose a path by number. Page Up and Page Down scroll a note. Escape goes back to the canvas.",
          className: path ? "cv-play cv-play-guided" : "cv-play",
          onKeyDown: (exporting && home) || finding || keeping ? undefined : keyDown,
        }}
        onClose={map ? toggleMap : exit}
      >
        <header className="cv-play-head cv-glass">
          {path ? (
            <button
              type="button"
              className="cv-btn cv-play-overview"
              aria-label="Leave path"
              title="Leave path and return to ordinary Play"
              onClick={() => {
                travel([]);
                setGuided(undefined);
              }}
            >
              <ArrowLeft size={16} />
              <RouteMap route={route} trail={trail} preview={preview} />
            </button>
          ) : map || stops.length > 1 ? (
            <button
              type="button"
              className="cv-btn cv-play-overview"
              aria-label="Route map"
              aria-expanded={map}
              aria-keyshortcuts="M"
              title="Route map (M)"
              onClick={toggleMap}
            >
              <RouteMap route={route} trail={trail} preview={preview} />
            </button>
          ) : null}
          <div role="status" aria-atomic="true">
            <span>{map ? "Route map" : count}</span>
            <strong dir="auto">{map || !current ? ctx.title : title(current)}</strong>
            {!map && fork && <span className="sr-only">Choose from {choices.length} paths.</span>}
          </div>
          {canFind && (extra || path) && (
            <button
              type="button"
              className="cv-btn cv-play-find"
              aria-label="Find a path"
              title="Find a path using links from two notes"
              aria-haspopup="dialog"
              onClick={() => setFinding(true)}
            >
              <Route size={16} /> <span>Find a path</span>
            </button>
          )}
          {home && (!path || arrived) && (
            <button
              type="button"
              className={path ? "cv-btn cv-play-find" : "cv-icon"}
              aria-label={path ? "Save this path" : "Save playable copy"}
              title={
                path
                  ? "Choose files from the path you took"
                  : "Save playable copy for anyone to open offline"
              }
              aria-haspopup="dialog"
              onClick={() => setExporting(true)}
            >
              <Download size={16} />
              {path && <span>Save this path</span>}
            </button>
          )}
          {stops.length > 1 && (
            <button
              type="button"
              className="cv-icon"
              aria-label="Restart"
              aria-keyshortcuts="Home"
              title="Restart (Home)"
              onClick={() => travel([])}
            >
              <RotateCcw size={16} />
            </button>
          )}
          <button
            type="button"
            className="cv-btn cv-play-close"
            aria-label="Exit Play"
            aria-keyshortcuts="Escape"
            title="Exit Play (Esc)"
            onClick={exit}
          >
            <X size={17} />
            <kbd>Esc</kbd>
          </button>
        </header>
        <div
          className="cv-play-window"
          ref={space}
          onWheel={(event) => {
            if (!map && !event.ctrlKey && !event.metaKey) read(event.deltaY, event.deltaMode);
          }}
        />
        {map && current ? (
          <section aria-label="Route map" className="cv-play-list cv-glass">
            <RouteMap route={route} trail={trail} preview={preview} />
            <div>
              {stops.map((stop, i) => (
                <button
                  type="button"
                  key={stop.id}
                  data-play-step=""
                  className="cv-btn"
                  aria-current={current.id === stop.id ? "step" : undefined}
                  onClick={() => choose(stop.id)}
                  {...highlight(stop.id)}
                >
                  <span>{i + 1}</span>
                  <bdi>{title(stop)}</bdi>
                  {(paths.get(stop.id)?.length ?? 0) > 1 && (
                    <GitFork size={15} aria-label="Choice" />
                  )}
                </button>
              ))}
            </div>
          </section>
        ) : null}
        <footer>
          {path && (
            <p className="cv-play-hint">
              {ending ? "Arrived at" : "Heading to"} <bdi>{title(at(path.destination))}</bdi>
            </p>
          )}
          {!map && spatial && current && (props.received || trail.length === 1 || ending) && (
            <p className="cv-play-hint">{props.received ? "Following the layout" : hint}</p>
          )}
          <div className="cv-play-controls cv-glass">
            {map ? (
              <button type="button" className="cv-btn" onClick={toggleMap}>
                <ArrowLeft size={16} /> Back to Play
              </button>
            ) : (
              <>
                {stops.length > 1 && (
                  <button
                    type="button"
                    className="cv-icon"
                    disabled={trail.length < 2}
                    aria-label="Back"
                    aria-keyshortcuts="ArrowLeft"
                    title="Back (←)"
                    onClick={back}
                  >
                    <ArrowLeft size={17} />
                  </button>
                )}
                {!current && (
                  <p>
                    {props.received
                      ? "No widgets are available to play."
                      : "Add a page, list or app to play this canvas."}
                  </p>
                )}
                {fork && <span className="cv-play-prompt">Choose a path</span>}
                <div className="cv-play-choices">
                  {choices.map(({ to, label }, i) => {
                    const loop = visited.has(to);
                    const name = title(at(to));
                    const action = loop ? "Return to" : fork ? "Go to" : "Next";
                    const shortcut = fork
                      ? i < 9
                        ? String(i + 1)
                        : undefined
                      : loop
                        ? undefined
                        : "ArrowRight";
                    return (
                      <button
                        key={to}
                        type="button"
                        data-play-step=""
                        className="cv-btn"
                        aria-label={`${action} ${label ? label + " · " : ""}${name}`}
                        aria-keyshortcuts={shortcut}
                        title={label ? `${label} → ${name}` : name}
                        onClick={() => choose(to)}
                        {...highlight(to)}
                      >
                        {fork && shortcut && <kbd>{shortcut}</kbd>}
                        {loop && <CornerUpLeft size={16} />}
                        <span>
                          {label && <small dir="auto">{label}</small>}
                          <bdi>{loop ? `Return to ${name}` : name}</bdi>
                        </span>
                        {!loop && <ArrowRight size={16} />}
                      </button>
                    );
                  })}
                  {arrived && (
                    <button
                      type="button"
                      data-play-step=""
                      className="cv-btn"
                      aria-haspopup="dialog"
                      title="Preview this path as an editable page on this canvas"
                      onClick={() => setKeeping(true)}
                    >
                      <FilePlus2 size={16} /> Keep this path
                    </button>
                  )}
                  {lastFork >= 0 && (
                    <button
                      type="button"
                      data-play-step=""
                      className="cv-btn"
                      onClick={() => travel(trail.slice(0, lastFork + 1))}
                    >
                      <GitFork size={16} /> Try another path
                    </button>
                  )}
                  {ending && (
                    <button type="button" data-play-step="" className="cv-btn" onClick={exit}>
                      Back to canvas
                    </button>
                  )}
                </div>
              </>
            )}
          </div>
        </footer>
      </Overlay>
      {exporting && home && (
        <LazyStoryExport
          ctx={home}
          stops={path ? trail.map(at) : stops}
          edges={path ? [] : edges}
          close={() => setExporting(false)}
        />
      )}
      {keeping && path && arrived && home && (
        <KeepDialog
          ctx={home}
          walk={{ path, trail, cards: placements.filter(canPack) }}
          title={title}
          close={() => setKeeping(false)}
          done={exit}
        />
      )}
      {finding && home && pathKey && (
        <PathDialog
          key={pathKey}
          ctx={home}
          cards={files}
          title={title}
          previous={path}
          close={() => setFinding(false)}
          play={(next) => {
            setFinding(false);
            travel([]);
            setGuided({ key: pathKey, path: next, forks: [] });
          }}
        />
      )}
    </>
  );
}
