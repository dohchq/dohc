import { CANVAS_FLAG } from "./operationDeclaration";
import { CanvasListInput, CanvasListResult, CanvasReadInput, CanvasReadResult } from "./canvas";
import type { OperationFamily } from "./operationDeclaration";

export const CANVAS_DECLARATIONS = {
  canvasList: {
    access: "read",
    admission: { receivedShare: "standalone", readOnlyWorkspace: "handler-decides" },
    capabilityId: "canvas.list",
    input: CanvasListInput,
    result: CanvasListResult,
    ipc: { none: "The window lists canvases from the layout files in the open home." },
    cli: {
      verb: "canvasList",
      command: ["canvas", "list"],
      summary: "List canvases in this home or the canvas shared with you.",
      operands: "",
      example: [],
    },
    mcp: {
      tool: "dohc_list_canvases",
      levels: ["owner", "view", "comment", "edit"],
      group: "files-and-links",
      description:
        "List the canvas shared with you or non-deleted canvases in this home with their folder, title, widget count, and optional drawing path. Pass a folder as `canvas` to dohc_read_canvas or dohc_place_widget when a home has more than one canvas.",
    },
  },
  canvasRead: {
    access: "read",
    admission: { receivedShare: "standalone", readOnlyWorkspace: "handler-decides" },
    capabilityId: "canvas.read",
    input: CanvasReadInput,
    result: CanvasReadResult,
    ipc: { none: "The window shows the canvas from the layout file it has open." },
    cli: {
      verb: "canvasRead",
      command: ["canvas", "show"],
      summary: "Show a canvas, its Sketch and widget placements.",
      operands: "",
      flags: [CANVAS_FLAG],
      example: [],
    },
    mcp: {
      tool: "dohc_read_canvas",
      levels: ["owner", "view", "comment", "edit"],
      group: "files-and-links",
      description:
        "Inspect a canvas in this home or the canvas shared with you. A shared canvas includes only available files and granted lists, with no saved views or occupied bounds. A private Room run reads its own canvas; other agents can pass `canvas` (from dohc_list_canvases) or omit it when the home has one canvas. Returns title, folder, optional drawing path, work references and widgets with placement IDs and bounds in canvas coordinates. In this home, revision identifies the placement for dohc_update_widget and dohc_remove_widget. It does not identify file contents. An owner's agent can also get filePath for visible Markdown pages and pictures in the active version, relative to the home. Match by reference and read the live page with dohc_read_document before editing. Room runs omit filePath. The occupied entries give bounds for the Room, comparisons and web pages. Match a web page by id to placementId from dohc_browser_status in a private Room. Saved browser addresses stay private. With Edit on a shared canvas, each widget has a revision for moving it with dohc_update_widget. For an arrow anchor, use x + u × width and y + v × height on its widget. Use dohc_links_work for apps, Data Collections and their records in a home or for file and list widgets on a received canvas. Use file tools for authorized files.",
    },
  },
} as const satisfies OperationFamily;
