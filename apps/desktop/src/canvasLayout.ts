import type { WorkReferenceOpen } from "@dohc/workspace-contracts/links";
import { Layout, type CollectionTableView } from "@dohc/workspace-contracts/canvas";
export {
  Layout,
  canvasFolder,
  isKnownCard,
  marker,
  workReferences,
  type Card,
  type KnownCard,
} from "@dohc/workspace-contracts/canvas";
export const print = (layout: Layout) => JSON.stringify(Layout.parse(layout), null, 2) + "\n";
export type CanvasView = Pick<CollectionTableView, "kind"> &
  Partial<Pick<CollectionTableView, "search" | "filters" | "sort">> & { field?: string };
export type Source =
  | { kind: "app"; path: string }
  | { kind: "table"; path: string; datasetId: string; tableId: string; view?: CanvasView }
  | { kind: "file"; path: string }
  | { kind: "room" };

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
