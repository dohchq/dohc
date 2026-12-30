import { generateKeyBetween, generateNKeysBetween } from "fractional-indexing";
import * as Y from "yjs";
import { EXCALIDRAW_SCENE_ROOTS } from "@dohc/workspace-contracts/live-documents";
import { compareCodePoints as compareUnicodeScalar } from "@dohc/workspace-contracts/chat-order";

export { compareUnicodeScalar };

type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue | undefined };

export interface ElementSnapshot extends JsonObject {
  id: string;
  type: string;
  version: number;
  versionNonce: number;
  isDeleted: boolean;
  index?: string | null;
}

export type ElementRevisionIdentity = Pick<ElementSnapshot, "id" | "version" | "versionNonce">;

export interface SceneAsset extends JsonObject {
  id: string;
  mimeType: string;
  created: number;
  ref: string;
  sha256: string;
  lastRetrieved?: number;
  version?: number;
}

const ASSET_MIME_TYPES = [
  "image/svg+xml",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/bmp",
  "image/x-icon",
  "image/avif",
  "image/jfif",
  "application/octet-stream",
] as const;
const ASSET_MIME_TYPE_SET: ReadonlySet<string> = new Set(ASSET_MIME_TYPES);

export function isExcalidrawAssetMimeType(
  value: string,
): value is (typeof ASSET_MIME_TYPES)[number] {
  return ASSET_MIME_TYPE_SET.has(value);
}

export interface FoldedScene {
  elements: ElementSnapshot[];
  appState: JsonObject;
  assets: Record<string, SceneAsset>;
}

export type IncrementalSceneFold = Pick<RetainedSceneFold, keyof RetainedSceneFold>;

export const EXCALIDRAW_EXPORTABLE_APP_STATE = [
  "gridSize",
  "gridStep",
  "gridModeEnabled",
  "lockedMultiSelections",
  "viewBackgroundColor",
] as const;
const EXPORTABLE_APP_STATE = new Set<string>(EXCALIDRAW_EXPORTABLE_APP_STATE);
const ASSET_FIELDS = new Set([
  "id",
  "mimeType",
  "created",
  "ref",
  "sha256",
  "lastRetrieved",
  "version",
]);
const INVALID_SCENE_ENTRY: unique symbol = Symbol("invalidSceneEntry");

export class SceneCodecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SceneCodecError";
  }
}

export function declareSceneRoots(doc: Y.Doc) {
  return {
    revisions: doc.getMap<string>(EXCALIDRAW_SCENE_ROOTS.revisions),
    appState: doc.getMap<string>(EXCALIDRAW_SCENE_ROOTS.appState),
    assets: doc.getMap<string>(EXCALIDRAW_SCENE_ROOTS.assets),
  };
}

export function revisionKey(id: string, version: number, versionNonce: number): string {
  validateIdentity(id, version, versionNonce);
  return JSON.stringify([id, version, versionNonce]);
}

export function parseRevisionKey(key: string): readonly [string, number, number] {
  let tuple: unknown;
  try {
    tuple = JSON.parse(key);
  } catch {
    throw new SceneCodecError("The element revision key is not valid JSON.");
  }
  if (!Array.isArray(tuple) || tuple.length !== 3) {
    throw new SceneCodecError("The element revision key must be a three-item JSON tuple.");
  }
  const [id, version, nonce] = tuple;
  validateIdentity(id, version, nonce);
  if (revisionKey(id, version as number, nonce as number) !== key) {
    throw new SceneCodecError("The element revision key must use canonical JSON.");
  }
  return [id, version, nonce];
}

export function insertElementRevision(doc: Y.Doc, input: unknown): boolean {
  const element = validateElementShape(input);
  // Also the canonical-encoding check that validateElement would run.
  const encoded = stableJson(element);
  const key = revisionKey(element.id, element.version, element.versionNonce);
  const revisions = declareSceneRoots(doc).revisions;
  const existing = revisions.get(key);
  if (existing === encoded) return false;
  if (existing !== undefined) {
    throw new SceneCodecError("The element revision tuple already has different content.");
  }
  // Every key that parses to this element ID is canonical, so it is filed
  // under the canonical JSON of the ID. Other keys cannot be superseded by
  // this write, so they skip the JSON parse.
  const index = revisionIndex(doc, revisions);
  const stem = revisionKeyStem(key);
  doc.transact((transaction) => {
    followOtherWriters(index, doc, revisions, transaction, stem);
    const observed = [...(index.byStem.get(stem) ?? [])];
    revisions.set(key, encoded);
    fileRevisionKey(index, key, true);
    for (const observedKey of observed) {
      try {
        const [id, version, nonce] = parseRevisionKey(observedKey);
        if (id === element.id && revisionDominates(element, version, nonce)) {
          revisions.delete(observedKey);
          fileRevisionKey(index, observedKey, false);
        }
      } catch {
        // A malformed remote key cannot block a valid local revision.
      }
    }
    index.filed = transactionChangedKeys(transaction, revisions)?.size ?? 0;
  });
  return true;
}

