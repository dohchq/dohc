import { CanvasReadInput, CanvasReadResult } from "./canvas";
import type { OperationFamily } from "./operationDeclaration";

export const CANVAS_DECLARATIONS = {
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
      summary: "Show this canvas and its work references.",
      operands: "",
      example: [],
    },
    mcp: {
      tool: "dohc_read_canvas",
      levels: ["owner"],
      group: "files-and-links",
      notShared:
        "Only the local agent running in the owning home's private Room can inspect this canvas.",
      description:
        "Inspect the canvas that started this private Room run. Returns the title, folder for attachments and work references. Resolve apps and lists with dohc_links_work. Use file tools for authorized files.",
    },
  },
} as const satisfies OperationFamily;
