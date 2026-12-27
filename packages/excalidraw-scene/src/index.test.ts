import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import canonicalJsonFixture from "../fixtures/canonical-json.json";
import excalidrawElements from "../fixtures/excalidraw-elements.json";
import {
  applySceneDelta,
  canonicalPortableScene,
  compareUnicodeScalar,
  declareSceneRoots,
  exportPortableScene,
  foldScene,
  insertElementRevision,
  isExcalidrawAssetMimeType,
  lostElementRevisions,
  parseRevisionKey,
  putSceneAsset,
  revisionKey,
  setAppStateProperty,
  stableJson,
  type ElementSnapshot,
} from "./index";

const SHA256 = "a".repeat(64);

const element = (id: string, version: number, nonce: number, extra = {}) => ({
  id,
  type: "rectangle",
  version,
  versionNonce: nonce,
  isDeleted: false,
  index: "a0",
  ...extra,
});

function merge(target: Y.Doc, ...sources: Y.Doc[]) {
  for (const source of sources) Y.applyUpdate(target, Y.encodeStateAsUpdate(source));
}

it("matches Excalidraw asset MIME types exactly, including the binary fallback", () => {
  expect(isExcalidrawAssetMimeType("image/jfif")).toBe(true);
  expect(isExcalidrawAssetMimeType("application/octet-stream")).toBe(true);
  expect(isExcalidrawAssetMimeType("image/tiff")).toBe(false);
  expect(isExcalidrawAssetMimeType("IMAGE/PNG")).toBe(false);
  expect(isExcalidrawAssetMimeType("image/png; charset=utf-8")).toBe(false);
});

