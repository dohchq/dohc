import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
import { isDecisionCard, safeBrowserTitle } from "@dohc/workspace-contracts/canvas";
import { useEffect, useMemo, useRef, useState } from "react";
import type { WorkspaceFileEntry } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { isDatasetDescriptor } from "../path";
import { useWorkspaceQuery, type WorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { readTables, sourceKey } from "./canvasLibrary";
import { sourceName } from "./canvasReport";
import {
  activityMovesSources,
  canvasFolder,
  isBrowserCard,
  isWorkCard,
  resolveCardsReporting,
  workReferences,
  type Layout,
} from "./canvasStore";
import { fileDetails } from "./fileScope";
import type { MapWidget } from "./homeMapModel";
import type { Source } from "./types";

const tableKey = (source: Extract<Source, { kind: "table" }>) =>
  sourceKey({ ...source, recordId: undefined });

type Names = {
  sources: Map<string, Source>;
  tables: Map<string, string>;
  unread: Set<string>;
  missing: Set<string>;
  incomplete: boolean;
};

// The same metadata as Find. No widget bodies, guests or record queries.
// Stop between IPC batches if the map closes or the home changes.
async function readNames(
  workspaceId: string,
  references: string[],
  signal: AbortSignal,
  kept?: Names,
): Promise<Names> {
  const sources = new Map<string, Source>();
  const unread = new Set<string>();
  const missing = new Set<string>();
  let failure: { error: unknown } | undefined;
  let answered = false;
  for (let i = 0; i < references.length; i += 64) {
    signal.throwIfAborted();
    const batch = references.slice(i, i + 64);
    try {
      const answer = await resolveCardsReporting(workspaceId, batch, kept?.sources);
      answered = true;
      for (const [ref, source] of answer.sources) sources.set(ref, source);
      for (const ref of answer.unread) unread.add(ref);
      for (const ref of batch) if (!sources.has(ref) && !unread.has(ref)) missing.add(ref);
    } catch (error) {
      failure ??= { error };
      for (const ref of batch) {
        unread.add(ref);
        const source = kept?.sources.get(ref);
        if (source) sources.set(ref, source);
      }
    }
  }
  signal.throwIfAborted();
  if (failure && !answered) throw failure.error;
  let tables = new Map<string, string>();
  let incomplete = unread.size > 0;
  if ([...sources.values()].some((source) => source.kind === "table")) {
    try {
      for (const { source, title } of await readTables(workspaceId, signal)) {
        if (source.kind === "table") tables.set(tableKey(source), title);
      }
    } catch {
      signal.throwIfAborted();
      if (kept) tables = kept.tables;
      incomplete = true;
    }
  }
  return { sources, tables, unread, missing, incomplete };
}

function describe(
  card: Layout["cards"][number],
  names: Names | undefined,
  failed: boolean,
  details: ReadonlyMap<string, string>,
): Pick<MapWidget, "kind" | "title" | "detail" | "sourceId"> | undefined {
  if (isBrowserCard(card)) {
    const { title, url } = card.browser;
    return { kind: "browser", title: safeBrowserTitle(title, url) || new URL(url).host };
  }
  if (isDecisionCard(card)) return { kind: "comparison", title: "Comparison" };
  if (!isWorkCard(card)) return;
  if (card.reference === "room") return { kind: "room", title: "Room" };
  const source = names?.sources.get(card.reference);
  if (!source || !("path" in source)) {
    const title =
      failed || names?.unread.has(card.reference)
        ? "Couldn’t load"
        : names?.missing.has(card.reference)
          ? "Source unavailable"
          : "Loading…";
    return { kind: "unknown", title };
  }
  const sourceId = sourceKey(source);
  if (source.kind === "file")
    return {
      sourceId,
      kind: "file",
      title: fileDisplayName(source.path),
      detail: details.get(source.path),
    };
  if (source.kind === "app") return { sourceId, kind: "app", title: sourceName(source) };
  const name = names?.tables.get(tableKey(source));
  if (source.recordId !== undefined)
    return { sourceId, kind: "record", title: "Record", detail: name };
  const kind = card.view?.kind ?? "table";
  return { sourceId, kind, title: name || "List", detail: kind[0]!.toUpperCase() + kind.slice(1) };
}

export function useHomeMap<T extends { layout: Layout }>(
  workspaceId: string,
  canvases: readonly T[],
  files: readonly WorkspaceFileEntry[],
  homeRevision: number,
) {
  const references = useMemo(
    () => [...new Set(canvases.flatMap(({ layout }) => workReferences(layout.cards)))].sort(),
    [canvases],
  );
  // Keep the last answer within this visit. Changes during a read request
  // one more pass with the latest inputs, even if activity never quiets down.
  const names: WorkspaceQuery<Names> = useWorkspaceQuery(useWorkspaceSession(), {
    key: references.length ? workspaceId : "",
    manual: !references.length,
    load: (signal) => readNames(workspaceId, references, signal, names.value),
  });
  const key = references.join(",");
  const { value, pending, retry } = names;
  const failed = names.error !== null;
  // The map also shows files on unvisited canvases. After an external rename
  // the engine can capture the old path after the watcher has already fired.
  const [sourceRevision, changed] = useState(0);
  const sources = value?.sources;
  useEffect(() => {
    return bridge().onWorkspaceActivity((event) => {
      if (event.workspaceId !== undefined && event.workspaceId !== workspaceId) return;
      // Broad and chat events already advance the home's revision.
      if (!event.paths || event.chatChanged) return;
      if (
        event.paths.some(isDatasetDescriptor) ||
        (sources
          ? activityMovesSources(event, sources, bridge().platform)
          : event.paths.length || event.pathSetChanged)
      )
        changed((n) => n + 1);
    });
  }, [sources, workspaceId]);
  const revision = homeRevision + sourceRevision;
  const previous = useRef({ files, revision, key, retry });
  useEffect(() => {
    const last = previous.current;
    if (last.retry === retry && pending) return;
    previous.current = { files, revision, key, retry };
    if (
      key &&
      last.retry === retry &&
      (files !== last.files || revision !== last.revision || key !== last.key)
    )
      void retry();
  }, [files, revision, key, pending, retry]);

  const maps = useMemo(() => {
    const titles = new Map(canvases.map(({ layout }) => [canvasFolder(layout.id), layout.title]));
    const paths: string[] = [];
    for (const source of value?.sources.values() ?? []) {
      if (source.kind === "file") paths.push(source.path);
    }
    const details = fileDetails(paths, titles);
    return canvases.map((canvas) => {
      const { layout } = canvas;
      const widgets: MapWidget[] = [];
      for (const card of layout.cards) {
        const label = describe(card, value, failed, details);
        if (!label) continue;
        widgets.push({
          ...label,
          canvas: layout.id,
          card: card.id,
          reference: card.reference,
          bounds: card.bounds,
          z: card.z,
        });
      }
      return {
        ...canvas,
        id: layout.id,
        title: layout.title,
        widgets: widgets.sort((a, b) => a.z - b.z),
      };
    });
  }, [canvases, value, failed]);
  return {
    maps,
    pending,
    incomplete: value?.incomplete || failed,
    retry,
  };
}
