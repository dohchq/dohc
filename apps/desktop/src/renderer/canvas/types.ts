import type {
  ChatChannelRecord,
  DesktopUserSettingsResult,
  WorkspaceFileEntry,
} from "../../ipc/bridgeContract";

import type { Bounds, CanvasView, Point, Source } from "../../canvasLayout";
export type { Bounds, CanvasView, Point, Source } from "../../canvasLayout";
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
  open: (source: Source | Source[], at?: Point, intent?: "reference" | "edit") => void;
  report: Report;
  notice: (message: string, undo?: () => void) => void;
  refresh: () => void;
  openSettings: (action?: "add") => void;
  sharePath?: (path: string) => void;
  openToEditFor?: (path: string) => (() => void) | undefined;
  mountContentEpoch?: number;
  versionEpoch?: number;
}
