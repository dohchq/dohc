import { CanvasListInput, CanvasListResult, CanvasReadInput, CanvasReadResult } from "./canvas";
import type { OperationFamily } from "./operationDeclaration";

export const CANVAS_DECLARATIONS = {
  canvasList: {
    access: "read",
    admission: { receivedShare: "owner", readOnlyWorkspace: "refuse-chat" },
    capabilityId: "canvas.list",
    input: CanvasListInput,
    result: CanvasListResult,
    ipc: { none: "The window lists canvases from the layout files in the open home." },
    cli: {
      verb: "canvasList",
      command: ["canvas", "list"],
      summary: "List canvases in this home.",
      operands: "",
      example: [],
    },
    mcp: {
      tool: "dohc_list_canvases",
      levels: ["owner"],
      group: "files-and-links",
      notShared: "Only the owner's agents can list canvases in this home.",
      description:
        "List non-deleted canvases in this home with their folder, title, widget count, and optional drawing path. Pass a folder as `canvas` to dohc_read_canvas or dohc_place_widget when a home has more than one canvas.",
    },
  },
  canvasRead: {
    access: "read",
    admission: { receivedShare: "owner", readOnlyWorkspace: "refuse-chat" },
    capabilityId: "canvas.read",
    input: CanvasReadInput,
    result: CanvasReadResult,
    ipc: { none: "The window shows the canvas from the layout file it has open." },
    cli: {
      verb: "canvasRead",
      command: ["canvas", "show"],
      summary: "Show a canvas, its Sketch and widget placements.",
      operands: "",
      flags: [
        {
          name: "--canvas",
          value: "folder",
          text: "Target this canvas folder (defaults to the Room canvas or the only canvas).",
        },
      ],
      example: [],
    },
    mcp: {
      tool: "dohc_read_canvas",
      levels: ["owner"],
      group: "files-and-links",
      notShared: "Only the owner's agents can inspect canvases in this home.",
      description:
        "Inspect a canvas in this home. A private Room run reads its own canvas; external agents can pass `canvas` (from dohc_list_canvases) or omit it when the home has only one canvas. Returns the title, folder, optional drawing path, work references and widgets with placement IDs and bounds in canvas coordinates. For an arrow anchor, use x + u × width and y + v × height on its widget. Resolve apps and lists with dohc_links_work. Use file tools for authorized files.",
    },
  },
} as const satisfies OperationFamily;