describe("element revisions", () => {
  it("converges in either update order and retains offline branches", () => {
    const base = new Y.Doc();
    insertElementRevision(base, element("shape", 1, 10));
    const update = Y.encodeStateAsUpdate(base);
    const left = new Y.Doc();
    const right = new Y.Doc();
    Y.applyUpdate(left, update);
    Y.applyUpdate(right, update);
    insertElementRevision(left, element("shape", 2, 90, { x: 1 }));
    insertElementRevision(right, element("shape", 2, 20, { x: 2 }));
    const a = new Y.Doc();
    const b = new Y.Doc();
    merge(a, left, right);
    merge(b, right, left);
    expect(stableJson(foldScene(a))).toBe(stableJson(foldScene(b)));
    expect(foldScene(a).elements[0]?.x).toBe(2);
    expect(declareSceneRoots(a).revisions.size).toBe(2);
  });

  it("removes only this element's dominated revisions, including escaped IDs", () => {
    const doc = new Y.Doc();
    const revisions = declareSceneRoots(doc).revisions;
    for (const id of ['a"', "a", "ab", 'a",1']) insertElementRevision(doc, element(id, 1, 5));
    revisions.set('[ "a",1,5]', "malformed");
    insertElementRevision(doc, element('a"', 2, 5));
    insertElementRevision(doc, element("a", 2, 5));
    expect([...revisions.keys()].sort()).toEqual(
      [
        revisionKey('a"', 2, 5),
        revisionKey("a", 2, 5),
        revisionKey("ab", 1, 5),
        revisionKey('a",1', 1, 5),
        '[ "a",1,5]',
      ].sort(),
    );
  });
  it("removes dominated revisions that arrived after its first write", () => {
    const doc = new Y.Doc();
    const revisions = declareSceneRoots(doc).revisions;
    insertElementRevision(doc, element("a", 1, 5));
    // From another writer, in its own transaction.
    const remote = new Y.Doc();
    insertElementRevision(remote, element("a", 1, 9));
    insertElementRevision(remote, element("b", 1, 9));
    merge(doc, remote);
    expect(revisions.size).toBe(3);
    insertElementRevision(doc, element("a", 2, 5));
    expect([...revisions.keys()].sort()).toEqual(
      [revisionKey("a", 2, 5), revisionKey("b", 1, 9)].sort(),
    );
    // In the transaction still open, before the map reports its changes.
    doc.transact(() => {
      insertElementRevision(doc, element("b", 2, 9));
      revisions.set(revisionKey("b", 3, 4), stableJson(element("b", 3, 4)));
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(remote));
      insertElementRevision(doc, element("b", 4, 9));
      insertElementRevision(doc, element("a", 3, 5));
    });
    expect([...revisions.keys()].sort()).toEqual(
      [revisionKey("a", 3, 5), revisionKey("b", 4, 9)].sort(),
    );
  });

  it("uses unambiguous tuple keys and rejects nonce collisions", () => {
    expect(parseRevisionKey(revisionKey("a,1", 2, 3))).toEqual(["a,1", 2, 3]);
    expect(() => parseRevisionKey('["a",1,2,3]')).toThrow("three-item");
    expect(() => parseRevisionKey('[ "a",1,2]')).toThrow("canonical JSON");
    expect(() => revisionKey("\ud800", 1, 2)).toThrow("valid Unicode");
    const doc = new Y.Doc();
    insertElementRevision(doc, element("a", 1, 2, { x: 1 }));
    expect(() => insertElementRevision(doc, element("a", 1, 2, { x: 2 }))).toThrow(
      "different content",
    );
  });

  it("ignores malformed and noncanonical remote records one at a time", () => {
    const doc = new Y.Doc();
    insertElementRevision(doc, element("valid", 1, 1, { x: 10 }));
    setAppStateProperty(doc, "gridSize", 20);
    putSceneAsset(doc, {
      id: "valid-asset",
      mimeType: "image/png",
      created: 1,
      ref: "assets/valid.png",
      sha256: "a".repeat(64),
    });
    const roots = declareSceneRoots(doc);
    roots.revisions.set("not-json", "not-json");
    roots.revisions.set(
      revisionKey("spaced", 1, 1),
      '{ "id":"spaced","index":"a0","isDeleted":false,"type":"rectangle","version":1,"versionNonce":1}',
    );
    roots.revisions.set(revisionKey("wrong-key", 1, 1), stableJson(element("other-id", 1, 1)));
    roots.appState.set("scrollX", "{ bad");
    roots.appState.set("gridStep", " 5");
    roots.assets.set("broken", "null");
    roots.assets.set(
      "wrong-id",
      stableJson({
        id: "other-asset",
        mimeType: "image/png",
        created: 1,
        ref: "assets/other.png",
        sha256: "b".repeat(64),
      }),
    );

    expect(foldScene(doc)).toEqual({
      elements: [element("valid", 1, 1, { x: 10 })],
      appState: { gridSize: 20 },
      assets: {
        "valid-asset": {
          id: "valid-asset",
          mimeType: "image/png",
          created: 1,
          ref: "assets/valid.png",
          sha256: "a".repeat(64),
        },
      },
    });
    expect(JSON.parse(exportPortableScene(doc))).toMatchObject({
      elements: [{ id: "valid" }],
      appState: { gridSize: 20 },
      files: {},
    });
  });
});

