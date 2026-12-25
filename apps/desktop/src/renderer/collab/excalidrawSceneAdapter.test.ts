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

  it("keeps an element that waits out of the document until it no longer does", () => {
    const doc = new Y.Doc();
    const binding = bindingFor(doc);
    const change = { elements: [rectangle(1, 1, 1), image(1, 2)], appState: {} };
    expect(binding.apply({ ...change, waits: (element) => element.type === "image" })).toEqual({
      changed: true,
    });
    expect(foldScene(doc).elements).toEqual([rectangle(1, 1, 1)]);

    expect(binding.apply({ ...change, waits: () => false })).toEqual({ changed: true });
    expect(foldScene(doc).elements).toEqual([rectangle(1, 1, 1), image(1, 2)]);

    // Only an element that is new to the document can wait.
    binding.apply({ elements: [image(2, 3)], appState: {}, waits: () => true });
    expect(foldScene(doc).elements).toEqual([rectangle(1, 1, 1), image(2, 3)]);
  });
});
