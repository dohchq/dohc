import type { ElementSnapshot } from "@dohc/excalidraw-scene";
import { revise } from "./canvasInk";

let made = 0;
// A saved Excalidraw element for tests, above every one made before it.
export function mark(type: string, over: Record<string, unknown> = {}): ElementSnapshot {
  made += 1;
  return {
    id: `mark-${made}`,
    type,
    x: 0,
    y: 0,
    width: 50,
    height: 50,
    angle: 0,
    strokeColor: "#1e1e1e",
    backgroundColor: "transparent",
    fillStyle: "solid",
    strokeWidth: 2,
    strokeStyle: "solid",
    roughness: 1,
    opacity: 100,
    groupIds: [],
    frameId: null,
    index: `a${made.toString(36).padStart(4, "0")}V`,
    roundness: null,
    seed: 1,
    version: 1,
    versionNonce: made,
    isDeleted: false,
    boundElements: null,
    updated: 1,
    link: null,
    locked: false,
    ...over,
  } as ElementSnapshot;
}

export const arrowMark = (
  from: [number, number],
  to: [number, number],
  over: Record<string, unknown> = {},
) => {
  const [width, height] = [Math.abs(to[0] - from[0]), Math.abs(to[1] - from[1])];
  return mark("arrow", {
    x: from[0],
    y: from[1],
    width,
    height,
    points: [
      [0, 0],
      [to[0] - from[0], to[1] - from[1]],
    ],
    startBinding: null,
    endBinding: null,
    startArrowhead: null,
    endArrowhead: "arrow",
    elbowed: false,
    ...over,
  });
};

export const edit = (e: ElementSnapshot, over: Record<string, unknown>) =>
  ({ ...revise(e), ...over }) as ElementSnapshot;
