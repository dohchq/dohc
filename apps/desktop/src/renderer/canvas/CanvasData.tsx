import type { LinksConnectionsResult } from "@dohc/workspace-contracts/links";
import { AppWindow, Database, PanelsTopLeft, Table2, Waypoints } from "lucide-react";
import { bridge } from "../bridge";
import { useRevisionChange } from "../workspace/useRevisionChange";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { readTables } from "./canvasLibrary";
import type { CanvasContext, Source } from "./types";

export function canvasConnections(
  graph: LinksConnectionsResult,
  sources: Source[],
  channelId: string,
) {
  const visible = new Set(
    graph.nodes
      .filter((n) =>
        sources.some((s) => {
          switch (s.kind) {
            case "app":
              return n.kind === "app" && n.path === s.path;
            case "table":
              return n.kind === "dataset" && n.datasetId === s.datasetId && n.path === s.path;
            case "room":
              return n.kind === "group" && n.channelId === channelId;
            case "browser":
              return false;
            case "file":
              return (
                n.kind === "document-collection" &&
                graph.records.some((r) => r.collection === n.id && r.paths.includes(s.path))
              );
          }
        }),
      )
      .map((n) => n.id),
  );
  const datasets = new Set(sources.flatMap((s) => (s.kind === "table" ? s.datasetId : [])));
  const nodes = new Map(graph.nodes.map((n) => [n.id, n]));
  const links = graph.edges.flatMap((e) => {
    if (!visible.has(e.source) && !visible.has(e.target)) return [];
    const source = nodes.get(e.source),
      target = nodes.get(e.target);
    if (!source || !target) return [];
    if (
      e.kind === "app-uses-data" &&
      e.approval === "approved" &&
      target.kind === "dataset" &&
      target.datasetId
    )
      datasets.add(target.datasetId);
    const label =
      e.kind === "app-uses-data"
        ? e.approval === "approved"
          ? "Uses"
          : "Requests access to"
        : e.kind === "automation-trigger"
          ? "Triggers"
          : e.kind === "automation-action"
            ? "Acts on"
            : "Links to";
    return [{ source, target, label }];
  });
  return { links, datasets };
}

export function CanvasData({
  ctx,
  alsoOn,
  connections,
  sources,
  open,
}: {
  ctx: CanvasContext;
  alsoOn: [
    string,
    { name: string; canvases: { id: string; label: string; onSelect: () => void }[] },
  ][];
  connections: boolean;
  sources: Source[];
  open: (source: Extract<Source, { kind: "table" }>) => void;
}) {
  const { workspaceId } = ctx;
  const query = useWorkspaceQuery(useWorkspaceSession(), {
    key: JSON.stringify([ctx.folder, connections]),
    load: async (signal) => {
      const graph = await bridge().linksConnections({ workspaceId });
      signal.throwIfAborted();
      const items = connections ? [] : await readTables(workspaceId, signal);
      return { graph, items };
    },
  });
  // Chat and file activity read again behind what is shown instead of flashing Loading.
  useRevisionChange(ctx.revision, () => {
    void query.retry();
  });
  const rows = alsoOn.map(([ref, { name, canvases }]) => (
    <div className="cv-link" key={ref}>
      <span>
        <Waypoints size={16} />
        {name}
      </span>
      <small>Also on</small>
      <span>
        <PanelsTopLeft size={16} />
        {canvases.map((place) => (
          <button key={place.id} className="cv-btn" onClick={place.onSelect}>
            {place.label}
          </button>
        ))}
      </span>
    </div>
  ));
  if (query.error || !query.value)
    return (
      <section className="cv-related">
        {rows}
        {query.error ? (
          <div role="alert">
            Couldn’t load canvas data.{" "}
            <button className="cv-btn" onClick={() => void query.retry()}>
              Try again
            </button>
          </div>
        ) : (
          <p role="status">Loading…</p>
        )}
      </section>
    );
  const { graph, items } = query.value;
  const { links, datasets } = canvasConnections(graph, sources, ctx.channel.id);
  const records = items.flatMap(({ source, title, detail }) =>
    source.kind === "table" && datasets.has(source.datasetId) ? [{ source, title, detail }] : [],
  );
  return (
    <section className="cv-related">
      {rows}
      {!graph.complete && <p>Some connections couldn’t be shown.</p>}
      {connections ? (
        links.length ? (
          links.map(({ source, target, label }, i) => (
            <div className="cv-link" key={i}>
              <span>
                {source.kind === "app" ? <AppWindow size={16} /> : <Waypoints size={16} />}
                {source.title}
              </span>
              <small>{label}</small>
              <span>
                <Database size={16} />
                {target.title}
              </span>
            </div>
          ))
        ) : rows.length ? null : (
          <p>No app or data connections found on this canvas.</p>
        )
      ) : records.length ? (
        records.map(({ source, title, detail }) => (
          <button
            key={source.datasetId + source.tableId}
            className="cv-row"
            onClick={() => open(source)}
          >
            <Table2 size={16} />
            {title}
            <small>{detail}</small>
          </button>
        ))
      ) : (
        <p>Tables and records from connected apps will appear here.</p>
      )}
    </section>
  );
}
