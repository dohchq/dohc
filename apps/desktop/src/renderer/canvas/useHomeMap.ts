import { fileDisplayName } from "@dohc/workspace-contracts/kinds";
import { isDecisionCard, safeBrowserTitle } from "@dohc/workspace-contracts/canvas";
import { useEffect, useMemo, useRef } from "react";
import type { WorkspaceFileEntry } from "../../ipc/bridgeContract";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { readTables } from "./canvasLibrary";
import { sourceName } from "./canvasReport";
import {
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
  JSON.stringify([source.datasetId, source.tableId]);

// The same metadata as Find. No widget bodies, guests or record queries.
// Stop between IPC batches if the map closes or the home changes.
async function readNames(workspaceId: string, references: string[], signal: AbortSignal) {
  const sources = new Map<string, Source>();
  const tables = new Map<string, string>();
  let incomplete = false;
  for (let i = 0; i < references.length; i += 64) {
    signal.throwIfAborted();
    try {
      const answer = await resolveCardsReporting(workspaceId, references.slice(i, i + 64));
      for (const [ref, source] of answer.sources) sources.set(ref, source);
      incomplete ||= answer.missed;
    } catch {
      incomplete = true;
    }
  }
  signal.throwIfAborted();
  if ([...sources.values()].some((source) => source.kind === "table")) {
    try {
      for (const { source, title } of await readTables(workspaceId, signal)) {
        if (source.kind === "table") tables.set(tableKey(source), title);
      }
    } catch {
      signal.throwIfAborted();
      incomplete = true;
    }
  }
  return { sources, tables, incomplete };
}

function describe(
  card: Layout["cards"][number],
  names: Awaited<ReturnType<typeof readNames>> | undefined,
  details: ReadonlyMap<string, string>,
): Pick<MapWidget, "kind" | "title" | "detail"> | undefined {
  if (isBrowserCard(card)) {
    const { title, url } = card.browser;
    return { kind: "browser", title: safeBrowserTitle(title, url) || new URL(url).host };
  }
  if (isDecisionCard(card)) return { kind: "comparison", title: "Comparison" };
  if (!isWorkCard(card)) return;
  if (card.reference === "room") return { kind: "room", title: "Room" };
  const source = names?.sources.get(card.reference);
  if (source?.kind === "file")
    return { kind: "file", title: fileDisplayName(source.path), detail: details.get(source.path) };
  if (source?.kind === "app") return { kind: "app", title: sourceName(source) };
  if (source?.kind === "table") {
    const name = names?.tables.get(tableKey(source));
    if (source.recordId !== undefined) return { kind: "record", title: "Record", detail: name };
    const kind = card.view?.kind ?? "table";
    return { kind, title: name || "List", detail: kind[0]!.toUpperCase() + kind.slice(1) };
  }
  return { kind: "unknown", title: names ? "Source unavailable" : "Loading…" };
}

export function useHomeMap<T extends { layout: Layout }>(
  workspaceId: string,
  canvases: readonly T[],
  files: readonly WorkspaceFileEntry[],
  revision: number,
) {
  const references = useMemo(
    () => [...new Set(canvases.flatMap(({ layout }) => workReferences(layout.cards)))].sort(),
    [canvases],
  );
  const names = useWorkspaceQuery(useWorkspaceSession(), {
    key: JSON.stringify(references),
    manual: !references.length,
    load: (signal) => readNames(workspaceId, references, signal),
  });
  const previous = useRef({ files, revision, retry: names.retry });
  useEffect(() => {
    const last = previous.current;
    previous.current = { files, revision, retry: names.retry };
    if (
      references.length &&
      last.retry === names.retry &&
      (files !== last.files || revision !== last.revision)
    )
      void names.retry();
  }, [files, revision, references.length, names.retry]);

  const value = names.value;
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
        const label = describe(card, value, details);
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
  }, [canvases, value]);
  return {
    maps,
    pending: names.pending,
    incomplete: value?.incomplete || !!names.error,
    retry: names.retry,
  };
}
