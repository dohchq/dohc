import { createHash } from "node:crypto";
import { declareSceneRoots, foldScene } from "@dohc/excalidraw-scene";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { AddEngineYDocImageResult } from "../../ipc/bridgeContract";
import { ExcalidrawSceneBinding } from "./excalidrawSceneAdapter";
import { createSketchImages, type SketchImageStore } from "./sketchImages";

vi.mock("@excalidraw/excalidraw", () => ({
  CaptureUpdateAction: { NEVER: "never" },
}));

type Element = Record<string, unknown> & { id: string };
type Added = Parameters<SketchImageStore["addImage"]>[0];

const PNG = "image/png";

function stored(file: Added): AddEngineYDocImageResult {
  return {
    status: "stored",
    asset: {
      id: file.id,
      mimeType: file.mimeType,
      created: file.created,
      ref: `assets/excalidraw/${file.id}.png`,
      sha256: "a".repeat(64),
    },
  };
}

function imageElement(fileId: string | null, extra: Partial<Element> = {}): Element {
  return {
    id: "picture",
    type: "image",
    version: 1,
    versionNonce: 1,
    isDeleted: false,
    index: "a0",
    fileId,
    ...extra,
  };
}

function pane(doc: Y.Doc, over: Partial<SketchImageStore> = {}) {
  const canvas = {
    elements: [] as Element[],
    files: {} as Record<string, { id: string; dataURL: string }>,
    error: undefined as unknown,
  };
  const store = {
    readArtifactAsset: vi.fn<SketchImageStore["readArtifactAsset"]>(async (descriptor) => ({
      descriptor,
      bytes: new Uint8Array([1, 2, 3]),
    })),
    addImage: vi.fn<SketchImageStore["addImage"]>(async (file) => stored(file)),
    flushPendingLocalUpdates: vi.fn<SketchImageStore["flushPendingLocalUpdates"]>(
      async () => undefined,
    ),
  };
  if (over.addImage) store.addImage.mockImplementation(over.addImage);
  const api = {
    getSceneElementsIncludingDeleted: () => canvas.elements,
    getFiles: () => canvas.files,
    addFiles: vi.fn((files: { id: string; dataURL: string }[]) => {
      for (const file of files) canvas.files[file.id] = file;
    }),
    updateScene: vi.fn((scene: { elements?: Element[]; appState?: { errorMessage?: unknown } }) => {
      if (scene.elements) canvas.elements = scene.elements;
      canvas.error = scene.appState?.errorMessage;
    }),
  };
  const origin = Symbol("pane");
  const scene = new ExcalidrawSceneBinding(doc);
  const images = createSketchImages({
    scene,
    origin,
    getApi: () => api as unknown as ExcalidrawImperativeAPI,
    store: () => store,
    canEdit: () => true,
    onLoadFailures: () => undefined,
  });
  doc.on("afterTransaction", (transaction: Y.Transaction) => {
    if (transaction.origin === origin) return;
    scene.remote(transaction);
    images.load();
  });
  images.connect();
  return {
    canvas,
    store,
    api,
    images,
    change: (elements: Element[], appState: Record<string, unknown> = {}) => {
      canvas.elements = elements;
      images.apply({ elements, appState, files: canvas.files });
    },
  };
}

function sketch(): Y.Doc {
  const doc = new Y.Doc();
  declareSceneRoots(doc);
  return doc;
}