describe("portable export", () => {
  it("omits tombstones, asset references, private app state, and file bytes", () => {
    const doc = new Y.Doc();
    insertElementRevision(doc, element("image", 1, 1, { type: "image", fileId: "used" }));
    insertElementRevision(doc, element("gone", 1, 1, { isDeleted: true, fileId: "unused" }));
    putSceneAsset(doc, {
      id: "used",
      mimeType: "image/png",
      created: 1,
      ref: "assets/used.png",
      sha256: SHA256,
    });
    putSceneAsset(doc, {
      id: "unused",
      mimeType: "image/png",
      created: 1,
      ref: "assets/unused.png",
      sha256: SHA256,
    });
    setAppStateProperty(doc, "gridSize", 20);
    setAppStateProperty(doc, "gridStep", 5);
    setAppStateProperty(doc, "gridModeEnabled", true);
    setAppStateProperty(doc, "viewBackgroundColor", "#ffffff");
    declareSceneRoots(doc).appState.set("scrollX", "42");
    const exported = JSON.parse(exportPortableScene(doc));
    expect(exported.source).toBe("https://excalidraw.com");
    expect(exported.elements.map(({ id }: { id: string }) => id)).toEqual(["image"]);
    expect(exported.files).toEqual({});
    expect(exported.appState).toEqual({
      gridModeEnabled: true,
      gridSize: 20,
      gridStep: 5,
      viewBackgroundColor: "#ffffff",
    });
  });

  it("keeps everything Excalidraw writes for sticky notes, arcs, labels, bindings and pens", () => {
    const { elements, appState } = excalidrawElements;
    const doc = new Y.Doc();
    for (const e of elements) insertElementRevision(doc, e as unknown as ElementSnapshot);
    for (const [key, value] of Object.entries(appState)) setAppStateProperty(doc, key, value);
    expect(JSON.parse(exportPortableScene(doc))).toEqual(excalidrawElements);

    const portable = canonicalPortableScene(elements as unknown as ElementSnapshot[], appState, {});
    expect(JSON.parse(portable)).toEqual(excalidrawElements);
  });

  it("rejects invalid revisions and asset references", () => {
    const doc = new Y.Doc();
    expect(() => insertElementRevision(doc, element("x", 1.5, 1))).toThrow("safe integer");
    expect(() =>
      putSceneAsset(doc, {
        id: "x",
        mimeType: "image/png",
        created: 1,
        ref: "../x",
        sha256: SHA256,
      }),
    ).toThrow("workspace-relative");
    expect(() =>
      putSceneAsset(doc, { id: "x", mimeType: "image/png", created: 1, ref: "x" }),
    ).toThrow("SHA-256");
    expect(() =>
      putSceneAsset(doc, {
        id: "x",
        mimeType: "image/png",
        created: 1,
        ref: "x",
        sha256: "A".repeat(64),
      }),
    ).toThrow("lowercase");
    for (const unsupported of [{ dataURL: "bytes" }, { extra: true }]) {
      expect(() =>
        putSceneAsset(doc, {
          id: "x",
          mimeType: "image/png",
          created: 1,
          ref: "assets/a.png",
          sha256: SHA256,
          ...unsupported,
        }),
      ).toThrow("unsupported property");
    }
    expect(() =>
      putSceneAsset(doc, {
        id: "x",
        mimeType: "image/png",
        created: 1,
        ref: "assets/a:b.png",
        sha256: SHA256,
      }),
    ).toThrow("workspace-relative");
    expect(() =>
      insertElementRevision(doc, element("selection", 1, 1, { type: "selection" })),
    ).toThrow("selection");
  });

  it("writes stable canonical JSON", () => {
    expect(stableJson({ z: 1, a: { d: 2, c: 1 } })).toBe('{"a":{"c":1,"d":2},"z":1}');
    expect(compareUnicodeScalar("\uE000", "😀")).toBeLessThan(0);
    expect(stableJson({ "😀": 2, "\uE000": 1 })).toBe('{"":1,"😀":2}');
    expect(() => stableJson({ text: "\ud800" })).toThrow("valid Unicode");
    for (const fixture of canonicalJsonFixture.cases) {
      expect(stableJson(JSON.parse(fixture.raw)), fixture.name).toBe(fixture.canonical);
    }
  });

  it("applies scene deltas without writing dominated revisions or touching assets", () => {
    const doc = new Y.Doc();
    insertElementRevision(doc, element("a", 3, 5, { x: 100 }));
    putSceneAsset(doc, {
      id: "asset-1",
      mimeType: "image/png",
      created: 1,
      ref: "assets/img.png",
      sha256: SHA256,
    });

    const staleOnly = applySceneDelta(doc, [element("a", 2, 1, { x: 200 })]);
    expect(staleOnly.update).toBeNull();
    expect(staleOnly.written).toHaveLength(1);
    expect(lostElementRevisions(doc, staleOnly.written).map((each) => each.id)).toEqual(["a"]);

    const mixed = applySceneDelta(doc, [
      element("a", 2, 1, { x: 200 }),
      element("b", 1, 7, { x: 50 }),
    ]);
    expect(mixed.update).not.toBeNull();
    Y.applyUpdate(doc, mixed.update!);
    const folded = foldScene(doc);
    expect(folded.elements.find((each) => each.id === "a")?.x).toBe(100);
    expect(folded.elements.find((each) => each.id === "b")?.x).toBe(50);
    expect(folded.assets["asset-1"]?.sha256).toBe(SHA256);
    expect(lostElementRevisions(folded, mixed.written).map((each) => each.id)).toEqual(["a"]);
  });

  it("canonicalizes portable scenes in source order, repairing missing and out-of-order indices", () => {
    const unindexedZ = { ...element("z", 1, 1), index: undefined };
    const unindexedA = { ...element("a", 1, 2), index: null };
    const outOfOrderC = element("c", 1, 3, { index: "a1" });
    const outOfOrderD = element("d", 1, 4, { index: "a0" });
    const arrow = {
      ...element("arr", 1, 5, { index: "a2" }),
      type: "arrow",
      points: [
        [0, 0],
        [10, 10],
      ],
      lastCommittedPoint: [10, 10],
      startBinding: { elementId: "missing" },
    };
    const exported = JSON.parse(
      canonicalPortableScene(
        [unindexedZ, unindexedA, outOfOrderC, outOfOrderD, arrow],
        { viewBackgroundColor: "#ffffff" },
        {},
      ),
    ) as {
      elements: {
        id: string;
        index: string;
        lastCommittedPoint?: unknown;
        startBinding?: unknown;
      }[];
    };
    expect(exported.elements.map((e) => e.id)).toEqual(["z", "a", "c", "d", "arr"]);
    for (let i = 1; i < exported.elements.length; i += 1) {
      expect(exported.elements[i - 1]!.index < exported.elements[i]!.index).toBe(true);
    }
    const exportedArrow = exported.elements.find((e) => e.id === "arr")!;
    expect(exportedArrow.lastCommittedPoint).toBeNull();
    expect(exportedArrow.startBinding).toBeNull();

    // Long upper anchor with a short gap keeps original keys without falsely rebasing.
    const longUpper = "z".repeat(2048);
    const shortGapScene = JSON.parse(
      canonicalPortableScene(
        [
          element("first", 1, 1, { index: "a9" }),
          { ...element("middle", 1, 2), index: null },
          element("tail", 1, 3, { index: longUpper }),
        ],
        {},
        {},
        longUpper.length + 550,
      ),
    ) as { elements: { id: string; index: string }[] };
    expect(shortGapScene.elements.map((e) => [e.id, e.index])).toEqual([
      ["first", "a9"],
      ["middle", "aA"],
      ["tail", longUpper],
    ]);

    // Long anchors (256 KiB of 'z') rebase compactly instead of overflowing the stack or budget.
    const longAnchor = `${"z".repeat(27)}${"z".repeat(256 * 1024)}`;
    const longScene = JSON.parse(
      canonicalPortableScene(
        [element("anchor", 1, 1, { index: longAnchor }), { ...element("next", 1, 2), index: null }],
        {},
        {},
        longAnchor.length + 200,
      ),
    ) as { elements: { id: string; index: string }[] };
    expect(longScene.elements.map((e) => e.id)).toEqual(["anchor", "next"]);
    expect(longScene.elements[0]!.index.length).toBeLessThan(8);
    expect(longScene.elements[0]!.index < longScene.elements[1]!.index).toBe(true);
  });
});
