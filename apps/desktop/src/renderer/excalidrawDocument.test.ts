import { describe, expect, it } from "vitest";
import { parseExcalidrawDocument } from "./excalidrawDocument";

describe("parseExcalidrawDocument", () => {
  it.each([
    ["another JSON file", '{"type":"other","elements":[]}'],
    ["a null element", '{"type":"excalidraw","elements":[null],"appState":{},"files":{}}'],
  ])("rejects %s", (_label, text) => {
    expect(() => parseExcalidrawDocument(text)).toThrow();
  });
});
