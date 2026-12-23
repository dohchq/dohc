import { describe, expect, it } from "vitest";
import {
  declareSceneRoots,
  foldScene,
  insertElementRevision,
  revisionKey,
  stableJson,
} from "@dohc/excalidraw-scene";
import * as Y from "yjs";
import { ExcalidrawSceneBinding } from "./excalidrawSceneAdapter";

function rectangle(version: number, nonce: number, x: number) {
  return {
    id: "shape",
    type: "rectangle",
    version,
    versionNonce: nonce,
    isDeleted: false,
    index: "a0",
    x,
  };
}

function image(version: number, nonce: number) {
  return {
    id: "image-element",
    type: "image",
    version,
    versionNonce: nonce,
    isDeleted: false,
    index: "a1",
    fileId: "image",
    x: 0,
  };
}

const bindings = new WeakMap<Y.Doc, ExcalidrawSceneBinding>();

function bindingFor(doc: Y.Doc): ExcalidrawSceneBinding {
  let binding = bindings.get(doc);
  if (!binding) {
    binding = new ExcalidrawSceneBinding(doc);
    bindings.set(doc, binding);
  }
  return binding;
}

function apply(doc: Y.Doc, elements: readonly unknown[]) {
  return bindingFor(doc).apply({
    elements,
    appState: {
      gridSize: 20,
      scrollX: 400,
    },
    files: {},
  });
}

describe("Excalidraw scene adapter", () => {
  it("keeps restore-unsafe remote revisions away from the canvas", () => {
    const doc = new Y.Doc();
    insertElementRevision(doc, rectangle(1, 1, 10));
    const revisions = declareSceneRoots(doc).revisions;
    for (const invalid of [
      {
        id: "bad-line",
        type: "line",
        version: 1,
        versionNonce: 2,
        isDeleted: false,
      },
      {
        id: "bad-text",
        type: "text",
        version: 1,
        versionNonce: 3,
        isDeleted: false,
        font: null,
      },
      {
        id: "bad-link",
        type: "rectangle",
        version: 1,
        versionNonce: 4,
        isDeleted: false,
        link: {},
      },
    ]) {
      revisions.set(
        revisionKey(invalid.id, invalid.version, invalid.versionNonce),
        stableJson(invalid),
      );
    }

    expect(new ExcalidrawSceneBinding(doc).current().elements).toEqual([rectangle(1, 1, 10)]);
  });

  it("stores locked groups once there are some, not when a drawing is opened", () => {
    const doc = new Y.Doc();
    const lock = (lockedMultiSelections: Record<string, true>) => {
      bindingFor(doc).apply({ elements: [], appState: { lockedMultiSelections }, files: {} });
      return foldScene(doc).appState;
    };
    expect(lock({})).toEqual({});
    expect(lock({ group: true })).toEqual({ lockedMultiSelections: { group: true } });
    expect(lock({})).toEqual({ lockedMultiSelections: {} });
  });

  it("converges after two mirrors edit offline", () => {
    const left = new Y.Doc();
    const right = new Y.Doc();
    apply(left, [rectangle(1, 90, 10)]);
    apply(right, [rectangle(1, 10, 20)]);
    Y.applyUpdate(left, Y.encodeStateAsUpdate(right));
    Y.applyUpdate(right, Y.encodeStateAsUpdate(left));

    expect(stableJson(foldScene(left))).toBe(stableJson(foldScene(right)));
    expect(foldScene(left).elements[0]?.x).toBe(20);
  });

  it("rejects an unbacked image but keeps other changes working", () => {
    const doc = new Y.Doc();
    const secret = "BASE64_BYTES_MUST_NOT_ENTER_YDOC";
    const result = bindingFor(doc).apply({
      elements: [rectangle(1, 1, 1), image(1, 2)],
      appState: {},
      files: {
        image: { dataURL: `data:image/png;base64,${secret}` },
      },
    });

    expect(result).toEqual({ changed: true, assetsRefused: true });
    const update = Y.encodeStateAsUpdate(doc);
    expect(new TextDecoder().decode(update)).not.toContain(secret);
    expect(foldScene(doc).elements).toEqual([rectangle(1, 1, 1)]);

    expect(apply(doc, [rectangle(2, 3, 20)])).toEqual({
      changed: true,
      assetsRefused: false,
    });
    expect(foldScene(doc).elements).toEqual([rectangle(2, 3, 20)]);
  });
});