function png(...bytes: number[]): File {
  return new File([new Uint8Array(bytes)], "photo.png", { type: PNG });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

let bitmap = { width: 100, height: 50 };
const drawn: { width: number; height: number }[] = [];

beforeEach(() => {
  bitmap = { width: 100, height: 50 };
  drawn.length = 0;
  vi.stubGlobal(
    "createImageBitmap",
    vi.fn(async () => ({ ...bitmap, close: () => undefined })),
  );
  vi.stubGlobal(
    "OffscreenCanvas",
    class {
      constructor(
        readonly width: number,
        readonly height: number,
      ) {
        drawn.push({ width, height });
      }
      getContext() {
        return { drawImage: () => undefined };
      }
      async convertToBlob({ type }: { type: string }) {
        return new Blob([new Uint8Array([9])], { type });
      }
    },
  );
});

afterEach(() => vi.unstubAllGlobals());

it("records an added image before the element that shows it", async () => {
  const doc = sketch();
  const answer = deferred<void>();
  const a = pane(doc, {
    addImage: async (file) => {
      await answer.promise;
      return stored(file);
    },
  });
  // Excalidraw puts the image on the canvas before it has a file.
  a.change([imageElement(null)]);
  const adding = a.images.generateIdForFile(png(1, 2, 3));
  a.change([imageElement(null, { version: 2 })]);
  expect(foldScene(doc).elements).toEqual([]);

  answer.resolve();
  const fileId = await adding;
  expect(fileId).toBe(
    createHash("sha256")
      .update(new Uint8Array([1, 2, 3]))
      .digest("hex"),
  );
  expect(Object.keys(foldScene(doc).assets)).toEqual([fileId]);
  expect(foldScene(doc).elements).toEqual([]);
  expect(a.canvas.files[fileId]?.dataURL).toBe("data:image/png;base64,AQID");

  a.change([imageElement(fileId, { version: 3 })]);
  expect(foldScene(doc).elements).toEqual([imageElement(fileId, { version: 3 })]);
  expect(new TextDecoder().decode(Y.encodeStateAsUpdate(doc))).not.toContain("AQID");
});

it("shows an image added in another pane or on another device, and an undo of it", async () => {
  const doc = sketch();
  const a = pane(doc);
  const b = pane(doc);
  const elsewhere = sketch();
  const c = pane(elsewhere);
  doc.on("update", (update) => Y.applyUpdate(elsewhere, update));

  const fileId = await a.images.generateIdForFile(png(1, 2, 3));
  a.change([imageElement(fileId)]);
  for (const other of [b, c]) {
    await vi.waitFor(() => expect(other.canvas.files[fileId]).toBeDefined());
    expect(other.store.readArtifactAsset).toHaveBeenCalledOnce();
  }
  expect(a.store.readArtifactAsset).not.toHaveBeenCalled();

  a.change([imageElement(fileId, { version: 2, isDeleted: true })]);
  expect(foldScene(elsewhere).elements.filter((element) => !element.isDeleted)).toEqual([]);
  a.change([imageElement(fileId, { version: 3 })]);
  expect(foldScene(elsewhere).elements).toEqual([imageElement(fileId, { version: 3 })]);
});

it("keeps an image still being stored on the canvas while someone else draws", async () => {
  const doc = sketch();
  const a = pane(doc);
  const waitingImage = imageElement(null);
  a.change([waitingImage]);
  const theirs = { id: "shape", type: "rectangle" };
  expect(a.images.shown([theirs])).toEqual([theirs, waitingImage]);
});

it("counts images stored and not yet placed against the sketch's limit", async () => {
  const doc = sketch();
  const a = pane(doc);
  const b = pane(doc);
  a.change([imageElement(null, { id: "one" }), imageElement(null, { id: "two" })]);
  const [one, two] = await Promise.all([
    a.images.generateIdForFile(png(1, 2, 3)),
    a.images.generateIdForFile(png(4, 5, 6)),
  ]);
  const sent = (at: number) => a.store.addImage.mock.calls[at]![0].reservedBytes;
  expect(sent(0)).toBe(0);
  expect(sent(1)).toBe("data:image/png;base64,AQID".length + 4 * 1024);

  a.change([imageElement(one, { id: "one" }), imageElement(two, { id: "two" })]);
  await b.images.generateIdForFile(png(7));
  expect(b.store.addImage.mock.calls[0]![0].reservedBytes).toBe(0);
});

it("says why an image was not added", async () => {
  const MB = 1024 * 1024;
  const results: [Partial<SketchImageStore>, File, RegExp][] = [
    [
      {
        addImage: async () => ({
          status: "too-large",
          actualBytes: 12 * MB,
          limitBytes: 10 * MB,
        }),
      },
      png(1),
      /would be 12(\.0)? MB, over the 10 MB a sketch can hold/u,
    ],
    [
      {},
      new File([new Uint8Array(11 * MB)], "huge.png", { type: PNG }),
      /It is 11(\.0)? MB, over the 10 MB a sketch can hold/u,
    ],
    [{ addImage: async () => ({ status: "unavailable" }) }, png(1), /Open the sketch again/u],
    [
      {
        addImage: async () => {
          throw new Error("ENOSPC C:/private/path");
        },
      },
      png(1),
      /^dohc could not add this image\. Try again\.$/u,
    ],
  ];
  for (const [over, file, words] of results) {
    const doc = sketch();
    await expect(pane(doc, over).images.generateIdForFile(file)).rejects.toThrow(words);
    expect(foldScene(doc).assets).toEqual({});
  }
});

it("stores the file of an image pasted from another drawing", async () => {
  const doc = sketch();
  const a = pane(doc);
  a.canvas.files.foreign = { id: "foreign", dataURL: "data:image/png;base64,AQID" };
  const rectangle = { ...imageElement(null), id: "shape", type: "rectangle", index: "a1" };
  a.change([imageElement("foreign"), rectangle]);
  expect(foldScene(doc).elements.map((element) => element.id)).toEqual(["shape"]);
  await vi.waitFor(() => expect(foldScene(doc).elements).toHaveLength(2));
  expect(a.store.addImage).toHaveBeenCalledOnce();
  expect(Array.from(a.store.addImage.mock.calls[0]![0].bytes)).toEqual([1, 2, 3]);
  expect(foldScene(doc).assets.foreign).toBeDefined();
});

it("takes a pasted image it could not store off the canvas and says so", async () => {
  const doc = sketch();
  const a = pane(doc, {
    addImage: async () => {
      throw new Error("no");
    },
  });
  a.canvas.files.foreign = { id: "foreign", dataURL: "data:image/png;base64,AQID" };
  a.change([imageElement("foreign")]);
  await vi.waitFor(() => expect(a.canvas.error).toBe("dohc could not add this image. Try again."));
  expect(a.canvas.elements).toEqual([]);
  expect(a.api.updateScene).toHaveBeenLastCalledWith(
    expect.objectContaining({ captureUpdate: "never" }),
  );
  expect(foldScene(doc).elements).toEqual([]);
});

it("loads an image cut before its picture loaded, and checks its size again", async () => {
  const doc = sketch();
  const a = pane(doc);
  const fileId = await a.images.generateIdForFile(png(1, 2, 3));
  a.change([imageElement(fileId)]);
  a.change([imageElement(fileId, { version: 2, isDeleted: true })]);

  const b = pane(doc);
  b.change([imageElement(fileId, { id: "back" })]);
  await vi.waitFor(() =>
    expect(foldScene(doc).elements.map((element) => element.id)).toContain("back"),
  );
  expect(b.canvas.files[fileId]).toBeDefined();
  expect(Array.from(b.store.addImage.mock.calls[0]![0].bytes)).toEqual([1, 2, 3]);
});

it("scales a large photo down and keeps a drawing's own size", async () => {
  bitmap = { width: 4000, height: 2000 };
  const a = pane(sketch());
  await a.images.generateIdForFile(new File([new Uint8Array(50)], "a.jpg", { type: "image/jpeg" }));
  expect(drawn).toEqual([{ width: 1440, height: 720 }]);
  const sent = a.store.addImage.mock.calls[0]![0];
  expect([sent.mimeType, sent.bytes.byteLength]).toEqual(["image/jpeg", 1]);

  await a.images.generateIdForFile(new File(["<svg/>"], "a.svg", { type: "image/svg+xml" }));
  expect(drawn).toHaveLength(1);
  expect(new TextDecoder().decode(a.store.addImage.mock.calls[1]![0].bytes)).toBe("<svg/>");
});
