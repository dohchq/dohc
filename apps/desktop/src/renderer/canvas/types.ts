import type {
  ChatChannelRecord,
  DesktopUserSettingsResult,
  WorkspaceFileEntry,
} from "../../ipc/bridgeContract";

import type { CollectionTableView } from "../collectionTableViews";
export type CanvasView = Pick<CollectionTableView, "kind"> &
  Partial<Pick<CollectionTableView, "search" | "filters" | "sort">> & { field?: string };
export type Source =
  | { kind: "app"; path: string }
  | { kind: "table"; path: string; datasetId: string; tableId: string; view?: CanvasView }
  | { kind: "file"; path: string; sticky?: boolean }
  | { kind: "room" };

export type Point = { x: number; y: number };
export type Bounds = Point & { width: number; height: number };
export type Camera = Point & { zoom: number };
export type Placement = { id: string; source: Source; bounds: Bounds; z: number };
export type Report = (message: string, cause?: unknown, retry?: (() => void) | null) => void;
export interface CanvasContext {
  changeView?(id: string, view: CanvasView): void;
  canvasTitles?: ReadonlyMap<string, string>;
  workspaceId: string;
  channel: ChatChannelRecord;
  folder: string;
  files: readonly WorkspaceFileEntry[];
  folders: readonly string[];
  title: string;
  settings: DesktopUserSettingsResult | null;
  revision: number;
  open: (source: Source | Source[], at?: Point) => void;
  report: Report;
  notice: (message: string, undo?: () => void) => void;
  refresh: () => void;
  openSettings: () => void;
}
