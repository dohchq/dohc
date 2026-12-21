import {
  EXCALIDRAW_EXPORTABLE_APP_STATE,
  createIncrementalSceneFold,
  insertElementRevision,
  revisionDominates,
  setAppStateProperty,
  stableJson,
  type ElementSnapshot,
  type FoldedScene,
  type IncrementalSceneFold,
  type JsonObject,
  type JsonValue,
} from "@dohc/excalidraw-scene";
import * as Y from "yjs";

const LOCAL_EXCALIDRAW_ORIGIN: unique symbol = Symbol("dohc.localExcalidrawChange");

type ElementEcho = {
  version: number;
  versionNonce: number;
};

type SceneRemoteEchoes = {
  // Revision tuples of the elements the last remote render handed the canvas,
  // keyed by element id so hot-path diffs avoid allocating revisionKey strings.
  elements: Map<string, ElementEcho>;
  // Durable app-state values remote renders handed the canvas, per key.
  // Unlike elements these carry no revision identity, so a delayed
  // callback's stale value can only be recognized by remembering the values
  // themselves. Every unconsumed value is retained — evicting one would let
  // a long enough burst of renders replay its stale value — and the each-
  // callback consume paths plus canvas remounts keep the sets small.
  appState: Map<string, Set<string>>;
};

type CanvasScene = {
  elements: ElementSnapshot[];
  appState: JsonObject;
};

type CanvasSceneChange = {
  elements: readonly unknown[];
  appState: Record<string, unknown>;
  files: Record<string, unknown>;
  hydratedFileIds?: ReadonlySet<string>;
  // The transaction origin of this canvas. Two panes of one document share
  // one Y.Doc; each pane must recognize only its own transactions as local,
  // so the other pane's edits still render into it.
  origin?: unknown;
};

export class ExcalidrawSceneBinding {
  private readonly fold: IncrementalSceneFold;
  private readonly canvasElements = new Map<
    string,
    { source: ElementSnapshot; canvas: ElementSnapshot }
  >();
  private readonly remoteEchoes: SceneRemoteEchoes = {
    elements: new Map(),
    appState: new Map(),
  };
  private readonly cachedAppState = new Map<string, { raw: unknown; folded: JsonValue }>();

  constructor(private readonly doc: Y.Doc) {
    this.fold = createIncrementalSceneFold(doc);
  }

  current(): FoldedScene {
    return this.fold.current();
  }

  canvas(): CanvasScene {
    return this.canvasScene(this.fold.current());
  }

  refresh(): FoldedScene {
    this.cachedAppState.clear();
    this.fold.refresh();
    return this.current();
  }

  remote(transaction?: Y.Transaction): CanvasScene {
    this.cachedAppState.clear();
    if (transaction) this.fold.update(transaction);
    const scene = this.fold.current();
    rememberRemoteScene(scene, this.remoteEchoes);
    return this.canvasScene(scene);
  }