// A revision key without its version and nonce: `["id",` for a canonical
// key, whose last two fields are digits only. A malformed key files under
// whatever precedes its last two commas, and no write reads it from there
// unless it also starts with that write's canonical stem.
function revisionKeyStem(key: string): string {
  const nonceAt = key.lastIndexOf(",");
  const versionAt = nonceAt > 0 ? key.lastIndexOf(",", nonceAt - 1) : -1;
  return versionAt < 0 ? key : key.slice(0, versionAt + 1);
}

interface RevisionIndex {
  byStem: Map<string, Set<string>>;
  // The transaction last written in, how many of its changed keys are filed,
  // and the keys it removed, which another writer in it can set again
  // without the count of changed keys growing.
  open: Y.Transaction | null;
  filed: number;
  removed: Map<string, Set<string>>;
}

function fileRevisionKey(index: RevisionIndex, key: string, present: boolean): void {
  const stem = revisionKeyStem(key);
  if (present) mapSet(index.byStem, stem).add(key);
  else {
    const filed = index.byStem.get(stem);
    if (filed?.delete(key) && filed.size === 0) index.byStem.delete(stem);
    mapSet(index.removed, stem).add(key);
  }
}

// Each revision map's keys by stem, so a write reads its own element's
// revisions and not every key in the drawing. Built on the first write to a
// map, then kept as each transaction reports. A destroyed document reports
// nothing more, so each write to one reads every key, as every write once did.
const REVISION_INDEXES = new WeakMap<Y.Map<string>, RevisionIndex>();

function revisionIndex(doc: Y.Doc, revisions: Y.Map<string>): RevisionIndex {
  const known = doc.isDestroyed ? undefined : REVISION_INDEXES.get(revisions);
  if (known) return known;
  const index: RevisionIndex = { byStem: new Map(), open: null, filed: 0, removed: new Map() };
  for (const key of revisions.keys()) fileRevisionKey(index, key, true);
  if (doc.isDestroyed) return index;
  doc.on("beforeObserverCalls", (transaction: Y.Transaction) => {
    if (!fileChangedKeys(index, revisions, transaction)) return;
    index.open = null;
    index.removed.clear();
  });
  REVISION_INDEXES.set(revisions, index);
  return index;
}

function fileChangedKeys(
  index: RevisionIndex,
  revisions: Y.Map<string>,
  transaction: Y.Transaction,
): boolean {
  const changed = transactionChangedKeys(transaction, revisions);
  for (const key of changed ?? []) {
    if (key !== null) fileRevisionKey(index, key, revisions.has(key));
  }
  return changed !== undefined;
}

// Files what other writers changed that has not been reported yet: in
// transactions that ended while observers were still being told of an earlier
// one, and earlier in the transaction still open.
function followOtherWriters(
  index: RevisionIndex,
  doc: Y.Doc,
  revisions: Y.Map<string>,
  transaction: Y.Transaction,
  stem: string,
): void {
  if (index.open !== transaction) {
    index.open = transaction;
    index.filed = 0;
    index.removed.clear();
  }
  // Yjs holds each transaction here until it has reported, the open one last.
  for (const ended of doc._transactionCleanups) {
    if (ended !== transaction) fileChangedKeys(index, revisions, ended);
  }
  const changed = transactionChangedKeys(transaction, revisions);
  if ((changed?.size ?? 0) !== index.filed) fileChangedKeys(index, revisions, transaction);
  for (const key of index.removed.get(stem) ?? []) {
    if (revisions.has(key)) fileRevisionKey(index, key, true);
  }
}

export function setAppStateProperty(doc: Y.Doc, key: string, value: JsonValue): void {
  validateAppStateProperty(key, value);
  const encoded = stableJson(value);
  doc.transact(() => declareSceneRoots(doc).appState.set(key, encoded));
}

export function putSceneAsset(doc: Y.Doc, input: unknown): void {
  const asset = validateAsset(input);
  doc.transact(() => declareSceneRoots(doc).assets.set(asset.id, stableJson(asset)));
}

export function foldScene(doc: Y.Doc): FoldedScene {
  const roots = declareSceneRoots(doc);
  const winners = new Map<string, ElementSnapshot>();
  for (const [key, encoded] of roots.revisions) {
    const element = readElementRevision(key, encoded);
    if (!element) continue;
    const previous = winners.get(element.id);
    if (!previous || revisionDominates(element, previous.version, previous.versionNonce)) {
      winners.set(element.id, element);
    }
  }

  const elements = [...winners.values()].sort(compareElementOrder);
  const appState: JsonObject = {};
  for (const [key, encoded] of roots.appState) {
    const value = readAppStateProperty(key, encoded);
    if (value !== INVALID_SCENE_ENTRY) appState[key] = value;
  }
  const assets: Record<string, SceneAsset> = {};
  for (const [id, encoded] of roots.assets) {
    const asset = readSceneAsset(id, encoded);
    if (asset) assets[id] = asset;
  }
  return { elements, appState, assets };
}

export function lostElementRevisions<T extends ElementRevisionIdentity>(
  scene: Pick<FoldedScene, "elements"> | Y.Doc,
  written: readonly T[],
): T[] {
  const winners = new Map(
    (scene instanceof Y.Doc ? foldScene(scene).elements : scene.elements).map((e) => [e.id, e]),
  );
  return written.filter(({ id, version, versionNonce }) => {
    const winner = winners.get(id);
    return winner?.version !== version || winner.versionNonce !== versionNonce;
  });
}

