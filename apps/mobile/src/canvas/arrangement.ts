import { inkPathData } from "@dohc/excalidraw-scene/canvas";
import {
  isCanvasFile,
  nextZ,
  widgetSize,
  type CanvasSource,
} from "@dohc/workspace-contracts/canvas";
import {
  cleanStartPageUrl,
  normalizeBrowserUrl,
  phonePageUrl,
} from "@dohc/workspace-contracts/browser-url";
import { isSharedWithMePath } from "@dohc/workspace-contracts/workspace-paths";
import type { NamedFolder } from "../collections/documentCollectionName";
import { appGroups, ownedByCollection } from "../home/homeModel";
import { appName, type PhoneApp } from "../server/phoneApps";
import type { CollectionDescription } from "../server/phoneCollections";
import type { WorkDestination, WorkspaceFile } from "../server/workspaceReads";
import type { Source } from "./Widget";
import type { CanvasCard } from "./connected/model";
import { documentCollectionFolder } from "@dohc/workspace-contracts/collection";
import { fileSource } from "./sources/sources";

export type Choice = { source: CanvasSource; display: Source };
export type DraftCard = Pick<CanvasCard, "id" | "bounds" | "z" | "reference" | "sticky"> & {
  view?: { kind?: string; field?: string };
  choice?: Choice;
};
export type Cards = readonly DraftCard[];
export type Point = { x: number; y: number };
export type Camera = Point & { zoom: number };
export type Size = { width: number; height: number };
export function fit(frame: Size, area?: Point & Size): Camera {
  const { width, height } = frame;
  const zoom = area
    ? Math.min(
        1,
        Math.max(1, width - 48) / Math.max(1, area.width),
        Math.max(1, height - 48) / Math.max(1, area.height),
      )
    : 1;
  return {
    zoom,
    x: width / 2 - (area ? area.x + area.width / 2 : 0) * zoom,
    y: height / 2 - (area ? area.y + area.height / 2 : 0) * zoom,
  };
}

export function magnify(camera: Camera, by: number, focus: Point) {
  "worklet";
  const zoom = Math.max(0.00001, Math.min(3, camera.zoom * by));
  const ratio = zoom / camera.zoom;
  return {
    zoom,
    x: focus.x + (camera.x - focus.x) * ratio,
    y: focus.y + (camera.y - focus.y) * ratio,
  };
}

function limit(n: number) {
  "worklet";
  return Math.max(-1_000_000, Math.min(1_000_000, n));
}
export function penPath(points: Point[]) {
  return inkPathData("line", { x: 0, y: 0, width: 0, height: 0 }, points);
}

export function penPoint(camera: Camera, x: number, y: number) {
  const world = (n: number) => limit(Math.round((n / camera.zoom) * 10) / 10);
  return { x: world(x - camera.x), y: world(y - camera.y) };
}

export function sampleStroke(points: Point[], next: Point, zoom: number) {
  const last = points.at(-1)!;
  if (Math.hypot(next.x - last.x, next.y - last.y) * zoom < 1) return;
  if (points.length === 2000)
    points.splice(0, points.length, ...points.filter((_, i) => i % 2 === 0));
  points.push(next);
}

export function shifted(cards: Cards, id: string, dx: number, dy: number) {
  return cards.map((c) =>
    c.id === id
      ? { ...c, bounds: { ...c.bounds, x: limit(c.bounds.x + dx), y: limit(c.bounds.y + dy) } }
      : c,
  );
}

export function putAt(cards: Cards, id: string, { x, y }: Point) {
  return cards.map((c) => (c.id === id ? { ...c, bounds: { ...c.bounds, x, y } } : c));
}

/** The whole-number place a carried card is set down at. */
export function resting(n: number) {
  "worklet";
  return limit(Math.round(n));
}

type Span = { start: number; size: number };

/** Every start along one axis that puts a card of `size` edge to edge or centre to centre with one of `others`. */
export function alignments(size: number, others: readonly Span[]) {
  "worklet";
  return others.flatMap((o) => {
    const end = o.start + o.size;
    return [o.start, end, o.start - size, end - size, o.start + (o.size - size) / 2].map(resting);
  });
}

// In points on the screen. A line lets go further out than it draws, so a wobble at its edge meets it once.
const DRAWS_AT = 6;
const LETS_GO_AT = 10;

/** The alignment a card carried to `at` is drawn to, or null. `held` is the one it is on already. */
export function aligned(at: number, starts: readonly number[], zoom: number, held: number | null) {
  "worklet";
  if (held !== null && Math.abs(at - held) * zoom < LETS_GO_AT) return held;
  let nearest: number | null = null;
  let gap = DRAWS_AT / zoom;
  for (const start of starts) {
    const away = Math.abs(at - start);
    if (away > gap) continue;
    gap = away;
    nearest = start;
  }
  return nearest;
}

/** How far along one axis a glide from `at` may take the canvas and still show some of its `content`. */
export function glideRange(
  at: number,
  frame: number,
  content: Span,
  zoom: number,
): [number, number] {
  "worklet";
  const keep = Math.min(48, frame / 2);
  return [
    Math.min(at, keep - (content.start + content.size) * zoom),
    Math.max(at, frame - keep - content.start * zoom),
  ];
}

export function changes(before: readonly CanvasCard[], after: Cards) {
  const positions = new Map(after.map((c) => [c.id, c.bounds]));
  return before.flatMap((card) => {
    const b = positions.get(card.id);
    if (b && b.x === card.bounds.x && b.y === card.bounds.y) return [];
    return [{ before: card, to: b ? { x: b.x, y: b.y } : null }];
  });
}

