import { describe, expect, it } from "vitest";
import { nextSaveAttempt, preserveLostElements, SketchReadResult } from "./phoneSketches";

const sampleElement = {
  id: "el-1",
  type: "rectangle",
  version: 2,
  versionNonce: 42,
  isDeleted: false,
};

describe("phone sketch server operations", () => {
  it("restores the full sketch but refuses an invalid asset or element version", () => {
    const scene = {
      kind: "sketch",
      path: "a.excalidraw",
      objectId: "obj",
      elements: [{ ...sampleElement, customData: { color: "blue" } }],
      appState: { gridSize: 42 },
      files: {
        image: {
          id: "image",
          mimeType: "image/png",
          dataURL: "data:image/png;base64,AA==",
          created: 0,
        },
      },
      missingAssets: 0,
      readOnly: true,
    };
    expect(SketchReadResult.parse(scene)).toEqual(scene);
    expect(SketchReadResult.safeParse({ ...scene, readOnly: "true" }).success).toBe(false);
    expect(
      SketchReadResult.safeParse({
        ...scene,
        files: { image: { ...scene.files.image, created: -1 } },
      }).success,
    ).toBe(false);
    expect(
      SketchReadResult.safeParse({ ...scene, elements: [{ ...sampleElement, version: 1.5 }] })
        .success,
    ).toBe(false);
  });

  it("binds save requestId to the exact submitted delta and bumps preserved lost edits", () => {
    let seq = 0;
    const makeId = () => `req-${++seq}`;
    const one = { ...sampleElement, id: "one", version: 1, versionNonce: 10 };
    const two = { ...sampleElement, id: "two", version: 1, versionNonce: 20 };

    const first = nextSaveAttempt(null, [one], makeId);
    expect(first.requestId).toBe("req-1");
    expect(nextSaveAttempt(first, [one], makeId).requestId).toBe("req-1");
    expect(nextSaveAttempt(first, [one, two], makeId).requestId).toBe("req-2");

    const preserved = preserveLostElements(
      [one, two],
      {
        kind: "saved",
        path: "a.excalidraw",
        objectId: "obj-1",
        elements: [{ ...one, version: 4, versionNonce: 5 }],
        appState: {},
        files: {},
        missingAssets: 0,
        lostElementIds: ["one", "two"],
        lostVersions: { one: 4, two: 7 },
      },
      () => 999,
    );
    expect(preserved).toEqual([
      { ...one, version: 5, versionNonce: 999 },
      { ...two, version: 8, versionNonce: 999 },
    ]);
  });
});