/**
 * A sketch's elements after a Save, from those the phone held, those it sent, and what the server says differs from the
 * two. The server runs this too, and answers with the whole scene unless it gives exactly the server's elements. Phones
 * already installed run it, so another way to combine them needs another answer.
 */
export function applySavedElements(
  held: readonly ElementSnapshot[],
  sent: readonly ElementSnapshot[],
  changed: readonly ElementSnapshot[],
  removed: readonly string[],
): ElementSnapshot[] {
  const placed = new Map([...sent, ...changed].map((e) => [e.id, e]));
  const gone = new Set(removed);
  return mergeElements(
    held.filter((e) => !placed.has(e.id) && !gone.has(e.id)),
    [...placed.values()].filter((e) => !e.isDeleted && !gone.has(e.id)).sort(compareElementOrder),
  );
}

export function validateSceneElements(elements: readonly unknown[]): ElementSnapshot[] {
  return elements.map(validateElement);
}

export function applySceneDelta(
  doc: Y.Doc,
  elements: readonly unknown[],
  // An edit computed synchronously from this document already has its winners.
  current = foldScene(doc).elements,
): { update: Uint8Array | null; written: ElementSnapshot[] } {
  const currentById = new Map(current.map((e) => [e.id, e]));
  const scratch = new Y.Doc();
  try {
    Y.applyUpdate(scratch, Y.encodeStateAsUpdate(doc));
    const before = Y.encodeStateVector(scratch);
    const written: ElementSnapshot[] = [];
    let changed = false;
    for (const raw of elements) {
      const element = validateElement(raw);
      written.push(element);
      const winner = currentById.get(element.id);
      if (winner && revisionDominates(winner, element.version, element.versionNonce)) continue;
      if (insertElementRevision(scratch, element)) changed = true;
    }
    return { update: changed ? Y.encodeStateAsUpdate(scratch, before) : null, written };
  } finally {
    scratch.destroy();
  }
}

export function createIncrementalSceneFold(doc: Y.Doc): IncrementalSceneFold {
  return new RetainedSceneFold(doc);
}

class RetainedSceneFold {
  private readonly roots: ReturnType<typeof declareSceneRoots>;
  private readonly revisionKeysByElement = new Map<string, Set<string>>();
  private readonly elementsById = new Map<string, ElementSnapshot>();
  private elements: ElementSnapshot[] = [];
  private appState: JsonObject = {};
  private assets: Record<string, SceneAsset> = {};

  constructor(private readonly doc: Y.Doc) {
    this.roots = declareSceneRoots(doc);
    this.refresh();
  }

  current(): FoldedScene {
    return {
      elements: this.elements,
      appState: this.appState,
      assets: this.assets,
    };
  }

  element(id: string): ElementSnapshot | undefined {
    return this.elementsById.get(id);
  }

  refresh(): FoldedScene {
    const scene = foldScene(this.doc);
    this.elements = scene.elements;
    this.appState = scene.appState;
    this.assets = scene.assets;
    this.elementsById.clear();
    for (const element of scene.elements) {
      this.elementsById.set(element.id, element);
    }
    this.revisionKeysByElement.clear();
    for (const key of this.roots.revisions.keys()) {
      try {
        const [id] = parseRevisionKey(key);
        mapSet(this.revisionKeysByElement, id).add(key);
      } catch {
        // Malformed remote keys never participate in the fold.
      }
    }
    return this.current();
  }

  update(transaction: Y.Transaction): FoldedScene {
    if (transaction.doc !== this.doc) {
      throw new SceneCodecError("The scene transaction belongs to another document.");
    }

    const changedRevisionKeys = transactionChangedKeys(transaction, this.roots.revisions);
    if (changedRevisionKeys) {
      const affectedIds = new Set<string>();
      for (const key of changedRevisionKeys) {
        if (key === null) continue;
        try {
          const [id] = parseRevisionKey(key);
          affectedIds.add(id);
          const indexedKeys = mapSet(this.revisionKeysByElement, id);
          if (this.roots.revisions.has(key)) indexedKeys.add(key);
          else indexedKeys.delete(key);
          if (indexedKeys.size === 0) this.revisionKeysByElement.delete(id);
        } catch {
          // A malformed remote key cannot affect a valid element winner.
        }
      }
      if (affectedIds.size > 0) this.updateElements(affectedIds);
    }

    const changedAppStateKeys = transactionChangedKeys(transaction, this.roots.appState);
    if (changedAppStateKeys) {
      const appState = { ...this.appState };
      for (const key of changedAppStateKeys) {
        if (key === null) continue;
        const encoded = this.roots.appState.get(key);
        const value = readAppStateProperty(key, encoded);
        if (value === INVALID_SCENE_ENTRY) delete appState[key];
        else appState[key] = value;
      }
      this.appState = appState;
    }

    const changedAssetIds = transactionChangedKeys(transaction, this.roots.assets);
    if (changedAssetIds) {
      const assets = { ...this.assets };
      for (const id of changedAssetIds) {
        if (id === null) continue;
        const asset = readSceneAsset(id, this.roots.assets.get(id));
        if (asset) assets[id] = asset;
        else delete assets[id];
      }
      this.assets = assets;
    }

    return this.current();
  }

