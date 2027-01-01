import type {
  ChatChannelRecord,
  DesktopUserSettingsResult,
  WorkspaceFileEntry,
} from "../../ipc/bridgeContract";

import type { DateChoice } from "../collections/calendarDateChoice";
import type { Bounds, CanvasView, Point, Source } from "../../canvasLayout";
import type { ErrorDetailField } from "../shell/copyDetails";
import type { ShellError } from "../shell/useShellError";
export type { Bounds, CanvasView, Point, Source } from "../../canvasLayout";
export type { Placement } from "../../canvasPlacement";
// A widget’s finished move or resize, from where it last lay.
export type Move = { id: string; from: Bounds; to: Bounds };
export type MoveInput = "drag" | "resize" | "key";
export type Camera = Point & { zoom: number };
// How the drawing editor shares the stage's camera.
export type CameraLink = {
  get(): Camera;
  // Heard each time the stage paints, once it has moved.
  subscribe(listener: () => void): () => void;
  follow(camera: Camera): void;
};
// `identity` names a lasting problem, so its row can be taken back once it's fixed.
// `details` go into Copy details, such as the cause a check reported and its log.
export type Report = (
  message: string,
  cause?: unknown,
  retry?: (() => void) | null,
  identity?: string,
  details?: ReadonlyArray<ErrorDetailField>,
  action?: ShellError["action"],
) => void;
// What someone types for a new note until its editor opens. It lives here so code outside the
// renderer that reads canvas types doesn't load the editor.
export type TypeAheadHold = {
  text: string;
  note: { workspaceId: string; versionId: string | undefined; path: string };
  /** The copy of `text` in Recovery, made when typing ends. */
  draft: number | undefined;
  /** A newer note asked for typing, so this note no longer takes focus. */
  replaced: boolean;
  /** The note could not be made or placed, so no editor is coming. */
  refused: boolean;
  /** The note has no text yet. If it has some when it opens, it can be another note. */
  blank: boolean;
  end: () => void;
};
// A board made from files. `discard` takes its new list back after Undo, unless another widget
// (`shared`) shows it too. `change` starts over with the choices open.
export type NewBoard = {
  message: string;
  discard?: (shared: boolean) => Promise<void>;
  change?: () => void;
};
export interface CanvasContext {
  changeView?(id: string, view: CanvasView, defer?: DateChoice): void;
  canvasTitles?: ReadonlyMap<string, string>;
  workspaceId: string;
  channel: ChatChannelRecord;
  folder: string;
  files: readonly WorkspaceFileEntry[];
  folders: readonly string[];
  title: string;
  settings: DesktopUserSettingsResult | null;
  revision: number;
  directOpen?: boolean;
  open: (
    source: Source | Source[],
    at?: Point,
    // "background" places a widget without taking focus from the one that asked.
    intent?:
      | "reference"
      | "edit"
      | "background"
      | "openApp"
      | { board: NewBoard }
      | { beside: string }
      | { original: string },
    // A new note's held typing, which its editor takes once ready.
    hold?: TypeAheadHold,
    // The section of a Page to land on, from a section link: MarkdownView's HeadingTarget, written
    // out so code outside the renderer that reads canvas types doesn't load the editor.
    heading?: { anchor: string; occurrence?: number; nonce: number },
    // The line of a Search match to land on: MarkdownView's ScrollTarget, written out likewise.
    match?: { path: string; line: number; nonce: number },
  ) => void;
  // Places a list that finished after its form was closed, without taking focus. Says it is in the
  // Library if this canvas was deleted, or its desk replaced, by then.
  placeLater?: (source: Source) => Promise<void>;
  report: Report;
  // Shakes Add for something that could not go on this canvas, while it is in front.
  refuseAdd: () => void;
  notice: (
    message: string,
    undo?: () => void,
    // `quiet` gives the notice of that identity new words where it stands.
    options?: { identity: string; warning?: true; quiet?: boolean; onDismiss?(): void },
  ) => void;
  refresh: () => void;
  appEdits?: {
    live: { readonly current: boolean };
    pending: Set<string>;
    listeners: Set<(root: string) => void>;
  };
  openSettings: (action?: "add" | "automations" | { agentId: string }) => void;
  openChat?: (target: { channelId: string }) => void;
  sharePath?: (path: string) => void;
  openToEditFor?: (path: string) => (() => void) | undefined;
  // Opens Undo run for an agent run in this home.
  undoAgentRun?: (target: { agentRunId: string; agentName: string | null }) => void;
  mountContentEpoch?: number;
  versionEpoch?: number;
  // The version open instead of Main. Its name can come later than its id.
  openVersion?: { id: string; name?: string } | null;
}