/** The Apps the Library offers from a catalog: each of the person's own Apps approved for their phones, as Home shows it. */
export function appChoices(apps: readonly PhoneApp[] | null): Choice[] {
  const choices: Choice[] = [];
  for (const { app } of appGroups(apps ?? [])) {
    const { appRoot, publicationId, authorityRevision } = app;
    if (app.approved && app.audience === "owner" && !isSharedWithMePath(appRoot))
      choices.push({
        source: { kind: "app", appRoot, publicationId, authorityRevision },
        display: { kind: "app", name: appName(app) },
      });
  }
  return choices;
}

/**
 * The files the Library offers, as the desktop's Add offers them: each page, sketch and other file, and each Document
 * Collection (one of `documentCollections`) by its collection.yaml, under its own name. A Collection's own files show
 * only through it, so neither a Document Collection's records nor a Data Collection's engine files show here.
 */
export function fileChoices(
  files: readonly WorkspaceFile[],
  documentCollections: readonly NamedFolder[],
): Choice[] {
  const folders = new Set(documentCollections.map((each) => each.path));
  const owned = ownedByCollection(files, folders);
  const choices: Choice[] = [];
  for (const file of files) {
    const { path, objectId } = file;
    if (isCanvasFile(path) || isSharedWithMePath(path)) continue;
    const folder = documentCollectionFolder(path);
    if (folder ? !folders.has(folder) : owned(file)) continue;
    choices.push({
      source: { kind: "file", path, objectId },
      display: fileSource(path, documentCollections),
    });
  }
  return choices;
}

/**
 * After a refused save, the draft with each added App as the catalog's `choices` have it now: an App approved again as
 * another version takes that version, and one no longer approved is left out, by name in `left`. Null when every added
 * App is as the catalog has it, so the refusal was for something else.
 */
export function approvedNow(
  cards: Cards,
  choices: readonly Choice[],
): { readonly cards: Cards; readonly left: readonly string[] } | null {
  const now = new Map(
    choices.flatMap((choice) =>
      choice.source.kind === "app" ? [[choice.source.appRoot, choice] as const] : [],
    ),
  );
  const left: string[] = [];
  let changed = false;
  const next = cards.flatMap((card) => {
    const added = card.choice;
    if (added?.source.kind !== "app") return [card];
    const current = now.get(added.source.appRoot);
    const source = current?.source.kind === "app" ? current.source : null;
    if (
      source?.publicationId === added.source.publicationId &&
      source.authorityRevision === added.source.authorityRevision
    )
      return [card];
    changed = true;
    if (current) return [{ ...card, choice: current }];
    left.push("name" in added.display ? added.display.name : added.source.appRoot);
    return [];
  });
  return changed ? { cards: next, left } : null;
}

export function tableChoices({ datasetId, tables }: CollectionDescription): Choice[] {
  return tables
    .filter((t) => t.canRead)
    .map(({ name, tableId }) => ({
      source: { kind: "table", datasetId, tableId },
      display: { kind: "list", name },
    }));
}

export function webChoice(typed: string, origin: string): Choice | null {
  const result = normalizeBrowserUrl(typed);
  const url = result.ok && cleanStartPageUrl(result.url);
  if (!url || !phonePageUrl(new URL(url), origin)) return null;
  const host = new URL(url).host;
  return {
    source: { kind: "browser", url },
    display: { kind: "browser", name: host, host, desktop: false },
  };
}

export function widgetKey(source: CanvasSource | WorkDestination) {
  if (source?.kind === "room") return "room";
  if (source?.kind === "file") return "file:" + source.objectId;
  if (source?.kind === "app") return "app:" + source.appRoot;
  if (source?.kind === "record" || (source?.kind === "table" && source.recordId !== undefined))
    return JSON.stringify([source.datasetId, source.tableId, source.recordId]);
  if (source?.kind === "collection" || source?.kind === "table")
    return JSON.stringify([source.datasetId, source.tableId]);
}

export function placedKeys(cards: Cards, target: (reference: string) => WorkDestination) {
  return new Set(
    cards.flatMap((card) => {
      if (card.reference === "room") return ["room"];
      if (card.view && (card.view.kind !== "table" || card.view.field)) return [];
      const key = widgetKey(card.choice?.source ?? target(card.reference));
      return key ? [key] : [];
    }),
  );
}

export function place(cards: Cards, choice: Choice, id: string): DraftCard {
  const size = widgetSize(choice.source);
  const x = resting(cards.find((c) => c.reference === "room")?.bounds.x ?? -size.width / 2);
  let y = -size.height / 2;
  for (const { bounds: b } of [...cards].sort((a, b) => a.bounds.y - b.bounds.y)) {
    if (x + size.width + 20 > b.x && x < b.x + b.width + 20 && y + size.height + 20 > b.y)
      y = Math.max(y, b.y + b.height + 20);
  }
  return {
    id,
    choice,
    reference: choice.source.kind,
    bounds: { ...size, x, y: limit(y) },
    z: nextZ(cards),
  };
}

export const placedAll = (cards: readonly { id: string }[], added: readonly { id: string }[]) =>
  added.every((a) => cards.some((c) => c.id === a.id));

export const additions = (cards: Cards) =>
  cards.flatMap(({ id, bounds, choice }) =>
    choice ? [{ id, bounds, source: choice.source }] : [],
  );