  private updateElements(affectedIds: ReadonlySet<string>): void {
    const replacements: ElementSnapshot[] = [];
    for (const id of affectedIds) {
      const winner = this.winnerFor(id);
      if (winner) {
        this.elementsById.set(id, winner);
        replacements.push(winner);
      } else {
        this.elementsById.delete(id);
      }
    }
    replacements.sort(compareElementOrder);
    const retained = this.elements.filter((element) => !affectedIds.has(element.id));
    this.elements = mergeElements(retained, replacements);
  }

  private winnerFor(id: string): ElementSnapshot | undefined {
    let winner: ElementSnapshot | undefined;
    for (const key of this.revisionKeysByElement.get(id) ?? []) {
      const element = readElementRevision(key, this.roots.revisions.get(key));
      if (element && (!winner || revisionDominates(element, winner.version, winner.versionNonce))) {
        winner = element;
      }
    }
    return winner;
  }
}

function readElementRevision(key: string, encoded: unknown): ElementSnapshot | undefined {
  try {
    if (typeof encoded !== "string") return undefined;
    const parsed = JSON.parse(encoded) as JsonValue;
    // This canonical-encoding check is the stableJson pass validateElement
    // would repeat, so the shape check below skips it. The key comparison
    // also rejects every key parseRevisionKey would reject, because
    // revisionKey only produces canonical keys.
    if (stableJson(parsed) !== encoded) return undefined;
    const element = validateElementShape(parsed);
    if (revisionKey(element.id, element.version, element.versionNonce) !== key) {
      return undefined;
    }
    return element;
  } catch {
    // A malformed remote record is not part of the scene. Other records in
    // the same Y.Map remain usable and converge independently.
    return undefined;
  }
}

function readAppStateProperty(
  key: string,
  encoded: unknown,
): JsonValue | typeof INVALID_SCENE_ENTRY {
  try {
    if (typeof encoded !== "string") return INVALID_SCENE_ENTRY;
    const parsed = JSON.parse(encoded) as JsonValue;
    validateAppStateProperty(key, parsed);
    return stableJson(parsed) === encoded ? parsed : INVALID_SCENE_ENTRY;
  } catch {
    return INVALID_SCENE_ENTRY;
  }
}

function readSceneAsset(id: string, encoded: unknown): SceneAsset | undefined {
  try {
    if (typeof encoded !== "string") return undefined;
    const parsed = JSON.parse(encoded) as JsonValue;
    if (stableJson(parsed) !== encoded) return undefined;
    const asset = validateAsset(parsed);
    return asset.id === id ? asset : undefined;
  } catch {
    return undefined;
  }
}

function mapSet<Key, Value>(map: Map<Key, Set<Value>>, key: Key): Set<Value> {
  let values = map.get(key);
  if (!values) {
    values = new Set<Value>();
    map.set(key, values);
  }
  return values;
}

function transactionChangedKeys(
  transaction: Y.Transaction,
  type: unknown,
): ReadonlySet<string | null> | undefined {
  // Yjs stores the exact changed type as the key. Its generic declaration is
  // invariant in the event subtype, so a Y.Map cannot be passed to Map.get.
  const changed = transaction.changed as unknown as ReadonlyMap<
    unknown,
    ReadonlySet<string | null>
  >;
  return changed.get(type);
}

function mergeElements(
  left: readonly ElementSnapshot[],
  right: readonly ElementSnapshot[],
): ElementSnapshot[] {
  const merged: ElementSnapshot[] = [];
  let leftIndex = 0;
  let rightIndex = 0;
  while (leftIndex < left.length && rightIndex < right.length) {
    const leftElement = left[leftIndex]!;
    const rightElement = right[rightIndex]!;
    if (compareElementOrder(leftElement, rightElement) <= 0) {
      merged.push(leftElement);
      leftIndex += 1;
    } else {
      merged.push(rightElement);
      rightIndex += 1;
    }
  }
  merged.push(...left.slice(leftIndex), ...right.slice(rightIndex));
  return merged;
}

function indexIsValid(current: string | null, lower: string | null, upper: string | null): boolean {
  if (current === null) return false;
  if (lower !== null && !(lower < current)) return false;
  if (upper !== null && !(current < upper)) return false;
  return true;
}

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const MIN_ORDER_INT = `A${"0".repeat(26)}`;
const MAX_ORDER_INT = `z${"z".repeat(26)}`;
const BUDGET_EXCEEDED = Symbol("budget-exceeded");

function integerLength(key: string): number {
  const code = key.charCodeAt(0);
  if (code >= 97 && code <= 122) return code - 97 + 2;
  return code >= 65 && code <= 90 ? 90 - code + 2 : 0;
}

function integerPart(key: string): string {
  return key.slice(0, integerLength(key));
}

