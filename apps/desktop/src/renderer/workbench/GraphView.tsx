import { fileKindForPath } from "@dohc/workspace-contracts/kinds";
import {
  FileText,
  Focus,
  PanelRight,
  Waypoints,
  ListFilter,
  MessageSquare,
  RefreshCw,
  Search,
  SlidersHorizontal,
  X,
  type LucideIcon,
} from "lucide-react";
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ChatFileMentionRecord } from "../../ipc/bridgeContract";
import type { LinksConnectionsResult } from "@dohc/workspace-contracts/links";
import {
  connectionTabPath,
  graphPathForTab,
  graphWalk,
  emptyGraph,
  withChatMentions,
  withConnections,
  type GraphData,
  type GraphEdge,
  type GraphNode,
} from "./graphData";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { bridge } from "../bridge";
import { isChatMentionPageChanged, refusalCode } from "../../ipc/errorWords";
import { ipcErrorMessage } from "../ipcError";
import { EmptyState, IconButton, RetryRow } from "../ui/controls";
import { middleClick, onMiddleAuxClick, type OpenIn } from "../ui/middleClick";
import { sharedNameFolders } from "../path";
import { GROUP_HUES, GraphCanvas, LINK_STYLE } from "./GraphCanvas";
import type { ApprovalSurge, CanvasNode, GraphLink } from "./GraphCanvas";
import { APPROVAL_SURGE_MS, curvesLinks } from "./graphVisuals";
import {
  DEFAULT_SETTINGS,
  GRAPH_KINDS,
  GraphSettings,
  HUE_TEXT,
  STRUCTURAL_KIND_HUE,
  type GraphKind,
  type GraphSettingsValue,
} from "./GraphSettings";

type GraphState =
  | {
      workspaceId: string;
      chatMentionsEnabled: boolean;
      status: "loading";
      graph: GraphData | null;
      error: null;
    }
  | {
      workspaceId: string;
      chatMentionsEnabled: boolean;
      status: "ready";
      graph: GraphData;
      error: null;
    }
  | {
      workspaceId: string;
      chatMentionsEnabled: boolean;
      status: "error";
      graph: GraphData | null;
      error: string;
    };

type GraphVariant = "panel" | "page";

const EMPTY_GRAPH = emptyGraph();
const SEARCH_RESULTS = 8;

// Settings last for the session, one set per workspace and surface.
const sessionSettings = new Map<string, GraphSettingsValue>();
const PANEL_SETTINGS: GraphSettingsValue = { ...DEFAULT_SETTINGS, records: true };

const GLYPHS = Object.fromEntries(GRAPH_KINDS.map(({ kind, glyph }) => [kind, glyph])) as Record<
  GraphKind,
  LucideIcon
>;

export function graphKind(node: GraphNode): GraphKind {
  if (node.kind === "connection")
    return node.connection.kind === "document-collection" ? "collection" : node.connection.kind;
  if (node.kind === "chat-thread") return "chat";
  if (node.kind === "heading") return "heading";
  const display = fileKindForPath(node.path).displayKind;
  return display === "markdown" ? "page" : display === "drawing" ? "drawing" : "file";
}

const SHAPES = Object.fromEntries(GRAPH_KINDS.map(({ kind, shape }) => [kind, shape])) as Record<
  GraphKind,
  CanvasNode["shape"]
>;
const KIND_NAMES = Object.fromEntries(GRAPH_KINDS.map(({ kind, name }) => [kind, name])) as Record<
  GraphKind,
  string
>;

type GraphViewModel = {
  nodes: CanvasNode[];
  sources: GraphNode[];
  links: GraphLink[];
  index: Map<string, number>;
  kindCounts: Record<GraphKind, number>;
  local: boolean;
};

function matchesSearch(node: GraphNode, query: string): boolean {
  return (
    node.title.toLocaleLowerCase().includes(query) ||
    node.path.toLocaleLowerCase().includes(query) ||
    (node.kind === "file" && !!node.indexTitle?.toLocaleLowerCase().includes(query))
  );
}

// The model follows a deferred search, so it can lag the box by a render.
// Suggestions are filtered again by the box's own text: every one shown
// matches what the person typed, and Enter can't open a stale result.
export function searchMatches(
  model: Pick<GraphViewModel, "nodes" | "sources">,
  value: string,
  limit = SEARCH_RESULTS,
) {
  const query = value.trim().toLocaleLowerCase();
  const matches: { node: CanvasNode; index: number }[] = [];
  if (!query) return matches;
  for (let index = 0; index < model.nodes.length && matches.length < limit; index++) {
    if (matchesSearch(model.sources[index]!, query))
      matches.push({ node: model.nodes[index]!, index });
  }
  return matches;
}

export const linkStyle = (edge: GraphEdge) =>
  edge.approval === "requested"
    ? LINK_STYLE.pending
    : edge.kind.startsWith("chat-")
      ? LINK_STYLE.mention
      : edge.kind.startsWith("automation-")
        ? LINK_STYLE.automation
        : edge.kind === "wikilink" ||
            edge.kind === "markdown" ||
            edge.kind === "heading-in-file" ||
            edge.kind === "record-in-collection"
          ? LINK_STYLE.prose
          : LINK_STYLE.structural;

export const detectApprovedEdges = (
  prev: ReadonlySet<string>,
  edges: LinksConnectionsResult["edges"],
): [string, string][] =>
  edges
    .filter(
      (e) =>
        e.kind === "app-uses-data" &&
        e.approval === "approved" &&
        prev.has(JSON.stringify([e.source, e.target])),
    )
    .map((e) => [e.source, e.target]);

