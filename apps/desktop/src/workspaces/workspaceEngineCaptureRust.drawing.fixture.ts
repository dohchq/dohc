import { exportPortableScene } from "@dohc/excalidraw-scene";
import * as Y from "yjs";
import { liveInk } from "../renderer/canvas/canvasInk";

export function draw(doc: Y.Doc, id: string): Y.Doc {
  const line = { id, index: "a0", type: "line", x: 0, y: 0, width: 3, height: 4 };
  const points = [
    [0, 0],
    [3, 4],
  ];
  liveInk(doc, "").write([
    { ...line, points, version: 1, versionNonce: 1, isDeleted: false } as never,
  ]);
  return doc;
}

export const drawing = (id: string) => exportPortableScene(draw(new Y.Doc(), id));