function fractionalMidpoint(lower: string, upper: string | null, maxBytes: number): string {
  if (upper !== null && lower >= upper) throw new Error(`${lower} >= ${upper}`);
  if (lower.endsWith("0") || (upper !== null && upper.endsWith("0")))
    throw new Error("trailing zero");
  const chunks: string[] = [];
  let outLen = 0;
  let loOffset = 0;
  let hi: string | null = upper;
  let hiOffset = 0;
  for (;;) {
    if (hi !== null) {
      let prefix = 0;
      while (
        hiOffset + prefix < hi.length &&
        (lower[loOffset + prefix] ?? "0") === hi[hiOffset + prefix]
      ) {
        prefix += 1;
      }
      if (prefix > 0) {
        if (outLen + prefix > maxBytes) throw BUDGET_EXCEEDED;
        chunks.push(hi.slice(hiOffset, hiOffset + prefix));
        outLen += prefix;
        loOffset = Math.min(lower.length, loOffset + prefix);
        hiOffset += prefix;
        continue;
      }
    }
    const loDigit = loOffset < lower.length ? BASE62.indexOf(lower[loOffset]!) : 0;
    const hiDigit =
      hi !== null && hiOffset < hi.length ? BASE62.indexOf(hi[hiOffset]!) : BASE62.length;
    if (outLen + 1 > maxBytes) throw BUDGET_EXCEEDED;
    if (hiDigit - loDigit > 1) {
      chunks.push(BASE62[Math.ceil((loDigit + hiDigit) / 2)]!);
      return chunks.join("");
    }
    if (hi !== null && hi.length - hiOffset > 1) {
      chunks.push(hi[hiOffset]!);
      return chunks.join("");
    }
    chunks.push(BASE62[loDigit]!);
    outLen += 1;
    if (loOffset < lower.length) loOffset += 1;
    hi = null;
  }
}

function generateKeyBetweenBounded(
  lower: string | null,
  upper: string | null,
  maxBytes: number,
): string {
  if (lower === null && upper === null) return "a0";
  if (lower === null) {
    const ib = integerPart(upper!);
    if (ib === MIN_ORDER_INT) {
      if (ib.length > maxBytes) throw BUDGET_EXCEEDED;
      return ib + fractionalMidpoint("", upper!.slice(ib.length), maxBytes - ib.length);
    }
    return ib < upper! ? ib : generateKeyBetween(null, ib);
  }
  if (upper === null) {
    const ia = integerPart(lower);
    if (ia === MAX_ORDER_INT) {
      if (ia.length > maxBytes) throw BUDGET_EXCEEDED;
      return ia + fractionalMidpoint(lower.slice(ia.length), null, maxBytes - ia.length);
    }
    return generateKeyBetween(ia, null);
  }
  if (lower >= upper) throw new Error(`${lower} >= ${upper}`);
  const ia = integerPart(lower);
  const ib = integerPart(upper);
  if (ia === ib) {
    if (ia.length > maxBytes) throw BUDGET_EXCEEDED;
    return (
      ia + fractionalMidpoint(lower.slice(ia.length), upper.slice(ib.length), maxBytes - ia.length)
    );
  }
  const inc = generateKeyBetween(ia, null);
  if (inc < upper) return inc;
  if (ia.length > maxBytes) throw BUDGET_EXCEEDED;
  return ia + fractionalMidpoint(lower.slice(ia.length), null, maxBytes - ia.length);
}

function generateNKeysBetweenBounded(
  lower: string | null,
  upper: string | null,
  count: number,
  budget: { remaining: number },
): string[] {
  const nextKey = (lo: string | null, hi: string | null): string => {
    const key = generateKeyBetweenBounded(lo, hi, budget.remaining);
    if (key.length > budget.remaining) throw BUDGET_EXCEEDED;
    budget.remaining -= key.length;
    return key;
  };
  if (count === 0) return [];
  if (count === 1) return [nextKey(lower, upper)];
  if (upper === null) {
    let key = nextKey(lower, null);
    const keys = [key];
    for (let i = 1; i < count; i += 1) {
      key = nextKey(key, null);
      keys.push(key);
    }
    return keys;
  }
  if (lower === null) {
    let key = nextKey(null, upper);
    const keys = [key];
    for (let i = 1; i < count; i += 1) {
      key = nextKey(null, key);
      keys.push(key);
    }
    keys.reverse();
    return keys;
  }
  const middle = Math.floor(count / 2);
  const key = nextKey(lower, upper);
  return [
    ...generateNKeysBetweenBounded(lower, key, middle, budget),
    key,
    ...generateNKeysBetweenBounded(key, upper, count - middle - 1, budget),
  ];
}

// Order keys for elements to put above everything in this drawing, which lists
// its elements in order.
export function keysAbove(elements: readonly ElementSnapshot[], count: number): string[] {
  for (let i = elements.length - 1; i >= 0; i--) {
    const index = elements[i]!.index;
    if (typeof index === "string") return generateNKeysBetween(index, null, count);
  }
  return generateNKeysBetween(null, null, count);
}