  apply(input: CanvasSceneChange): {
    changed: boolean;
    assetsRefused: boolean;
  } {
    const current = this.fold.current();
    let changed = false;
    let assetsRefused = false;
    let elementsToInsert: ElementSnapshot[] | null = null;
    let appStateToSet: Array<[string, JsonValue]> | null = null;

    for (const raw of input.elements) {
      if (raw === null || Array.isArray(raw) || typeof raw !== "object") {
        throw new Error("The drawing element is not valid JSON.");
      }
      const record = raw as Readonly<Record<string, unknown>>;
      const id = record.id as string;
      const version = record.version as number;
      const versionNonce = record.versionNonce as number;
      if (hasUnsupportedFileBytes(record, input.files, current.assets, input.hydratedFileIds)) {
        assetsRefused = true;
        continue;
      }
      const echo = this.remoteEchoes.elements.get(id);
      if (echo && echo.version === version && echo.versionNonce === versionNonce) {
        this.remoteEchoes.elements.delete(id);
        continue;
      }
      const winner = this.fold.element(id);
      if (winner && winner.version === version && winner.versionNonce === versionNonce) {
        continue;
      }
      if (winner && revisionDominates(winner, version, versionNonce)) {
        // A delayed Excalidraw callback can replay a render whose echo
        // identity a newer remote render already replaced. The fold would
        // discard this revision; writing it would journal and transmit a
        // record every reader drops.
        continue;
      }
      const element = jsonObject(raw) as ElementSnapshot;
      if (
        element.type === "text" &&
        element.isDeleted !== true &&
        (typeof element.text !== "string" || element.text.length === 0)
      ) {
        // Excalidraw streams a text element while it is being typed. Both
        // folds drop live text without content, so the revision is only
        // written once it carries text.
        continue;
      }
      (elementsToInsert ??= []).push(element);
    }

    for (const key of EXCALIDRAW_EXPORTABLE_APP_STATE) {
      const value = input.appState[key];
      if (value === undefined) continue;
      const currentValue = current.appState[key];
      const rememberedRemote = this.remoteEchoes.appState.get(key);
      const hasRememberedRemote = (rememberedRemote?.size ?? 0) > 0;
      if (
        !hasRememberedRemote &&
        currentValue !== undefined &&
        (value === null || typeof value !== "object") &&
        Object.is(value, currentValue)
      ) {
        continue;
      }
      if (!hasRememberedRemote && currentValue !== undefined) {
        const cached = this.cachedAppState.get(key);
        if (cached && Object.is(cached.raw, value) && cached.folded === currentValue) {
          continue;
        }
      }
      const jsonValue = jsonValueOf(value);
      const encoded = stableJson(jsonValue);
      const isRememberedRemote = rememberedRemote?.has(encoded) ?? false;
      if (currentValue !== undefined && stableJson(currentValue) === encoded) {
        // The callback confirms the value the fold already holds. If that
        // value came from a remote render, this IS its echo — consume it
        // now so a later intentional local reversion to the same value
        // cannot be mistaken for a replay.
        if (isRememberedRemote) rememberedRemote?.delete(encoded);
        this.cachedAppState.set(key, { raw: value, folded: currentValue });
        continue;
      }
      // A delayed callback can replay a superseded remote render's app
      // state (elements are guarded by revision dominance; app state has
      // no revision identity). A remembered remote value that no longer
      // matches the fold is such a replay — consume it instead of writing
      // an old gridSize or background over the newer value.
      if (isRememberedRemote) {
        rememberedRemote?.delete(encoded);
        continue;
      }
      this.cachedAppState.delete(key);
      (appStateToSet ??= []).push([key, jsonValue]);
    }

    if (!elementsToInsert && !appStateToSet) {
      return { changed: false, assetsRefused };
    }

    const origin = input.origin ?? LOCAL_EXCALIDRAW_ORIGIN;
    let appliedTransaction: Y.Transaction | undefined;
    const captureTransaction = (transaction: Y.Transaction) => {
      if (transaction.origin === origin) appliedTransaction = transaction;
    };
    this.doc.on("afterTransaction", captureTransaction);
    try {
      this.doc.transact(() => {
        if (elementsToInsert) {
          for (const element of elementsToInsert) {
            if (insertElementRevision(this.doc, element)) changed = true;
          }
        }
        if (appStateToSet) {
          for (const [key, jsonValue] of appStateToSet) {
            setAppStateProperty(this.doc, key, jsonValue);
            changed = true;
          }
        }
      }, origin);
    } finally {
      this.doc.off("afterTransaction", captureTransaction);
      if (appliedTransaction) this.fold.update(appliedTransaction);
    }
    return { changed, assetsRefused };
  }

  private canvasScene(scene: FoldedScene): CanvasScene {
    const currentIds = new Set<string>();
    const elements = scene.elements.map((source) => {
      currentIds.add(source.id);
      const cached = this.canvasElements.get(source.id);
      if (cached?.source === source) return cached.canvas;
      const canvas = jsonObject(source) as ElementSnapshot;
      this.canvasElements.set(source.id, { source, canvas });
      return canvas;
    });
    for (const id of this.canvasElements.keys()) {
      if (!currentIds.has(id)) this.canvasElements.delete(id);
    }
    return {
      elements,
      appState: jsonObject(scene.appState),
    };
  }
}

function rememberRemoteScene(
  scene: {
    elements: readonly ElementSnapshot[];
    appState: Readonly<Record<string, unknown>>;
  },
  echoes: SceneRemoteEchoes,
): void {
  echoes.elements.clear();
  for (const element of scene.elements) {
    echoes.elements.set(element.id, {
      version: element.version,
      versionNonce: element.versionNonce,
    });
  }
  for (const key of EXCALIDRAW_EXPORTABLE_APP_STATE) {
    const value = scene.appState[key];
    if (value === undefined) continue;
    let values = echoes.appState.get(key);
    if (!values) {
      values = new Set();
      echoes.appState.set(key, values);
    }
    values.add(stableJson(jsonValueOf(value)));
  }
}

function hasUnsupportedFileBytes(
  element: Readonly<Record<string, unknown>>,
  files: Record<string, unknown>,
  assets: Record<string, unknown>,
  hydratedFileIds?: ReadonlySet<string>,
): boolean {
  if (element.isDeleted || typeof element.fileId !== "string") return false;
  const file = files[element.fileId];
  const carriesBytes =
    typeof file === "object" &&
    file !== null &&
    "dataURL" in file &&
    typeof (file as { dataURL?: unknown }).dataURL === "string";
  return carriesBytes && (!assets[element.fileId] || !hydratedFileIds?.has(element.fileId));
}

function jsonObject(value: unknown): JsonObject {
  const normalized = jsonValueOf(value);
  if (normalized === null || Array.isArray(normalized) || typeof normalized !== "object") {
    throw new Error("The drawing element is not valid JSON.");
  }
  return normalized;
}

function jsonValueOf(value: unknown): JsonValue {
  const encoded = JSON.stringify(value);
  if (encoded === undefined) {
    throw new Error("The drawing change is not valid JSON.");
  }
  return JSON.parse(encoded) as JsonValue;
}