function buildModel(
  graph: GraphData,
  settings: Pick<GraphSettingsValue, "hidden" | "orphans" | "depth">,
  search: string,
  localPath: string | null,
): GraphViewModel {
  const kindCounts = Object.fromEntries(GRAPH_KINDS.map(({ kind }) => [kind, 0])) as Record<
    GraphKind,
    number
  >;
  const query = search.trim().toLocaleLowerCase();
  const kept = new Map<string, GraphNode>();
  for (const node of graph.nodes) {
    const kind = graphKind(node);
    kindCounts[kind]++;
    if (settings.hidden.includes(kind)) continue;
    if (query && !matchesSearch(node, query)) continue;
    kept.set(node.path, node);
  }
  const degree = new Map<string, number>();
  let edges = graph.edges.filter((edge) => {
    if (edge.source === edge.target || !kept.has(edge.source) || !kept.has(edge.target))
      return false;
    degree.set(edge.source, (degree.get(edge.source) ?? 0) + 1);
    degree.set(edge.target, (degree.get(edge.target) ?? 0) + 1);
    return true;
  });
  let paths = [...kept.keys()];
  if (!settings.orphans) paths = paths.filter((path) => degree.has(path) || path === localPath);

  const local = localPath !== null && kept.has(localPath);
  if (local) {
    const neighbours = new Map<string, string[]>();
    for (const edge of edges) {
      (neighbours.get(edge.source) ?? neighbours.set(edge.source, []).get(edge.source)!).push(
        edge.target,
      );
      (neighbours.get(edge.target) ?? neighbours.set(edge.target, []).get(edge.target)!).push(
        edge.source,
      );
    }
    const reached = new Set([localPath]);
    let ring = [localPath];
    for (let step = 0; step < settings.depth && ring.length; step++) {
      const next: string[] = [];
      for (const path of ring) {
        for (const neighbour of neighbours.get(path) ?? []) {
          if (!reached.has(neighbour)) {
            reached.add(neighbour);
            next.push(neighbour);
          }
        }
      }
      ring = next;
    }
    paths = paths.filter((path) => reached.has(path));
    edges = edges.filter((edge) => reached.has(edge.source) && reached.has(edge.target));
  }

  // Most-linked first: the layout seeds hubs at the centre, and labels show
  // for them first.
  paths.sort((a, b) => (degree.get(b) ?? 0) - (degree.get(a) ?? 0) || (a < b ? -1 : a > b ? 1 : 0));
  const index = new Map(paths.map((path, i) => [path, i]));
  const sources = paths.map((path) => kept.get(path)!);
  const linkDegree = new Uint32Array(paths.length);
  const links: GraphLink[] = [];
  for (const edge of edges) {
    const s = index.get(edge.source),
      t = index.get(edge.target);
    if (s === undefined || t === undefined) continue;
    links.push([s, t, linkStyle(edge)]);
    linkDegree[s]!++;
    linkDegree[t]!++;
  }
  const nodes = sources.map((node, i) => ({
    path: node.path,
    title: node.title,
    kind: KIND_NAMES[graphKind(node)],
    glyph: GLYPHS[graphKind(node)],
    shape: SHAPES[graphKind(node)],
    degree: linkDegree[i]!,
    structural: node.kind === "connection",
    paused:
      node.kind === "connection" &&
      node.connection.kind === "automation" &&
      !node.connection.enabled,
  }));
  return { nodes, sources, links, index, kindCounts, local };
}

function groupsFor(
  model: GraphViewModel,
  groups: GraphSettingsValue["groups"],
  page = false,
): Int16Array {
  const result = new Int16Array(model.nodes.length).fill(-1);
  const queries = groups
    .map((group) => ({ query: group.query.trim().toLocaleLowerCase(), hue: group.hue }))
    .filter((group) => group.query);
  if (!queries.length) {
    model.sources.forEach((node, i) => {
      result[i] =
        STRUCTURAL_KIND_HUE[graphKind(node)] ??
        (page && graphKind(node) === "page" && model.nodes[i]!.degree > 0 ? 0 : -1);
    });
    return result;
  }
  model.sources.forEach((node, i) => {
    const match = queries.find((group) => matchesSearch(node, group.query));
    if (match) result[i] = match.hue;
  });
  return result;
}

function plural(count: number, word: string): string {
  return `${count.toLocaleString()} ${word}${count === 1 ? "" : "s"}`;
}

function coverageNotice(graph: GraphData): string | null {
  const notices: string[] = [];
  if (!graph.mountsCovered) notices.push("Shared folders excluded");
  if (graph.unchecked.length) notices.push(`${graph.unchecked.length.toLocaleString()} unchecked`);
  return notices.length > 0 ? notices.join(", ") : null;
}

function nodeSubtitle(node: GraphNode): string {
  return node.kind === "heading"
    ? node.filePath
    : node.kind === "chat-thread"
      ? "Chat thread"
      : node.kind === "connection"
        ? KIND_NAMES[graphKind(node)]
        : node.path;
}

// Shows its children only after 150 ms, so a fast answer never flashes.
function useDelayed(active: boolean): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!active) {
      setShown(false);
      return;
    }
    const timer = setTimeout(() => setShown(true), 150);
    return () => clearTimeout(timer);
  }, [active]);
  return active && shown;
}

const markTone = (hue: number, active = false) =>
  hue >= 0 ? HUE_TEXT[GROUP_HUES[hue]!] : active ? "text-ink" : "text-subtle";

function GraphGlyph(props: { kind: GraphKind; className: string }) {
  const Glyph = GLYPHS[props.kind];
  return (
    <Glyph size={14} strokeWidth={1.9} aria-hidden className={`shrink-0 ${props.className}`} />
  );
}

function useGraphFolders(model: GraphViewModel): ReadonlyMap<string, string> {
  return useMemo(
    () =>
      sharedNameFolders(
        model.sources.flatMap((node) =>
          node.kind === "file" ? [{ path: node.path, name: node.title }] : [],
        ),
      ),
    [model],
  );
}