export function repairImportedIndices(
  elements: readonly ElementSnapshot[],
  indexByteBudget?: number,
): ElementSnapshot[] {
  const rebaseCompact = () => {
    const compact = generateNKeysBetween(null, null, elements.length);
    return elements.map((e, idx) => ({ ...e, index: compact[idx]! }));
  };
  const indices: (string | null)[] = elements.map((e) =>
    typeof e.index === "string" && validFractionalIndex(e.index) ? e.index : null,
  );
  const preservedBytes = indices.reduce((total, key) => total + (key ? key.length : 0), 0);
  const budget = {
    remaining:
      indexByteBudget === undefined
        ? Number.POSITIVE_INFINITY
        : Math.max(0, indexByteBudget - preservedBytes),
  };
  const nextLower = (cached: number | null, i: number): number | null => {
    const prev = i > 0 ? indices[i - 1]! : null;
    const cur = cached !== null ? indices[cached]! : null;
    if (prev !== null && (cur === null || prev > cur)) return i - 1;
    return cached;
  };
  const nextUpper = (cached: number | null, i: number): number | null => {
    const idx = cached ?? indices.length;
    const cur = cached !== null && cached < indices.length ? indices[cached]! : null;
    if (cur !== null && i < idx) return cached;
    for (let j = idx + 1; j < indices.length; j += 1) {
      const cand = indices[j]!;
      if (cand !== null && (cur === null || cand > cur)) return j;
    }
    return null;
  };
  const out = elements.map((e) => ({ ...e }));
  let lower: number | null = null;
  let upper: number | null = 0;
  let i = 0;
  while (i < indices.length) {
    lower = nextLower(lower, i);
    upper = nextUpper(upper, i);
    const lVal = lower !== null ? indices[lower]! : null;
    const uVal = upper !== null && upper < indices.length ? indices[upper]! : null;
    if (indexIsValid(indices[i]!, lVal, uVal)) {
      i += 1;
      continue;
    }
    const group = [i];
    i += 1;
    while (i < indices.length) {
      const nl = nextLower(lower, i);
      const nu = nextUpper(upper, i);
      const nlVal = nl !== null ? indices[nl]! : null;
      const nuVal = nu !== null && nu < indices.length ? indices[nu]! : null;
      if (indexIsValid(indices[i]!, nlVal, nuVal)) break;
      lower = nl;
      upper = nu;
      group.push(i);
      i += 1;
    }
    const lowerKey = lower !== null ? indices[lower]! : null;
    const upperKey = upper !== null && upper < indices.length ? indices[upper]! : null;
    let keys: string[];
    try {
      keys = generateNKeysBetweenBounded(lowerKey, upperKey, group.length, budget);
    } catch (error) {
      if (error === BUDGET_EXCEEDED) return rebaseCompact();
      throw error;
    }
    group.forEach((pos, idx) => {
      out[pos] = { ...out[pos]!, index: keys[idx]! };
    });
  }
  return out;
}

export function canonicalPortableScene(
  elements: readonly ElementSnapshot[],
  appState: JsonObject,
  files: Readonly<Record<string, JsonObject>>,
  indexByteBudget?: number,
): string {
  const repaired = repairImportedIndices(elements, indexByteBudget);
  const live = repaired.filter((e) => !e.isDeleted).sort(compareElementOrder);
  const liveIds = new Set(live.map((e) => e.id));
  const assetIds = new Set(Object.keys(files));
  const exportedElements = live.map((e) =>
    JSON.parse(stableJson(repairElementReferences(clearElementForExport(e), liveIds, assetIds))),
  );
  const exportedApp: JsonObject = {};
  for (const key of Object.keys(appState).sort(compareUnicodeScalar)) {
    if (EXPORTABLE_APP_STATE.has(key) && appState[key] !== undefined)
      exportedApp[key] = appState[key];
  }
  const referenced = [
    ...new Set(
      exportedElements
        .filter((e) => e.type === "image" && typeof e.fileId === "string")
        .map((e) => e.fileId as string),
    ),
  ].sort(compareUnicodeScalar);
  const exportedFiles: Record<string, unknown> = {};
  for (const id of referenced) {
    if (files[id]) exportedFiles[id] = JSON.parse(stableJson(files[id]));
  }
  return JSON.stringify(
    {
      type: "excalidraw",
      version: 2,
      source: "https://excalidraw.com",
      elements: exportedElements,
      appState: exportedApp,
      files: exportedFiles,
    },
    null,
    2,
  );
}

export function exportPortableScene(doc: Y.Doc): string {
  const scene = foldScene(doc);
  const liveElements = scene.elements.filter((element) => !element.isDeleted);
  const liveIds = new Set(liveElements.map((element) => element.id));
  const elements = liveElements.map((element) =>
    repairElementReferences(
      clearElementForExport(element),
      liveIds,
      new Set(Object.keys(scene.assets)),
    ),
  );
  return stableJson({
    type: "excalidraw",
    version: 2,
    source: "https://excalidraw.com",
    elements,
    appState: scene.appState,
    files: {},
  });
}

