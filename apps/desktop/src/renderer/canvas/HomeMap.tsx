import {
  AppWindow,
  Archive,
  ArrowUpRight,
  BellDot,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Columns3,
  FileQuestion,
  FileText,
  Globe,
  List,
  Map as MapIcon,
  MessageCircle,
  PenLine,
  Pin,
  Rows2,
  Search,
  Table2,
  Waypoints,
  X,
} from "lucide-react";
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
} from "react";
import type { WorkspaceFileEntry } from "../../ipc/bridgeContract";
import { dialogPanel, Overlay } from "../Overlay";
import { foldCase } from "../workbench/quick-open-rank";
import { CanvasActivity } from "./CanvasFooter";
import type { Layout } from "./canvasStore";
import {
  acrossCanvases,
  projectWidgets,
  routesFrom,
  routeTo,
  type MapWidget,
  type Stop,
} from "./homeMapModel";
import type { Camera } from "./types";
import { useHomeMap } from "./useHomeMap";
import "./homeMap.css";

type Canvas = {
  layout: Layout;
  style: string;
  pinned: boolean;
  settled: boolean;
  drawing: boolean;
  activity: ComponentProps<typeof CanvasActivity>["activity"];
};
type Props = {
  workspaceId: string;
  current?: string;
  active: string | null;
  camera?: Camera;
  files: readonly WorkspaceFileEntry[];
  revision: number;
  canvases: Canvas[];
  unavailable: number;
  refresh: () => void;
  close: () => void;
  onCanvas: (canvas: string) => void;
  onWidget: (widget: MapWidget) => void;
};

const PAGE = 6;
const unmeasured = { width: 0, height: 0 };
const icons = {
  app: AppWindow,
  file: FileText,
  room: MessageCircle,
  browser: Globe,
  record: Rows2,
  comparison: Columns3,
  unknown: FileQuestion,
  board: Columns3,
  table: Table2,
  calendar: CalendarDays,
};
const label = (w: MapWidget) => (w.detail ? w.title + " · " + w.detail : w.title);

// Reuse the tab indicators even for canvases on later pages. A running
// agent alone doesn't need attention. Looking at the map acknowledges nothing.
function useAttention(canvases: Canvas[]) {
  const subscribe = useCallback(
    (notify: () => void) => {
      const stops: (() => void)[] = [];
      const watches = new Set(canvases.map((c) => c.activity?.watch));
      for (const watch of watches) if (watch) stops.push(watch.subscribe(notify));
      for (const { activity } of canvases)
        if (activity?.seen) stops.push(activity.seen.onChange(notify));
      return () => stops.forEach((stop) => stop());
    },
    [canvases],
  );
  const ids = useSyncExternalStore(subscribe, () =>
    canvases
      .flatMap(({ activity: a }) =>
        a && (a.unread || a.seen?.changed() || a.watch?.doing(a.canvas, a.room).waiting)
          ? [a.canvas]
          : [],
      )
      .join(","),
  );
  return useMemo(() => new Set(ids ? ids.split(",") : []), [ids]);
}

function WidgetLabel({ widget }: { widget: MapWidget }) {
  const Icon = icons[widget.kind];
  return (
    <>
      <Icon size={15} aria-hidden />
      <span>{widget.title}</span>
      {widget.detail && <small>{widget.detail}</small>}
    </>
  );
}

