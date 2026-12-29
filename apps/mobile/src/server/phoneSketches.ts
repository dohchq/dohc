import { applySavedElements, type ElementSnapshot, type JsonObject } from "@dohc/excalidraw-scene";
import { z } from "zod";
import { count, each, isFields, okAnswer, parse, segment, text } from "./api";
import { ServerError, type ServerClient } from "./client";
import { asked, type Turn } from "./readLane";
import { isCursor } from "./workspaceReads";

const SKETCH_TIMEOUT_MS = 45_000;

const countSchema = z.int().nonnegative();
const optionalCount = countSchema.optional().catch(undefined);

const revisionSchema = z.string().min(1).max(256);
/** Keep every Excalidraw element and app state field, checking only what the phone uses. */
const elementsSchema = z.array(
  z.custom<ElementSnapshot>(
    (item) =>
      isFields(item) &&
      text(item.id, 256) &&
      text(item.type, 64) &&
      (item.version === undefined || count(item.version)) &&
      (item.versionNonce === undefined || count(item.versionNonce)),
  ),
);
const appStateSchema = z.custom<JsonObject>(isFields);

const SketchScene = z.object({
  path: z.string().min(1).max(4096),
  objectId: z.string().min(1).max(256),
  elements: elementsSchema,
  appState: appStateSchema,
  files: z.record(
    z.string(),
    z.object({
      id: z.string().min(1).max(256),
      mimeType: z.string().min(1).max(128),
      dataURL: z.string().startsWith("data:"),
      created: countSchema,
      lastRetrieved: optionalCount,
      version: optionalCount,
    }),
  ),
  missingAssets: countSchema,
  readOnly: z.literal(true).optional().catch(undefined),
  /** The server's name for exactly this scene. An older server gives none, and is sent none. */
  revision: revisionSchema.optional().catch(undefined),
});
/** A Save's answer when the server knew which scene the phone held: only what that and the Save don't say. */
const SavedDelta = z.object({
  base: revisionSchema,
  revision: revisionSchema,
  changed: elementsSchema,
  removed: z.array(z.string().min(1).max(256)),
  appState: appStateSchema,
});
export type SketchScene = Readonly<Omit<z.output<typeof SketchScene>, "elements">> & {
  readonly elements: readonly ElementSnapshot[];
};

export const SketchReadResult = z.union([
  // Stored sketches have already been normalized by the wire reader. Reject a damaged flag.
  SketchScene.extend({ kind: z.literal("sketch"), readOnly: z.literal(true).optional() }),
  z.object({ kind: z.enum(["missing", "too-large", "invalid"]) }),
]);
export type SketchReadResult =
  | ({ readonly kind: "sketch" } & SketchScene)
  | { readonly kind: "missing" | "too-large" | "invalid" };

export type SketchCreateResult =
  | { readonly kind: "created"; readonly path: string; readonly objectId: string }
  | { readonly kind: "exists" };
export type SketchSaveResult =
  | ({
      readonly kind: "saved";
      readonly lostElementIds: readonly string[];
      readonly lostVersions?: Readonly<Record<string, number>>;
    } & SketchScene)
  /** `stale`: nothing was saved, because the sketch is no longer the scene the Save was checked against. */
  | { readonly kind: "missing" | "object-changed" | "invalid" | "stale" };

export function deltaFingerprint(elements: readonly ElementSnapshot[]): string {
  const sorted = [...elements].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return JSON.stringify(sorted);
}

export function nextSaveAttempt(
  previous: { readonly fingerprint: string; readonly requestId: string } | null,
  elements: readonly ElementSnapshot[],
  makeId: () => string,
): { readonly fingerprint: string; readonly requestId: string } {
  const fingerprint = deltaFingerprint(elements);
  return previous?.fingerprint === fingerprint ? previous : { fingerprint, requestId: makeId() };
}

export function preserveLostElements(
  submitted: readonly ElementSnapshot[],
  saved: Extract<SketchSaveResult, { kind: "saved" }>,
  makeNonce: () => number = () => Math.floor(Math.random() * 0x7fffffff),
): ElementSnapshot[] {
  if (saved.lostElementIds.length === 0) return [];
  const lost = new Set(saved.lostElementIds);
  const remoteById = new Map(saved.elements.map((e) => [e.id, e]));
  return submitted
    .filter((e) => lost.has(e.id))
    .map((e) => {
      const floor = Math.max(
        e.version,
        remoteById.get(e.id)?.version ?? 0,
        saved.lostVersions?.[e.id] ?? 0,
      );
      return { ...e, version: floor + 1, versionNonce: makeNonce() };
    });
}

const postSketch = <T>(
  client: ServerClient,
  workspaceId: string,
  op: string,
  body: unknown,
  parse: (result: Record<string, unknown>) => T | null,
  signal: AbortSignal,
) =>
  client.send(
    "POST",
    `/sync/${segment(workspaceId)}/ops/${op}`,
    (raw) => {
      const result = okAnswer(raw)?.result;
      return isFields(result) ? parse(result) : null;
    },
    body,
    { signal, timeoutMs: SKETCH_TIMEOUT_MS },
  );

/**
 * The last scene each sign-in got whole and with a revision, so reading it again unchanged costs no download. One with
 * a picture missing is read in full, for the picture.
 */
const lastScenes = new WeakMap<
  ServerClient,
  { readonly key: string; readonly revision: string; readonly value: SketchReadResult }
