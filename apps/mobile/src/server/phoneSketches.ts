import type { ElementSnapshot, JsonObject } from "@dohc/excalidraw-scene";
import { z } from "zod";
import { each, isFields, okAnswer, parse, segment, text } from "./api";
import type { ServerClient } from "./client";
import { isCursor } from "./workspaceReads";

const SKETCH_TIMEOUT_MS = 45_000;
const isCount = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

const count = z.int().nonnegative();
const optionalCount = count.optional().catch(undefined);

/** Keep every Excalidraw element and app state field, checking only what the phone uses. */
const SketchScene = z.object({
  path: z.string().min(1).max(4096),
  objectId: z.string().min(1).max(256),
  elements: z.array(
    z.custom<ElementSnapshot>(
      (item) =>
        isFields(item) &&
        text(item.id, 256) &&
        text(item.type, 64) &&
        (item.version === undefined || isCount(item.version)) &&
        (item.versionNonce === undefined || isCount(item.versionNonce)),
    ),
  ),
  appState: z.custom<JsonObject>(isFields),
  files: z.record(
    z.string(),
    z.object({
      id: z.string().min(1).max(256),
      mimeType: z.string().min(1).max(128),
      dataURL: z.string().startsWith("data:"),
      created: count,
      lastRetrieved: optionalCount,
      version: optionalCount,
    }),
  ),
  missingAssets: count,
  readOnly: z.literal(true).optional().catch(undefined),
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
      let value: SketchReadResult;
      if (result.ok === true) {
        const scene = parse(SketchScene, result);
        if (!scene) return null;
        value = { kind: "sketch", ...scene };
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
        const scene = parse(SketchScene, r);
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