// One bend between consecutive canvases. The drawing sits below the actual
// controls, so even a route across a full page cannot obscure a label or click.
function Route() {
  const svg = useRef<SVGSVGElement>(null);
  useLayoutEffect(() => {
    const layer = svg.current!;
    const frame = layer.getBoundingClientRect();
    const stops = [...layer.parentElement!.querySelectorAll<HTMLElement>("[data-map-stop]")];
    stops.sort((a, b) => Number(a.dataset.mapStop) - Number(b.dataset.mapStop));
    const points = stops.map((stop) => {
      const box = stop.getBoundingClientRect();
      return { x: box.left + box.width / 2 - frame.left, y: box.top + box.height / 2 - frame.top };
    });
    const path = points.map(({ x, y }, i) => {
      if (!i) return `M${x} ${y}`;
      const a = points[i - 1]!;
      const cx = (a.x + x) / 2;
      const cy = (a.y + y) / 2;
      return Math.abs(a.x - x) > Math.abs(a.y - y)
        ? `C${cx} ${a.y} ${cx} ${y} ${x} ${y}`
        : `C${a.x} ${cy} ${x} ${cy} ${x} ${y}`;
    });
    layer.querySelectorAll("path").forEach((line) => line.setAttribute("d", path.join(" ")));
  });
  return (
    <svg ref={svg} aria-hidden className="hm-route">
      <path />
      <path />
    </svg>
  );
}