export function stableJson(value: unknown): string {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "string") {
    assertWellFormedUnicode(value);
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new SceneCodecError("Scene JSON numbers must be finite.");
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (typeof value === "object") {
    const keys = Object.keys(value as object);
    keys.forEach(assertWellFormedUnicode);
    const entries = keys.sort(compareUnicodeScalar).flatMap((key) => {
      const item = (value as Record<string, unknown>)[key];
      return item === undefined ? [] : [`${JSON.stringify(key)}:${stableJson(item)}`];
    });
    return `{${entries.join(",")}}`;
  }
  throw new SceneCodecError("Scene data must contain only JSON values.");
}

// Keep both portable files and collaborative revisions within the input
// assumptions of the pinned Excalidraw restore implementation.
export function assertRestorableElement(input: unknown): asserts input is JsonObject {
  if (!isObject(input) || typeof input.type !== "string" || input.type.length === 0) {
    throw new SceneCodecError("The drawing has an invalid element.");
  }
  if (!validFractionalIndex(input.index)) {
    throw new SceneCodecError("The drawing has an invalid element order.");
  }
  if (input.link !== undefined && input.link !== null && typeof input.link !== "string") {
    throw new SceneCodecError("The drawing has an invalid element link.");
  }
  if (input.type === "text") {
    if ("font" in input && typeof input.font !== "string") {
      throw new SceneCodecError("The drawing has an invalid text font.");
    }
    if (input.text !== undefined && typeof input.text !== "string") {
      throw new SceneCodecError("The drawing has invalid text content.");
    }
  }
  if (
    input.boundElementIds !== undefined &&
    input.boundElementIds !== null &&
    !Array.isArray(input.boundElementIds)
  ) {
    throw new SceneCodecError("The drawing has invalid legacy element bindings.");
  }
  if (input.boundElements !== undefined && input.boundElements !== null) {
    if (
      !Array.isArray(input.boundElements) ||
      input.boundElements.some((binding) => !isObject(binding) || typeof binding.id !== "string")
    ) {
      throw new SceneCodecError("The drawing has invalid element bindings.");
    }
  }
  const requiresPoints =
    input.type === "line" || input.type === "arrow" || input.type === "freedraw";
  if (!Array.isArray(input.points)) {
    if (requiresPoints || input.points !== undefined) {
      throw new SceneCodecError("The drawing has invalid element points.");
    }
  } else if (input.points.some((point) => !validPoint(point))) {
    throw new SceneCodecError("The drawing has invalid element points.");
  }
  for (const key of ["startBinding", "endBinding"] as const) {
    const binding = input[key];
    if (binding === undefined || binding === null) continue;
    if (
      !isObject(binding) ||
      (binding.fixedPoint !== undefined &&
        binding.fixedPoint !== null &&
        !validPoint(binding.fixedPoint))
    ) {
      throw new SceneCodecError("The drawing has an invalid point binding.");
    }
  }
}

function validateElement(input: unknown): ElementSnapshot {
  const element = validateElementShape(input);
  stableJson(element);
  return element;
}

// validateElement without the canonical JSON pass, for callers that run
// stableJson on the same value themselves.
function validateElementShape(input: unknown): ElementSnapshot {
  assertRestorableElement(input);
  validateIdentity(input.id, input.version, input.versionNonce);
  if (input.type === "selection")
    throw new SceneCodecError("A selection cannot be stored as a drawing element.");
  if (typeof input.isDeleted !== "boolean")
    throw new SceneCodecError("The element deletion flag must be a Boolean.");
  if (
    input.type === "text" &&
    input.isDeleted === false &&
    (typeof input.text !== "string" || input.text.length === 0)
  ) {
    // Mirrors the Rust fold's valid_restorable_element: the durable
    // projection drops live text without content, so a revision this side
    // accepted would render an element the artifact never keeps. Deleted
    // snapshots may still omit their text.
    throw new SceneCodecError("A live text element must contain text.");
  }
  if ("index" in input && input.index !== null && typeof input.index !== "string")
    throw new SceneCodecError("The element index must be a string, null, or missing.");
  return input as ElementSnapshot;
}

function validPoint(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length >= 2 &&
    typeof value[0] === "number" &&
    Number.isFinite(value[0]) &&
    typeof value[1] === "number" &&
    Number.isFinite(value[1])
  );
}

function validFractionalIndex(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value !== "string" || !/^[0-9A-Za-z]+$/.test(value)) return false;

  const length = integerLength(value);
  return (
    length > 0 &&
    value.length >= length &&
    value !== MIN_ORDER_INT &&
    !value.slice(length).endsWith("0")
  );
}

function validateIdentity(id: unknown, version: unknown, nonce: unknown): asserts id is string {
  if (typeof id !== "string" || id.length === 0)
    throw new SceneCodecError("The element ID must not be empty.");
  assertWellFormedUnicode(id);
  if (!Number.isSafeInteger(version) || (version as number) < 0)
    throw new SceneCodecError("The element version must be a nonnegative safe integer.");
  if (!Number.isSafeInteger(nonce) || (nonce as number) < 0)
    throw new SceneCodecError("The element version nonce must be a nonnegative safe integer.");
}

