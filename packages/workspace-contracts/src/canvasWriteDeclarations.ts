import { CANVAS_FLAG } from "./operationDeclaration";
import {
  CanvasRemoveInput,
  CanvasRemoveResult,
  CanvasUpdateInput,
  CanvasUpdateResult,
} from "./canvas";
import type { SocketAdmission, WriteFamily } from "./writeDeclaration";

const OWNER_ONLY = {
  receivedShare: "owner",
  readOnlyWorkspace: "refuse-file",
  run: "never-a-run",
  paths: "none",
} as const satisfies SocketAdmission;
// A person with Edit on a shared canvas may move and size its widgets, so the
// handler sends that to the server, which checks their access each time.
const SHARED_MOVES = {
  ...OWNER_ONLY,
  receivedShare: "standalone",
  readOnlyWorkspace: "handler-decides",
} as const satisfies SocketAdmission;
const SHARED =
  "On a canvas someone shared with you with Edit, pass only bounds: it moves the widget for everyone.";
const REASON =
  "Only the owning home can change a canvas layout. Shared profiles omit it; the socket refuses received shares and read-only workspaces, and the handler checks the canvas, run and widget revision each time.";
const UNDO =
  "For a run dohc started, Undo run in History restores the whole canvas layout, and skips it if anyone changed that canvas since.";
const REVISION = {
  name: "--revision",
  value: "revision",
  text: "The revision canvas show gave for this widget.",
} as const;
const EXAMPLE = [
  "00000000-0000-4000-8000-000000000000",
  "--revision",
  "0000000000000000000000000000000000000000000000000000000000000000",
] as const;

export const CANVAS_WRITE_DECLARATIONS = {
  canvasUpdate: {
    access: "write",
    capabilityId: "canvas.widget.update",
    ipc: { none: "The window changes widgets through the canvas it has open." },
    socket: {
      verb: "canvasUpdate",
      input: CanvasUpdateInput,
      result: CanvasUpdateResult,
      admission: SHARED_MOVES,
    },
    cli: {
      command: ["canvas", "update"],
      summary: "Change a list's view or a widget's bounds.",
      operands: "<widget-id>",
      flags: [
        REVISION,
        { name: "--view", value: "json", text: "Show a list in this view." },
        { name: "--bounds", value: "json", text: "Move and size it to { x, y, width, height }." },
        CANVAS_FLAG,
      ],
      notes: [
        "Pass --view, --bounds or both. A new --view replaces the old one; omit --view or --bounds to keep it. Refused if someone changed the widget since: run canvas show again.",
        SHARED,
        UNDO,
      ],
      example: [...EXAMPLE, "--bounds", '{"x":0,"y":0,"width":748,"height":470}'],
    },
    mcp: {
      tool: "dohc_update_widget",
      levels: ["owner", "edit"],
      hints: "change",
      group: "files-and-links",
      reason:
        "The owning home changes any widget. A person with Edit on a shared canvas changes only bounds, and the server checks their access, the widget and its last bounds each time. The handler checks the canvas, run and widget revision.",
      description: `Change a list widget's view or any work widget's bounds on a canvas in this home. For a single record, pass bounds only. Edit the original row through its Collection. ${SHARED} Pass widgetId and revision from dohc_read_canvas, with view, bounds or both. A new view replaces the old one. Omit view or bounds to keep it. A calendar needs a date field and a board needs a field to group by, in field. If someone changed the widget, read the canvas again. ${UNDO}`,
    },
  },
  canvasRemove: {
    access: "write",
    capabilityId: "canvas.widget.remove",
    ipc: { none: "The window removes widgets through the canvas it has open." },
    socket: {
      verb: "canvasRemove",
      input: CanvasRemoveInput,
      result: CanvasRemoveResult,
      admission: OWNER_ONLY,
    },
    cli: {
      command: ["canvas", "remove"],
      summary: "Remove a widget and keep its page, app, list or record.",
      operands: "<widget-id>",
      flags: [REVISION, CANVAS_FLAG],
      notes: [
        "Keeps the source and everyone's access. Refuses to remove an open app. Prints the reference, view and bounds canvas place needs to put it back.",
        UNDO,
      ],
      example: EXAMPLE,
    },
    mcp: {
      tool: "dohc_remove_widget",
      levels: ["owner"],
      hints: "change",
      group: "files-and-links",
      reason: REASON,
      description: `Remove a page, app, list or record widget from a canvas in this home. Its source and everyone's access stay. Pass widgetId and revision from dohc_read_canvas. Refused if someone changed the widget since or if the widget is an open app. Returns the reference, bounds and any list view dohc_place_widget needs to put it back. ${UNDO}`,
    },
  },
} as const satisfies WriteFamily;