type Tile = Canvas & { id: string; title: string; widgets: MapWidget[] };
function MapTile({
  tile,
  here,
  active,
  camera,
  trace,
  stop,
  distance,
  follow,
  matches,
  size,
  open,
  jump,
  preview,
}: {
  tile: Tile;
  here: boolean;
  active: string | null;
  camera?: Camera;
  trace?: string;
  stop?: Stop;
  distance?: number;
  follow: (id: string) => void;
  matches: MapWidget[];
  size: { width: number; height: number };
  open: Props["onCanvas"];
  jump: Props["onWidget"];
  preview: (reference?: string) => void;
}) {
  const { title, id, widgets } = tile;
  const [index, setIndex] = useState(false);
  const [limit, setLimit] = useState(50);
  const [hover, setHover] = useState<string>();
  const shared = (matches.length ? matches : widgets).findLast((w) => w.reference === trace);
  const target =
    stop?.enter ?? stop?.leave ?? shared ?? matches[0] ?? widgets.find((w) => w.card === active);
  const sequence = (w: MapWidget) => {
    if (w === shared) return 0;
    if (stop?.enter === w) return stop.index * 2 - 1;
    if (stop?.leave === w) return stop.index * 2;
  };
  const lit = (w: MapWidget) =>
    sequence(w) !== undefined || w.reference === trace || matches.includes(w) || undefined;
  const caption = widgets.find((w) => w.card === hover) ?? target ?? widgets.at(-1);
  const { buttons, marks, view } = useMemo(
    () =>
      projectWidgets(
        widgets,
        size.width,
        size.height,
        target,
        camera && { camera, width: window.innerWidth, height: window.innerHeight },
        stop?.leave,
      ),
    [widgets, size, target, camera, stop?.leave],
  );
  const point = (w?: MapWidget) => {
    setHover(w?.card);
    preview(w?.reference);
  };
  return (
    <section
      className="hm-tile"
      aria-label={title}
      data-here={here || undefined}
      data-style={tile.style}
    >
      <div className="hm-heading">
        <button
          className="hm-title"
          title={title}
          aria-label={"Open canvas " + title}
          aria-current={here ? "page" : undefined}
          onClick={() => open(id)}
        >
          {stop && <b>{stop.index + 1}</b>}
          {tile.pinned && <Pin size={13} />}
          {tile.drawing && <PenLine size={14} aria-label="Drawing" />}
          <strong>{title}</strong>
          {here && <small>Here</small>}
          {tile.settled && (
            <small>
              <Archive size={12} /> Settled
            </small>
          )}
          {!distance && <ArrowUpRight size={15} />}
        </button>
        {distance && (
          <button
            className="cv-btn hm-distance"
            aria-label={"Show route to " + title}
            title={`Show route to ${title}`}
            onClick={() => follow(id)}
          >
            <Waypoints size={14} />
            {distance} {distance === 1 ? "link" : "links"}
          </button>
        )}
      </div>
      <div className="hm-caption">
        {caption && !index ? (
          <button className="cv-btn" title={label(caption)} onClick={() => jump(caption)}>
            <WidgetLabel widget={caption} />
          </button>
        ) : (
          <span>{index ? "All widgets" : tile.drawing ? "Drawing" : "No mapped widgets"}</span>
        )}
        {!!widgets.length && (
          <button
            className="cv-btn"
            title={index ? "Show layout" : "List all widgets"}
            aria-label={(index ? "Show layout of " : "List widgets on ") + title}
            aria-expanded={index}
            onClick={() => setIndex(!index)}
          >
            {index ? <MapIcon size={14} /> : <List size={14} />}
            {index ? "Map" : widgets.length}
          </button>
        )}
      </div>
      <div className="hm-field">
        <span className="hm-activity">
          <CanvasActivity activity={tile.activity} />
        </span>
        <button className="hm-paper" tabIndex={-1} aria-label={title} onClick={() => open(id)}>
          {!widgets.length && "Open canvas"}
        </button>
        <div className="hm-plane" data-plane={id} inert={index}>
          {marks && (
            <svg aria-hidden>
              <path d={marks} />
            </svg>
          )}
          {buttons.map(({ widget: w, rect }) => (
            <button
              key={w.card}
              className="hm-card"
              style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }}
              aria-label={`Jump to ${label(w)} on ${title}`}
              title={label(w)}
              data-kind={w.kind}
              data-map-stop={sequence(w)}
              data-lit={lit(w)}
              data-active={w.card === active || undefined}
              onPointerEnter={() => point(w)}
              onPointerLeave={() => point()}
              onFocus={() => point(w)}
              onBlur={() => point()}
              onClick={() => jump(w)}
            >
              <WidgetLabel widget={w} />
            </button>
          ))}
          {view && (
            <div className="hm-view" aria-hidden>
              <i style={{ left: view.x, top: view.y, width: view.width, height: view.height }} />
            </div>
          )}
        </div>
        {index && (
          <div className="hm-index">
            {widgets.slice(0, limit).map((w) => (
              <button
                key={w.card}
                className="cv-btn"
                title={label(w)}
                data-lit={lit(w)}
                onClick={() => jump(w)}
              >
                <WidgetLabel widget={w} />
              </button>
            ))}
            {limit < widgets.length && (
              <button className="cv-btn" onClick={() => setLimit(limit + 50)}>
                Show more
              </button>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

export function HomeMap(props: Props) {
  const { current, active, canvases, workspaceId, files, revision, unavailable } = props;
  const ordered = useMemo(() => {
    const rank = (c: Canvas) => (c.layout.id === current ? -1 : Number(c.settled));
    return canvases.toSorted((a, b) => rank(a) - rank(b));
  }, [canvases, current]);
  const { maps, pending, incomplete, retry } = useHomeMap(workspaceId, ordered, files, revision);
  const [filter, setFilter] = useState("");
  const [attentionOnly, setAttentionOnly] = useState(false);
  const attention = useAttention(canvases);
  const [selected, setSelected] = useState<string>();
  const [destination, setDestination] = useState<string>();
  const [hovered, setHovered] = useState<string>();
  const [page, setPage] = useState(0);
  const [routeLimit, setRouteLimit] = useState(24);
  const grid = useRef<HTMLDivElement>(null);
  const [sizes, setSizes] = useState(new Map<string, DOMRectReadOnly>());
  const routes = useMemo(
    () =>
      acrossCanvases(
        maps.flatMap((map) => map.widgets),
        current,
      ),
    [maps, current],
  );
  const reached = useMemo(() => routesFrom(current, routes), [current, routes]);
  const steps = useMemo(() => routeTo(reached, destination), [reached, destination]);
  const locked = routes.find((r) => r.widget.reference === selected);
  const query = foldCase(filter.trim());
  const results = useMemo(() => {
    if (steps) {
      const byId = new Map(maps.map((tile) => [tile.id, tile]));
      return steps.map((stop) => ({
        tile: byId.get(stop.canvas)!,
        canvasHit: true,
        matches: [] as MapWidget[],
      }));
    }
    const words = query.split(/\s+/);
    return maps.flatMap((tile) => {
      if (attentionOnly && !attention.has(tile.id)) return [];
      if (locked && !locked.canvases.has(tile.id)) return [];
      const canvasName = foldCase(tile.title);
      const canvasHit = !query || canvasName.includes(query);
      const matches = query
        ? tile.widgets.filter((w) => {
            const name = foldCase(label(w));
            return (
              words.some((word) => name.includes(word)) &&
              words.every((word) => name.includes(word) || canvasName.includes(word))
            );
          })
        : [];
      return canvasHit || matches.length ? [{ tile, canvasHit, matches }] : [];
    });
  }, [maps, query, locked, attentionOnly, attention, steps]);
  const last = Math.max(0, Math.ceil(results.length / PAGE) - 1);
  const at = Math.min(last, page);
  const visible = results.slice(at * PAGE, (at + 1) * PAGE);
  const first = visible[0];
  const shared = useMemo(() => {
    const page = results.slice(at * PAGE, (at + 1) * PAGE);
    const counts = new Map<string, number>();
    for (const { tile, matches } of page) {
      const refs = new Set((query ? matches : tile.widgets).map((w) => w.reference));
      for (const ref of refs) counts.set(ref, (counts.get(ref) ?? 0) + 1);
    }
    return counts;
  }, [at, results, query]);
  const route = steps
    ? undefined
    : (locked ??
      routes.find((r) => r.widget.reference === hovered && shared.has(r.widget.reference)) ??
      routes.find((r) => (shared.get(r.widget.reference) ?? 0) > 1));
  // One observer for the page. At five canvases the first has a wider field.
  const visibleIds = visible.map(({ tile }) => tile.id).join();
  useLayoutEffect(() => {
    if (!grid.current) return;
    const measured = new Map<string, DOMRectReadOnly>();
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries)
        measured.set(entry.target.getAttribute("data-plane")!, entry.contentRect);
      setSizes(new Map(measured));
    });
    for (const plane of grid.current.querySelectorAll(".hm-plane")) observer.observe(plane);
    return () => observer.disconnect();
  }, [visibleIds, destination, selected]);
  useLayoutEffect(() => {
    const scroll = grid.current?.parentElement;
    if (scroll) scroll.scrollTop = 0;
  }, [at, query, locked?.widget.reference, destination, attentionOnly]);

  function reset() {
    setAttentionOnly(false);
    setSelected(undefined);
    setDestination(undefined);
    setHovered(undefined);
    setPage(0);
    setFilter("");
  }
  function follow(id: string) {
    reset();
    setDestination(id);
  }
  return (
    <Overlay onClose={props.close} panelProps={{ ...dialogPanel("Home map"), className: "hm-map" }}>
      <header>
        <MapIcon size={21} />
        <h2>Home map</h2>
        <span role="status">
          {results.length === 1 ? "1 canvas" : results.length + " canvases"}
        </span>
        {(attention.size > 0 || attentionOnly) && (
          <button
            className="cv-btn hm-updates"
            aria-pressed={attentionOnly}
            title="Unread Rooms, waiting agents and changed widgets"
            onClick={() => {
              reset();
              setAttentionOnly(!attentionOnly);
            }}
          >
            <BellDot size={14} />
            Updates {attention.size}
          </button>
        )}
        <label>
          <Search size={16} />
          <input
            type="search"
            autoFocus
            aria-label="Find a canvas or widget"
            placeholder="Find a canvas or widget"
            value={filter}
            onChange={(e) => {
              reset();
              setFilter(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || e.nativeEvent.isComposing || !query || !first) return;
              if (first.canvasHit) props.onCanvas(first.tile.id);
              else props.onWidget(first.matches[0]!);
            }}
          />
        </label>
        {last > 0 && (
          <div className="hm-pages">
            <button
              className="cv-icon"
              aria-label="Previous canvases"
              disabled={!at}
              onClick={() => setPage(at - 1)}
            >
              <ChevronLeft size={16} />
            </button>
            {at + 1} / {last + 1}
            <button
              className="cv-icon"
              aria-label="Next canvases"
              disabled={at === last}
              onClick={() => setPage(at + 1)}
            >
              <ChevronRight size={16} />
            </button>
          </div>
        )}
        <button className="cv-icon" aria-label="Close home map" onClick={props.close}>
          <X size={18} />
        </button>
      </header>
      {steps && (
        <div className="hm-links">
          <Waypoints size={16} />
          Linked by
          <div>
            {steps.map(({ leave }, index) =>
              leave ? (
                <button
                  key={leave.reference}
                  className="cv-btn"
                  data-lit
                  aria-label={`Open ${label(leave)} on ${results[index]!.tile.title}`}
                  title={`${results[index]!.tile.title} → ${results[index + 1]!.tile.title}`}
                  onClick={() => props.onWidget(leave)}
                >
                  <small>
                    {index + 1} → {index + 2}
                  </small>
                  <span>{leave.title}</span>
                </button>
              ) : null,
            )}
          </div>
          <button className="cv-btn" onClick={reset}>
            Show all
          </button>
        </div>
      )}
      {((destination && !steps) || (selected && !locked)) && !pending && (
        <div className="hm-warning" role="status">
          That connection is no longer available.
          <button className="cv-btn" onClick={reset}>
            Show all
          </button>
        </div>
      )}
      {!!routes.length && !query && !attentionOnly && !steps && (
        <div className="hm-links">
          <Waypoints size={16} />
          Across canvases
          <div>
            {routes.slice(0, routeLimit).map(({ widget, canvases }) => (
              <button
                key={widget.reference}
                className="cv-btn"
                title={widget.kind === "file" ? label(widget) : widget.title}
                aria-label={`Trace ${widget.title} on ${canvases.size} canvases`}
                aria-pressed={widget.reference === locked?.widget.reference}
                data-lit={widget.reference === route?.widget.reference || undefined}
                onClick={() => {
                  reset();
                  if (widget.reference !== locked?.widget.reference) setSelected(widget.reference);
                }}
              >
                <span>{widget.kind === "file" ? label(widget) : widget.title}</span>
                <small>{canvases.size}</small>
              </button>
            ))}
            {routes.length > routeLimit && (
              <button className="cv-btn" onClick={() => setRouteLimit(routeLimit + 24)}>
                More
              </button>
            )}
          </div>
          {locked && (
            <button className="cv-btn" onClick={reset}>
              Show all
            </button>
          )}
        </div>
      )}
      {(unavailable > 0 || incomplete) && (
        <div className="hm-warning">
          {unavailable > 0 && (
            <span>
              Can’t open {unavailable} {unavailable === 1 ? "canvas" : "canvases"}.
            </span>
          )}
          {incomplete && <span>Some widget names couldn’t load.</span>}
          <button
            className="cv-btn"
            onClick={() => {
              props.refresh();
              void retry();
            }}
          >
            Try again
          </button>
        </div>
      )}
      <div className="hm-scroll">
        {first ? (
          <div ref={grid} className="hm-grid" data-count={visible.length}>
            {visible.map(({ tile, matches }, i) => (
              <MapTile
                key={tile.id + (destination ?? selected ?? "")}
                tile={tile}
                here={tile.id === current}
                active={tile.id === current ? active : null}
                camera={tile.id === current ? props.camera : undefined}
                trace={route?.widget.reference}
                stop={steps?.[at * PAGE + i]}
                distance={steps || locked ? undefined : reached.get(tile.id)?.distance}
                follow={follow}
                matches={matches}
                size={sizes.get(tile.id) ?? unmeasured}
                open={props.onCanvas}
                jump={props.onWidget}
                preview={setHovered}
              />
            ))}
            {(route || steps) && <Route key={route?.widget.reference ?? destination} />}
          </div>
        ) : (
          <div className="hm-none">
            {pending
              ? "Finding widgets…"
              : query
                ? "No matching canvases or widgets"
                : attentionOnly
                  ? "No updates left"
                  : "No canvases available"}
            {(attentionOnly || query) && (
              <button className="cv-btn" onClick={reset}>
                {query ? "Clear search" : "Show all"}
              </button>
            )}
          </div>
        )}
      </div>
    </Overlay>
  );
}
