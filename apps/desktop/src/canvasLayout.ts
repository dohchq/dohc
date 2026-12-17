import type { WorkReferenceOpen } from "@dohc/workspace-contracts/links";
import {
  Layout,
  type BrowserCard,
  type CollectionTableView,
} from "@dohc/workspace-contracts/canvas";
export {
  Layout,
  canvasFolder,
  isBrowserCard,
  isKnownCard,
  isWorkCard,
  marker,
  workReferences,
  type BrowserCard,
  type Card,
  type KnownCard,
  type WorkCard,
} from "@dohc/workspace-contracts/canvas";
export const print = (layout: Layout) => JSON.stringify(Layout.parse(layout), null, 2) + "\n";
export type CanvasView = Pick<CollectionTableView, "kind"> &
  Partial<Pick<CollectionTableView, "search" | "filters" | "sort">> & { field?: string };
export type Source =
  | { kind: "app"; path: string }
  | {
      kind: "table";
      path: string;
      datasetId: string;
      tableId: string;
      view?: CanvasView;
      /** The list's name when the caller knows it, until the widget reads its own. */
      name?: string;
    }
  | { kind: "file"; path: string }
  | { kind: "room" }
  | { kind: "browser"; url: string; title?: string; profile: "default" | "incognito" };

export const browserCardSource = ({ browser }: BrowserCard): Source => ({
  kind: "browser",
  ...browser,
  profile: browser.profile ?? "default",
});

export type Point = { x: number; y: number };
export type Bounds = Point & { width: number; height: number };

export function widgetSource(open: WorkReferenceOpen | null): Source | undefined {
  if (open?.to === "file" || open?.to === "app") return { kind: open.to, path: open.path };
  if (open?.to === "data" && open.recordId === undefined)
    return {
      kind: "table",
      path: open.datasetPath,
      tableId: open.tableId,
      datasetId: open.datasetId,
    };
}
