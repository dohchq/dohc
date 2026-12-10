import type { ElementSnapshot, JsonObject } from "@dohc/excalidraw-scene";
import { z } from "zod";
import { each, isFields, okAnswer, segment, text } from "./api";
import type { ServerClient } from "./client";
import { isCursor } from "./workspaceReads";

const SKETCH_TIMEOUT_MS = 45_000;
const isCount = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

export interface SketchFileAsset {
  readonly id: string;
  readonly mimeType: string;
  readonly dataURL: string;
  readonly created: number;
  readonly lastRetrieved?: number;
  readonly version?: number;
}
export interface SketchScene {
  readonly path: string;
  readonly objectId: string;
  readonly elements: readonly ElementSnapshot[];
  readonly appState: JsonObject;
  readonly files: Readonly<Record<string, SketchFileAsset>>;
  readonly missingAssets: number;
  readonly readOnly?: boolean;
}
export type SketchReadResult =
  | ({ readonly kind: "sketch" } & SketchScene)
  | { readonly kind: "missing" | "too-large" | "invalid" };

/** An element and the scene's app state keep every field Excalidraw gave them: only what the phone reads is checked. */
export const SketchReadResult: z.ZodType<SketchReadResult> = z.union([
  z.object({
    kind: z.literal("sketch"),
    path: z.string(),
    objectId: z.string(),
    elements: z.array(
      z.custom<ElementSnapshot>(
        (item) => isFields(item) && typeof item.id === "string" && typeof item.type === "string",
      ),
    ),
    appState: z.custom<JsonObject>(isFields),
    files: z.record(
      z.string(),
      z.object({
        id: z.string(),
        mimeType: z.string(),
        dataURL: z.string(),
        created: z.number(),
        lastRetrieved: z.optional(z.number()),
        version: z.optional(z.number()),
      }),
    ),
    missingAssets: z.number(),
    readOnly: z.optional(z.literal(true)),
  }),
  z.object({ kind: z.enum(["missing", "too-large", "invalid"]) }),
]);
export type SketchCreateResult =
  | { readonly kind: "created"; readonly path: string; readonly objectId: string }
  | { readonly kind: "exists" };
export type SketchSaveResult =
  | ({
      readonly kind: "saved";
      readonly lostElementIds: readonly string[];
      readonly lostVersions?: Readonly<Record<string, number>>;
    } & SketchScene)
  | { readonly kind: "missing" | "object-changed" | "invalid" };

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

function readScene(result: Record<string, unknown>): SketchScene | null {
  const elements = each(result.elements, (item) =>
    isFields(item) &&
    text(item.id, 256) &&
    text(item.type, 64) &&
    (item.version === undefined || isCount(item.version)) &&
    (item.versionNonce === undefined || isCount(item.versionNonce))
      ? (item as unknown as ElementSnapshot)
      : null,
  );
  if (
    !text(result.path, 4096) ||
    !text(result.objectId, 256) ||
    !elements ||
    !isFields(result.appState) ||
    !isFields(result.files) ||
    !isCount(result.missingAssets)
  ) {
    return null;
  }
  const files: Record<string, SketchFileAsset> = {};
  for (const [key, item] of Object.entries(result.files)) {
    if (
      !isFields(item) ||
      !text(item.id, 256) ||
      !text(item.mimeType, 128) ||
      typeof item.dataURL !== "string" ||
      !item.dataURL.startsWith("data:") ||
      !isCount(item.created)
    ) {
      return null;
    }
    files[key] = {
      id: item.id,
      mimeType: item.mimeType,
      dataURL: item.dataURL,
      created: item.created,
      ...(isCount(item.lastRetrieved) ? { lastRetrieved: item.lastRetrieved } : {}),
      ...(isCount(item.version) ? { version: item.version } : {}),
    };
  }
  return {
    path: result.path,
    objectId: result.objectId,
    elements,
    appState: result.appState as JsonObject,
    files,
    missingAssets: result.missingAssets,
    ...(result.readOnly === true ? { readOnly: true } : {}),
  };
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

/** Reads a sketch along with the server's cursor for workspaceData caching and feed invalidation. */
export const readSketch = (
  client: ServerClient,
  workspaceId: string,
  path: string,
  signal: AbortSignal,
): Promise<{ readonly value: SketchReadResult; readonly cursor: string | null }> =>
  client.send(
    "POST",
    `/sync/${segment(workspaceId)}/ops/readSketch`,
    (raw) => {
      const answer = okAnswer(raw);
      const result = answer?.result;
      if (!isFields(result)) return null;
      const value: SketchReadResult | null =
        result.ok === true
          ? ((scene) => (scene ? { kind: "sketch", ...scene } : null))(readScene(result))
          : result.refusal === "missing" ||
              result.refusal === "too-large" ||
              result.refusal === "invalid"
            ? { kind: result.refusal }
            : null;
      if (!value) return null;
      const cursor = isCursor(answer?.cursor) ? answer.cursor : null;
      return { value, cursor };
    },
    { path },
    { signal, timeoutMs: SKETCH_TIMEOUT_MS },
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
) =>
  postSketch<SketchSaveResult>(
    client,
    workspaceId,
    "saveSketch",
    input,
    (r) => {
      if (r.ok === true) {
        const scene = readScene(r);
        const lostElementIds = each(r.lostElementIds, (id) => (text(id, 256) ? id : null));
        if (!scene || !lostElementIds) return null;
        let lostVersions: Record<string, number> | undefined;
        if (r.lostVersions !== undefined) {
          if (!isFields(r.lostVersions)) return null;
          lostVersions = {};
          for (const [id, v] of Object.entries(r.lostVersions)) {
            if (!text(id, 256) || !isCount(v)) return null;
            lostVersions[id] = v;
          }
        }
        return {
          kind: "saved",
          ...scene,
          lostElementIds,
          ...(lostVersions ? { lostVersions } : {}),
        };
      }
      return r.refusal === "missing" || r.refusal === "object-changed" || r.refusal === "invalid"
        ? { kind: r.refusal }
        : null;
    },
    signal,
  );