function GraphRows(props: {
  model: GraphViewModel;
  groups: Int16Array;
  activePath: string | null;
  onOpen: (node: GraphNode, openIn?: OpenIn) => void;
  onExplore?: (path: string) => void;
  onFocusNode: (index: number) => void;
  onPointNode: (index: number) => void;
}) {
  const folders = useGraphFolders(props.model);
  const directory = !!props.onExplore;
  const rowHeight = directory ? 38 : 28;
  const order = useMemo(() => {
    const rows = props.model.sources.map((node, index) => ({ node, index }));
    return directory
      ? props.model.local
        ? rows.sort(
            (a, b) => props.model.nodes[b.index]!.degree - props.model.nodes[a.index]!.degree,
          )
        : rows
      : rows.sort(
          (a, b) =>
            a.node.title.localeCompare(b.node.title) || a.node.path.localeCompare(b.node.path),
        );
  }, [props.model, directory]);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [viewport, setViewport] = useState({ top: 0, height: 480 });
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const measure = () =>
      setViewport({ top: element.scrollTop, height: element.clientHeight || 480 });
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const first = Math.max(0, Math.floor(viewport.top / rowHeight) - 8);
  const last = Math.min(order.length, Math.ceil((viewport.top + viewport.height) / rowHeight) + 8);

  function moveFocus(from: number, delta: number) {
    const target = Math.max(0, Math.min(order.length - 1, from + delta));
    const element = scrollRef.current;
    if (!element) return;
    const top = target * rowHeight;
    if (top < element.scrollTop) element.scrollTop = top;
    else if (top + rowHeight > element.scrollTop + element.clientHeight)
      element.scrollTop = top + rowHeight - element.clientHeight;
    setViewport({ top: element.scrollTop, height: element.clientHeight || viewport.height });
    requestAnimationFrame(() =>
      element.querySelector<HTMLElement>(`[data-row="${target}"]`)?.focus(),
    );
  }

  return (
    <div
      ref={scrollRef}
      data-testid="graph-rows"
      onScroll={(event) =>
        setViewport({
          top: event.currentTarget.scrollTop,
          height: event.currentTarget.clientHeight || viewport.height,
        })
      }
      className="min-h-0 flex-1 overflow-y-auto px-1 py-2"
    >
      <div style={{ height: order.length * rowHeight, position: "relative" }}>
        {order.slice(first, last).map(({ node, index }, offset) => {
          const row = first + offset;
          const active = node.path === props.activePath;
          return (
            <div
              key={node.path}
              className="group/row absolute inset-x-0 flex items-center gap-1"
              style={{ top: row * rowHeight, height: rowHeight }}
            >
              <button
                type="button"
                data-testid="graph-file-row"
                data-path={node.path}
                data-active={active ? "true" : "false"}
                data-row={row}
                title={nodeSubtitle(node)}
                onClick={() => props.onOpen(node)}
                {...middleClick(() => props.onOpen(node, "tab"))}
                onFocus={() => props.onFocusNode(index)}
                onBlur={() => props.onFocusNode(-1)}
                onMouseEnter={() => props.onPointNode(index)}
                onMouseLeave={() => props.onPointNode(-1)}
                onKeyDown={(event) => {
                  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                    event.preventDefault();
                    moveFocus(row, event.key === "ArrowDown" ? 1 : -1);
                  }
                }}
                className={`dohc-focus-row flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left text-[13px] transition-colors ${directory ? "h-9" : "h-7"} ${
                  active
                    ? "bg-selected font-medium text-ink"
                    : "text-muted hover:bg-hover hover:text-ink"
                }`}
              >
                <GraphGlyph
                  kind={graphKind(node)}
                  className={markTone(props.groups[index] ?? -1, active)}
                />
                <span className="min-w-0 flex-1 truncate">
                  {node.title}
                  {folders.get(node.path) ? (
                    <>
                      {" "}
                      <span className="ml-1 text-[12px] text-subtle">{folders.get(node.path)}</span>
                    </>
                  ) : null}
                </span>
                <span className="text-[12px] tabular-nums text-subtle">
                  {props.model.nodes[index]!.degree.toLocaleString()}
                </span>
              </button>
              {props.onExplore ? (
                <IconButton
                  aria-label={`Focus on ${node.title}`}
                  title={`Focus on ${nodeSubtitle(node)}`}
                  onClick={() => props.onExplore?.(node.path)}
                  className="mr-1 shrink-0 group-hover/row:text-ink"
                >
                  <Focus size={15} aria-hidden />
                </IconButton>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function GraphSearch(props: {
  value: string;
  model: GraphViewModel;
  groups: Int16Array;
  onChange: (value: string) => void;
  onOpen: (node: GraphNode, openIn?: OpenIn) => void;
  onPointNode: (index: number) => void;
}) {
  const folders = useGraphFolders(props.model);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const selected = useRef<HTMLLIElement>(null);
  const matches = useMemo(
    () => searchMatches(props.model, props.value),
    [props.model, props.value],
  );
  const shown = open && matches.length > 0;
  const activeMatch = shown ? matches[Math.min(active, matches.length - 1)] : undefined;
  // The combobox names the active option itself, so it only lights the node.
  const { onPointNode } = props;
  useEffect(() => {
    selected.current?.scrollIntoView?.({ block: "nearest" });
    onPointNode(activeMatch ? activeMatch.index : -1);
  }, [activeMatch, onPointNode]);

  return (
    <div className="relative w-64 min-w-0 shrink">
      <Search
        size={13}
        aria-hidden
        className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-subtle"
      />
      <input
        data-testid="graph-search"
        role="combobox"
        aria-label="Search graph"
        aria-expanded={shown}
        aria-controls="graph-search-results"
        aria-activedescendant={activeMatch ? `graph-search-option-${activeMatch.index}` : undefined}
        placeholder="Search items"
        value={props.value}
        onChange={(event) => {
          props.onChange(event.target.value);
          setActive(0);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            setOpen(true);
            setActive((current) =>
              Math.max(
                0,
                Math.min(matches.length - 1, current + (event.key === "ArrowDown" ? 1 : -1)),
              ),
            );
          } else if (event.key === "Enter" && activeMatch) {
            event.preventDefault();
            props.onOpen(props.model.sources[activeMatch.index]!);
          } else if (event.key === "Escape") {
            if (props.value) {
              event.preventDefault();
              props.onChange("");
            }
          }
        }}
        className="h-8 w-full rounded-lg border border-line bg-panel pl-8 pr-7 text-[13px] text-ink placeholder:text-subtle focus:border-ink"
      />
      {props.value.length > 0 ? (
        <button
          type="button"
          aria-label="Clear search"
          title="Clear search"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => props.onChange("")}
          className="absolute right-1 top-1/2 grid size-5 -translate-y-1/2 place-items-center rounded text-subtle transition-colors hover:bg-hover hover:text-ink"
        >
          <X size={12} aria-hidden />
        </button>
      ) : null}
      {shown ? (
        <ul
          id="graph-search-results"
          role="listbox"
          aria-label="Matching items"
          className="dohc-popover dohc-pop-in absolute right-0 top-9 z-20 max-h-[45vh] w-full overflow-auto rounded-lg border border-line bg-panel p-1"
        >
          {matches.map(({ node, index }, position) => (
            <li
              key={node.path}
              ref={activeMatch?.index === index ? selected : undefined}
              id={`graph-search-option-${index}`}
              role="option"
              aria-selected={activeMatch?.index === index}
              data-testid="graph-search-option"
              data-path={node.path}
              onMouseDown={(event) => event.preventDefault()}
              onMouseEnter={() => setActive(position)}
              onClick={() => props.onOpen(props.model.sources[index]!)}
              onAuxClick={onMiddleAuxClick(() => props.onOpen(props.model.sources[index]!, "tab"))}
              className={`flex h-9 cursor-pointer items-center gap-2 rounded-md px-2 text-[13px] ${
                activeMatch?.index === index ? "bg-selected text-ink" : "text-muted"
              }`}
            >
              <GraphGlyph
                kind={graphKind(props.model.sources[index]!)}
                className={markTone(props.groups[index] ?? -1, activeMatch?.index === index)}
              />
              <span className="min-w-0 flex-1 truncate">
                {node.title}
                {folders.get(node.path) ? (
                  <>
                    {" "}
                    <span className="ml-1 text-[12px] text-subtle">{folders.get(node.path)}</span>
                  </>
                ) : null}
              </span>
              <span className="text-[12px] tabular-nums text-subtle">
                {node.degree.toLocaleString()}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export interface GraphSidebarSnapshot {
  workspaceId: string;
  refreshKey: string;
  graph: GraphData;
  complete: boolean;
}

export function GraphView(props: {
  workspaceId: string;
  activePath: string | null;
  refreshKey: string;
  cachedGraph?: GraphSidebarSnapshot | null;
  onGraphSnapshot?: (snapshot: GraphSidebarSnapshot) => void;
  onOpenPath: (path: string, headingAnchor?: string) => void;
  onOpenChatThread?: (node: GraphNode, openIn?: OpenIn) => void;
  chatMentionsAvailable?: boolean;
  variant?: GraphVariant;
  onError?: (message: string, error: unknown, retry: (() => void) | null) => void;
}) {
  const variant = props.variant ?? "panel";
  const [reloadNonce, setReloadNonce] = useState(0);
  const [includeChatMentions, setIncludeChatMentions] = useState(false);
  const chatMentionsEnabled = props.chatMentionsAvailable === true && includeChatMentions;
  const cachedGraphRef = useRef(props.cachedGraph ?? null);
  cachedGraphRef.current = props.cachedGraph ?? null;
  const onGraphSnapshotRef = useRef(props.onGraphSnapshot);
  onGraphSnapshotRef.current = props.onGraphSnapshot;
  const initialCached =
    props.cachedGraph?.workspaceId === props.workspaceId ? props.cachedGraph : null;
  const initialCacheFresh =
    initialCached !== null &&
    initialCached.complete &&
    initialCached.refreshKey === props.refreshKey &&
    !chatMentionsEnabled;
  const requestIdentity = useMemo(
    () => ({
      workspaceId: props.workspaceId,
      chatMentionsEnabled,
      refreshKey: props.refreshKey,
      reloadNonce,
    }),
    [chatMentionsEnabled, props.refreshKey, props.workspaceId, reloadNonce],
  );
  const requestIdentityRef = useRef(requestIdentity);
  useLayoutEffect(() => {
    requestIdentityRef.current = requestIdentity;
  }, [requestIdentity]);
  const [state, setState] = useState<GraphState>(() =>
    initialCached
      ? {
          workspaceId: props.workspaceId,
          chatMentionsEnabled,
          status: "ready",
          graph: initialCached.graph,
          error: null,
        }
      : {
          workspaceId: props.workspaceId,
          chatMentionsEnabled,
          status: "loading",
          graph: null,
          error: null,
        },
  );

  const load = useCallback(() => {
    setReloadNonce((nonce) => nonce + 1);
  }, []);

  const reportError = useRef(props.onError);
  reportError.current = props.onError;
  const [walking, setWalking] = useState(() => !initialCacheFresh);
  const completedRequest = useRef<typeof requestIdentity | null>(
    initialCacheFresh ? requestIdentity : null,
  );
  const [chatRows, setChatRows] = useState<{
    workspaceId: string;
    rows: ChatFileMentionRecord[];
    complete: boolean;
    mountsCovered: boolean;
  } | null>(null);
  const [chatWalking, setChatWalking] = useState(false);
  useEffect(() => {
    const cached = cachedGraphRef.current;
    if (
      reloadNonce === 0 &&
      !chatMentionsEnabled &&
      cached !== null &&
      cached.workspaceId === props.workspaceId &&
      cached.refreshKey === props.refreshKey &&
      cached.complete
    ) {
      completedRequest.current = requestIdentity;
      setWalking(false);
      setState({
        workspaceId: props.workspaceId,
        chatMentionsEnabled,
        status: "ready",
        graph: cached.graph,
        error: null,
      });
      return;
    }
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let frame: number | undefined;
    let resumePaint: (() => void) | undefined;
    let retries = 0;
    const current = () => active && requestIdentityRef.current === requestIdentity;
    const retry = () => {
      if (requestIdentityRef.current === requestIdentity) load();
    };
    setWalking(true);
    setState((previous) => ({
      workspaceId: props.workspaceId,
      chatMentionsEnabled,
      status: "loading",
      graph: previous.workspaceId === props.workspaceId ? previous.graph : null,
      error: null,
    }));
    const paint = () =>
      new Promise<void>((resolve) => {
        resumePaint = resolve;
        frame = requestAnimationFrame(() => {
          timer = setTimeout(resolve, 0);
        });
      });
    const wait = (ms: number) =>
      new Promise<void>((resolve) => {
        resumePaint = resolve;
        timer = setTimeout(resolve, ms);
      });
    let hasDrawnGraph =
      state.workspaceId === props.workspaceId && (state.graph?.nodes.length ?? 0) > 0;
    let restarted = false;
    let busy = 0;
    const walk = async () => {
      let accumulator = graphWalk();
      let cursor: string | undefined;
      try {
        for (;;) {
          let page;
          try {
            page = await bridge().linksEdges({
              workspaceId: props.workspaceId,
              ...(cursor ? { cursor } : {}),
            });
          } catch (error) {
            if (!current()) return;
            if (cursor && !restarted && String(error).includes("links-edges-source-changed")) {
              restarted = true;
              accumulator = graphWalk();
              cursor = undefined;
              continue;
            }
            // The engine refuses while its store is busy, as it can be for
            // minutes while links drain after a launch. That clears by itself,
            // so the Graph keeps loading and asks again.
            if (refusalCode(error) === "OVERLOADED") {
              await wait(Math.min(250 * 2 ** busy++, 2000));
              if (!current()) return;
              continue;
            }
            throw error;
          }
          busy = 0;
          if (!current()) return;
          accumulator.append(page);
          cursor = page.nextCursor ?? undefined;
          // Paint initial data before continuing. Keep that snapshot stable while
          // gathering; refreshes replace the drawn graph only at the end.
          if (!hasDrawnGraph || !cursor) {
            const graph = accumulator.snapshot();
            setState({
              workspaceId: props.workspaceId,
              chatMentionsEnabled,
              status: "ready",
              graph,
              error: null,
            });
            onGraphSnapshotRef.current?.({
              workspaceId: props.workspaceId,
              refreshKey: props.refreshKey,
              graph,
              complete: !cursor && !graph.indexBuilding,
            });
            if (!hasDrawnGraph && graph.nodes.length) {
              hasDrawnGraph = true;
              if (cursor) {
                await paint();
                if (!current()) return;
              }
            }
          }
          if (!cursor) break;
        }
        if (accumulator.snapshot().indexBuilding && retries < 5) {
          timer = setTimeout(
            () => {
              retries++;
              void walk();
            },
            Math.min(250 * 2 ** retries, 8000),
          );
        } else {
          completedRequest.current = requestIdentity;
          setWalking(false);
        }
      } catch (error) {
        if (!current()) return;
        setWalking(false);
        setState((previous) => ({
          ...previous,
          status: "error",
          error: ipcErrorMessage(error, "dohc could not load the graph."),
        }));
        reportError.current?.("dohc could not load the graph.", error, retry);
      }
    };
    void walk();
    return () => {
      active = false;
      clearTimeout(timer);
      if (frame !== undefined) cancelAnimationFrame(frame);
      resumePaint?.();
    };
  }, [
    requestIdentity,
    load,
    props.workspaceId,
    props.refreshKey,
    chatMentionsEnabled,
    reloadNonce,
  ]);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let frame: number | undefined;
    let resumePaint: (() => void) | undefined;
    const graph = state.workspaceId === props.workspaceId ? state.graph : null;
    if (!chatMentionsEnabled || !graph) {
      setChatRows(null);
      setChatWalking(false);
      return;
    }
    if (walking || completedRequest.current !== requestIdentity) return;
    const current = () => active && requestIdentityRef.current === requestIdentity;
    const retry = () => {
      if (requestIdentityRef.current === requestIdentity) load();
    };
    let retained = chatRows?.workspaceId === props.workspaceId && chatRows.rows.length > 0;
    let restarted = false;
    setChatWalking(true);
    const walk = async () => {
      const rows = new Map<string, ChatFileMentionRecord>();
      let complete = true,
        mountsCovered = true;
      let cursor: string | undefined;
      try {
        do {
          const page = await bridge().chatFileMentionsPage({
            workspaceId: props.workspaceId,
            ...(cursor ? { cursor } : {}),
          });
          if (!current()) return;
          for (const row of page?.entries ?? []) rows.set(row.attachment.attachmentId, row);
          complete &&= page?.complete ?? true;
          mountsCovered &&= page?.mountsCovered ?? true;
          cursor = page?.nextCursor ?? undefined;
          if (!retained || !cursor)
            setChatRows({
              workspaceId: props.workspaceId,
              rows: [...rows.values()],
              complete,
              mountsCovered,
            });
          if (cursor)
            await new Promise<void>((resolve) => {
              resumePaint = resolve;
              frame = requestAnimationFrame(() => {
                timer = setTimeout(resolve, 0);
              });
            });
          if (!current()) return;
        } while (cursor);
        setChatWalking(false);
      } catch (error) {
        if (!current()) return;
        if (isChatMentionPageChanged(error)) {
          setChatRows(null);
          retained = false;
          if (!restarted) {
            restarted = true;
            void walk();
            return;
          }
        }
        setChatWalking(false);
        reportError.current?.("dohc could not load chat mentions.", error, retry);
      }
    };
    void walk();
    return () => {
      active = false;
      clearTimeout(timer);
      if (frame !== undefined) cancelAnimationFrame(frame);
      resumePaint?.();
    };
  }, [
    chatMentionsEnabled,
    walking,
    state.graph,
    state.workspaceId,
    props.workspaceId,
    requestIdentity,
    load,
  ]);

  const scopedState: GraphState =
    state.workspaceId === props.workspaceId && state.chatMentionsEnabled === chatMentionsEnabled
      ? state
      : {
          workspaceId: props.workspaceId,
          chatMentionsEnabled,
          status: "loading",
          graph: null,
          error: null,
        };
  const baseGraph = scopedState.graph ?? EMPTY_GRAPH;
  const mentionedGraph = useMemo(
    () =>
      chatMentionsEnabled && chatRows?.workspaceId === props.workspaceId
        ? {
            ...withChatMentions(baseGraph, chatRows.rows),
            complete: baseGraph.complete && chatRows.complete,
            mountsCovered: baseGraph.mountsCovered && chatRows.mountsCovered,
          }
        : baseGraph,
    [baseGraph, chatRows, chatMentionsEnabled, props.workspaceId],
  );

  const session = useWorkspaceSession();
  const connectionsQuery = useWorkspaceQuery(session, {
    key: `graph-connections\0${props.workspaceId}\0${props.refreshKey}\0${reloadNonce}`,
    load: async (signal) => {
      for (let busy = 0; ; busy++) {
        signal.throwIfAborted();
        try {
          return await bridge().linksConnections({ workspaceId: props.workspaceId });
        } catch (error) {
          if (refusalCode(error) !== "OVERLOADED" || signal.aborted) throw error;
          await new Promise((resolve) => setTimeout(resolve, Math.min(250 * 2 ** busy, 2000)));
        }
      }
    },
  });
  const [heldConnections, holdConnections] = useState<{
    workspaceId: string;
    value: LinksConnectionsResult;
  } | null>(null);
  const freshConnections = connectionsQuery.value;
  useEffect(() => {
    if (freshConnections)
      holdConnections({ workspaceId: props.workspaceId, value: freshConnections });
  }, [freshConnections, props.workspaceId]);
  const surgeRef = useRef({ armed: false, prev: null as Set<string> | null, nonce: 0 });
  const [approvalSurge, setApprovalSurge] = useState<ApprovalSurge | null>(null);
  useEffect(() => {
    surgeRef.current.armed = false;
    surgeRef.current.prev = null;
    setApprovalSurge(null);
    return bridge().onLocalAppsChanged((event) => {
      if (event.workspaceId === props.workspaceId) surgeRef.current.armed = true;
    });
  }, [props.workspaceId]);
  useEffect(() => {
    if (!freshConnections || freshConnections.scope !== "workspace") return;
    const requested = new Set(
      freshConnections.edges
        .filter((e) => e.kind === "app-uses-data" && e.approval === "requested")
        .map((e) => JSON.stringify([e.source, e.target])),
    );
    const { armed, prev } = surgeRef.current;
    surgeRef.current.armed = false;
    surgeRef.current.prev = requested;
    if (!armed || !prev) return;
    const edges = detectApprovedEdges(prev, freshConnections.edges);
    if (edges.length > 0) setApprovalSurge({ nonce: ++surgeRef.current.nonce, edges });
  }, [freshConnections, props.workspaceId]);
  const connections =
    freshConnections ??
    (heldConnections?.workspaceId === props.workspaceId ? heldConnections.value : undefined);
  const connectionsError = connectionsQuery.error;
  const retryConnections = connectionsQuery.retry;
  useEffect(() => {
    if (connectionsError) surgeRef.current.armed = false;
    if (connectionsError)
      reportError.current?.(
        "dohc could not load how Collections and apps connect.",
        connectionsError,
        () => void retryConnections(),
      );
  }, [connectionsError, retryConnections]);

  const settingsKey = `${props.workspaceId}\0${variant}`;
  const defaults = variant === "panel" ? PANEL_SETTINGS : DEFAULT_SETTINGS;
  const [savedSettings, setSettingsState] = useState({
    key: settingsKey,
    value: sessionSettings.get(settingsKey) ?? defaults,
  });
  const settings =
    savedSettings.key === settingsKey
      ? savedSettings.value
      : (sessionSettings.get(settingsKey) ?? defaults);
  const graph = useMemo(
    () => withConnections(mentionedGraph, connections, settings.records),
    [mentionedGraph, connections, settings.records],
  );
  const shownPath = useMemo(() => {
    const path = graphPathForTab(props.activePath);
    if (!path || settings.records) return path;
    const record = connections?.records.find((entry) => entry.paths.includes(path));
    return record?.collection ?? path;
  }, [props.activePath, settings.records, connections]);
  const setSettings = useCallback(
    (next: GraphSettingsValue) => {
      sessionSettings.set(settingsKey, next);
      setSettingsState({ key: settingsKey, value: next });
    },
    [settingsKey],
  );
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsTriggerRef = useRef<HTMLButtonElement | null>(null);
  const frame = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(false);
  const [showList, setShowList] = useState<boolean | null>(null);
  const [center, setCenter] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const listVisible = showList ?? !compact;
  useLayoutEffect(() => {
    const el = frame.current;
    if (!el || variant !== "page" || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([box]) => setCompact(box!.contentRect.width < 760));
    observer.observe(el);
    return () => observer.disconnect();
  }, [variant]);
  useLayoutEffect(() => {
    setShowList(null);
  }, [compact]);
  useLayoutEffect(() => {
    setCenter(null);
    setSearch("");
    setShowList(null);
  }, [settingsKey]);
  const deferredSearch = useDeferredValue(search);
  // The side panel is the open page's local graph; with no page open in the
  // graph, it shows the whole workspace.
  const localPath = variant === "panel" ? shownPath : center;
  const model = useMemo(
    () =>
      buildModel(
        graph,
        { hidden: settings.hidden, orphans: settings.orphans, depth: settings.depth },
        variant === "page" && !localPath ? deferredSearch : "",
        localPath,
      ),
    [graph, settings.hidden, settings.orphans, settings.depth, deferredSearch, localPath, variant],
  );
  const groups = useMemo(
    () => groupsFor(model, settings.groups, variant === "page"),
    [model, settings.groups, variant],
  );
  const activePath = localPath ?? shownPath;
  const activeIndex = activePath === null ? -1 : (model.index.get(activePath) ?? -1);
  const focused = variant === "page" && model.local ? model.nodes[activeIndex] : undefined;
  const exitFocus = useRef<HTMLButtonElement>(null);
  const listToggle = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (center && !model.local && scopedState.status === "ready") setCenter(null);
  }, [center, model.local, scopedState.status]);
  const [focusIndex, setFocusIndex] = useState(-1);
  // A pointed node is lit without keyboard focus: a hovered row or the search's active option.
  const [pointIndex, setPointIndex] = useState(-1);
  useEffect(() => {
    setFocusIndex(-1);
    setPointIndex(-1);
  }, [model]);

  const openNode = useCallback(
    (node: GraphNode, ...openIn: [OpenIn?]) => {
      if (node.kind === "chat-thread") props.onOpenChatThread?.(node, ...openIn);
      else if (node.kind === "heading") props.onOpenPath(node.filePath, node.headingAnchor);
      else if (node.kind === "connection") props.onOpenPath(connectionTabPath(node.connection));
      else props.onOpenPath(node.filePath);
    },
    [props],
  );
  const openIndex = useCallback(
    (index: number, ...openIn: [OpenIn?]) => {
      const node = model.sources[index];
      if (node) openNode(node, ...openIn);
    },
    [model, openNode],
  );

  const loadingBlank = scopedState.status === "loading" && !scopedState.graph;
  const showLoading = useDelayed(loadingBlank);
  const gathering = (walking || chatWalking) && scopedState.graph !== null;
  const filtered =
    !model.local &&
    (model.nodes.length < graph.nodes.length || model.links.length < graph.edges.length);
  const more = walking && scopedState.graph !== null ? "+" : "";
  const count = (shown: number, total: number, word: string) =>
    model.local
      ? plural(shown, word)
      : filtered
        ? `${shown.toLocaleString()} of ${plural(total, word)}`
        : `${total.toLocaleString()}${more} ${word}${total === 1 && !more ? "" : "s"}`;
  const itemCount = count(model.nodes.length, graph.nodes.length, "item");
  const linkCount = count(model.links.length, graph.edges.length, "link");
  const counts = `${itemCount}, ${linkCount}`;
  const notice = coverageNotice(graph);
  const empty = !loadingBlank && graph.nodes.length === 0 && scopedState.status !== "error";
  useEffect(() => {
    if (!approvalSurge) return;
    if (loadingBlank || empty) return setApprovalSurge(null);
    const timer = setTimeout(() => setApprovalSurge(null), APPROVAL_SURGE_MS + 100);
    return () => clearTimeout(timer);
  }, [approvalSurge, loadingBlank, empty]);

  const canvas = (
    <GraphCanvas
      nodes={model.nodes}
      links={model.links}
      groups={groups}
      activeIndex={activeIndex}
      activePath={activePath}
      focusIndex={focusIndex}
      pointIndex={pointIndex}
      display={settings.display}
      forces={settings.forces}
      approvalSurge={approvalSurge}
      surface={variant === "page" ? "bg" : "panel"}
      local={model.local}
      label={
        focused
          ? `Links to and from ${focused.title}`
          : model.local
            ? "Links to and from the open page"
            : "Workspace graph"
      }
      className={variant === "page" ? "h-full min-w-0 flex-1" : "h-72 w-full shrink-0"}
      controls={variant === "page"}
      onOpen={openIndex}
      onFocusChange={setFocusIndex}
    />
  );

  return (
    <div
      ref={frame}
      data-testid="graph-view"
      data-state={loadingBlank ? "loading" : scopedState.status}
      data-variant={variant}
      className={
        variant === "page"
          ? "@container/graph flex min-h-0 min-w-0 flex-1 flex-col bg-bg"
          : "flex min-h-0 flex-1 flex-col"
      }
    >
      <div
        className={`flex shrink-0 items-center border-b border-line ${variant === "page" ? "h-14 gap-2 px-4 @max-[30rem]/graph:gap-1 @max-[30rem]/graph:px-2" : "h-9 gap-1 px-3"}`}
      >
        {/* The side panel's own title names the Graph, so its row keeps the room for the counts. */}
        {variant === "page" ? (
          <span className="mr-2 flex shrink-0 items-center gap-2 font-serif text-[22px] tracking-tight text-ink @max-[34rem]/graph:hidden">
            <Waypoints size={18} aria-hidden className="text-hue-teal" />
            Graph
          </span>
        ) : model.local ? (
          <span
            data-testid="graph-local-badge"
            className="shrink-0 text-[12px] font-medium text-ink"
          >
            Local
          </span>
        ) : null}
        <span
          title={counts}
          className={`flex min-w-0 items-center gap-1 overflow-hidden text-[12px] tabular-nums text-muted ${variant === "page" ? "@max-[41rem]/graph:sr-only" : ""}`}
        >
          <span className="shrink-0">
            <output data-testid="graph-doc-count">{itemCount}</output>,
          </span>
          <output data-testid="graph-link-count" className="min-w-0 truncate">
            {linkCount}
          </output>
        </span>
        {notice && variant === "page" && !compact ? (
          <span
            data-testid="graph-unresolved-count"
            title={notice}
            className="inline-flex min-w-0 items-center gap-1 text-[12px] text-subtle"
          >
            <ListFilter size={12} aria-hidden className="shrink-0" />
            <span className="truncate">{notice}</span>
          </span>
        ) : notice ? (
          // The side panel has room for the counts only, so the notice is its icon.
          <span
            data-testid="graph-unresolved-count"
            role="img"
            aria-label={notice}
            title={notice}
            className="inline-flex shrink-0 text-subtle"
          >
            <ListFilter size={12} aria-hidden />
          </span>
        ) : null}
        {gathering ? (
          <p
            role="status"
            title="Gathering linked mentions…"
            className="min-w-0 truncate text-[12px] text-subtle"
          >
            Gathering linked mentions…
          </p>
        ) : null}
        <span className="ml-auto" />
        {focused ? (
          <button
            ref={exitFocus}
            type="button"
            aria-label="Exit focus"
            title="Exit focus"
            onClick={() => {
              setCenter(null);
              listToggle.current?.focus();
            }}
            className="flex h-8 min-w-0 items-center gap-2 rounded-lg bg-hue-teal/10 px-2 text-[13px] font-medium text-hue-teal hover:bg-hue-teal/15"
          >
            <Focus size={15} aria-hidden className="shrink-0" />
            <span className="truncate">{focused.title}</span>
            <X size={14} aria-hidden className="shrink-0" />
          </button>
        ) : variant === "page" ? (
          <GraphSearch
            value={search}
            model={model}
            groups={groups}
            onChange={setSearch}
            onOpen={openNode}
            onPointNode={setPointIndex}
          />
        ) : null}
        {props.chatMentionsAvailable ? (
          <IconButton
            data-testid="graph-chat-mentions-toggle"
            aria-label="Chat mentions"
            aria-pressed={includeChatMentions}
            title="Show chat and heading mentions"
            onClick={() => setIncludeChatMentions((value) => !value)}
            className="shrink-0"
          >
            <MessageSquare size={15} aria-hidden />
          </IconButton>
        ) : null}
        <IconButton
          aria-label="Refresh graph"
          title="Refresh graph"
          onClick={load}
          className="shrink-0"
        >
          <RefreshCw size={15} aria-hidden />
        </IconButton>
        <IconButton
          ref={settingsTriggerRef}
          data-testid="graph-settings-toggle"
          aria-label="Graph settings"
          aria-pressed={settingsOpen}
          title="Graph settings"
          onClick={() => {
            setSettingsOpen((open) => !open);
            if (compact) setShowList(false);
          }}
          className="shrink-0"
        >
          <SlidersHorizontal size={15} aria-hidden />
        </IconButton>
        {variant === "page" ? (
          <IconButton
            ref={listToggle}
            aria-label="Graph items"
            title="Graph items"
            aria-pressed={listVisible}
            onClick={() => {
              setSettingsOpen(false);
              setShowList(!listVisible);
            }}
            className="shrink-0"
          >
            <PanelRight size={16} aria-hidden />
          </IconButton>
        ) : null}
      </div>

      {empty ? (
        <EmptyState icon={FileText} title="Add a page to start a graph." />
      ) : (
        <div
          className={
            variant === "page"
              ? "relative flex min-h-0 flex-1"
              : "relative flex min-h-0 flex-1 flex-col"
          }
        >
          {variant === "page" && !loadingBlank ? (
            <div className="relative flex min-w-0 flex-1">
              {canvas}
              {model.nodes.length === 0 && scopedState.status === "ready" ? (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-4 text-center">
                  <p className="m-0 max-w-full text-sm text-muted wrap-anywhere">
                    {deferredSearch.trim()
                      ? `No items match "${deferredSearch.trim()}".`
                      : "No items match these filters."}
                  </p>
                  <button
                    type="button"
                    className="rounded-md border border-line bg-panel px-3 py-1.5 text-[13px] hover:bg-hover"
                    onClick={() =>
                      deferredSearch.trim()
                        ? setSearch("")
                        : setSettings({ ...settings, hidden: [], orphans: true })
                    }
                  >
                    {deferredSearch.trim() ? "Clear search" : "Show all items"}
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}
          {loadingBlank ? (
            <div
              className={
                variant === "page"
                  ? "flex flex-1 items-center justify-center"
                  : "flex h-72 shrink-0 items-center justify-center"
              }
            >
              {showLoading ? (
                <p role="status" className="text-[12px] text-subtle">
                  Gathering linked mentions…
                </p>
              ) : null}
            </div>
          ) : variant === "panel" ? (
            canvas
          ) : null}
          {scopedState.status === "error" ? (
            <div className="absolute left-2 top-2">
              <RetryRow testId="graph-retry" onRetry={load} />
            </div>
          ) : null}
          {variant === "page" && listVisible && !loadingBlank && model.nodes.length > 0 ? (
            <aside
              aria-label="Graph items"
              className={`flex min-h-0 flex-col border-l border-line bg-panel ${compact ? "absolute inset-y-0 right-0 z-10 w-64 max-w-full shadow-lg" : "w-64 shrink-0"}`}
            >
              <div className="flex h-11 shrink-0 items-center justify-between gap-1 border-b border-line px-3 text-[13px] font-medium">
                <span>
                  {focused
                    ? "Nearby items"
                    : deferredSearch.trim()
                      ? "Search results"
                      : "Most linked"}
                </span>
                <span className="text-[12px] font-normal tabular-nums text-muted">{itemCount}</span>
              </div>
              <GraphRows
                key={focused?.path ?? ""}
                model={model}
                groups={groups}
                activePath={activePath}
                onOpen={openNode}
                onFocusNode={setFocusIndex}
                onPointNode={setPointIndex}
                onExplore={(path) => {
                  setCenter(path);
                  if (compact) setShowList(false);
                  requestAnimationFrame(() => exitFocus.current?.focus());
                }}
              />
            </aside>
          ) : null}
          {settingsOpen ? (
            <GraphSettings
              value={settings}
              counts={model.kindCounts}
              curved={curvesLinks(model.links.map(([, , kind = LINK_STYLE.prose]) => kind))}
              local={variant === "panel"}
              focused={!!focused}
              triggerRef={settingsTriggerRef}
              onChange={setSettings}
              onClose={() => setSettingsOpen(false)}
            />
          ) : null}
          {variant === "panel" && !loadingBlank ? (
            <GraphRows
              model={model}
              groups={groups}
              activePath={shownPath}
              onOpen={openNode}
              onFocusNode={setFocusIndex}
              onPointNode={setPointIndex}
            />
          ) : null}
        </div>
      )}
    </div>
  );
}