function validateAppStateProperty(key: string, value: JsonValue): void {
  assertWellFormedUnicode(key);
  const valid =
    key === "gridModeEnabled"
      ? typeof value === "boolean"
      : key === "gridSize" || key === "gridStep"
        ? value === null || (typeof value === "number" && Number.isFinite(value))
        : key === "viewBackgroundColor"
          ? typeof value === "string" && value.length > 0
          : key === "lockedMultiSelections"
            ? isObject(value) && Object.values(value).every((locked) => locked === true)
            : false;
  if (!valid) {
    throw new SceneCodecError("The app-state property is not a valid durable value.");
  }
}

function validateAsset(input: unknown): SceneAsset {
  if (!isObject(input)) throw new SceneCodecError("The asset must be a JSON object.");
  if (Object.keys(input).some((key) => !ASSET_FIELDS.has(key)))
    throw new SceneCodecError("The asset record has an unsupported property.");
  if (typeof input.id !== "string" || input.id.length === 0)
    throw new SceneCodecError("The asset ID must not be empty.");
  if (typeof input.mimeType !== "string" || input.mimeType.length === 0)
    throw new SceneCodecError("The asset MIME type must not be empty.");
  if (!Number.isSafeInteger(input.created) || (input.created as number) < 0)
    throw new SceneCodecError("The asset creation time must be a nonnegative safe integer.");
  for (const field of ["lastRetrieved", "version"] as const) {
    const value = input[field];
    if (value !== undefined && (!Number.isSafeInteger(value) || (value as number) < 0)) {
      throw new SceneCodecError(`The asset ${field} value must be a nonnegative safe integer.`);
    }
  }
  if (typeof input.ref !== "string" || !isWorkspaceRelativeRef(input.ref))
    throw new SceneCodecError("The asset reference must be a normalized workspace-relative path.");
  if (typeof input.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(input.sha256))
    throw new SceneCodecError("The asset SHA-256 must be 64 lowercase hexadecimal characters.");
  stableJson(input);
  return input as SceneAsset;
}

function isWorkspaceRelativeRef(ref: string): boolean {
  if (
    !ref ||
    ref.includes("\\") ||
    ref.includes(":") ||
    ref.startsWith("/") ||
    /[\u0000-\u001f\u007f-\u009f]/.test(ref)
  )
    return false;
  const parts = ref.split("/");
  return parts.every((part) => part.length > 0 && part !== "." && part !== "..");
}

// The fold's revision order: a higher version wins, and the lower nonce wins
// a version tie. Exported so a canvas adapter can discard a superseded
// revision the same way the fold would.
export function revisionDominates(
  element: Pick<ElementSnapshot, "version" | "versionNonce">,
  version: number,
  nonce: number,
): boolean {
  return element.version > version || (element.version === version && element.versionNonce < nonce);
}

function compareElementOrder(left: ElementSnapshot, right: ElementSnapshot): number {
  const leftIndex = indexKey(left);
  const rightIndex = indexKey(right);
  const indexOrder =
    leftIndex[0] - rightIndex[0] || compareUnicodeScalar(leftIndex[1], rightIndex[1]);
  return indexOrder || compareUnicodeScalar(left.id, right.id);
}

function assertWellFormedUnicode(value: string): void {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw new SceneCodecError("Scene JSON strings must contain valid Unicode.");
      }
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new SceneCodecError("Scene JSON strings must contain valid Unicode.");
    }
  }
}

function indexKey(element: ElementSnapshot): readonly [number, string] {
  if (element.index === undefined) return [2, ""];
  if (element.index === null) return [1, ""];
  return [0, element.index];
}

function clearElementForExport(element: ElementSnapshot): ElementSnapshot {
  if (element.type === "line" || element.type === "arrow") {
    return { ...element, lastCommittedPoint: null };
  }
  return element;
}

function repairElementReferences(
  element: ElementSnapshot,
  liveIds: ReadonlySet<string>,
  assetIds: ReadonlySet<string>,
): ElementSnapshot {
  const repaired: ElementSnapshot = { ...element };
  if (Array.isArray(element.boundElements)) {
    const seen = new Set<string>();
    repaired.boundElements = element.boundElements.filter((bound) => {
      if (
        typeof bound !== "object" ||
        bound === null ||
        Array.isArray(bound) ||
        typeof bound.id !== "string" ||
        !liveIds.has(bound.id) ||
        seen.has(bound.id)
      )
        return false;
      seen.add(bound.id);
      return true;
    });
  } else if ("boundElements" in element) {
    repaired.boundElements = null;
  }
  for (const field of ["containerId", "frameId"] as const) {
    const target = element[field];
    if (field in element && (typeof target !== "string" || !liveIds.has(target))) {
      repaired[field] = null;
    }
  }
  for (const field of ["startBinding", "endBinding"] as const) {
    const binding = element[field];
    const valid =
      element.type === "arrow" &&
      typeof binding === "object" &&
      binding !== null &&
      !Array.isArray(binding) &&
      typeof binding.elementId === "string" &&
      liveIds.has(binding.elementId);
    if (field in element && !valid) {
      repaired[field] = null;
    }
  }
  if (
    element.type === "image" &&
    (typeof element.fileId !== "string" || !assetIds.has(element.fileId))
  ) {
    repaired.fileId = null;
  }
  return repaired;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
