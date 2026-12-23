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

describe("element revisions", () => {
  it("declares the exact cross-engine roots", () => {
    const doc = new Y.Doc();
    declareSceneRoots(doc);
    expect([...doc.share.keys()].sort()).toEqual([
      "excalidraw:app-state",
      "excalidraw:assets",
      "excalidraw:revisions",
    ]);
  });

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

  it("handles tombstone resurrection and observed dominated cleanup", () => {
    const doc = new Y.Doc();
    insertElementRevision(doc, element("shape", 1, 8));
    insertElementRevision(doc, element("shape", 2, 7, { isDeleted: true }));
    expect(declareSceneRoots(doc).revisions.size).toBe(1);
    insertElementRevision(doc, element("shape", 3, 6));
    expect(foldScene(doc).elements[0]?.isDeleted).toBe(false);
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

  it("removes a dominated revision another writer set again in the open transaction", () => {
    // The same revision written on two devices before they synced.
    const remote = new Y.Doc();
    remote.clientID = 2;
    insertElementRevision(remote, element("a", 1, 5));
    for (const again of ["set", "update"] as const) {
      const doc = new Y.Doc();
      doc.clientID = 1;
      const revisions = declareSceneRoots(doc).revisions;
      insertElementRevision(doc, element("a", 1, 5));
      doc.transact(() => {
        insertElementRevision(doc, element("a", 2, 5));
        expect(revisions.has(revisionKey("a", 1, 5))).toBe(false);
        if (again === "set") revisions.set(revisionKey("a", 1, 5), stableJson(element("a", 1, 5)));
        else Y.applyUpdate(doc, Y.encodeStateAsUpdate(remote));
        expect(revisions.has(revisionKey("a", 1, 5))).toBe(true);
        insertElementRevision(doc, element("a", 3, 5));
      });
      expect([...revisions.keys()]).toEqual([revisionKey("a", 3, 5)]);
    }
    // Removed and set again around another element's write.
    const doc = new Y.Doc();
    const revisions = declareSceneRoots(doc).revisions;
    insertElementRevision(doc, element("a", 1, 5));
    doc.transact(() => {
      revisions.delete(revisionKey("a", 1, 5));
      insertElementRevision(doc, element("b", 1, 1));
      revisions.set(revisionKey("a", 1, 5), stableJson(element("a", 1, 5)));
      insertElementRevision(doc, element("a", 2, 5));
    });
    expect([...revisions.keys()].sort()).toEqual(
      [revisionKey("a", 2, 5), revisionKey("b", 1, 1)].sort(),
    );
  });

  it("removes a dominated revision for a write made as a remote one lands", () => {
    const doc = new Y.Doc();
    const revisions = declareSceneRoots(doc).revisions;
    // Watching since before the first write, and answering each remote
    // revision of the element with a newer one.
    revisions.observe((event) => {
      if (event.transaction.local) return;
      insertElementRevision(doc, element("a", 3, 1));
    });
    insertElementRevision(doc, element("a", 1, 9));
    const remote = new Y.Doc();
    insertElementRevision(remote, element("a", 2, 9));
    merge(doc, remote);
    expect([...revisions.keys()]).toEqual([revisionKey("a", 3, 1)]);
  });

  it("removes a dominated revision written while observers were still being told", () => {
    const stored = (id: string, version: number) => stableJson(element(id, version, 5));
    // A raw write and a write through the codec, both made from an observer.
    const answer = (doc: Y.Doc) => {
      const revisions = declareSceneRoots(doc).revisions;
      if (revisions.has(revisionKey("a", 3, 5))) return;
      revisions.set(revisionKey("a", 2, 5), stored("a", 2));
      insertElementRevision(doc, element("a", 3, 5));
    };
    const watchers: ((doc: Y.Doc) => void)[] = [
      (doc) => declareSceneRoots(doc).appState.observe(() => answer(doc)),
      (doc) => declareSceneRoots(doc).revisions.observe(() => answer(doc)),
      (doc) => doc.on("afterTransaction", () => answer(doc)),
      (doc) => doc.on("beforeObserverCalls", () => answer(doc)),
    ];
    for (const watch of watchers) {
      const doc = new Y.Doc();
      const revisions = declareSceneRoots(doc).revisions;
      // Watching since before the first write.
      watch(doc);
      insertElementRevision(doc, element("a", 1, 5));
      insertElementRevision(doc, element("b", 1, 5));
      setAppStateProperty(doc, "gridSize", 20);
      expect([...revisions.keys()].sort()).toEqual(
        [revisionKey("a", 3, 5), revisionKey("b", 1, 5)].sort(),
      );
    }
  });

  it("removes a dominated revision written after the document was destroyed", () => {
    const doc = new Y.Doc();
    const revisions = declareSceneRoots(doc).revisions;
    insertElementRevision(doc, element("a", 1, 5));
    doc.destroy();
    revisions.set(revisionKey("a", 2, 5), stableJson(element("a", 2, 5)));
    insertElementRevision(doc, element("a", 3, 5));
    revisions.set(revisionKey("a", 4, 5), stableJson(element("a", 4, 5)));
    insertElementRevision(doc, element("a", 5, 5));
    expect([...revisions.keys()]).toEqual([revisionKey("a", 5, 5)]);
  });

  it("removes a dominated revision after a write made as the document was destroyed", () => {
    const doc = new Y.Doc();
    const revisions = declareSceneRoots(doc).revisions;
    insertElementRevision(doc, element("a", 1, 5));
    doc.on("destroy", () => void insertElementRevision(doc, element("a", 2, 5)));
    doc.destroy();
    revisions.set(revisionKey("a", 3, 5), stableJson(element("a", 3, 5)));
    insertElementRevision(doc, element("a", 4, 5));
    expect([...revisions.keys()]).toEqual([revisionKey("a", 4, 5)]);
  });

  it("writes what reading every key for each element wrote", () => {
    // The write as it was before it kept its keys by element.
    const scanning = (doc: Y.Doc, input: ReturnType<typeof element>) => {
      const revisions = declareSceneRoots(doc).revisions;
      const key = revisionKey(input.id, input.version, input.versionNonce);
      if (revisions.has(key)) return;
      const prefix = `[${JSON.stringify(input.id)},`;
      doc.transact(() => {
        const observed = [...revisions.keys()].filter((each) => each.startsWith(prefix));
        revisions.set(key, stableJson(input));
        for (const observedKey of observed) {
          try {
            const [id, version, nonce] = parseRevisionKey(observedKey);
            if (
              id === input.id &&
              (input.version > version || (input.version === version && input.versionNonce < nonce))
            )
              revisions.delete(observedKey);
          } catch {
            // Malformed keys stay.
          }
        }
      });
    };
    // A fixed sequence, so a failure reads the same on every run.
    let seed = 20261221;
    const random = (below: number) => {
      seed = (seed + 0x6d2b79f5) | 0;
      let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
      return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
    };
    const kinds = [0, 0, 0, 0];
    let longest = 0;
    const ids = ["a", 'a"', "ab", 'a",1', "a,1,2", "[", "é"];
    const docs = [0, 1].map(() => {
      const [local, remote] = [new Y.Doc(), new Y.Doc()];
      local.clientID = 1;
      remote.clientID = 2;
      return { local, remote };
    });
    const [indexed, scanned] = docs as [(typeof docs)[0], (typeof docs)[0]];
    const each = (run: (doc: (typeof docs)[0], write: typeof scanning) => void) => {
      run(indexed, (doc, input) => void insertElementRevision(doc, input));
      run(scanned, scanning);
    };
    for (let step = 0; step < 400; step += 1) {
      const make = () => element(ids[random(ids.length)]!, random(6), random(4), { x: 1 });
      const batch = Array.from({ length: 1 + random(4) }, make);
      const between = [make(), make()];
      const kind = random(10);
      kinds[kind < 5 ? 0 : kind < 7 ? 1 : kind < 9 ? 2 : 3]! += 1;
      longest = Math.max(longest, batch.length);
      if (kind < 5) each(({ local }, write) => batch.forEach((input) => write(local, input)));
      else if (kind < 7)
        each(({ local }, write) =>
          local.transact(() => batch.forEach((input) => write(local, input))),
        );
      else if (kind < 9)
        each(({ local, remote }, write) => {
          batch.forEach((input) => write(remote, input));
          merge(local, remote);
        });
      else
        each(({ local }, write) =>
          local.transact(() => {
            // Another writer's revision and a malformed key, then one of this
            // element's revisions removed and set again between the writes.
            const raw = batch[0]!;
            const key = revisionKey(raw.id, raw.version, raw.versionNonce);
            const revisions = declareSceneRoots(local).revisions;
            if (!revisions.has(key)) revisions.set(key, stableJson(raw));
            revisions.set(`[${JSON.stringify(raw.id)},${step},1,2]`, "malformed");
            write(local, between[0]!);
            revisions.delete(key);
            write(local, between[1]!);
            revisions.set(key, stableJson(raw));
            batch.slice(1).forEach((input) => write(local, input));
            write(local, { ...raw, version: raw.version + 1 });
          }),
        );
      expect([...declareSceneRoots(indexed.local).revisions.keys()]).toEqual([
        ...declareSceneRoots(scanned.local).revisions.keys(),
      ]);
    }
    expect(Y.encodeStateAsUpdate(indexed.local)).toEqual(Y.encodeStateAsUpdate(scanned.local));
    // Every kind of step ran, with more than one element in a write.
    expect(Math.min(...kinds)).toBeGreaterThan(20);
    expect(longest).toBe(4);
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

describe("live text content", () => {
  it("drops live text without content the way the Rust fold does", () => {
    const doc = new Y.Doc();
    const revisions = declareSceneRoots(doc).revisions;
    // Raw remote records bypass insertElementRevision's validation.
    revisions.set(revisionKey("empty", 1, 1), stableJson(element("empty", 1, 1, { type: "text" })));
    revisions.set(
      revisionKey("blank", 1, 1),
      stableJson(element("blank", 1, 1, { type: "text", text: "" })),
    );
    revisions.set(
      revisionKey("gone", 1, 1),
      stableJson(element("gone", 1, 1, { type: "text", isDeleted: true })),
    );
    insertElementRevision(doc, element("titled", 1, 1, { type: "text", text: "hi" }));
    expect(
      foldScene(doc)
        .elements.map((item) => item.id)
        .sort(),
    ).toEqual(["gone", "titled"]);
    expect(() =>
      insertElementRevision(doc, element("live", 1, 1, { type: "text", text: "" })),
    ).toThrow("live text element");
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
    expect(() =>
      putSceneAsset(doc, {
        id: "x",
        mimeType: "image/png",
        created: 1,
        ref: "x",
        sha256: SHA256,
        dataURL: "bytes",
      }),
    ).toThrow("unsupported property");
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
      putSceneAsset(doc, {
        id: "x",
        mimeType: "image/png",
        created: 1,
        ref: "assets/a.png",
        sha256: SHA256,
        extra: true,
      }),
    ).toThrow("unsupported property");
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

  it("repairs image and native binding references like the Rust projector", () => {
    const doc = new Y.Doc();
    insertElementRevision(doc, element("target", 1, 1));
    insertElementRevision(
      doc,
      element("image-backed", 1, 1, {
        type: "image",
        fileId: "asset",
      }),
    );
    insertElementRevision(
      doc,
      element("image-missing", 1, 1, {
        type: "image",
        fileId: "missing",
      }),
    );
    insertElementRevision(
      doc,
      element("box", 1, 1, {
        boundElements: [
          { id: "target", type: "text" },
          { id: "target", type: "text" },
        ],
        startBinding: { elementId: "target" },
      }),
    );
    putSceneAsset(doc, {
      id: "asset",
      mimeType: "image/png",
      created: 1,
      ref: "assets/image.png",
      sha256: SHA256,
    });

    const exported = JSON.parse(exportPortableScene(doc)).elements as Array<
      Record<string, unknown>
    >;
    expect(exported.find(({ id }) => id === "image-backed")?.fileId).toBe("asset");
    expect(exported.find(({ id }) => id === "image-missing")?.fileId).toBeNull();
    expect(exported.find(({ id }) => id === "box")).toMatchObject({
      boundElements: [{ id: "target", type: "text" }],
      startBinding: null,
    });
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
