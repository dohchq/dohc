import type { WorkReferenceOpen } from "@dohc/workspace-contracts/links";
import type { BrowserCard, CollectionTableView } from "@dohc/workspace-contracts/canvas";
export {
  Layout,
  canvasFolder,
  isBrowserCard,
  isKnownCard,
  isWorkCard,
  marker,
  print,
  workReferences,
  type BrowserCard,
  type Card,
  type KnownCard,
  type WorkCard,
} from "@dohc/workspace-contracts/canvas";
export type CanvasView = Pick<CollectionTableView, "kind"> &
  Partial<Pick<CollectionTableView, "search" | "filters" | "sort">> & { field?: string };
/** Whether an app's version is Main's. Only Main's app is published, summarized or opened in one click. */
export const isMain = (versionId: string | undefined) =>
  versionId === undefined || versionId === "main";

export type Source =
  // `versionId` names the open version when it is not Main.
  | { kind: "app"; path: string; versionId?: string }
  | {
      kind: "table";
      path: string;
      datasetId: string;
      tableId: string;
      /** A single record has its own work reference and no list view settings. */
      recordId?: string | number;
      view?: CanvasView;
      name?: string;
    }
  | { kind: "file"; path: string; expectedObjectId?: string }
  | { kind: "room" }
  | { kind: "browser"; url: string; title?: string; profile: "default" | "incognito" };

export const browserCardSource = ({ browser }: BrowserCard): Source => ({
  kind: "browser",
  ...browser,
  profile: browser.profile ?? "default",
});

export type SharedList = { kind: "list"; datasetId: string; tableId: string; view?: CanvasView };
export function sharedSource(open: WorkReferenceOpen | null): Source | SharedList | undefined {
  if (open?.to === "data") {
    if (open.recordId !== undefined) return;
    if (open.datasetPath === undefined)
      return { kind: "list", datasetId: open.datasetId, tableId: open.tableId };
  }
  return widgetSource(open);
}

export type Point = { x: number; y: number };
export type Bounds = Point & { width: number; height: number };

export function widgetSource(
  open: WorkReferenceOpen | null,
  versionId?: string,
): Source | undefined {
  if (open?.to === "file") return { kind: "file", path: open.path };
  if (open?.to === "app")
    return { kind: "app", path: open.path, ...(isMain(versionId) ? {} : { versionId }) };
  if (open?.to === "data" && open.datasetPath !== undefined)
    return {
      kind: "table",
      path: open.datasetPath,
      tableId: open.tableId,
      datasetId: open.datasetId,
      ...(open.recordId !== undefined && { recordId: open.recordId }),
    };
}