>();
const sceneKey = (workspaceId: string, path: string) => JSON.stringify([workspaceId, path]);
function remember(
  client: ServerClient,
  workspaceId: string,
  path: string,
  value: { readonly kind: "sketch" } & SketchScene,
) {
  const { revision } = value;
  if (revision === undefined || value.missingAssets > 0) return;
  lastScenes.set(client, { key: sceneKey(workspaceId, path), revision, value });
}
/** A 400: the server refuses the request itself. One that went back to an older version does so for any revision. */
export const refusesRequest = (error: unknown) =>
  error instanceof ServerError && error.status === 400;

/** Reads a sketch along with the server's cursor for workspaceData caching and feed invalidation. */
export const readSketch = async (
  client: ServerClient,
  workspaceId: string,
  path: string,
  signal: AbortSignal,
  turn: Turn = asked(),
): Promise<{ readonly value: SketchReadResult; readonly cursor: string | null }> => {
  const last = lastScenes.get(client);
  if (last?.key !== sceneKey(workspaceId, path))
    return await requestSketch(client, workspaceId, path, signal, turn);
  try {
    return await requestSketch(client, workspaceId, path, signal, turn, last);
  } catch (error) {
    if (!refusesRequest(error)) throw error;
    if (lastScenes.get(client) === last) lastScenes.delete(client);
    return await requestSketch(client, workspaceId, path, signal, turn);
  }
};

const requestSketch = (
  client: ServerClient,
  workspaceId: string,
  path: string,
  signal: AbortSignal,
  turn: Turn,
  last?: { readonly revision: string; readonly value: SketchReadResult },
): Promise<{ readonly value: SketchReadResult; readonly cursor: string | null }> =>
  client.send(
    "POST",
    `/sync/${segment(workspaceId)}/ops/readSketch`,
    (raw) => {
      const answer = okAnswer(raw);
      const result = answer?.result;
      if (!isFields(result)) return null;
      let value: SketchReadResult;
      if (result.ok === true && result.unchanged === true) {
        if (!last || result.revision !== last.revision) return null;
        value = last.value;
      } else if (result.ok === true) {
        const scene = parse(SketchScene, result);
        if (!scene) return null;
        value = { kind: "sketch", ...scene };
        remember(client, workspaceId, path, value);
      } else if (
        result.refusal === "missing" ||
        result.refusal === "too-large" ||
        result.refusal === "invalid"
      ) {
        value = { kind: result.refusal };
      } else return null;
      const cursor = isCursor(answer?.cursor) ? answer.cursor : null;
      return { value, cursor };
    },
    last ? { path, revision: last.revision } : { path },
    { signal, turn, timeoutMs: SKETCH_TIMEOUT_MS },
  );

export const createSketch = (
  client: ServerClient,
  workspaceId: string,
  input: { readonly path: string; readonly requestId: string },
  signal: AbortSignal,
) =>
  postSketch<SketchCreateResult>(
    client,
    workspaceId,
    "createSketch",
    input,
    (r) =>
      r.ok === true
        ? text(r.path, 4096) && text(r.objectId, 256)
          ? { kind: "created", path: r.path, objectId: r.objectId }
          : null
        : r.refusal === "exists"
          ? { kind: "exists" }
          : null,
    signal,
  );

/**
 * Saves the elements. With `held`, the scene they were checked against, the server saves nothing and answers `stale` if
 * the sketch is no longer that one, and otherwise answers with only what `held` lacks.
 */
export const saveSketch = (
  client: ServerClient,
  workspaceId: string,
  input: {
    readonly path: string;
    readonly objectId: string;
    readonly requestId: string;
    readonly elements: readonly ElementSnapshot[];
  },
  signal: AbortSignal,
  held?: SketchScene,
): Promise<SketchSaveResult> => {
  const revision = held?.revision;
  return postSketch<SketchSaveResult>(
    client,
    workspaceId,
    "saveSketch",
    revision === undefined ? input : { ...input, revision },
    (r) => {
      if (r.ok === true) {
        const scene =
          r.base === undefined ? parse(SketchScene, r) : savedScene(held, input.elements, r);
        const lostElementIds = each(r.lostElementIds, (id) => (text(id, 256) ? id : null));
        if (!scene || !lostElementIds) return null;
        let lostVersions: Record<string, number> | undefined;
        if (r.lostVersions !== undefined) {
          if (!isFields(r.lostVersions)) return null;
          lostVersions = {};
          for (const [id, v] of Object.entries(r.lostVersions)) {
            if (!text(id, 256) || !count(v)) return null;
            lostVersions[id] = v;
          }
        }
        remember(client, workspaceId, input.path, { kind: "sketch", ...scene });
        return {
          kind: "saved",
          ...scene,
          lostElementIds,
          ...(lostVersions ? { lostVersions } : {}),
        };
      }
      return r.refusal === "missing" ||
        r.refusal === "object-changed" ||
        r.refusal === "invalid" ||
        (r.refusal === "stale" && revision !== undefined)
        ? { kind: r.refusal }
        : null;
    },
    signal,
  );
};

/** The scene a Save left: `held`, with the elements sent and what the server says differs. */
function savedScene(
  held: SketchScene | undefined,
  sent: readonly ElementSnapshot[],
  answer: Record<string, unknown>,
): SketchScene | null {
  const delta = parse(SavedDelta, answer);
  if (!held || !delta || delta.base !== held.revision) return null;
  const { path, objectId, files, missingAssets } = held;
  return {
    path,
    objectId,
    elements: applySavedElements(held.elements, sent, delta.changed, delta.removed),
    appState: delta.appState,
    files,
    missingAssets,
    revision: delta.revision,
  };
}
