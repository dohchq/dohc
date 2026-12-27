import { assertRestorableElement } from "@dohc/excalidraw-scene";
import { asRecord } from "@dohc/workspace-core/records";

export type ExcalidrawDocument = {
  type: "excalidraw";
  version?: number;
  source?: string;
  elements: unknown[];
  appState: Record<string, unknown>;
  files: Record<string, unknown>;
};

export { EMPTY_EXCALIDRAW_DOCUMENT } from "@dohc/excalidraw-scene/agent";

function validateEmbeddedFiles(files: Record<string, unknown>): void {
  for (const value of Object.values(files)) {
    const file = asRecord(value);
    if (
      !file ||
      (file.dataURL !== undefined && typeof file.dataURL !== "string") ||
      (file.mimeType !== undefined && typeof file.mimeType !== "string")
    ) {
      throw new Error("The sketch has an invalid embedded file.");
    }
  }
}

export function parseExcalidrawDocument(text: string): ExcalidrawDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("The sketch is not valid JSON.");
  }

  const document = asRecord(parsed);
  if (!document || document.type !== "excalidraw") {
    throw new Error("The file is not an Excalidraw sketch.");
  }
  if (document.elements !== undefined && !Array.isArray(document.elements)) {
    throw new Error("The sketch has an invalid elements list.");
  }
  const elements = document.elements ?? [];
  elements.forEach(assertRestorableElement);
  const appState = document.appState === undefined ? {} : asRecord(document.appState);
  if (!appState) {
    throw new Error("The sketch has invalid app state.");
  }
  if (appState.activeTool !== undefined && !asRecord(appState.activeTool)) {
    // restoreAppState reads `activeTool.type` and `activeTool.locked` directly.
    throw new Error("The sketch has an invalid active tool.");
  }
  const files = document.files === undefined ? {} : asRecord(document.files);
  if (!files) {
    throw new Error("The sketch has invalid embedded files.");
  }
  validateEmbeddedFiles(files);

  return {
    type: "excalidraw",
    ...(typeof document.version === "number" ? { version: document.version } : {}),
    ...(typeof document.source === "string" ? { source: document.source } : {}),
    elements,
    appState,
    files,
  };
}
