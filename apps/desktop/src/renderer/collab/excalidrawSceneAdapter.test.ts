import { describe, expect, it } from "vitest";
import {
  declareSceneRoots,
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
});
