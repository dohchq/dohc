import type { HistoryCursor, VersionRecord } from "../versioned/versionedWireContract";
import { createHash, randomUUID } from "node:crypto";
import { classifyEngineFilePath } from "@dohc/security-contract/engine-path-floor";
import { hasIgnoredSegment, validateUserWritePath } from "@dohc/workspace-core/paths";
import { MAX_VERSIONED_BINARY_FILE_BYTES } from "@dohc/workspace-contracts/engine";
import type { ErrorCode, Event, JsonValue, Request, Response, WireError } from "../protocol";
import type { EngineTransport } from "../ydoc/ydocLiveAdapter";
import type { JsonObject } from "../ydoc/ydocWireContract";
import {
  asObject,
  decodeBase64,
  encodeBase64,
  optionalString,
  requiredString,
  sha256,
} from "./json";
import {
  CONFLICT_ROW_HARD_CAP_BYTES,
  MAX_DESKTOP_CAPTURE_TEXT_BYTES,
} from "../versioned/engineTextLimits";
import {
  VERSIONED_METHOD,
  type WriteAuthor,
  type MomentRecord,
  type MomentsListResult,
  type SecretMomentRecord,
  type VersionChangeStatus,
  type VersionedContentKind,
  type VersionedMethod,
  type VersionedOrigin,
} from "../versioned/versionedWireContract";

// A refusal the real engine reports as an internal failure rather than a
// caller mistake (`map_runtime` in crates/dohc-workspace-engine/src/lib.rs).
const INTERNAL_REFUSALS = new Set<string>(["state-corrupt", "persist-failed"]);

/**
 * Reject the way the real client rejects.
 *
 * `EngineClient` turns the engine's error envelope into an error carrying
 * `wireError`, which `DaemonLiveAdapter` re-throws as `DaemonRefusalError`. A
 * bare `Error` never reaches that path, so every caller that keys on a refusal
 * was dead code under the loopback and live against the daemon.
 *
 * The engine puts the kebab-case domain code in the wire MESSAGE, so a thrown
 * message is already the payload; only the envelope was missing.
 */
function refusalFrom(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  if ("wireError" in error) return error;
  const code: ErrorCode = INTERNAL_REFUSALS.has(error.message) ? "INTERNAL" : "INVALID_PARAMS";
  const wireError: WireError = { code, message: error.message, retry: "no" };
  return Object.assign(error, { wireError });
}

const INBAND_LIMIT_BYTES = 48 * 1024;

const MAX_SECRET_FILE_BYTES = 1024 * 1024;
const MAX_CAPTURE_BINARY_FILE_BYTES = MAX_VERSIONED_BINARY_FILE_BYTES;
const COMPARE_PAGE_SIZE = 200;
const MAX_MERGE_LINES = 2_000;
// Mirrors MAX_METADATA_FIELD_BYTES in crates/dohc-workspace-engine/src/lib.rs.
const MAX_METADATA_FIELD_BYTES = 16 * 1024;

/**
 * The daemon's `settled_snapshot_json` (lib.rs): a settled body past the
 * in-band cap leaves the answer as a digest and a limit, never as text, so the
 * answer's size never follows the body.
 */
export function settledSnapshotForWire(snapshot: JsonObject): JsonObject {
  const text = snapshot.text;
  if (typeof text !== "string" || utf8Length(text) <= MAX_DESKTOP_CAPTURE_TEXT_BYTES) {
    return snapshot;
  }
  return { ...snapshot, text: null, inbandLimitBytes: MAX_DESKTOP_CAPTURE_TEXT_BYTES };
}

/**
 * The daemon's conflict-listing degrade (`conflicts_list`, lib.rs): a row
 * whose serialized size passes the conflict row frame cap ships as metadata
 * instead of refusing the page. A row under the cap carries its bodies in
 * band, exactly as served.
 *
 * Every body goes, not only the ones over the in-band cap: a row crosses on
 * the sum of its parts, so the daemon withholds them all
 * (`withhold_all_conflict_side_texts`). Withholding only the individually
 * over-cap ones here would leave this fixture serving in-band bodies where the
 * daemon serves digests, and every desktop test reading them would certify a
 * hydration path production never takes.
 */
export function conflictListRowForWire(conflict: JsonObject): JsonObject {
  return utf8Length(JSON.stringify(conflict)) > CONFLICT_ROW_HARD_CAP_BYTES
    ? withheldConflictForWire(conflict)
    : conflict;
}

/**
 * The daemon's `withhold_all_conflict_side_texts` (lib.rs): every side body
 * withheld, whatever its own size, each leaving the digest and the limit the
 * caller hydrates from.
 */
function withheldConflictForWire(conflict: JsonObject): JsonObject {
  return mapConflictSnapshots(conflict, (snapshot) =>
    typeof snapshot.text === "string"
      ? { ...snapshot, text: null, inbandLimitBytes: MAX_DESKTOP_CAPTURE_TEXT_BYTES }
      : snapshot,
  );
}

/**
 * The daemon's `settled_conflict_json` (lib.rs): the same withholding rule
 * over every side of the conflict a resolution closed, so no part of that
 * answer grows with a body.
 */
export function settledConflictForWire(conflict: JsonObject): JsonObject {
  return mapConflictSnapshots(conflict, settledSnapshotForWire);
}

/** Every side snapshot a conflict carries, rebuilt through `serve`. */
function mapConflictSnapshots(
  conflict: JsonObject,
  serve: (snapshot: JsonObject) => JsonObject,
): JsonObject {
  const served = { ...conflict };
  for (const side of ["base", "current", "incoming"] as const) {
    const state = served[side];
    if (state === null || typeof state !== "object" || Array.isArray(state)) continue;
    const snapshot = (state as JsonObject).snapshot;
    if (snapshot === null || typeof snapshot !== "object" || Array.isArray(snapshot)) {
      continue;
    }
    served[side] = {
      ...(state as JsonObject),
      snapshot: serve(snapshot as JsonObject),
    };
  }
  return served;
}

const ACCEPTED_ORIGINS = new Set<string>(["api", "local-file", "restore", "sync", "unknown"]);

interface SerdeParamShape {
  requiredStrings?: readonly string[];
  optionalStrings?: readonly string[];
  optionalI64?: readonly string[];
  optionalUsize?: readonly string[];
  optionalBytes?: readonly string[];
  optionalJson?: readonly string[];
  optionalBools?: readonly string[];
}

const MUTATION_OPTIONAL_STRINGS = [
  "workspaceId",
  "origin",
  "summary",
  "correlationId",
  "expectedSha256",
  "expectedPathClearObjectId",
  "expectedPathClearHeadMomentId",
] as const;
const WRITE_OPTIONAL_STRINGS = [...MUTATION_OPTIONAL_STRINGS, "objectId", "momentId"] as const;
const REQUIRED_SECRET_METADATA = ["workspaceId", "origin"] as const;
const OPTIONAL_SECRET_METADATA = ["summary", "correlationId"] as const;

const VERSIONED_PARAM_SHAPES = {
  [VERSIONED_METHOD.textCaptureSources]: {
    requiredStrings: ["versionId"],
    optionalJson: ["paths", "bounds"],
  },
  [VERSIONED_METHOD.textWrite]: {
    requiredStrings: ["versionId", "path", "text"],
    optionalStrings: [...WRITE_OPTIONAL_STRINGS, "restoreBeforeMomentId"],
    optionalI64: ["nowMs", "expectedPathClearSinceOrder"],
    optionalJson: ["author", "createOnly", "publish"],
  },
  [VERSIONED_METHOD.textWriteBlob]: {
    requiredStrings: ["versionId", "path", "sha256", "bytesBase64"],
    optionalStrings: [...WRITE_OPTIONAL_STRINGS, "restoreBeforeMomentId"],
    optionalI64: ["nowMs", "expectedPathClearSinceOrder"],
    optionalJson: ["author", "createOnly", "publish"],
  },
  [VERSIONED_METHOD.textRead]: { requiredStrings: ["versionId", "path"] },
  [VERSIONED_METHOD.textCheckMove]: {
    requiredStrings: ["versionId", "path"],
    optionalJson: ["author", "change"],
  },
  [VERSIONED_METHOD.textReadBlob]: {
    requiredStrings: ["workspaceId", "sha256"],
  },
  // A loopback has no capture, so it accepts a hold id without checking it.
  [VERSIONED_METHOD.textRename]: {
    requiredStrings: ["versionId", "fromPath", "toPath"],
    optionalStrings: [...MUTATION_OPTIONAL_STRINGS, "captureHoldId"],
    optionalI64: ["nowMs"],
    optionalJson: ["author"],
  },
  [VERSIONED_METHOD.textDelete]: {
    requiredStrings: ["versionId", "path"],
    optionalStrings: [
      ...MUTATION_OPTIONAL_STRINGS,
      "expectedObjectId",
      "expectedSha256",
      "captureHoldId",
    ],
    optionalI64: ["nowMs", "expectedPathClearSinceOrder"],
    optionalJson: ["author"],
    // The engine checks the disk; a loopback has none, so it only validates.
    optionalBools: ["onlyIfAbsentOnDisk"],
  },
  [VERSIONED_METHOD.textRollback]: {
    requiredStrings: ["versionId", "path", "mutationMomentId"],
    optionalStrings: ["workspaceId", "origin"],
    optionalJson: ["author"],
  },
  [VERSIONED_METHOD.textList]: {
    requiredStrings: ["versionId"],
    optionalStrings: ["afterPath"],
    optionalUsize: ["limit"],
  },
  [VERSIONED_METHOD.binaryWrite]: {
    requiredStrings: ["versionId", "path"],
    optionalStrings: [...WRITE_OPTIONAL_STRINGS, "bytesBase64", "restoreBeforeMomentId"],
    optionalI64: ["nowMs", "expectedPathClearSinceOrder"],
    optionalBytes: ["bytes"],
    optionalJson: ["author", "createOnly"],
  },
  [VERSIONED_METHOD.binaryWriteBlob]: {
    requiredStrings: ["versionId", "path", "sha256"],
    optionalStrings: [...WRITE_OPTIONAL_STRINGS, "bytesBase64", "restoreBeforeMomentId"],
    optionalI64: ["nowMs", "expectedPathClearSinceOrder"],
    optionalJson: ["author", "createOnly"],
  },
  [VERSIONED_METHOD.binaryRead]: { requiredStrings: ["versionId", "path"] },
  [VERSIONED_METHOD.binaryReadBlob]: {
    requiredStrings: ["workspaceId", "sha256"],
  },
  [VERSIONED_METHOD.versionsCreateNamed]: {
    requiredStrings: ["workspaceId", "name", "fromVersionId"],
  },
  [VERSIONED_METHOD.versionsList]: {
    optionalStrings: ["afterVersionId"],
    optionalBools: ["includeArchived"],
  },
  [VERSIONED_METHOD.versionsSetActive]: {
    requiredStrings: ["versionId"],
    optionalStrings: ["workspaceId"],
  },
  [VERSIONED_METHOD.versionsSetArchived]: {
    requiredStrings: ["versionId"],
    optionalStrings: ["workspaceId"],
    optionalBools: ["archived"],
  },
  [VERSIONED_METHOD.versionsEnsureMain]: { optionalStrings: ["workspaceId"] },
  [VERSIONED_METHOD.versionsActive]: { optionalStrings: ["workspaceId"] },
  [VERSIONED_METHOD.versionsMerge]: {
    requiredStrings: ["path", "sourceVersionId", "targetVersionId"],
    optionalStrings: MUTATION_OPTIONAL_STRINGS,
    optionalI64: ["nowMs"],
    optionalJson: ["author"],
  },
  [VERSIONED_METHOD.versionsCompare]: {
    requiredStrings: ["path", "sourceVersionId", "targetVersionId"],
    optionalStrings: ["workspaceId"],
  },
  [VERSIONED_METHOD.orderFileSteps]: { optionalJson: ["steps"] },
  [VERSIONED_METHOD.versionsCompareFiles]: {
    requiredStrings: ["sourceVersionId", "targetVersionId"],
    optionalStrings: ["workspaceId", "afterPath"],
    optionalUsize: ["byteBudget"],
    optionalBools: ["includeBaseDrift"],
  },
  [VERSIONED_METHOD.secretsWrite]: {
    requiredStrings: [...REQUIRED_SECRET_METADATA, "versionId", "path", "text", "momentId"],
    optionalStrings: OPTIONAL_SECRET_METADATA,
  },
  [VERSIONED_METHOD.secretsList]: {
    requiredStrings: ["versionId"],
    optionalStrings: ["afterPath"],
    optionalUsize: ["limit"],
  },
  [VERSIONED_METHOD.secretsStateExists]: { optionalStrings: ["workspaceId"] },
  [VERSIONED_METHOD.secretsMaterialize]: {
    requiredStrings: ["versionId", "path"],
  },
  [VERSIONED_METHOD.secretsRecorded]: {
    requiredStrings: ["workspaceId", "path", "text"],
  },
  [VERSIONED_METHOD.secretsDelete]: {
    requiredStrings: [...REQUIRED_SECRET_METADATA, "versionId", "path", "momentId"],
    optionalStrings: OPTIONAL_SECRET_METADATA,
  },
  [VERSIONED_METHOD.secretsFork]: {
    requiredStrings: ["workspaceId", "fromVersionId", "toVersionId"],
  },
  [VERSIONED_METHOD.secretsCompare]: {
    requiredStrings: ["workspaceId", "sourceVersionId", "targetVersionId"],
    optionalStrings: ["afterPath"],
    optionalUsize: ["limit"],
    optionalBools: ["includeBaseDrift"],
  },
  [VERSIONED_METHOD.secretsApply]: {
    requiredStrings: [
      ...REQUIRED_SECRET_METADATA,
      "path",
      "sourceVersionId",
      "targetVersionId",
      "momentId",
    ],
    optionalStrings: OPTIONAL_SECRET_METADATA,
  },
  [VERSIONED_METHOD.secretsRestore]: {
    requiredStrings: [...REQUIRED_SECRET_METADATA, "path", "beforeMomentId", "momentId"],
    optionalStrings: OPTIONAL_SECRET_METADATA,
  },
  [VERSIONED_METHOD.secretsMomentsList]: {
    requiredStrings: ["workspaceId"],
    optionalStrings: ["versionId", "path"],
    optionalI64: ["beforeMomentOrder"],
    optionalUsize: ["limit"],
  },
  [VERSIONED_METHOD.secretsMomentsGet]: {
    requiredStrings: ["workspaceId", "momentId"],
  },
  [VERSIONED_METHOD.momentsList]: {
    optionalStrings: ["versionId", "objectId"],
    optionalI64: ["limit", "beforeMomentOrder"],
    optionalBools: ["metadataOnly"],
  },
  [VERSIONED_METHOD.momentsGet]: { requiredStrings: ["momentId"] },
  [VERSIONED_METHOD.publicationApplied]: { requiredStrings: ["requestId", "momentId"] },
  [VERSIONED_METHOD.historyOperations]: { requiredStrings: ["operationId"] },
  [VERSIONED_METHOD.historyUndo]: { requiredStrings: ["operationId"], optionalJson: ["author"] },
  [VERSIONED_METHOD.historyRewriteLinks]: {
    requiredStrings: ["operationId"],
    optionalJson: ["author"],
  },
  [VERSIONED_METHOD.historyPage]: {
    requiredStrings: ["workspaceId"],
    optionalStrings: ["versionId", "objectId", "operationId", "pathPrefix"],
    optionalI64: ["limit"],
    optionalJson: ["cursor"],
  },
  [VERSIONED_METHOD.historyDayPages]: { optionalI64: ["startMs", "endMs"] },
  [VERSIONED_METHOD.searchEnsureIndex]: {
    requiredStrings: ["workspaceId", "versionId"],
  },
} satisfies Record<VersionedMethod, SerdeParamShape>;

interface LoopbackFile {
  objectId: string;
  contentKind: VersionedContentKind;
  text?: string;
  bytes?: number[];
  binarySha?: string;
  updatedAtMs: number;
  latestMomentId: string;
  metadataOrigin: string;
  momentLog: InternalMoment[];
}

interface InternalMoment {
  wire: MomentRecord;
  before?: LoopbackFile;
  after?: LoopbackFile;
  beforePath?: string;
  writeAuthorFingerprint?: string | null;
}

interface LoopbackVersion {
  id: string;
  workspaceId: string;
  kind: "main" | "named";
  name: string;
  createdAtMs: number;
  archivedAtMs?: number;
  forkVersionId?: string;
  forkMomentId?: string;
  files: Map<string, LoopbackFile>;
  textForkBase: Map<string, LoopbackFile>;
  secrets: Map<string, string>;
  secretForkBase: Map<string, string>;
  // A named version's last merge with its fork parent, either way, per path.
  mergeBase?: Map<string, LoopbackFile | undefined>;
  secretMergeBase?: Map<string, string | undefined>;
}

interface InternalSecretMoment {
  wire: SecretMomentRecord;
  before?: string;
  after?: string;
}

interface WorkspaceState {
  versioned: boolean;
  versions: Map<string, LoopbackVersion>;
  activeVersionId?: string;
  moments: Map<string, InternalMoment>;
  secretMoments: Map<string, InternalSecretMoment>;
  blobs: Map<string, number[]>;
  replays: Map<string, { fingerprint: string; result: JsonObject; published: boolean }>;
}

interface ParsedWriteFields {
  objectId?: string;
  momentId?: string;
  requestId?: string;
  nowMs?: number;
}

interface ParsedTextWriteFields extends ParsedWriteFields {
  versionId: string;
  path: string;
  text: string;
}

interface ParsedBinaryWriteFields extends ParsedWriteFields {
  versionId: string;
  path: string;
  bytes?: number[];
  bytesBase64?: string;
}

interface ParsedBinaryBlobWriteFields extends ParsedWriteFields {
  versionId: string;
  path: string;
  sha256: string;
  bytesBase64?: string;
}

interface ParsedTextRenameFields {
  versionId: string;
  fromPath: string;
  toPath: string;
  requestId?: string;
  nowMs?: number;
}

interface ParsedTextDeleteFields {
  versionId: string;
  path: string;
  requestId?: string;
  nowMs?: number;
}

interface ParsedSecretWriteFields {
  versionId: string;
  path: string;
  text: string;
  momentId: string;
}

interface ParsedSecretDeleteFields {
  versionId: string;
  path: string;
  momentId: string;
}

interface SeedVersionedTextInput {
  workspace: string;
  versionId?: string;
  path: string;
  text: string;
  objectId?: string;
  momentId?: string;
  origin?: VersionedOrigin;
}

interface SeedVersionedBinaryInput {
  workspace: string;
  versionId?: string;
  path: string;
  bytes: number[];
  objectId?: string;
  momentId?: string;
  origin?: VersionedOrigin;
}

interface SeedSecretInput {
  workspace: string;
  versionId?: string;
  path: string;
  text: string;
  momentId?: string;
  origin?: VersionedOrigin;
}

function rejectUnknownFields(object: JsonObject, allowed: ReadonlySet<string>): void {
  if (Object.keys(object).some((key) => !allowed.has(key))) {
    throw new Error("invalid parameters");
  }
}

function serdeRequiredParamString(object: JsonObject, key: string): string {
  const value = object[key];
  if (typeof value !== "string") throw new Error("invalid parameters");
  return value;
}

function serdeOptionalParamString(object: JsonObject, key: string): string | undefined {
  const value = object[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error("invalid parameters");
  return value;
}

const I64_MIN = -(1n << 63n);
const I64_MAX = (1n << 63n) - 1n;
const USIZE_MAX = (1n << 64n) - 1n;

function isSerdeI64(value: unknown): value is number {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
    return false;
  }
  // The daemon sees JSON text, not the in-memory IEEE-754 value. At the
  // negative boundary, `-(2 ** 63)` is represented internally as i64::MIN but
  // serializes as -9223372036854776000, which serde correctly rejects as below
  // i64::MIN. Compare the same decimal spelling that crosses the wire.
  try {
    const integer = BigInt(JSON.stringify(value));
    return integer >= I64_MIN && integer <= I64_MAX;
  } catch {
    return false;
  }
}

function serdeOptionalParamNumber(object: JsonObject, key: string): number | undefined {
  const value = object[key];
  if (value === undefined || value === null) return undefined;
  if (!isSerdeI64(value)) {
    throw new Error("invalid parameters");
  }
  return value;
}

function isSerdeUsize(value: unknown): value is number {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
    return false;
  }
  try {
    const integer = BigInt(JSON.stringify(value));
    return integer >= 0n && integer <= USIZE_MAX;
  } catch {
    return false;
  }
}

function serdeOptionalParamUsize(object: JsonObject, key: string): number | undefined {
  const value = object[key];
  if (value === undefined || value === null) return undefined;
  if (!isSerdeUsize(value)) throw new Error("invalid parameters");
  return value;
}

function serdeOptionalParamBytes(object: JsonObject, key: string): number[] | undefined {
  const value = object[key];
  if (value === undefined || value === null) return undefined;
  if (
    !Array.isArray(value) ||
    value.some(
      (byte) => typeof byte !== "number" || !Number.isInteger(byte) || byte < 0 || byte > 255,
    )
  ) {
    throw new Error("invalid parameters");
  }
  return value as number[];
}

function versionedParamFields(shape: SerdeParamShape): ReadonlySet<string> {
  return new Set([
    ...(shape.requiredStrings ?? []),
    ...(shape.optionalStrings ?? []),
    ...(shape.optionalI64 ?? []),
    ...(shape.optionalUsize ?? []),
    ...(shape.optionalBytes ?? []),
    ...(shape.optionalJson ?? []),
    ...(shape.optionalBools ?? []),
  ]);
}

function validateVersionedParams(method: string, params: JsonObject, request: Request): void {
  const shape: SerdeParamShape | undefined = VERSIONED_PARAM_SHAPES[method as VersionedMethod];
  if (shape === undefined) return;
  rejectUnknownFields(params, versionedParamFields(shape));
  requestIdempotencyKey(request);
  for (const key of shape.requiredStrings ?? []) serdeRequiredParamString(params, key);
  for (const key of shape.optionalStrings ?? []) serdeOptionalParamString(params, key);
  for (const key of shape.optionalI64 ?? []) serdeOptionalParamNumber(params, key);
  for (const key of shape.optionalUsize ?? []) serdeOptionalParamUsize(params, key);
  for (const key of shape.optionalBytes ?? []) serdeOptionalParamBytes(params, key);
  for (const key of shape.optionalBools ?? []) {
    // serde's `#[serde(default)] bool` accepts only a boolean or no field.
    if (params[key] !== undefined && typeof params[key] !== "boolean") {
      throw new Error("invalid parameters");
    }
  }
}

function validatePreWorkspaceSemantics(method: string, params: JsonObject): void {
  switch (method) {
    case VERSIONED_METHOD.versionsSetActive: {
      const versionId = serdeRequiredParamString(params, "versionId");
      if (versionId.length === 0 || versionId.trim() !== versionId) {
        throw new Error("invalid-version");
      }
      break;
    }
    case VERSIONED_METHOD.textReadBlob:
    case VERSIONED_METHOD.binaryReadBlob: {
      const digest = serdeRequiredParamString(params, "sha256").toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error("invalid-input");
      break;
    }
    case VERSIONED_METHOD.momentsList:
      if (serdeOptionalParamString(params, "objectId") === "") {
        throw new Error("objectId must not be empty");
      }
      break;
    case VERSIONED_METHOD.momentsGet:
      if (serdeRequiredParamString(params, "momentId") === "") {
        throw new Error("momentId must not be empty");
      }
      break;
    case VERSIONED_METHOD.publicationApplied:
      if (
        serdeRequiredParamString(params, "requestId") === "" ||
        serdeRequiredParamString(params, "momentId") === ""
      ) {
        throw new Error("requestId and momentId must not be empty");
      }
      break;
    case VERSIONED_METHOD.secretsApply:
      if (!isSecretClassifiedPath(serdeRequiredParamString(params, "path"))) {
        throw new Error("not-secret-path");
      }
      break;
    case VERSIONED_METHOD.secretsMaterialize:
    case VERSIONED_METHOD.secretsRecorded:
      if (!isSecretClassifiedPath(serdeRequiredParamString(params, "path"))) {
        throw new Error("not a secret path");
      }
      break;
  }
}

function serdeOptionalString(object: JsonObject, key: string): string | undefined {
  return object[key] === null ? undefined : optionalString(object, key);
}

function optionalNumber(object: JsonObject, key: string): number | undefined {
  const value = object[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
    throw new Error(`${key} is invalid.`);
  }
  return value;
}

function requestIdempotencyKey(request: Request): string | undefined {
  const value = request.idempotencyKey as unknown;
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error("invalid parameters");
  return value;
}

function parseWriteFields(params: JsonObject, request: Request): ParsedWriteFields {
  serdeOptionalParamString(params, "workspaceId");
  serdeOptionalParamString(params, "origin");
  serdeOptionalParamString(params, "summary");
  serdeOptionalParamString(params, "correlationId");
  return {
    objectId: serdeOptionalParamString(params, "objectId"),
    momentId: serdeOptionalParamString(params, "momentId"),
    requestId: requestIdempotencyKey(request),
    nowMs: serdeOptionalParamNumber(params, "nowMs"),
  };
}

function parseTextWriteFields(params: JsonObject, request: Request): ParsedTextWriteFields {
  return {
    ...parseWriteFields(params, request),
    versionId: serdeRequiredParamString(params, "versionId"),
    path: serdeRequiredParamString(params, "path"),
    text: serdeRequiredParamString(params, "text"),
  };
}

function parseBinaryWriteFields(params: JsonObject, request: Request): ParsedBinaryWriteFields {
  return {
    ...parseWriteFields(params, request),
    versionId: serdeRequiredParamString(params, "versionId"),
    path: serdeRequiredParamString(params, "path"),
    bytes: serdeOptionalParamBytes(params, "bytes"),
    bytesBase64: serdeOptionalParamString(params, "bytesBase64"),
  };
}

function parseBinaryBlobWriteFields(
  params: JsonObject,
  request: Request,
): ParsedBinaryBlobWriteFields {
  return {
    ...parseWriteFields(params, request),
    versionId: serdeRequiredParamString(params, "versionId"),
    path: serdeRequiredParamString(params, "path"),
    sha256: serdeRequiredParamString(params, "sha256"),
    bytesBase64: serdeOptionalParamString(params, "bytesBase64"),
  };
}

function parseWorkspaceOnlyFields(params: JsonObject): void {
  serdeOptionalParamString(params, "workspaceId");
}

function parseTextRenameFields(params: JsonObject, request: Request): ParsedTextRenameFields {
  serdeOptionalParamString(params, "workspaceId");
  serdeOptionalParamString(params, "origin");
  serdeOptionalParamString(params, "summary");
  serdeOptionalParamString(params, "correlationId");
  return {
    versionId: serdeRequiredParamString(params, "versionId"),
    fromPath: serdeRequiredParamString(params, "fromPath"),
    toPath: serdeRequiredParamString(params, "toPath"),
    requestId: requestIdempotencyKey(request),
    nowMs: serdeOptionalParamNumber(params, "nowMs"),
  };
}

function parseTextDeleteFields(params: JsonObject, request: Request): ParsedTextDeleteFields {
  serdeOptionalParamString(params, "workspaceId");
  serdeOptionalParamString(params, "origin");
  serdeOptionalParamString(params, "summary");
  serdeOptionalParamString(params, "correlationId");
  return {
    versionId: serdeRequiredParamString(params, "versionId"),
    path: serdeRequiredParamString(params, "path"),
    requestId: requestIdempotencyKey(request),
    nowMs: serdeOptionalParamNumber(params, "nowMs"),
  };
}

function parseSecretWriteFields(params: JsonObject, request: Request): ParsedSecretWriteFields {
  requestIdempotencyKey(request);
  serdeRequiredParamString(params, "workspaceId");
  serdeRequiredParamString(params, "origin");
  serdeOptionalParamString(params, "summary");
  serdeOptionalParamString(params, "correlationId");
  return {
    versionId: serdeRequiredParamString(params, "versionId"),
    path: serdeRequiredParamString(params, "path"),
    text: serdeRequiredParamString(params, "text"),
    momentId: serdeRequiredParamString(params, "momentId"),
  };
}

function parseSecretDeleteFields(params: JsonObject, request: Request): ParsedSecretDeleteFields {
  requestIdempotencyKey(request);
  serdeRequiredParamString(params, "workspaceId");
  serdeRequiredParamString(params, "origin");
  serdeOptionalParamString(params, "summary");
  serdeOptionalParamString(params, "correlationId");
  return {
    versionId: serdeRequiredParamString(params, "versionId"),
    path: serdeRequiredParamString(params, "path"),
    momentId: serdeRequiredParamString(params, "momentId"),
  };
}

function requiredOrigin(object: JsonObject): VersionedOrigin {
  const origin = serdeOptionalString(object, "origin");
  if (origin === undefined || !ACCEPTED_ORIGINS.has(origin)) {
    throw new Error("invalid-metadata");
  }
  return origin as VersionedOrigin;
}

function copyFile(file: LoopbackFile): LoopbackFile {
  return {
    ...file,
    bytes: file.bytes ? [...file.bytes] : undefined,
    momentLog: [...file.momentLog],
  };
}

function utf8Length(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

// One reading of a metadata field, matching the daemon on all three points:
// JSON `null` is absent (these deserialize as `Option<String>`), a non-string is
// a refusal, and either field over MAX_METADATA_FIELD_BYTES is
// `invalid-metadata`.
//
// THE ORDERING INVARIANT, stated once for every caller. `validate_metadata_fields`
// runs on every write handler, immediately after the content checks and the
// origin, and before the handler reads any state. So a request that is wrong in
// two ways must fail on whichever the daemon reaches first, and the call sites
// below keep that order rather than restating why.
//
// Two ordering details must stay explicit at the call sites:
// `versionedBinary.writeBlob` validates before decoding while
// `versionedBinary.write` decodes first, and handlers must validate before they
// call `mutationVersion` because it can create `main`.
function metadataField(params: JsonObject, key: string): string | undefined {
  const raw = params[key];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") throw new Error(`${key} is invalid.`);
  if (utf8Length(raw) > MAX_METADATA_FIELD_BYTES) throw new Error("invalid-metadata");
  return raw;
}

function isSecretClassifiedPath(path: string): boolean {
  return classifyEngineFilePath(path).kind === "secret";
}

function validateRustPathFloor(path: string): void {
  const bytes = Buffer.from(path, "utf8");
  if (
    path.length === 0 ||
    path.includes("\0") ||
    path.startsWith("/") ||
    path.includes("\\") ||
    bytes[1] === 0x3a ||
    path.includes("..") ||
    hasIgnoredSegment(path)
  ) {
    throw new Error("invalid-path");
  }
}

// The engine's `validate_path_prefix` (dohc-engine-domain store/history.rs):
// a relative folder with no empty, `.` or `..` segment and no ignored one.
function isHistoryPathPrefix(prefix: string): boolean {
  return !(
    prefix.length === 0 ||
    utf8Length(prefix) > 4096 ||
    prefix.includes("\0") ||
    prefix.includes("\\") ||
    prefix.startsWith("/") ||
    prefix.endsWith("/") ||
    Buffer.from(prefix, "utf8")[1] === 0x3a ||
    prefix.split("/").some((segment) => segment === "" || segment === "." || segment === "..") ||
    hasIgnoredSegment(prefix)
  );
}

function normalizedEnginePath(path: string, kind: "addressable" | "storable"): string {
  validateRustPathFloor(path);
  const classification = classifyEngineFilePath(path).kind;
  const accepted =
    kind === "addressable" ? classification !== "ignored" : classification === "tracked";
  const validation = validateUserWritePath(path);
  if (!accepted || !validation.ok) throw new Error("invalid-path");
  return validation.normalized;
}

function normalizedSecretPath(path: string): string {
  validateRustPathFloor(path);
  const validation = validateUserWritePath(path);
  if (classifyEngineFilePath(path).kind !== "secret" || !validation.ok) {
    throw new Error("not-secret-path");
  }
  return validation.normalized;
}

function validateTextMomentId(momentId: string): void {
  if (momentId.length === 0 || momentId.includes("\u001f")) {
    throw new Error("invalid-input");
  }
}

function validateSecretMomentId(momentId: string): void {
  if (momentId.length === 0) throw new Error("invalid-input");
}

function stableJsonStringify(value: JsonValue): string {
  const stableValue = (candidate: JsonValue): JsonValue => {
    if (Array.isArray(candidate)) return candidate.map(stableValue);
    if (typeof candidate !== "object" || candidate === null) return candidate;
    return Object.fromEntries(
      Object.keys(candidate)
        .sort()
        .map((key) => [key, stableValue(candidate[key]!)]),
    ) as JsonObject;
  };
  return JSON.stringify(stableValue(value));
}

function comparePaths(left: string, right: string): number {
  return left === right ? 0 : left > right ? 1 : -1;
}

interface LineHunk {
  baseStart: number;
  baseEnd: number;
  replacement: string[];
}

type MarkdownMergeResult = { status: "merged"; text: string } | { status: "conflict" };

const MATCH_SCORE = 1 << 16;
const CHECK_WORK = 4;

function align(base: string[], side: string[], prefer: boolean[]): [number, number][] {
  const width = side.length + 1;
  const score = new Uint32Array((base.length + 1) * width);
  const matched = (row: number, column: number): number =>
    score[(row + 1) * width + column + 1]! + MATCH_SCORE + (prefer[row] ? 1 : 0);
  for (let row = base.length - 1; row >= 0; row -= 1) {
    for (let column = side.length - 1; column >= 0; column -= 1) {
      const skipped = Math.max(
        score[(row + 1) * width + column]!,
        score[row * width + column + 1]!,
      );
      score[row * width + column] =
        base[row] === side[column] ? Math.max(skipped, matched(row, column)) : skipped;
    }
  }

  const pairs: [number, number][] = [];
  let row = 0;
  let column = 0;
  while (row < base.length && column < side.length) {
    if (base[row] === side[column] && score[row * width + column] === matched(row, column)) {
      pairs.push([row, column]);
      row += 1;
      column += 1;
    } else if (score[(row + 1) * width + column]! >= score[row * width + column + 1]!) {
      row += 1;
    } else {
      column += 1;
    }
  }
  return pairs;
}

function lineHunks(base: string[], side: string[], pairs: [number, number][]): LineHunk[] {
  const hunks: LineHunk[] = [];
  let baseStart = 0;
  let sideStart = 0;
  for (const [baseEnd, sideEnd] of [...pairs, [base.length, side.length]]) {
    if (baseEnd! > baseStart || sideEnd! > sideStart) {
      hunks.push({ baseStart, baseEnd: baseEnd!, replacement: side.slice(sideStart, sideEnd) });
    }
    baseStart = baseEnd! + 1;
    sideStart = sideEnd! + 1;
  }
  return hunks;
}

function hunksTouch(left: LineHunk, right: LineHunk): boolean {
  const leftInserts = left.baseStart === left.baseEnd;
  const rightInserts = right.baseStart === right.baseEnd;
  return (
    (left.baseStart === right.baseStart && (leftInserts || rightInserts)) ||
    (left.baseStart < right.baseEnd && right.baseStart < left.baseEnd)
  );
}

function combineHunks(base: string[], local: LineHunk[], remote: LineHunk[]): string[] | undefined {
  const all = [
    ...local.map((hunk) => ({ remote: false, hunk })),
    ...remote.map((hunk) => ({ remote: true, hunk })),
  ].sort(
    (left, right) =>
      left.hunk.baseStart - right.hunk.baseStart || left.hunk.baseEnd - right.hunk.baseEnd,
  );
  const output: string[] = [];
  let cursor = 0;
  let next = 0;
  while (next < all.length) {
    const group = [all[next]!];
    next += 1;
    while (
      next < all.length &&
      group.some(
        ({ remote, hunk }) => remote !== all[next]!.remote && hunksTouch(hunk, all[next]!.hunk),
      )
    ) {
      group.push(all[next]!);
      next += 1;
    }
    const start = Math.min(...group.map(({ hunk }) => hunk.baseStart));
    const end = Math.max(...group.map(({ hunk }) => hunk.baseEnd));
    const version = (remote: boolean): string[] => {
      const lines: string[] = [];
      let at = start;
      for (const { hunk } of group.filter((entry) => entry.remote === remote)) {
        lines.push(...base.slice(at, hunk.baseStart), ...hunk.replacement);
        at = hunk.baseEnd;
      }
      lines.push(...base.slice(at, end));
      return lines;
    };
    const localChanged = group.some((entry) => !entry.remote);
    const remoteChanged = group.some((entry) => entry.remote);
    const lines = version(!localChanged);
    const remoteLines = version(true);
    if (
      localChanged &&
      remoteChanged &&
      (lines.length !== remoteLines.length ||
        lines.some((line, index) => line !== remoteLines[index]))
    ) {
      return undefined;
    }
    output.push(...base.slice(cursor, start), ...lines);
    cursor = end;
  }
  output.push(...base.slice(cursor));
  return output;
}

function textLines(text: string): string[] {
  return text === "" ? [] : text.split("\n");
}

function keepsCopies(lines: string[][]): boolean {
  const counts = new Map<string, number[]>();
  lines.forEach((text, index) => {
    for (const line of text) {
      const count = counts.get(line) ?? [0, 0, 0, 0];
      count[index] += 1;
      counts.set(line, count);
    }
  });
  const onceInThree = (count: number[]): boolean =>
    count[0] === 1 && count[1] === 1 && count[2] === 1;
  const followsChange = (line: string, [base, local, remote, merged]: number[]): boolean =>
    Math.max(base!, local!, remote!) > 1 ||
    (base === 0 && local === 1 && remote === 1) ||
    (/^[ \t]*$/.test(line) && !(base === 1 && local === 1 && remote === 1)) ||
    merged === (base === local ? remote : local);
  if (![...counts].every(([line, count]) => followsChange(line, count))) return false;
  const positions = new Map<string, number[]>();
  lines.forEach((text, index) => {
    text.forEach((line, position) => {
      if (!onceInThree(counts.get(line)!)) return;
      const at = positions.get(line) ?? [0, 0, 0, 0];
      at[index] = position;
      positions.set(line, at);
    });
  });
  const stretchKeepsCopies = (starts: number[], ends: number[]): boolean => {
    const stretch = new Map<string, number[]>();
    for (let side = 1; side < 4; side += 1) {
      for (const line of lines[side]!.slice(starts[side], ends[side])) {
        const count = stretch.get(line) ?? [0, 0, 0];
        count[side - 1] += 1;
        stretch.set(line, count);
      }
    }
    return [...stretch.values()].every(
      ([local, remote, merged]) =>
        Math.min(local!, remote!) <= merged! && merged! <= Math.max(local!, remote!),
    );
  };
  const anchors = lines[0]!.flatMap((line) => {
    const at = positions.get(line);
    return at ? [at] : [];
  });
  const before = (earlier: number, later: number): boolean =>
    [0, 1, 2, 3].every((index) => anchors[earlier]![index]! < anchors[later]![index]!);
  const ending = anchors.map(() => 1);
  for (let later = 0; later < anchors.length; later += 1) {
    for (let earlier = 0; earlier < later; earlier += 1) {
      if (before(earlier, later)) ending[later] = Math.max(ending[later]!, ending[earlier]! + 1);
    }
  }
  const starting = anchors.map(() => 1);
  for (let earlier = anchors.length - 1; earlier >= 0; earlier -= 1) {
    for (let later = earlier + 1; later < anchors.length; later += 1) {
      if (before(earlier, later)) {
        starting[earlier] = Math.max(starting[earlier]!, starting[later]! + 1);
      }
    }
  }
  const longest = Math.max(0, ...ending);
  const onChain = anchors.flatMap((_, index) =>
    ending[index]! + starting[index]! === longest + 1 ? [index] : [],
  );
  const first = [0, 0, 0, 0];
  const last = lines.map((text) => text.length);
  const after = (index: number): number[] => anchors[index]!.map((position) => position + 1);
  let budget = CHECK_WORK * (last[1]! + last[2]! + last[3]!);
  const keeps = (starts: number[], ends: number[]): boolean => {
    const work = [1, 2, 3].reduce((sum, side) => sum + ends[side]! - starts[side]!, 0);
    if (work > budget) return false;
    budget -= work;
    return stretchKeepsCopies(starts, ends);
  };
  if (onChain.length === 0) return keeps(first, last);
  for (const earlier of onChain) {
    if (ending[earlier] === 1 && !keeps(first, anchors[earlier]!)) return false;
    if (starting[earlier] === 1 && !keeps(after(earlier), last)) return false;
    for (const later of onChain) {
      if (
        ending[later] === ending[earlier]! + 1 &&
        before(earlier, later) &&
        !keeps(after(earlier), anchors[later]!)
      ) {
        return false;
      }
    }
  }
  return true;
}

export function mergeMarkdown(base: string, local: string, remote: string): MarkdownMergeResult {
  if (local === remote) return { status: "merged", text: local };
  if (local === base) return { status: "merged", text: remote };
  if (remote === base) return { status: "merged", text: local };

  const baseLines = textLines(base);
  const localLines = textLines(local);
  const remoteLines = textLines(remote);
  if (
    [baseLines.length, localLines.length, remoteLines.length].some(
      (count) => count > MAX_MERGE_LINES,
    )
  ) {
    return { status: "conflict" };
  }

  const localPairs = align(baseLines, localLines, []);
  const keptByLocal: boolean[] = [];
  for (const [baseIndex] of localPairs) keptByLocal[baseIndex] = true;
  const merged = combineHunks(
    baseLines,
    lineHunks(baseLines, localLines, localPairs),
    lineHunks(baseLines, remoteLines, align(baseLines, remoteLines, keptByLocal)),
  );
  if (!merged) return { status: "conflict" };
  return keepsCopies([baseLines, localLines, remoteLines, merged])
    ? { status: "merged", text: merged.join("\n") }
    : { status: "conflict" };
}

export class VersionedLoopbackEngine implements EngineTransport {
  private readonly engineUuid = randomUUID();
  readonly requests: Request[] = [];
  readonly responses: Response[] = [];

  private readonly workspaces = new Map<string, WorkspaceState>();
  private nextObjectId = 1;
  private nextMomentId = 1;
  private nextVersionId = 1;
  private clock = 1;

  onEvent(_handler: (event: Event) => void): () => void {
    return () => undefined;
  }

  seedTextFile(input: SeedVersionedTextInput): void {
    const path = normalizedEnginePath(input.path, "storable");
    const state = this.workspace(input.workspace);
    const versionId = input.versionId ?? "main";
    const version =
      versionId === "main"
        ? this.ensureMain(state, input.workspace)
        : this.version(state, versionId);
    const objectId = input.objectId ?? `object-${this.nextObjectId++}`;
    const momentId = input.momentId ?? `moment-${this.nextMomentId++}`;
    this.assertFreshMoment(state, momentId);
    const before = version.files.get(path);
    const file: LoopbackFile = {
      objectId,
      contentKind: "text",
      text: input.text,
      updatedAtMs: this.clock++,
      latestMomentId: momentId,
      metadataOrigin: input.origin ?? "local-file",
      momentLog: before ? [...before.momentLog] : [],
    };
    const moment = this.makeMoment(version, path, momentId, "write", file, before);
    const internal = { wire: moment, before: before && copyFile(before), after: copyFile(file) };
    file.momentLog.push(internal);
    version.files.set(path, file);
    state.moments.set(momentId, internal);
  }

  seedBinaryFile(input: SeedVersionedBinaryInput): void {
    const path = normalizedEnginePath(input.path, "storable");
    const state = this.workspace(input.workspace);
    const versionId = input.versionId ?? "main";
    const version =
      versionId === "main"
        ? this.ensureMain(state, input.workspace)
        : this.version(state, versionId);
    const objectId = input.objectId ?? `object-${this.nextObjectId++}`;
    const momentId = input.momentId ?? `moment-${this.nextMomentId++}`;
    this.assertFreshMoment(state, momentId);
    const before = version.files.get(path);
    const binarySha = sha256(input.bytes);
    const file: LoopbackFile = {
      objectId,
      contentKind: "binary",
      bytes: [...input.bytes],
      binarySha,
      updatedAtMs: this.clock++,
      latestMomentId: momentId,
      metadataOrigin: input.origin ?? "local-file",
      momentLog: before ? [...before.momentLog] : [],
    };
    const moment = this.makeMoment(version, path, momentId, "write", file, before);
    const internal = { wire: moment, before: before && copyFile(before), after: copyFile(file) };
    file.momentLog.push(internal);
    version.files.set(path, file);
    state.moments.set(momentId, internal);
    state.blobs.set(binarySha, [...input.bytes]);
  }

  seedSecretFile(input: SeedSecretInput): void {
    const path = normalizedSecretPath(input.path);
    const state = this.workspace(input.workspace);
    const versionId = input.versionId ?? "main";
    const version =
      versionId === "main"
        ? this.ensureMain(state, input.workspace)
        : this.version(state, versionId);
    const momentId = input.momentId ?? `secret-moment-${this.nextMomentId++}`;
    this.assertFreshSecretMoment(state, momentId);
    const before = version.secrets.get(path);
    version.secrets.set(path, input.text);
    const wire = this.makeSecretMoment(
      input.workspace,
      version.id,
      path,
      momentId,
      "write",
      input.origin ?? "local-file",
    );
    state.secretMoments.set(momentId, { wire, before, after: input.text });
  }

  async sendRequest(request: Request): Promise<Response> {
    this.requests.push(request);
    let result: JsonValue;
    try {
      result = this.handleRequest(request);
    } catch (error) {
      throw refusalFrom(error);
    }
    const response: Response = { id: request.id, result };
    this.responses.push(response);
    return response;
  }

  /**
   * The text write a conflict resolution settles, shaped as a
   * `versionedText.write` request but without that method's in-band request
   * cap. The daemon settles a resolution inside the store
   * (`resolve_text_conflict`), so only the store's own text cap bounds the
   * body — a fixture that routed a resolution through the capped method would
   * refuse work the daemon accepts.
   */
  protected settleTextWrite(request: Request): Response {
    this.requests.push(request);
    let result: JsonValue;
    try {
      const params = asObject(request.params, `${request.method} params`);
      const parsed = parseTextWriteFields(params, request);
      const workspace = this.requireWorkspaceHandle(request);
      this.validateWorkspaceParam(params, workspace);
      result = this.textWrite(this.workspace(workspace), workspace, params, parsed, false);
    } catch (error) {
      throw refusalFrom(error);
    }
    const response: Response = { id: request.id, result };
    this.responses.push(response);
    return response;
  }

  private handleRequest(request: Request): JsonValue {
    const params = asObject(request.params, `${request.method} params`);
    validateVersionedParams(request.method, params, request);
    validatePreWorkspaceSemantics(request.method, params);
    let parsedTextWrite: ParsedTextWriteFields | undefined;
    let parsedBinaryWrite: ParsedBinaryWriteFields | undefined;
    let parsedBinaryBlobWrite: ParsedBinaryBlobWriteFields | undefined;
    let parsedTextRename: ParsedTextRenameFields | undefined;
    let parsedTextDelete: ParsedTextDeleteFields | undefined;
    let parsedSecretWrite: ParsedSecretWriteFields | undefined;
    let parsedSecretDelete: ParsedSecretDeleteFields | undefined;
    switch (request.method) {
      case VERSIONED_METHOD.textWriteBlob: {
        const bytes = Buffer.from(serdeRequiredParamString(params, "bytesBase64"), "base64");
        if (sha256([...bytes]) !== params.sha256 || bytes.byteLength > 10 * 1024 * 1024)
          throw new Error("invalid-input");
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        const decoded: JsonObject = { ...params, text };
        delete decoded.sha256;
        delete decoded.bytesBase64;
        const parsed = parseTextWriteFields(decoded, request);
        const workspace = this.requireWorkspaceHandle(request);
        this.validateWorkspaceParam(decoded, workspace);
        return this.textWrite(this.workspace(workspace), workspace, decoded, parsed, false);
      }
      case VERSIONED_METHOD.textWrite:
        parsedTextWrite = parseTextWriteFields(params, request);
        break;
      case VERSIONED_METHOD.binaryWrite:
        parsedBinaryWrite = parseBinaryWriteFields(params, request);
        break;
      case VERSIONED_METHOD.binaryWriteBlob:
        parsedBinaryBlobWrite = parseBinaryBlobWriteFields(params, request);
        break;
      case VERSIONED_METHOD.textRename:
        parsedTextRename = parseTextRenameFields(params, request);
        break;
      case VERSIONED_METHOD.textDelete:
        parsedTextDelete = parseTextDeleteFields(params, request);
        break;
      case VERSIONED_METHOD.secretsWrite:
        parsedSecretWrite = parseSecretWriteFields(params, request);
        break;
      case VERSIONED_METHOD.secretsDelete:
        parsedSecretDelete = parseSecretDeleteFields(params, request);
        break;
      case VERSIONED_METHOD.versionsEnsureMain:
        parseWorkspaceOnlyFields(params);
        break;
    }
    // Rust deserializes method params before it opens the workspace handle.
    // Keep combined-invalid requests on that same refusal boundary.
    const workspace = this.requireWorkspaceHandle(request);
    this.validateWorkspaceParam(params, workspace);
    const state = this.workspace(workspace);
    switch (request.method) {
      case VERSIONED_METHOD.textWrite:
        return this.textWrite(state, workspace, params, parsedTextWrite!);
      case VERSIONED_METHOD.textRead:
        return this.textRead(state, workspace, params);
      case VERSIONED_METHOD.textCheckMove:
        // The daemon refuses the author it is about to record under first.
        this.validatedAuthorValue(params);
        return { allowed: true };
      case VERSIONED_METHOD.textReadBlob:
        return this.textReadBlob(state, params);
      case VERSIONED_METHOD.binaryWrite:
        return this.binaryWrite(state, workspace, params, parsedBinaryWrite!);
      case VERSIONED_METHOD.binaryWriteBlob:
        return this.binaryWriteBlob(state, workspace, params, parsedBinaryBlobWrite!);
      case VERSIONED_METHOD.textRename:
        return this.textRename(state, workspace, params, parsedTextRename!);
      case VERSIONED_METHOD.textDelete:
        return this.textDelete(state, workspace, params, parsedTextDelete!);
      case VERSIONED_METHOD.textRollback:
        return this.textRollback(state, workspace, params, request);
      case "files.resolve":
        return this.filesResolve(state, params);
      case VERSIONED_METHOD.textList:
        return this.textList(state, params);
      case VERSIONED_METHOD.binaryRead:
        return this.binaryRead(state, params);
      case VERSIONED_METHOD.binaryReadBlob:
        return this.binaryReadBlob(state, params);
      case VERSIONED_METHOD.versionsCreateNamed:
        return this.createNamed(state, workspace, params, request);
      case VERSIONED_METHOD.versionsList:
        return this.versionsList(state, params);
      case VERSIONED_METHOD.versionsSetActive:
        return this.setActive(state, params);
      case VERSIONED_METHOD.versionsSetArchived:
        return this.setArchived(state, params);
      case VERSIONED_METHOD.versionsEnsureMain:
        return this.versionJson(this.ensureMain(state, workspace));
      case VERSIONED_METHOD.versionsActive:
        return state.versioned && state.activeVersionId !== undefined
          ? this.versionJson(this.version(state, state.activeVersionId))
          : null;
      case VERSIONED_METHOD.versionsMerge:
        return this.merge(state, workspace, params, request);
      case VERSIONED_METHOD.versionsCompare:
        return this.compare(state, workspace, params);
      case VERSIONED_METHOD.orderFileSteps: {
        const steps = params.steps as Array<{ path: string; delete: boolean }>;
        const rank = ({ path, delete: removing }: (typeof steps)[number]) => {
          if (path.split("/").at(-1)?.toLowerCase() !== ".dohc-access") return 0;
          const depth = path.split("/").length;
          return removing ? 1 / depth : -1 / depth;
        };
        return steps.toSorted((a, b) => rank(a) - rank(b)).map(({ path }) => path);
      }
      case VERSIONED_METHOD.versionsCompareFiles:
        return this.compareFiles(state, params);
      case VERSIONED_METHOD.secretsWrite:
        return this.secretWrite(state, workspace, params, parsedSecretWrite!);
      case VERSIONED_METHOD.secretsList:
        return this.secretList(state, params);
      case VERSIONED_METHOD.secretsStateExists:
        return (
          state.secretMoments.size > 0 ||
          [...state.versions.values()].some((version) => version.secrets.size > 0)
        );
      case VERSIONED_METHOD.secretsMaterialize:
        return this.secretMaterialize(state, params);
      case VERSIONED_METHOD.secretsRecorded: {
        // Any change in any version's History that left exactly this text.
        const path = normalizedSecretPath(requiredString(params, "path", "secret text check"));
        const text = requiredString(params, "text", "secret text check");
        return {
          recorded: [...state.secretMoments.values()].some(
            (entry) => entry.wire.path === path && entry.after === text,
          ),
        };
      }
      case VERSIONED_METHOD.secretsDelete:
        return this.secretDelete(state, workspace, params, parsedSecretDelete!);
      case VERSIONED_METHOD.secretsFork:
        return this.secretFork(state, params);
      case VERSIONED_METHOD.secretsCompare:
        return this.secretCompare(state, params);
      case VERSIONED_METHOD.secretsApply:
        return this.secretApply(state, workspace, params);
      case VERSIONED_METHOD.secretsRestore:
        return this.secretRestore(state, workspace, params);
      case VERSIONED_METHOD.secretsMomentsList:
        return this.secretMomentsList(state, params);
      case VERSIONED_METHOD.secretsMomentsGet:
        return this.secretMomentsGet(state, params);
      case VERSIONED_METHOD.momentsList:
        return this.momentsList(state, params);
      case VERSIONED_METHOD.momentsGet:
        return this.momentsGet(state, params);
      case VERSIONED_METHOD.publicationApplied:
        return this.publicationApplied(state, params);
      case VERSIONED_METHOD.historyPage:
        return this.historyPage(state, params);
      case VERSIONED_METHOD.searchEnsureIndex:
        this.version(state, requiredString(params, "versionId", request.method));
        return {};
      default:
        throw new Error(`Unsupported loopback method: ${request.method}`);
    }
  }

  private textWrite(
    state: WorkspaceState,
    workspace: string,
    params: JsonObject,
    parsed: ParsedTextWriteFields,
    inbandCapped = true,
  ): JsonValue {
    const { versionId, text } = parsed;
    if (inbandCapped && utf8Length(text) > MAX_DESKTOP_CAPTURE_TEXT_BYTES) {
      throw new Error("content-exceeds-inband-cap");
    }
    const origin = requiredOrigin(params);
    // Before every replay/dedup/unchanged return — see metadataField.
    const metadata = this.momentMetadataFields(params);
    const addressablePath = normalizedEnginePath(parsed.path, "addressable");
    if (parsed.momentId !== undefined) validateTextMomentId(parsed.momentId);
    const path = normalizedEnginePath(addressablePath, "storable");
    if (params.publish !== undefined && typeof params.publish !== "boolean")
      throw new Error("invalid-params");
    if (params.publish === true && versionId !== (state.activeVersionId ?? "main"))
      throw new Error("invalid-version");
    if (
      params.publish !== true &&
      (params.createOnly === true ||
        params.expectedSha256 !== undefined ||
        params.expectedPathClearSinceOrder !== undefined ||
        params.expectedPathClearObjectId !== undefined ||
        params.expectedPathClearHeadMomentId !== undefined)
    )
      throw new Error("invalid-params");
    const knownVersion = state.versions.get(versionId);
    if (knownVersion === undefined && versionId !== "main") {
      this.version(state, versionId);
    }
    if (params.createOnly !== undefined && typeof params.createOnly !== "boolean") {
      throw new Error("invalid-params");
    }
    if (
      params.createOnly === true &&
      knownVersion?.files.has(path) &&
      !(parsed.requestId !== undefined && state.replays.has(parsed.requestId))
    ) {
      throw new Error("target-path-exists");
    }
    const requestId = parsed.requestId;
    const restoreBeforeMomentId = serdeOptionalParamString(params, "restoreBeforeMomentId");
    const historySource =
      restoreBeforeMomentId === undefined ? undefined : state.moments.get(restoreBeforeMomentId);
    if (
      restoreBeforeMomentId !== undefined &&
      (!historySource ||
        origin !== "restore" ||
        historySource.wire.versionId !== versionId ||
        historySource.wire.path !== path ||
        historySource.wire.operation === "rename" ||
        historySource.wire.syncRecordOnly ||
        historySource.before?.contentKind !== "text" ||
        historySource.before.text !== text)
    ) {
      throw new Error("invalid-input");
    }
    const objectId =
      historySource?.wire.objectId ??
      parsed.objectId ??
      (requestId !== undefined
        ? this.generatedWriteId("object", requestId, parsed.path)
        : (knownVersion?.files.get(path)?.objectId ?? `object-${this.nextObjectId++}`));
    const momentId =
      parsed.momentId ??
      (requestId !== undefined
        ? this.generatedWriteId("moment", requestId, parsed.path)
        : undefined);
    let replayFingerprint: string | undefined;
    if (requestId !== undefined) {
      replayFingerprint = this.textWriteFingerprint(
        { ...params, path },
        origin,
        objectId,
        momentId!,
      );
      const replay = this.replay(state, requestId, params, replayFingerprint);
      if (replay) return replay;
    }
    if (
      typeof params.expectedSha256 === "string" &&
      knownVersion?.files.get(path) &&
      sha256(Buffer.from(knownVersion.files.get(path)!.text ?? "")) !== params.expectedSha256
    ) {
      throw new Error("write-precondition-failed");
    }
    this.assertPathClearSince(
      state,
      versionId,
      path,
      params.createOnly === true,
      params,
      metadata.metadataCorrelationId,
    );
    const existingMoment = momentId === undefined ? undefined : state.moments.get(momentId);
    const authorFingerprint = this.writeAuthorFingerprint(params);
    if (existingMoment) {
      const exact =
        existingMoment.wire.versionId === versionId &&
        existingMoment.wire.path === path &&
        existingMoment.wire.operation === "write" &&
        existingMoment.wire.afterContentKind === "text" &&
        existingMoment.after?.contentKind === "text" &&
        existingMoment.after.text === text &&
        existingMoment.wire.metadataOrigin === origin &&
        // Compared against the ALREADY-NORMALIZED metadata. Re-reading the raw
        // fields here threw on an explicit `summary: null` that the first write
        // had accepted, so a fixed-momentId retry of a request the daemon
        // exact-replays (store.rs) got a refusal instead of `deduped: true`.
        (existingMoment.wire.metadataSummary ?? null) === (metadata.metadataSummary ?? null) &&
        (existingMoment.wire.metadataCorrelationId ?? null) ===
          (metadata.metadataCorrelationId ?? null) &&
        (existingMoment.writeAuthorFingerprint ?? null) === authorFingerprint;
      if (exact) {
        const recorded = copyFile(existingMoment.after!);
        return {
          object: this.fileObject(workspace, recorded.objectId, existingMoment.wire.recordedAtMs),
          snapshot: this.textSnapshot(workspace, versionId, path, recorded),
          moment: this.capMoment(existingMoment.wire),
          deduped: true,
          materialized: params.publish === true,
          materializeOutcome: params.publish === true ? "applied" : "skipped",
        };
      }
    }
    if (momentId !== undefined) this.assertFreshMoment(state, momentId);
    // The daemon checks the request ledger and a fixed moment before it reads
    // the current alias. A retry can therefore reconstruct its recorded write
    // after that path has been renamed or deleted.
    if (parsed.objectId === "" && !knownVersion?.files.has(path)) {
      throw new Error("invalid-input");
    }
    const version = this.mutationVersion(state, workspace, versionId);
    const resolvedMomentId = momentId ?? `moment-${this.nextMomentId++}`;
    replayFingerprint ??= this.textWriteFingerprint(
      { ...params, path },
      origin,
      objectId,
      resolvedMomentId,
    );
    if (momentId === undefined) this.assertFreshMoment(state, resolvedMomentId);
    const before = version.files.get(path);
    if (
      historySource &&
      ((before && before.objectId !== objectId) ||
        [...version.files.entries()].some(
          ([boundPath, file]) => boundPath !== path && file.objectId === objectId,
        ))
    ) {
      throw new Error("invalid-input");
    }
    // The daemon binds the input object id to new paths only — an existing
    // head keeps its identity (store.rs existing_object.unwrap_or).
    const effectiveObjectId = before?.objectId ?? objectId;
    const now = parsed.nowMs ?? this.clock++;
    const file: LoopbackFile = {
      objectId: effectiveObjectId,
      contentKind: "text",
      text,
      updatedAtMs: now,
      latestMomentId: resolvedMomentId,
      metadataOrigin: origin,
      momentLog: before ? [...before.momentLog] : [],
    };
    const moment = this.makeMoment(
      version,
      path,
      resolvedMomentId,
      "write",
      file,
      before,
      now,
      metadata,
    );
    const internal = {
      wire: moment,
      before: before && copyFile(before),
      after: copyFile(file),
      writeAuthorFingerprint: authorFingerprint,
    };
    file.momentLog.push(internal);
    version.files.set(path, file);
    state.moments.set(resolvedMomentId, internal);
    const result: JsonObject = {
      object: this.fileObject(workspace, effectiveObjectId, now),
      snapshot: this.textSnapshot(workspace, version.id, path, file),
      moment: this.capMoment(moment),
      deduped: false,
      materialized: params.publish === true,
      materializeOutcome: params.publish === true ? "applied" : "skipped",
    };
    this.recordReplay(state, requestId, params, result, replayFingerprint);
    return result;
  }

  private textRead(state: WorkspaceState, workspace: string, params: JsonObject): JsonValue {
    const path = normalizedEnginePath(requiredString(params, "path", "text read"), "addressable");
    const version = this.version(state, requiredString(params, "versionId", "text read"));
    const file = version.files.get(path);
    if (!file) return null;

    const metadata = this.snapshotMetadata(workspace, version.id, path, file);
    if (file.contentKind === "binary") {
      return {
        ...metadata,
        text: "",
        blobSha256: file.binarySha ?? sha256([]),
      };
    }

    const text = file.text ?? "";
    if (utf8Length(text) > MAX_DESKTOP_CAPTURE_TEXT_BYTES) {
      return {
        ...metadata,
        text: null,
        blobSha256: sha256(text),
        inbandLimitBytes: MAX_DESKTOP_CAPTURE_TEXT_BYTES,
      };
    }
    return { ...metadata, text, blobSha256: sha256(text) };
  }

  /**
   * The text body behind a digest this workspace still references — a head, a
   * fork base, or a moment payload. The daemon authorizes a `readBlob` digest
   * the same way (`read_text_blob_with_hydration`, store.rs), so a fixture
   * that answered any digest would pin nothing about the request sent.
   *
   * Public because a body past the 48 KiB egress cap never rides in the
   * result: a harness that speaks the blob capability has to deliver those
   * bytes out of band, and this is where it reads them.
   */
  textBodyForDigest(workspace: string, sha256Hex: string): string | null {
    const digest = sha256Hex.toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(digest)) return null;
    return this.bodyForDigest(this.workspace(workspace), digest);
  }

  private bodyForDigest(state: WorkspaceState, digest: string): string | null {
    const candidates: string[] = [];
    for (const version of state.versions.values()) {
      for (const file of version.files.values()) {
        if (file.contentKind === "text") candidates.push(file.text ?? "");
      }
      for (const file of version.textForkBase.values()) {
        if (file.contentKind === "text") candidates.push(file.text ?? "");
      }
    }
    for (const moment of state.moments.values()) {
      if (moment.before?.contentKind === "text") candidates.push(moment.before.text ?? "");
      if (moment.after?.contentKind === "text") candidates.push(moment.after.text ?? "");
    }
    return candidates.find((candidate) => sha256(candidate) === digest) ?? null;
  }

  private textReadBlob(state: WorkspaceState, params: JsonObject): JsonValue {
    const digest = requiredString(params, "sha256", "text readBlob").toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error("invalid-input");
    const text = this.bodyForDigest(state, digest);
    if (text === null) throw new Error("file-not-found");
    const bytes = [...Buffer.from(text, "utf8")];
    return bytes.length <= INBAND_LIMIT_BYTES
      ? { bytesBase64: encodeBase64(bytes) }
      : {
          bytesBase64: null,
          byteLength: bytes.length,
          inbandLimitBytes: INBAND_LIMIT_BYTES,
        };
  }

  private binaryWrite(
    state: WorkspaceState,
    workspace: string,
    params: JsonObject,
    parsed: ParsedBinaryWriteFields,
    allowFullRange = false,
  ): JsonValue {
    const { versionId } = parsed;
    const rawBytes = parsed.bytes;
    const rawBase64 = parsed.bytesBase64;
    let bytes: number[];
    if (Array.isArray(rawBytes) && rawBase64 === undefined) {
      bytes = [...rawBytes];
    } else if (typeof rawBase64 === "string" && rawBytes === undefined) {
      bytes = [...decodeBase64(rawBase64)];
    } else {
      throw new Error("invalid-input");
    }
    if (!allowFullRange && bytes.length > INBAND_LIMIT_BYTES) {
      throw new Error("content-exceeds-inband-cap");
    }
    const origin = requiredOrigin(params);
    // The daemon decodes and caps bytes before it validates metadata.
    const metadata = this.momentMetadataFields(params);
    const addressablePath = normalizedEnginePath(parsed.path, "addressable");
    if (parsed.momentId !== undefined) validateTextMomentId(parsed.momentId);
    const path = normalizedEnginePath(addressablePath, "storable");
    // A refused fresh-main write must not create main. Existing equal binary
    // heads dedupe before Rust reaches the empty-object validation below.
    if (parsed.objectId === "" && versionId === "main" && !state.versions.has(versionId)) {
      throw new Error("invalid-input");
    }
    if (versionId !== (state.activeVersionId ?? "main")) throw new Error("invalid-version");
    const version = this.mutationVersion(state, workspace, versionId);
    const requestId = parsed.requestId;
    // Daemon parity: a restore puts back the preimage of its moment, and a
    // file restored to a free path keeps that moment's object identity.
    const restoreBeforeMomentId = serdeOptionalParamString(params, "restoreBeforeMomentId");
    const historySource =
      restoreBeforeMomentId === undefined ? undefined : state.moments.get(restoreBeforeMomentId);
    if (
      restoreBeforeMomentId !== undefined &&
      (!historySource ||
        origin !== "restore" ||
        historySource.wire.versionId !== versionId ||
        historySource.wire.path !== path ||
        historySource.wire.operation === "rename" ||
        historySource.wire.syncRecordOnly ||
        historySource.before?.contentKind !== "binary" ||
        historySource.before.binarySha !== sha256(bytes))
    ) {
      throw new Error("invalid-input");
    }
    // An object renamed since the moment keeps living elsewhere; restore a copy.
    const revivedObjectId =
      historySource &&
      ![...version.files.values()].some((file) => file.objectId === historySource.wire.objectId)
        ? historySource.wire.objectId
        : undefined;
    const requestedObjectId =
      parsed.objectId ??
      (requestId !== undefined
        ? this.generatedWriteId("object", requestId, parsed.path)
        : undefined);
    const objectId =
      revivedObjectId ??
      requestedObjectId ??
      version.files.get(path)?.objectId ??
      `object-${this.nextObjectId++}`;
    const momentId =
      parsed.momentId ??
      (requestId !== undefined
        ? this.generatedWriteId("moment", requestId, parsed.path)
        : `moment-${this.nextMomentId++}`);
    const replayFingerprint = this.binaryWriteFingerprint(
      workspace,
      { ...params, path },
      bytes,
      origin,
      // A retry finds its object revived, so fingerprint the requested id.
      requestedObjectId ?? objectId,
      momentId,
    );
    const replay = this.replay(state, requestId, params, replayFingerprint);
    if (replay) return replay;
    const before = version.files.get(path);
    if (params.createOnly === true && before) throw new Error("target-path-exists");
    if (
      typeof params.expectedSha256 === "string" &&
      (!before ||
        (before.contentKind === "binary"
          ? before.binarySha
          : sha256(Buffer.from(before.text ?? ""))) !== params.expectedSha256)
    ) {
      throw new Error("write-precondition-failed");
    }
    this.assertPathClearSince(
      state,
      versionId,
      path,
      params.createOnly === true,
      params,
      metadata.metadataCorrelationId,
    );
    const binarySha = sha256(bytes);
    // Daemon parity: writing the same bytes over an equal binary head is a
    // content-equality dedup — no new moment, no materialization work.
    if (before?.contentKind === "binary" && before.binarySha === binarySha) {
      const headMoment = state.moments.get(before.latestMomentId);
      if (!headMoment) throw new Error("state-corrupt");
      const result: JsonObject = {
        object: this.fileObject(workspace, before.objectId, before.updatedAtMs),
        snapshot: {
          objectId: before.objectId,
          path,
          contentKind: "binary",
          text: "",
          sha256: binarySha,
          byteLength: bytes.length,
          workspaceId: workspace,
          versionId: version.id,
          updatedAtMs: before.updatedAtMs,
          latestMomentId: before.latestMomentId,
          metadataOrigin: before.metadataOrigin,
        },
        moment: this.capMoment(headMoment.wire),
        deduped: true,
        materializeEnqueued: false,
        materialized: false,
        materializeOutcome: "skipped",
      };
      this.recordReplay(state, requestId, params, result, replayFingerprint);
      return result;
    }
    if (parsed.objectId === "") throw new Error("invalid-input");
    this.assertFreshMoment(state, momentId);
    // Daemon parity: an existing head keeps its object identity.
    const effectiveObjectId = before?.objectId ?? objectId;
    const now = parsed.nowMs ?? this.clock++;
    const file: LoopbackFile = {
      objectId: effectiveObjectId,
      contentKind: "binary",
      bytes,
      binarySha,
      updatedAtMs: now,
      latestMomentId: momentId,
      metadataOrigin: origin,
      momentLog: before ? [...before.momentLog] : [],
    };
    const moment = this.makeMoment(version, path, momentId, "write", file, before, now, metadata);
    const internal = { wire: moment, before: before && copyFile(before), after: copyFile(file) };
    file.momentLog.push(internal);
    version.files.set(path, file);
    state.moments.set(momentId, internal);
    state.blobs.set(binarySha, [...bytes]);
    const materializeEnqueued = version.id === state.activeVersionId;
    const result: JsonObject = {
      object: this.fileObject(workspace, effectiveObjectId, now),
      snapshot: {
        objectId: effectiveObjectId,
        path,
        contentKind: "binary",
        text: "",
        sha256: binarySha,
        byteLength: bytes.length,
        updatedAtMs: now,
        latestMomentId: momentId,
      },
      moment: this.capMoment(moment),
      deduped: false,
      materializeEnqueued,
      materialized: materializeEnqueued,
      materializeOutcome: materializeEnqueued ? "applied" : "skipped",
    };
    this.recordReplay(state, requestId, params, result, replayFingerprint);
    return result;
  }

  private binaryWriteBlob(
    state: WorkspaceState,
    workspace: string,
    params: JsonObject,
    parsed: ParsedBinaryBlobWriteFields,
  ): JsonValue {
    const expectedSha = parsed.sha256.toLowerCase();
    const encoded = parsed.bytesBase64;
    if (!/^[0-9a-f]{64}$/.test(expectedSha)) throw new Error("invalid-input");
    // The blob handler validates origin, metadata and author before it decodes
    // or looks up the bytes (lib.rs versionedBinary.writeBlob: origin, metadata,
    // validated_author, then the decode), the opposite order from
    // versionedBinary.write, which decodes first. So a request wrong in both ways
    // answers for the metadata or author here and for the bytes there.
    // binaryWrite re-derives all three; these calls exist for the refusal order.
    requiredOrigin(params);
    this.momentMetadataFields(params);
    const bytes = encoded === undefined ? state.blobs.get(expectedSha) : [...decodeBase64(encoded)];
    if (bytes === undefined) throw new Error("file-not-found");
    if (encoded !== undefined && bytes.length > MAX_CAPTURE_BINARY_FILE_BYTES) {
      throw new Error("content-exceeds-capture-cap");
    }
    if (sha256(bytes) !== expectedSha) throw new Error("invalid-input");
    const writeParams: JsonObject = { ...params, bytesBase64: encodeBase64(bytes) };
    delete writeParams.sha256;
    const binaryParsed: ParsedBinaryWriteFields = {
      ...parsed,
      bytesBase64: encodeBase64(bytes),
    };
    return this.binaryWrite(state, workspace, writeParams, binaryParsed, true);
  }

  private textRename(
    state: WorkspaceState,
    workspace: string,
    params: JsonObject,
    parsed: ParsedTextRenameFields,
  ): JsonValue {
    const { versionId, requestId, nowMs } = parsed;
    const origin = requiredOrigin(params);
    const metadata = this.momentMetadataFields(params);
    const fromPath = normalizedEnginePath(parsed.fromPath, "addressable");
    const toAddressablePath = normalizedEnginePath(parsed.toPath, "addressable");
    const toPath = normalizedEnginePath(toAddressablePath, "storable");
    if (fromPath === toPath) throw new Error("invalid-path");
    const version = this.version(state, versionId);
    const momentId =
      requestId !== undefined
        ? this.generatedRequestId("moment", requestId, parsed.toPath)
        : `moment-${this.nextMomentId++}`;
    const fingerprint = this.renameFingerprint(
      workspace,
      { ...params, fromPath, toPath },
      origin,
      momentId,
    );
    const replay = this.replay(state, requestId, params, fingerprint);
    if (replay) return replay;
    const before = this.file(version, fromPath);
    const occupied = version.files.get(toPath);
    if (occupied && occupied.objectId !== before.objectId) {
      throw new Error("target-path-exists");
    }
    this.assertFreshMoment(state, momentId);
    const now = nowMs ?? this.clock++;
    const after: LoopbackFile = {
      ...copyFile(before),
      updatedAtMs: now,
      latestMomentId: momentId,
      metadataOrigin: origin,
    };
    const moment = this.makeMoment(
      version,
      toPath,
      momentId,
      "rename",
      after,
      before,
      now,
      metadata,
      fromPath,
    );
    const internal = {
      wire: moment,
      before: copyFile(before),
      after: copyFile(after),
      beforePath: fromPath,
    };
    after.momentLog.push(internal);
    version.files.delete(fromPath);
    version.files.set(toPath, after);
    state.moments.set(momentId, internal);
    const result: JsonObject = {
      object: this.fileObject(workspace, after.objectId, now),
      before: this.snapshotMetadata(workspace, version.id, fromPath, before),
      after: this.snapshotMetadata(workspace, version.id, toPath, after),
      moment: this.capMoment(moment),
      deduped: false,
    };
    this.recordReplay(state, requestId, params, result, fingerprint);
    return result;
  }

  private textDelete(
    state: WorkspaceState,
    workspace: string,
    params: JsonObject,
    parsed: ParsedTextDeleteFields,
  ): JsonValue {
    const { versionId, requestId, nowMs } = parsed;
    const origin = requiredOrigin(params);
    const metadata = this.momentMetadataFields(params);
    const path = normalizedEnginePath(parsed.path, "addressable");
    const version = this.version(state, versionId);
    const momentId =
      requestId !== undefined
        ? this.generatedRequestId("moment", requestId, parsed.path)
        : `moment-${this.nextMomentId++}`;
    const fingerprint = this.deleteFingerprint(workspace, { ...params, path }, origin, momentId);
    const replay = this.replay(state, requestId, params, fingerprint);
    if (replay) return replay;
    const before = this.file(version, path);
    if (
      params.expectedObjectId !== undefined &&
      params.expectedObjectId !== null &&
      before.objectId !== params.expectedObjectId
    )
      throw new Error("object-identity-mismatch");
    if (
      params.expectedSha256 !== undefined &&
      params.expectedSha256 !== null &&
      (before.binarySha ?? sha256(before.text ?? "")) !== params.expectedSha256
    )
      throw new Error("write-precondition-failed");
    if (
      (params.expectedPathClearSinceOrder !== undefined ||
        params.expectedPathClearObjectId !== undefined ||
        params.expectedPathClearHeadMomentId !== undefined) &&
      (params.expectedSha256 === undefined || params.expectedSha256 === null)
    ) {
      throw new Error("invalid-params");
    }
    this.assertPathClearSince(
      state,
      versionId,
      path,
      false,
      params,
      metadata.metadataCorrelationId,
    );
    this.assertFreshMoment(state, momentId);
    const now = nowMs ?? this.clock++;
    // The removed content, not an empty tombstone: a delete moment repeats it
    // on the after side (store.rs `delete_text_in_tx`, the `?8` params).
    const removed: LoopbackFile = {
      ...copyFile(before),
      updatedAtMs: now,
      latestMomentId: momentId,
      metadataOrigin: origin,
    };
    const moment = this.makeMoment(
      version,
      path,
      momentId,
      "delete",
      removed,
      before,
      now,
      metadata,
    );
    const internal = { wire: moment, before: copyFile(before) };
    state.moments.set(momentId, internal);
    version.files.delete(path);
    const result: JsonObject = {
      object: this.fileObject(workspace, before.objectId, now),
      before: this.snapshotMetadata(workspace, version.id, path, before),
      moment: this.capMoment(moment),
      deduped: false,
    };
    this.recordReplay(state, requestId, params, result, fingerprint);
    return result;
  }

  private textRollback(
    state: WorkspaceState,
    workspace: string,
    params: JsonObject,
    request: Request,
  ): JsonValue {
    const path = normalizedEnginePath(requiredString(params, "path", "rollback"), "addressable");
    const origin = requiredOrigin(params);
    const authorJson = this.writeAuthorFingerprint(params);
    const requestId = requestIdempotencyKey(request);
    const fingerprint = JSON.stringify({
      workspaceId: workspace,
      versionId: params.versionId,
      path,
      mutationMomentId: params.mutationMomentId,
      metadataOrigin: origin,
      authorJson,
    });
    const replay = this.replay(state, requestId, params, fingerprint);
    if (replay) {
      return {
        ...replay,
        materializeEnqueued: false,
        materialized: false,
        materializeOutcome: "skipped",
      };
    }
    const version = this.version(state, requiredString(params, "versionId", "rollback"));
    const mutationId = requiredString(params, "mutationMomentId", "rollback");
    const mutation = state.moments.get(mutationId);
    if (!mutation || mutation.wire.versionId !== version.id || mutation.wire.path !== path) {
      throw new Error("file-not-found");
    }
    const superseded = [...state.moments.values()].some(
      (candidate) =>
        candidate.wire.versionId === version.id &&
        candidate.wire.objectId === mutation.wire.objectId &&
        candidate.wire.momentOrder > mutation.wire.momentOrder,
    );
    if (superseded) throw new Error("invalid-input");
    const forkPointDependent = [...state.versions.values()].some(
      (candidate) =>
        candidate.kind === "named" &&
        candidate.forkVersionId === version.id &&
        candidate.forkMomentId === mutationId,
    );
    if (forkPointDependent) throw new Error("invalid-input");
    const materializeEnqueued =
      mutation.wire.operation === "write" &&
      mutation.wire.afterContentKind === "binary" &&
      version.id === state.activeVersionId;
    version.files.delete(path);
    const restorePath = mutation.wire.operation === "rename" ? (mutation.beforePath ?? path) : path;
    if (mutation.before) version.files.set(restorePath, copyFile(mutation.before));
    state.moments.delete(mutationId);
    // Daemon parity: the rolled-back mutation's request-ledger row is deleted
    // too, so a retry of its requestId re-executes instead of replaying.
    for (const [ledgerRequestId, entry] of state.replays) {
      const moment = entry.result.moment;
      if (
        moment !== null &&
        typeof moment === "object" &&
        !Array.isArray(moment) &&
        (moment as JsonObject).momentId === mutationId
      ) {
        state.replays.delete(ledgerRequestId);
      }
    }
    const result: JsonObject = {
      rolledBack: true,
      deduped: false,
      materializeEnqueued,
      materialized: materializeEnqueued,
      materializeOutcome: materializeEnqueued ? "applied" : "skipped",
    };
    this.recordReplay(state, requestId, params, result, fingerprint);
    return result;
  }

  private filesResolve(state: WorkspaceState, params: JsonObject): JsonValue {
    if (
      !Array.isArray(params.targets) ||
      params.targets.length > 128 ||
      utf8Length(JSON.stringify(params)) > 48 * 1024
    )
      throw new Error("files.resolve exceeds its target or byte cap");
    const versionId = optionalString(params, "versionId") ?? state.activeVersionId;
    if (versionId === undefined) throw new Error("workspace-not-found");
    const version = this.version(state, versionId);
    const results = params.targets.map((target) => {
      if (
        !target ||
        typeof target !== "object" ||
        Array.isArray(target) ||
        Object.keys(target).length !== 1
      )
        return { status: "invalid" };
      let entry: [string, LoopbackFile] | undefined;
      if ("path" in target && typeof target.path === "string") {
        let path: string;
        try {
          path = normalizedEnginePath(target.path, "addressable");
        } catch {
          return { status: "invalid" };
        }
        const file = version.files.get(path);
        if (file) entry = [path, file];
      } else if (
        "objectId" in target &&
        typeof target.objectId === "string" &&
        target.objectId.length > 0 &&
        utf8Length(target.objectId) <= 512
      ) {
        entry = [...version.files].find(([, file]) => file.objectId === target.objectId);
      } else return { status: "invalid" };
      return entry
        ? { status: "found", objectId: entry[1].objectId, path: entry[0] }
        : { status: "absent" };
    });
    const result = { versionId, results };
    return result;
  }

  private textList(state: WorkspaceState, params: JsonObject): JsonValue {
    const version = this.version(state, requiredString(params, "versionId", "list"));
    const afterPath = optionalString(params, "afterPath");
    const limit = Math.min(500, Math.max(1, optionalNumber(params, "limit") ?? 200));
    const files = [...version.files.entries()]
      .filter(([path]) => afterPath === undefined || path > afterPath)
      .sort(([left], [right]) => comparePaths(left, right));
    const page = files.slice(0, limit);
    return {
      files: page.map(([path, file]) => ({
        path,
        objectId: file.objectId,
        contentKind: file.contentKind,
        sha256:
          file.contentKind === "binary" ? (file.binarySha ?? sha256([])) : sha256(file.text ?? ""),
        byteLength:
          file.contentKind === "text" ? utf8Length(file.text ?? "") : (file.bytes?.length ?? 0),
        binarySha256: file.binarySha ?? null,
        updatedAtMs: file.updatedAtMs,
        latestMomentId: file.latestMomentId,
        metadataOrigin: file.metadataOrigin,
        // The loopback has no Y.Doc lineage of its own; a settle-owned path
        // is modelled by the ydoc loopback engine, not this one.
        hasYdocMarker: false,
      })),
      nextAfterPath: files.length > page.length ? (page.at(-1)?.[0] ?? null) : null,
    };
  }

  private binaryRead(state: WorkspaceState, params: JsonObject): JsonValue {
    const path = normalizedEnginePath(requiredString(params, "path", "binary read"), "addressable");
    const version = this.version(state, requiredString(params, "versionId", "binary read"));
    const file = version.files.get(path);
    if (!file) return null;
    if (file.contentKind !== "binary" || !file.bytes || !file.binarySha) {
      return null;
    }
    return file.bytes.length <= INBAND_LIMIT_BYTES
      ? {
          objectId: file.objectId,
          sha256: file.binarySha,
          byteLength: file.bytes.length,
          bytesBase64: encodeBase64(file.bytes),
        }
      : {
          objectId: file.objectId,
          sha256: file.binarySha,
          byteLength: file.bytes.length,
          bytesBase64: null,
          inbandLimitBytes: INBAND_LIMIT_BYTES,
        };
  }

  private binaryReadBlob(state: WorkspaceState, params: JsonObject): JsonValue {
    const digest = requiredString(params, "sha256", "readBlob").toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error("invalid-input");
    // Daemon parity: only workspace-REFERENCED digests are served — a rolled-
    // back mutation's orphaned bytes answer file-not-found like the daemon's
    // reference gate.
    const referenced =
      [...state.versions.values()].some((version) =>
        [...version.files.values()].some((file) => file.binarySha === digest),
      ) ||
      [...state.moments.values()].some(
        (moment) =>
          moment.wire.afterBinarySha256 === digest || moment.wire.beforeBinarySha256 === digest,
      );
    if (!referenced) throw new Error("file-not-found");
    const bytes = state.blobs.get(digest);
    if (!bytes) throw new Error("file-not-found");
    return bytes.length <= INBAND_LIMIT_BYTES
      ? { bytesBase64: encodeBase64(bytes) }
      : { bytesBase64: null, byteLength: bytes.length, inbandLimitBytes: INBAND_LIMIT_BYTES };
  }

  private createNamed(
    state: WorkspaceState,
    workspace: string,
    params: JsonObject,
    request: Request,
  ): JsonValue {
    const from = this.version(state, requiredString(params, "fromVersionId", "createNamed"));
    const name = requiredString(params, "name", "createNamed");
    const requestId = request.idempotencyKey ?? undefined;
    const fingerprint = JSON.stringify({
      name,
      fromVersionId: from.id,
    });
    const replay = this.replay(state, requestId, params, fingerprint, false);
    if (replay) return replay;
    if ([...state.versions.values()].some((version) => version.name === name)) {
      throw new Error("version-name-conflict");
    }
    const id = `version-${this.nextVersionId++}`;
    const version: LoopbackVersion = {
      id,
      workspaceId: workspace,
      kind: "named",
      name,
      createdAtMs: this.clock++,
      forkVersionId: from.id,
      forkMomentId: this.latestMomentId(state, from.id),
      files: new Map([...from.files].map(([path, file]) => [path, copyFile(file)])),
      textForkBase: new Map([...from.files].map(([path, file]) => [path, copyFile(file)])),
      secrets: new Map(from.secrets),
      secretForkBase: new Map(from.secrets),
    };
    state.versions.set(id, version);
    const result = this.versionJson(version);
    this.recordReplay(state, requestId, params, result, fingerprint);
    return result;
  }

  private versionsList(state: WorkspaceState, params: JsonObject): JsonValue {
    const afterVersionId = optionalString(params, "afterVersionId");
    const includeArchived = params.includeArchived === true;
    const versions = [...state.versions.values()]
      .filter((version) => includeArchived || version.archivedAtMs === undefined)
      .sort(
        (left, right) =>
          left.createdAtMs - right.createdAtMs ||
          left.name.localeCompare(right.name) ||
          left.id.localeCompare(right.id),
      );
    const afterIndex =
      afterVersionId === undefined
        ? -1
        : versions.findIndex((version) => version.id === afterVersionId);
    const page = afterIndex >= 0 ? versions.slice(afterIndex + 1) : versions;
    return {
      versions: page.map((version) => ({
        versionId: version.id,
        kind: version.kind,
        name: version.name,
        createdAtMs: version.createdAtMs,
        archivedAtMs: version.archivedAtMs ?? null,
        forkVersionId: version.forkVersionId ?? null,
        forkMomentId: version.forkMomentId ?? null,
      })),
      nextAfterVersionId: null,
    };
  }

  private setActive(state: WorkspaceState, params: JsonObject): JsonValue {
    const version = this.version(state, requiredString(params, "versionId", "setActive"));
    if (version.archivedAtMs !== undefined) throw new Error("version-archived");
    state.activeVersionId = version.id;
    state.versioned = true;
    return this.versionJson(version);
  }

  private setArchived(state: WorkspaceState, params: JsonObject): JsonValue {
    const version = this.version(state, requiredString(params, "versionId", "setArchived"));
    if (version.kind === "main") throw new Error("version-is-main");
    if (params.archived !== true) delete version.archivedAtMs;
    else if (version.id === state.activeVersionId) throw new Error("version-is-active");
    else version.archivedAtMs ??= this.clock++;
    return this.versionJson(version);
  }

  private mergeNamed(source: LoopbackVersion, target: LoopbackVersion) {
    if (source.kind === "named" && source.forkVersionId === target.id) return source;
    if (target.kind === "named" && target.forkVersionId === source.id) return target;
    return undefined;
  }

  private mergeBaseOf(named: LoopbackVersion, path: string) {
    return named.mergeBase?.has(path) ? named.mergeBase.get(path) : named.textForkBase.get(path);
  }

  private comparisonRecord(
    workspace: string,
    path: string,
    target: LoopbackVersion,
    source: LoopbackVersion,
  ): JsonObject {
    const incoming = source.files.get(path);
    const current = target.files.get(path);
    const named = this.mergeNamed(source, target);
    const base = named ? this.mergeBaseOf(named, path) : source.textForkBase.get(path);
    const status = this.filesEqual(current, incoming)
      ? "same"
      : this.filesEqual(current, base)
        ? "incoming-changed"
        : this.filesEqual(incoming, base)
          ? "current-changed"
          : "diverged";
    return {
      workspaceId: workspace,
      path,
      targetVersionId: target.id,
      sourceVersionId: source.id,
      base: base ? this.comparisonState(workspace, source.id, path, base) : null,
      current: current ? this.comparisonState(workspace, target.id, path, current) : null,
      incoming: incoming ? this.comparisonState(workspace, source.id, path, incoming) : null,
      status,
    };
  }

  private compare(state: WorkspaceState, workspace: string, params: JsonObject): JsonValue {
    const path = requiredString(params, "path", "compare");
    validateRustPathFloor(path);
    const source = this.version(state, requiredString(params, "sourceVersionId", "compare"));
    const target = this.version(state, requiredString(params, "targetVersionId", "compare"));
    return this.comparisonRecord(workspace, path, target, source);
  }

  private merge(
    state: WorkspaceState,
    workspace: string,
    params: JsonObject,
    request: Request,
  ): JsonValue {
    const origin = requiredOrigin(params);
    // Before every replay/dedup/unchanged return — see metadataField.
    const metadata = this.momentMetadataFields(params);
    const requestId = requestIdempotencyKey(request);
    const sourceVersionId = requiredString(params, "sourceVersionId", "merge");
    const targetVersionId = requiredString(params, "targetVersionId", "merge");
    const path = requiredString(params, "path", "merge");
    // Rust merge validates the addressable-path classification without
    // normalizing the lookup key. Run that check before generated ids and
    // request replay, then keep the caller's raw path below.
    normalizedEnginePath(path, "addressable");
    const objectId =
      requestId !== undefined
        ? this.generatedRequestId("object", requestId, path)
        : `object-${this.nextObjectId++}`;
    const momentId =
      requestId !== undefined
        ? this.generatedRequestId("moment", requestId, path)
        : `moment-${this.nextMomentId++}`;
    const conflictId =
      requestId !== undefined
        ? this.generatedRequestId("conflict", requestId, path)
        : `conflict-${this.nextMomentId++}`;
    const fingerprint = this.mergeFingerprint(
      workspace,
      params,
      origin,
      objectId,
      momentId,
      conflictId,
    );
    const replay = this.replay(state, requestId, params, fingerprint);
    if (replay) {
      return {
        ...replay,
        materializeEnqueued: false,
        materialized: false,
        materializeOutcome: "skipped",
      };
    }
    const source = this.version(state, sourceVersionId);
    const target = this.version(state, targetVersionId);
    if (source.archivedAtMs !== undefined || target.archivedAtMs !== undefined) {
      throw new Error("version-archived");
    }
    const named = this.mergeNamed(source, target);
    if (!named) throw new Error("fork-base-not-found");
    const incoming = source.files.get(path);
    const current = target.files.get(path);
    const base = this.mergeBaseOf(named, path);
    const comparison = this.comparisonRecord(workspace, path, target, source);
    // The fast-forward writes a side through the text seam, so both live sides
    // must be text. The base does not gate it: a binary base can never
    // compare equal to a text current. The line merge below reads all three, and
    // its own kind check keeps a binary ancestor out.
    const liveSidesBinary = incoming?.contentKind === "binary" || current?.contentKind === "binary";
    if (this.filesEqual(incoming, current)) {
      if (!this.filesEqual(incoming, base)) {
        (named.mergeBase ??= new Map()).set(path, incoming && copyFile(incoming));
      }
      const result: JsonObject = {
        status: "unchanged",
        reason: "already-same",
        comparison,
        deduped: false,
        materializeEnqueued: false,
        materialized: false,
        materializeOutcome: "skipped",
      };
      this.recordReplay(state, requestId, params, result, fingerprint);
      return result;
    }
    if (this.filesEqual(incoming, base)) {
      const result: JsonObject = {
        status: "unchanged",
        reason: "source-unchanged",
        comparison,
        deduped: false,
        materializeEnqueued: false,
        materialized: false,
        materializeOutcome: "skipped",
      };
      this.recordReplay(state, requestId, params, result, fingerprint);
      return result;
    }
    let textToWrite = incoming?.text;
    // A source-only binary change fast-forwards through the binary seam:
    // current equals base by content ADDRESS (a binary side never compares
    // equal to a text one), so only the source moved. A removal keeps its
    // conflict — that seam is the text delete.
    const binaryFastForward = incoming?.contentKind === "binary" && this.filesEqual(current, base);
    if (!binaryFastForward && (liveSidesBinary || !this.filesEqual(current, base))) {
      const cleanMerge =
        base?.contentKind === "text" &&
        current?.contentKind === "text" &&
        incoming?.contentKind === "text"
          ? mergeMarkdown(base.text ?? "", current.text ?? "", incoming.text ?? "")
          : { status: "conflict" as const };
      if (cleanMerge.status === "merged") {
        if (cleanMerge.text === current?.text) {
          const result: JsonObject = {
            status: "unchanged",
            reason: "already-same",
            comparison,
            deduped: false,
            materializeEnqueued: false,
            materialized: false,
            materializeOutcome: "skipped",
          };
          this.recordReplay(state, requestId, params, result, fingerprint);
          return result;
        }
        textToWrite = cleanMerge.text;
      } else {
        const result: JsonObject = {
          status: "conflict",
          conflictId,
          comparison,
          deduped: false,
          materializeEnqueued: false,
          materialized: false,
          materializeOutcome: "skipped",
        };
        this.recordReplay(state, requestId, params, result, fingerprint);
        return result;
      }
    }
    (named.mergeBase ??= new Map()).set(path, incoming && copyFile(incoming));
    const materializeEnqueued = target.id === state.activeVersionId;
    if (!incoming) {
      const before = this.file(target, path);
      const now = optionalNumber(params, "nowMs") ?? this.clock++;
      // The removed content, as the delete moment's after side (see the delete
      // handler above).
      const removed: LoopbackFile = {
        ...copyFile(before),
        updatedAtMs: now,
        latestMomentId: momentId,
        metadataOrigin: origin,
      };
      const moment = this.makeMoment(
        target,
        path,
        momentId,
        "delete",
        removed,
        before,
        now,
        metadata,
      );
      const internal: InternalMoment = { wire: moment, before: copyFile(before) };
      target.files.delete(path);
      state.moments.set(momentId, internal);
      const result: JsonObject = {
        status: "merged",
        writeKind: "delete",
        object: this.fileObject(workspace, before.objectId, now),
        before: this.snapshotMetadata(workspace, target.id, path, before),
        moment: this.capMoment(moment),
        comparison,
        deduped: false,
        materializeEnqueued,
        materialized: materializeEnqueued,
        materializeOutcome: materializeEnqueued ? "applied" : "skipped",
      };
      this.recordReplay(state, requestId, params, result, fingerprint);
      return result;
    }
    const before = target.files.get(path);
    const now = optionalNumber(params, "nowMs") ?? this.clock++;
    const copied: LoopbackFile = {
      ...copyFile(incoming),
      text: textToWrite,
      // Daemon parity: a path that already exists in the target keeps its
      // object identity; the source id binds only new target paths.
      objectId: before?.objectId ?? objectId,
      updatedAtMs: now,
      latestMomentId: momentId,
      metadataOrigin: origin,
    };
    const moment = this.makeMoment(target, path, momentId, "write", copied, before, now, metadata);
    const internal: InternalMoment = {
      wire: moment,
      before: before && copyFile(before),
      after: copyFile(copied),
    };
    copied.momentLog.push(internal);
    target.files.set(path, copied);
    state.moments.set(momentId, internal);
    const result: JsonObject = {
      status: "merged",
      writeKind: copied.contentKind === "binary" ? "binary-write" : "write",
      object: this.fileObject(workspace, copied.objectId, now),
      snapshot: this.snapshotMetadata(workspace, target.id, path, copied),
      moment: this.capMoment(moment),
      comparison,
      deduped: false,
      materializeEnqueued,
      materialized: materializeEnqueued,
      materializeOutcome: materializeEnqueued ? "applied" : "skipped",
    };
    this.recordReplay(state, requestId, params, result, fingerprint);
    return result;
  }

  private compareFiles(state: WorkspaceState, params: JsonObject): JsonValue {
    const source = this.version(state, requiredString(params, "sourceVersionId", "compareFiles"));
    const target = this.version(state, requiredString(params, "targetVersionId", "compareFiles"));
    const afterPath = optionalString(params, "afterPath");
    const driftNamed =
      params.includeBaseDrift === true ? this.mergeNamed(source, target) : undefined;
    const paths = [
      ...new Set([
        ...source.files.keys(),
        ...target.files.keys(),
        ...(driftNamed ? driftNamed.textForkBase.keys() : []),
        ...(driftNamed?.mergeBase ? driftNamed.mergeBase.keys() : []),
      ]),
    ]
      .filter((path) => afterPath === undefined || path > afterPath)
      .sort(comparePaths);
    const scannedPaths = paths.slice(0, COMPARE_PAGE_SIZE);
    const changes = scannedPaths.flatMap((path) => {
      const sourceFile = source.files.get(path);
      const targetFile = target.files.get(path);
      if (this.filesEqual(sourceFile, targetFile)) {
        if (!driftNamed || this.filesEqual(sourceFile, this.mergeBaseOf(driftNamed, path))) {
          return [];
        }
        const entry: JsonObject = { path, status: "modified" };
        if (sourceFile?.contentKind === "binary") entry.binary = true;
        return [entry];
      }
      const status: VersionChangeStatus = !targetFile
        ? "added"
        : !sourceFile
          ? "deleted"
          : "modified";
      const entry: JsonObject = { path, status };
      if (sourceFile?.contentKind === "binary" || targetFile?.contentKind === "binary")
        entry.binary = true;
      return [entry];
    });
    let included = changes.length;
    const budget = Math.max(1, optionalNumber(params, "byteBudget") ?? Number.MAX_SAFE_INTEGER);
    // Daemon parity: the byte-budget cut has a progress guarantee — the first
    // row always ships under a tiny budget (only the hard frame cap refuses).
    while (included > 1 && Buffer.byteLength(JSON.stringify(changes.slice(0, included))) > budget)
      included -= 1;
    const entries = changes.slice(0, included);
    const nextCursor =
      included < changes.length
        ? ((entries.at(-1)?.path as string | undefined) ?? null)
        : scannedPaths.length === COMPARE_PAGE_SIZE
          ? (scannedPaths.at(-1) ?? null)
          : null;
    return { entries, nextCursor };
  }

  // Parsed before any no-op check or mutation. `optionalString` throws on a
  // non-string, and evaluating it inside the makeSecretMoment call meant the
  // secret had already changed while the caller got a refusal and no moment —
  // the daemon refuses a malformed request atomically, before touching state.
  private secretMomentMetadata(params: JsonObject): {
    summary: string | null;
    correlationId: string | null;
  } {
    // Same validation as every other write path; secret moments just spell
    // "absent" as null rather than by omitting the field.
    return {
      summary: metadataField(params, "summary") ?? null,
      correlationId: metadataField(params, "correlationId") ?? null,
    };
  }

  private secretWrite(
    state: WorkspaceState,
    workspace: string,
    params: JsonObject,
    parsed: ParsedSecretWriteFields,
  ): JsonValue {
    const { versionId, text, momentId } = parsed;
    if (utf8Length(text) > MAX_SECRET_FILE_BYTES) {
      throw new Error("content-exceeds-inband-cap");
    }
    const origin = requiredOrigin(params);
    const metadata = this.secretMomentMetadata(params);
    const path = normalizedSecretPath(parsed.path);
    const version = state.versions.get(versionId);
    if (!version) throw new Error("invalid-version");
    validateSecretMomentId(momentId);
    const before = version.secrets.get(path);
    if (before === text) return { changed: false, moment: null };
    this.assertFreshSecretMoment(state, momentId);
    version.secrets.set(path, text);
    const wire = this.makeSecretMoment(
      workspace,
      version.id,
      path,
      momentId,
      "write",
      origin,
      metadata.summary,
      metadata.correlationId,
    );
    state.secretMoments.set(momentId, { wire, before, after: text });
    return { changed: true, moment: wire };
  }

  private secretList(state: WorkspaceState, params: JsonObject): JsonValue {
    const versionId = requiredString(params, "versionId", "secret list");
    const version = state.versions.get(versionId);
    if (!version) throw new Error("invalid-version");
    const afterPath = optionalString(params, "afterPath");
    const limit = Math.min(500, Math.max(1, optionalNumber(params, "limit") ?? 200));
    const entries = [...version.secrets.entries()]
      .filter(([path]) => afterPath === undefined || path > afterPath)
      .sort(([left], [right]) => left.localeCompare(right));
    const page = entries.slice(0, limit);
    return {
      secrets: page.map(([path, text]) => {
        const moment = this.latestSecretMoment(state, version.id, path, text);
        return {
          path,
          byteLength: utf8Length(text),
          updatedAtMs: moment.recordedAtMs,
          latestMomentId: moment.id,
        };
      }),
      nextAfterPath: entries.length > page.length ? (page.at(-1)?.[0] ?? null) : null,
    };
  }

  private secretMaterialize(state: WorkspaceState, params: JsonObject): JsonValue {
    const path = normalizedSecretPath(requiredString(params, "path", "secret materialize"));
    const versionId = requiredString(params, "versionId", "secret materialize");
    const version = state.versions.get(versionId);
    if (!version) throw new Error("invalid-version");
    const text = version.secrets.get(path);
    if (text === undefined) return null;
    const byteLength = utf8Length(text);
    return byteLength <= MAX_SECRET_FILE_BYTES
      ? { text }
      : { text: null, byteLength, inbandLimitBytes: MAX_SECRET_FILE_BYTES };
  }

  private secretDelete(
    state: WorkspaceState,
    workspace: string,
    params: JsonObject,
    parsed: ParsedSecretDeleteFields,
  ): JsonValue {
    const { versionId, momentId } = parsed;
    const origin = requiredOrigin(params);
    const metadata = this.secretMomentMetadata(params);
    validateSecretMomentId(momentId);
    const path = normalizedSecretPath(parsed.path);
    const version = state.versions.get(versionId);
    if (!version) throw new Error("invalid-version");
    const before = version.secrets.get(path);
    if (before === undefined) return { moment: null };
    this.assertFreshSecretMoment(state, momentId);
    version.secrets.delete(path);
    const wire = this.makeSecretMoment(
      workspace,
      version.id,
      path,
      momentId,
      "delete",
      origin,
      metadata.summary,
      metadata.correlationId,
    );
    state.secretMoments.set(momentId, { wire, before });
    return { moment: wire };
  }

  private secretFork(state: WorkspaceState, params: JsonObject): JsonValue {
    const from = this.version(state, requiredString(params, "fromVersionId", "secret fork"));
    const to = this.version(state, requiredString(params, "toVersionId", "secret fork"));
    to.secrets = new Map(from.secrets);
    to.secretForkBase = new Map(from.secrets);
    return {};
  }

  private secretCompare(state: WorkspaceState, params: JsonObject): JsonValue {
    const source = this.version(state, requiredString(params, "sourceVersionId", "secret compare"));
    const target = this.version(state, requiredString(params, "targetVersionId", "secret compare"));
    const after = optionalString(params, "afterPath");
    const limit = Math.min(500, Math.max(1, optionalNumber(params, "limit") ?? 200));
    const driftNamed =
      params.includeBaseDrift === true ? this.mergeNamed(source, target) : undefined;
    const baseOf = (path: string) =>
      driftNamed?.secretMergeBase?.has(path)
        ? driftNamed.secretMergeBase.get(path)
        : driftNamed?.secretForkBase.get(path);
    const paths = [
      ...new Set([
        ...source.secrets.keys(),
        ...target.secrets.keys(),
        ...(driftNamed ? driftNamed.secretForkBase.keys() : []),
        ...(driftNamed?.secretMergeBase ? driftNamed.secretMergeBase.keys() : []),
      ]),
    ]
      .filter((path) => after === undefined || path > after)
      .filter((path) => {
        const s = source.secrets.get(path);
        const t = target.secrets.get(path);
        return s !== t || (driftNamed !== undefined && s !== baseOf(path));
      })
      .sort();
    const page = paths.slice(0, limit);
    return {
      entries: page.map((path) => ({
        path,
        status:
          !target.secrets.has(path) && source.secrets.has(path)
            ? "added"
            : target.secrets.has(path) && !source.secrets.has(path)
              ? "deleted"
              : "modified",
      })),
      nextAfterPath: paths.length > page.length ? (page.at(-1) ?? null) : null,
    };
  }

  private secretApply(state: WorkspaceState, workspace: string, params: JsonObject): JsonValue {
    const rawPath = requiredString(params, "path", "secret apply");
    const momentId = requiredString(params, "momentId", "secret apply");
    const origin = requiredOrigin(params);
    // Above both version lookups, which is safe here because `state.versions.get`
    // only reads — the handlers use `mutationVersion`, which creates.
    const { summary, correlationId } = this.secretMomentMetadata(params);
    const source = state.versions.get(requiredString(params, "sourceVersionId", "secret apply"));
    const target = state.versions.get(requiredString(params, "targetVersionId", "secret apply"));
    if (!source || !target) throw new Error("invalid-version");
    if (source.archivedAtMs !== undefined || target.archivedAtMs !== undefined) {
      throw new Error("version-archived");
    }
    validateSecretMomentId(momentId);
    const path = normalizedSecretPath(rawPath);
    const named = this.mergeNamed(source, target);
    if (!named) throw new Error("fork-base-not-found");
    const before = target.secrets.get(path);
    const after = source.secrets.get(path);
    const base = named.secretMergeBase?.has(path)
      ? named.secretMergeBase.get(path)
      : named.secretForkBase.get(path);
    const diverged = named === target && after !== base && before !== after && before !== base;
    if (after !== base && !diverged) (named.secretMergeBase ??= new Map()).set(path, after);
    if (before === after || after === base || diverged) {
      return { changed: false, moment: null, diverged };
    }
    this.assertFreshSecretMoment(state, momentId);
    if (after === undefined) target.secrets.delete(path);
    else target.secrets.set(path, after);
    const operation = after === undefined ? "delete" : "write";
    const wire = this.makeSecretMoment(
      workspace,
      target.id,
      path,
      momentId,
      operation,
      origin,
      summary,
      correlationId,
    );
    state.secretMoments.set(momentId, { wire, before, after });
    return { changed: true, moment: wire, diverged: false };
  }

  private secretRestore(state: WorkspaceState, workspace: string, params: JsonObject): JsonValue {
    const rawPath = requiredString(params, "path", "secret restore");
    const beforeMomentId = requiredString(params, "beforeMomentId", "secret restore");
    const momentId = requiredString(params, "momentId", "secret restore");
    // Origin then metadata, both before any state is read — the daemon's order
    // (secrets_restore: validated_origin, validate_metadata_fields, then the
    // source-moment lookup). Origin is required on this request: the daemon takes
    // it as a non-Option field, so a restore without one is refused. The fake used
    // to ignore params.origin entirely and hardcode "restore" below, which made it
    // accept requests production rejects while a comment here claimed the ordering
    // was matched.
    const origin = requiredOrigin(params);
    const metadata = this.secretMomentMetadata(params);
    validateSecretMomentId(beforeMomentId);
    validateSecretMomentId(momentId);
    const path = normalizedSecretPath(rawPath);
    const sourceMoment = state.secretMoments.get(beforeMomentId);
    if (!sourceMoment) throw new Error("moment-not-found");
    if (sourceMoment.wire.path !== path) throw new Error("invalid-input");
    const version = this.version(state, sourceMoment.wire.versionId);
    const prior = version.secrets.get(path);
    if (prior === sourceMoment.before) {
      return {
        restored: sourceMoment.before === undefined ? "deleted" : "text",
        restoredMomentId: beforeMomentId,
        path,
      };
    }
    this.assertFreshSecretMoment(state, momentId);
    if (sourceMoment.before === undefined) version.secrets.delete(path);
    else version.secrets.set(path, sourceMoment.before);
    const operation = sourceMoment.before === undefined ? "delete" : "write";
    const wire = this.makeSecretMoment(
      workspace,
      version.id,
      path,
      momentId,
      operation,
      origin,
      metadata.summary,
      metadata.correlationId,
    );
    state.secretMoments.set(momentId, { wire, before: prior, after: sourceMoment.before });
    return {
      restored: sourceMoment.before === undefined ? "deleted" : "text",
      restoredMomentId: momentId,
      path,
    };
  }

  private secretMomentsList(state: WorkspaceState, params: JsonObject): JsonValue {
    const rawPath = optionalString(params, "path");
    const path = rawPath === undefined ? undefined : normalizedSecretPath(rawPath);
    const versionId = optionalString(params, "versionId");
    // Daemon parity: a present but unknown versionId refuses invalid-version
    // (require_version inside the keyless domain query) instead of answering
    // an empty page.
    if (versionId !== undefined && !state.versions.has(versionId)) {
      throw new Error("invalid-version");
    }
    const before = optionalNumber(params, "beforeMomentOrder");
    const limit = Math.min(500, Math.max(1, optionalNumber(params, "limit") ?? 200));
    const filtered = [...state.secretMoments.values()]
      .map((moment) => moment.wire)
      .filter(
        (moment) =>
          (versionId === undefined || moment.versionId === versionId) &&
          (path === undefined || moment.path === path),
      )
      .filter((moment) => before === undefined || moment.momentOrder < before)
      .sort((left, right) => right.momentOrder - left.momentOrder);
    const page = filtered.slice(0, limit);
    return {
      moments: page,
      nextBeforeMomentOrder:
        filtered.length > page.length ? (page.at(-1)?.momentOrder ?? null) : null,
    };
  }

  private secretMomentsGet(state: WorkspaceState, params: JsonObject): JsonValue {
    return (
      state.secretMoments.get(requiredString(params, "momentId", "secret moment get"))?.wire ?? null
    );
  }

  private momentsList(state: WorkspaceState, params: JsonObject): MomentsListResult {
    const versionId = optionalString(params, "versionId");
    const objectId = optionalString(params, "objectId");
    const before = optionalNumber(params, "beforeMomentOrder");
    // The daemon's moments.list caps at 500 and lets the DOMAIN refuse a
    // non-positive limit (oracle normalizeMomentListLimit contract);
    // secrets.moments.list clamps instead — endpoint-specific on purpose.
    const requestedLimit = optionalNumber(params, "limit");
    if (requestedLimit !== undefined && requestedLimit < 1) {
      throw new Error("invalid-input");
    }
    const limit = Math.min(500, requestedLimit ?? 200);
    if (versionId !== undefined && !state.versions.has(versionId)) {
      throw new Error("version-not-found");
    }
    const all = [...state.moments.values()]
      .map((moment) => moment.wire)
      .filter((moment) => versionId === undefined || moment.versionId === versionId)
      .filter((moment) => objectId === undefined || moment.objectId === objectId)
      .sort((left, right) => right.momentOrder - left.momentOrder);
    const filtered = all.filter((moment) => before === undefined || moment.momentOrder < before);
    const metadataOnly = params.metadataOnly === true;
    const page = filtered.slice(0, limit);
    return {
      moments: page.map((moment) => {
        const capped = this.capMoment(moment);
        return metadataOnly ? { ...capped, afterText: null, beforeText: null } : capped;
      }),
      nextBeforeMomentOrder:
        filtered.length > page.length ? (page.at(-1)?.momentOrder ?? null) : null,
      latestMomentOrder: all[0]?.momentOrder ?? -1,
    };
  }

  private momentsGet(state: WorkspaceState, params: JsonObject): JsonValue {
    const moment = state.moments.get(requiredString(params, "momentId", "moment get"));
    return moment ? this.capMoment(moment.wire) : null;
  }

  // As in the daemon's request ledger, a request binds to the one moment its
  // recorded result names.
  private publicationApplied(state: WorkspaceState, params: JsonObject): boolean {
    const momentId = requiredString(params, "momentId", "publication applied");
    const recorded = state.replays.get(requiredString(params, "requestId", "publication applied"));
    const moment = recorded?.result.moment;
    return (
      recorded?.published === true &&
      state.moments.has(momentId) &&
      typeof moment === "object" &&
      moment !== null &&
      !Array.isArray(moment) &&
      moment.momentId === momentId
    );
  }

  private historyPage(state: WorkspaceState, params: JsonObject): JsonValue {
    const versionId = optionalString(params, "versionId") ?? state.activeVersionId;
    if (!state.versioned || versionId === undefined) throw new Error("workspace-not-found");
    const objectId = optionalString(params, "objectId") ?? null;
    const operationId = optionalString(params, "operationId") ?? null;
    const pathPrefix = optionalString(params, "pathPrefix") ?? null;
    if (
      objectId === "" ||
      (pathPrefix !== null &&
        (objectId !== null || operationId !== null || !isHistoryPathPrefix(pathPrefix)))
    )
      throw new Error("invalid-input");
    const matchesPrefix = (path: string | null | undefined) =>
      pathPrefix === null ||
      (typeof path === "string" && (path === pathPrefix || path.startsWith(`${pathPrefix}/`)));
    const limit = Math.max(1, Math.min(50, optionalNumber(params, "limit") ?? 50));
    const versionText = [...state.moments.values()]
      .map((m) => m.wire)
      .filter((m) => m.versionId === versionId);
    const text = versionText.filter(
      (m) =>
        (objectId === null || m.objectId === objectId) &&
        (operationId === null || m.metadataCorrelationId === operationId) &&
        (pathPrefix === null || matchesPrefix(m.path) || matchesPrefix(m.beforePath)),
    );
    const versionProtected = [...state.secretMoments.values()]
      .map((m) => m.wire)
      .filter((m) => m.versionId === versionId);
    const scopedNoProtected = objectId !== null || operationId !== null;
    const scopedNoMarkers = scopedNoProtected || pathPrefix !== null;
    const protectedRows = scopedNoProtected
      ? []
      : versionProtected.filter((m) => matchesPrefix(m.path));
    const versions = [...state.versions.values()].map(
      (v) => this.versionJson(v) as unknown as VersionRecord,
    );
    const textFenceRows =
      objectId !== null ? versionText.filter((m) => m.objectId === objectId) : versionText;
    const startCursor: HistoryCursor = (params.cursor as HistoryCursor | undefined) ?? {
      format: 1,
      engineUuid: this.engineUuid,
      workspaceId: versions[0]!.workspaceId,
      versionId,
      objectId,
      operationId,
      pathPrefix,
      textFence: Math.max(-1, ...textFenceRows.map((m) => m.momentOrder)),
      protectedFence: scopedNoProtected
        ? -1
        : Math.max(-1, ...versionProtected.map((m) => m.momentOrder)),
      markerFence: scopedNoMarkers ? -1 : versions.length,
      text: null,
      protected: null,
      marker: null,
    };
    const validPosition = (position: HistoryCursor["text"], fence: number) =>
      position === null || (position.momentOrder >= 0 && position.momentOrder <= fence);
    const protectedStreamsEmpty =
      !scopedNoProtected || (startCursor.protectedFence === -1 && startCursor.protected === null);
    const markerStreamsEmpty =
      !scopedNoMarkers || (startCursor.markerFence === -1 && startCursor.marker === null);
    if (
      startCursor.format !== 1 ||
      startCursor.engineUuid !== this.engineUuid ||
      startCursor.workspaceId !== versions[0]!.workspaceId ||
      startCursor.versionId !== versionId ||
      startCursor.objectId !== objectId ||
      startCursor.operationId !== operationId ||
      startCursor.pathPrefix !== pathPrefix ||
      startCursor.textFence < -1 ||
      startCursor.protectedFence < -1 ||
      startCursor.markerFence < -1 ||
      !validPosition(startCursor.text, startCursor.textFence) ||
      !validPosition(startCursor.protected, startCursor.protectedFence) ||
      !protectedStreamsEmpty ||
      !markerStreamsEmpty
    )
      throw new Error("invalid-input");
    const cursor = structuredClone(startCursor);
    const afterPosition = (
      m: { recordedAtMs: number; momentOrder: number },
      p: HistoryCursor["text"],
    ) =>
      p === null ||
      m.recordedAtMs < p.recordedAtMs ||
      (m.recordedAtMs === p.recordedAtMs && m.momentOrder < p.momentOrder);
    const rows = [
      ...text
        .filter((m) => m.momentOrder <= cursor.textFence && afterPosition(m, cursor.text))
        .map((m) => ({
          time: m.recordedAtMs,
          kind: 0,
          order: m.momentOrder,
          id: m.momentId,
          value: m,
        })),
      ...protectedRows
        .filter((m) => m.momentOrder <= cursor.protectedFence && afterPosition(m, cursor.protected))
        .map((m) => ({ time: m.recordedAtMs, kind: 1, order: m.momentOrder, id: m.id, value: m })),
      ...versions
        .slice(0, Math.max(0, cursor.markerFence))
        .filter(
          (v) =>
            cursor.marker === null ||
            v.createdAtMs < cursor.marker.createdAtMs ||
            (v.createdAtMs === cursor.marker.createdAtMs && v.id < cursor.marker.versionId),
        )
        .map((v) => ({ time: v.createdAtMs, kind: 2, order: 0, id: v.id, value: v })),
    ].sort(
      (a, b) =>
        b.time - a.time ||
        a.kind - b.kind ||
        b.order - a.order ||
        (a.id > b.id ? -1 : a.id < b.id ? 1 : 0),
    );
    const moments: JsonValue[] = [],
      protectedMoments: JsonValue[] = [],
      versionMarkers: JsonValue[] = [];
    let used = 0,
      included = 0;
    for (const row of rows) {
      let value: JsonValue = row.value;
      if (row.kind === 0) {
        const m = row.value as MomentRecord;
        value = {
          beforePath: m.beforePath ?? null,
          ...Object.fromEntries(
            [
              "momentOrder",
              "momentId",
              "versionId",
              "objectId",
              "path",
              "beforePath",
              "recordedAtMs",
              "operation",
              "afterContentKind",
              "afterByteLength",
              "metadataOrigin",
              "metadataSummary",
              "metadataCorrelationId",
              "authors",
              "syncRecordOnly",
            ]
              .filter((k) => k in m)
              .map((k) => [k, (m as unknown as JsonObject)[k]!]),
          ),
        } as JsonObject;
      }
      const bytes = utf8Length(JSON.stringify(value));
      if (included >= limit || (included > 0 && used + bytes > 256 * 1024)) break;
      used += bytes;
      included++;
      if (row.kind === 0) {
        moments.push(value);
        cursor.text = { recordedAtMs: row.time, momentOrder: row.order };
      } else if (row.kind === 1) {
        protectedMoments.push(value);
        cursor.protected = { recordedAtMs: row.time, momentOrder: row.order };
      } else {
        versionMarkers.push(value);
        cursor.marker = { createdAtMs: row.time, versionId: row.id };
      }
    }
    return {
      activeVersion: this.versionJson(this.version(state, state.activeVersionId!)),
      moments,
      protectedMoments,
      versionMarkers,
      startCursor,
      nextCursor: included < rows.length ? cursor : null,
      latestMomentOrder: startCursor.textFence,
    };
  }

  private workspace(id: string): WorkspaceState {
    let state = this.workspaces.get(id);
    if (!state) {
      state = {
        versioned: false,
        versions: new Map(),
        moments: new Map(),
        secretMoments: new Map(),
        blobs: new Map(),
        replays: new Map(),
      };
      this.workspaces.set(id, state);
    }
    return state;
  }

  private ensureMain(state: WorkspaceState, workspace: string): LoopbackVersion {
    const existing = state.versions.get("main");
    if (existing) {
      state.versioned = true;
      state.activeVersionId ??= existing.id;
      return existing;
    }
    const main: LoopbackVersion = {
      id: "main",
      workspaceId: workspace,
      kind: "main",
      name: "Main",
      createdAtMs: this.clock++,
      files: new Map(),
      textForkBase: new Map(),
      secrets: new Map(),
      secretForkBase: new Map(),
    };
    state.versions.set(main.id, main);
    state.versioned = true;
    state.activeVersionId = main.id;
    return main;
  }

  // Call only after the handler completes daemon-parity validation. This may
  // create `main`; a refused mutation must leave `versions.list` empty.
  private mutationVersion(
    state: WorkspaceState,
    workspace: string,
    versionId: string,
  ): LoopbackVersion {
    if (versionId === "main" && !state.versions.has(versionId)) {
      return this.ensureMain(state, workspace);
    }
    return this.version(state, versionId);
  }

  private version(state: WorkspaceState, id: string): LoopbackVersion {
    const version = state.versions.get(id);
    // The engine's code, verbatim. A prose message here ("version not found")
    // read as a refusal but matched no domain code, so it looked correct and
    // translated to nothing.
    if (!version) throw new Error("version-not-found");
    return version;
  }

  private file(version: LoopbackVersion, path: string): LoopbackFile {
    const file = version.files.get(path);
    if (!file) throw new Error("file-not-found");
    return file;
  }

  private requireWorkspaceHandle(request: Request): string {
    if (typeof request.workspace !== "string") throw new Error("workspace unavailable");
    return request.workspace;
  }

  private validateWorkspaceParam(params: JsonObject, workspace: string): void {
    const candidate = serdeOptionalString(params, "workspaceId");
    if (candidate !== undefined && candidate !== workspace) throw new Error("invalid-workspace");
  }

  private assertFreshMoment(state: WorkspaceState, momentId: string): void {
    if (state.moments.has(momentId) || state.secretMoments.has(momentId)) {
      throw new Error("duplicate-id");
    }
  }

  private assertFreshSecretMoment(state: WorkspaceState, momentId: string): void {
    this.assertFreshMoment(state, momentId);
  }

  private replay(
    state: WorkspaceState,
    requestId: string | undefined,
    params: JsonObject,
    fingerprint = JSON.stringify(params),
    markDeduped = true,
  ): JsonObject | undefined {
    if (requestId === undefined) return undefined;
    const recorded = state.replays.get(requestId);
    if (!recorded) return undefined;
    if (recorded.fingerprint !== fingerprint) {
      throw new Error("idempotency-key-reuse-mismatch");
    }
    return markDeduped ? { ...recorded.result, deduped: true } : { ...recorded.result };
  }

  private recordReplay(
    state: WorkspaceState,
    requestId: string | undefined,
    params: JsonObject,
    result: JsonObject,
    fingerprint = JSON.stringify(params),
  ): void {
    if (requestId !== undefined) {
      state.replays.set(requestId, {
        fingerprint,
        result,
        // The daemon records a write's publication outcome, and confirms a
        // checked delete once it reaches disk. This engine publishes as it records.
        published:
          result.materializeOutcome === undefined
            ? typeof params.expectedSha256 === "string"
            : result.materializeOutcome === "applied",
      });
    }
  }

  private assertPathClearSince(
    state: WorkspaceState,
    versionId: string,
    path: string,
    createOnly: boolean,
    params: JsonObject,
    correlationId: JsonValue | undefined,
  ): void {
    const order = params.expectedPathClearSinceOrder;
    const allowedObjectId = params.expectedPathClearObjectId;
    const expectedHeadMomentId = params.expectedPathClearHeadMomentId;
    if (expectedHeadMomentId === "") {
      throw new Error("invalid-params");
    }
    if (order === undefined && allowedObjectId === undefined) {
      if (expectedHeadMomentId !== undefined) throw new Error("invalid-params");
      return;
    }
    if (
      typeof order !== "number" ||
      !Number.isInteger(order) ||
      typeof allowedObjectId !== "string" ||
      allowedObjectId.length === 0 ||
      (expectedHeadMomentId !== undefined && typeof expectedHeadMomentId !== "string")
    ) {
      throw new Error("invalid-params");
    }
    const targetKey = path.normalize("NFC").toLowerCase();
    const captureRecoveryOrigins = new Set([
      "capture-recovery",
      "capture-recovery-cleared",
      "merge-removal",
      "merge-removal-cleared",
    ]);
    for (const entry of state.moments.values()) {
      const m = entry.wire;
      if (m.versionId !== versionId) continue;
      if (m.momentOrder <= order) continue;
      if (m.objectId === allowedObjectId) continue;
      if (m.syncRecordOnly) continue;
      if (captureRecoveryOrigins.has(m.metadataOrigin)) continue;
      if (
        m.metadataOrigin === "restore" &&
        typeof correlationId === "string" &&
        m.metadataCorrelationId === correlationId
      ) {
        continue;
      }
      if (
        m.path.normalize("NFC").toLowerCase() === targetKey ||
        (typeof m.beforePath === "string" &&
          m.beforePath.normalize("NFC").toLowerCase() === targetKey)
      ) {
        throw new Error("restore-path-collision");
      }
    }
    if (expectedHeadMomentId !== undefined) {
      let latestOrder = -Infinity;
      let latestId: string | undefined;
      for (const entry of state.moments.values()) {
        const m = entry.wire;
        if (m.versionId !== versionId || m.objectId !== allowedObjectId) continue;
        if (m.momentOrder > latestOrder) {
          latestOrder = m.momentOrder;
          latestId = m.momentId;
        }
      }
      if (latestId !== expectedHeadMomentId) {
        throw new Error("restore-head-changed");
      }
      const current = state.versions.get(versionId)?.files.get(path);
      if (createOnly ? current !== undefined : current?.objectId !== allowedObjectId) {
        throw new Error("restore-head-changed");
      }
    }
  }

  private textWriteFingerprint(
    params: JsonObject,
    origin: VersionedOrigin,
    objectId: string,
    momentId: string,
  ): string {
    return JSON.stringify({
      versionId: params.versionId,
      path: params.path,
      text: params.text,
      publish: params.publish === true,
      createOnly: params.createOnly === true,
      expectedSha256: params.expectedSha256 ?? null,
      ...(params.expectedPathClearSinceOrder !== undefined
        ? {
            expectedPathClearSinceOrder: params.expectedPathClearSinceOrder,
            expectedPathClearObjectId: params.expectedPathClearObjectId ?? null,
            expectedPathClearHeadMomentId: params.expectedPathClearHeadMomentId ?? null,
          }
        : {}),
      momentId,
      objectId,
      metadataOrigin: origin,
      metadataSummary: params.summary ?? null,
      metadataCorrelationId: params.correlationId ?? null,
      authorJson: this.writeAuthorFingerprint(params),
      restoreBeforeMomentId: params.restoreBeforeMomentId ?? null,
    });
  }

  private binaryWriteFingerprint(
    workspace: string,
    params: JsonObject,
    bytes: number[],
    origin: VersionedOrigin,
    objectId: string,
    momentId: string,
  ): string {
    return JSON.stringify({
      operation: "versioned-binary-write",
      createOnly: params.createOnly === true,
      expectedSha256: params.expectedSha256 ?? null,
      ...(params.expectedPathClearSinceOrder !== undefined
        ? {
            expectedPathClearSinceOrder: params.expectedPathClearSinceOrder,
            expectedPathClearObjectId: params.expectedPathClearObjectId ?? null,
            expectedPathClearHeadMomentId: params.expectedPathClearHeadMomentId ?? null,
          }
        : {}),
      workspaceId: workspace,
      versionId: params.versionId,
      path: params.path,
      sha256: sha256(bytes),
      ...(params.restoreBeforeMomentId !== undefined
        ? { restoreBeforeMomentId: params.restoreBeforeMomentId }
        : {}),
      momentId,
      objectId,
      metadataOrigin: origin,
      metadataSummary: params.summary ?? null,
      metadataCorrelationId: params.correlationId ?? null,
      authorJson: this.writeAuthorFingerprint(params),
    });
  }

  private renameFingerprint(
    workspace: string,
    params: JsonObject,
    origin: VersionedOrigin,
    momentId: string,
  ): string {
    return JSON.stringify({
      workspaceId: workspace,
      versionId: params.versionId,
      fromPath: params.fromPath,
      toPath: params.toPath,
      momentId,
      metadataOrigin: origin,
      metadataSummary: params.summary ?? null,
      metadataCorrelationId: params.correlationId ?? null,
      authorJson: this.writeAuthorFingerprint(params),
    });
  }

  private deleteFingerprint(
    workspace: string,
    params: JsonObject,
    origin: VersionedOrigin,
    momentId: string,
  ): string {
    return JSON.stringify({
      workspaceId: workspace,
      versionId: params.versionId,
      path: params.path,
      momentId,
      metadataOrigin: origin,
      metadataSummary: params.summary ?? null,
      metadataCorrelationId: params.correlationId ?? null,
      authorJson: this.writeAuthorFingerprint(params),
      ...(params.expectedObjectId != null ? { expectedObjectId: params.expectedObjectId } : {}),
      ...(params.expectedSha256 != null ? { expectedSha256: params.expectedSha256 } : {}),
      ...(params.expectedPathClearSinceOrder !== undefined
        ? {
            expectedPathClearSinceOrder: params.expectedPathClearSinceOrder,
            expectedPathClearObjectId: params.expectedPathClearObjectId ?? null,
            expectedPathClearHeadMomentId: params.expectedPathClearHeadMomentId ?? null,
          }
        : {}),
    });
  }

  private mergeFingerprint(
    workspace: string,
    params: JsonObject,
    origin: VersionedOrigin,
    objectId: string,
    momentId: string,
    conflictId: string,
  ): string {
    return JSON.stringify({
      workspaceId: workspace,
      targetVersionId: params.targetVersionId,
      sourceVersionId: params.sourceVersionId,
      path: params.path,
      momentId,
      objectId,
      conflictId,
      metadataOrigin: origin,
      authorJson: this.writeAuthorFingerprint(params),
    });
  }

  private writeAuthorFingerprint(params: JsonObject): string | null {
    this.validatedAuthorValue(params);
    if (params.author !== undefined && params.author !== null) {
      return stableJsonStringify([params.author]);
    }
    return null;
  }

  private generatedWriteId(prefix: "object" | "moment", requestId: string, path: string): string {
    return this.generatedRequestId(prefix, requestId, path);
  }

  private generatedRequestId(prefix: string, requestId: string, path: string): string {
    const digest = createHash("sha256");
    for (const field of [requestId, path]) {
      const bytes = Buffer.from(field, "utf8");
      const length = Buffer.alloc(8);
      length.writeBigUInt64LE(BigInt(bytes.length));
      digest.update(length);
      digest.update(bytes);
    }
    return `${prefix}-${digest.digest("hex")}`;
  }

  private fileObject(workspace: string, objectId: string, createdAtMs: number): JsonObject {
    return { id: objectId, workspaceId: workspace, createdAtMs };
  }

  private textSnapshot(
    workspace: string,
    versionId: string,
    path: string,
    file: LoopbackFile,
  ): JsonObject {
    const digest = sha256(file.text ?? "");
    return {
      workspaceId: workspace,
      versionId,
      objectId: file.objectId,
      path,
      text: file.text ?? "",
      contentKind: "text",
      sha256: digest,
      byteLength: utf8Length(file.text ?? ""),
      blobSha256: digest,
      updatedAtMs: file.updatedAtMs,
      latestMomentId: file.latestMomentId,
      metadataOrigin: file.metadataOrigin,
    };
  }

  private snapshotMetadata(
    workspace: string,
    versionId: string,
    path: string,
    file: LoopbackFile,
  ): JsonObject {
    return {
      workspaceId: workspace,
      versionId,
      objectId: file.objectId,
      path,
      contentKind: file.contentKind,
      sha256:
        file.contentKind === "binary" ? (file.binarySha ?? sha256([])) : sha256(file.text ?? ""),
      byteLength:
        file.contentKind === "binary" ? (file.bytes?.length ?? 0) : utf8Length(file.text ?? ""),
      updatedAtMs: file.updatedAtMs,
      latestMomentId: file.latestMomentId,
      metadataOrigin: file.metadataOrigin,
    };
  }

  private comparisonState(
    workspace: string,
    versionId: string,
    path: string,
    file: LoopbackFile,
  ): JsonObject {
    const metadata = this.snapshotMetadata(workspace, versionId, path, file);
    const digest =
      file.contentKind === "binary" ? (file.binarySha ?? sha256([])) : sha256(file.text ?? "");
    return {
      ...metadata,
      text: file.contentKind === "binary" ? "" : (file.text ?? ""),
      blobSha256: digest,
    };
  }

  /**
   * The daemon stamps each moment with the write's `summary` and
   * `correlationId` (store.rs `metadata_summary` / `metadata_correlation_id`)
   * and returns them from moments.list and moments.get. A caller that supplies
   * neither gets neither field, so an unlabelled write keeps the shape it had.
   *
   * Known remaining gap: the daemon carries the same pair on the FILE HEAD, and
   * so on its snapshots. This loopback does not, because nothing reads it here
   * yet — the history row is what moments.list serves.
   */
  // Mirrors the daemon's `validated_author` (lib.rs): a malformed author is
  // refused with `invalid-metadata` before any mutation, and only the
  // recognized fields are stored. `agentRunId` is omitted, never nulled.
  private validatedAuthorValue(params: JsonObject): WriteAuthor | undefined {
    const value = params.author;
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "object" || Array.isArray(value)) throw new Error("invalid-metadata");
    if (
      Object.values(value).some((field) => typeof field === "string" && /\p{Cc}/u.test(field)) ||
      [
        "agentId",
        "automationId",
        "humanId",
        "onBehalfOf",
        "agentRunId",
        "principalId",
        "grantId",
      ].some((field) => typeof value[field] === "string" && utf8Length(value[field]) > 512) ||
      utf8Length(JSON.stringify([value])) > 128 * 1024
    ) {
      throw new Error("invalid-metadata");
    }
    const { kind, agentId, onBehalfOf, agentRunId, depth } = value;
    if (kind === "human") {
      if (
        typeof value.humanId !== "string" ||
        value.humanId.length === 0 ||
        Object.keys(value).length !== 2
      ) {
        throw new Error("invalid-metadata");
      }
      return { kind: "human", humanId: value.humanId };
    }
    if (
      kind !== "agent" ||
      typeof agentId !== "string" ||
      agentId.length === 0 ||
      typeof onBehalfOf !== "string" ||
      onBehalfOf.length === 0 ||
      (agentRunId !== undefined && (typeof agentRunId !== "string" || agentRunId.length === 0)) ||
      (depth !== undefined &&
        (typeof depth !== "number" || !Number.isInteger(depth) || depth < 1 || depth > 64))
    ) {
      throw new Error("invalid-metadata");
    }
    return {
      kind: "agent",
      agentId,
      onBehalfOf,
      ...(agentRunId === undefined ? {} : { agentRunId }),
      ...(depth === undefined ? {} : { depth }),
    };
  }

  private momentMetadataFields(params: JsonObject): JsonObject {
    const summary = metadataField(params, "summary");
    const correlationId = metadataField(params, "correlationId");
    return {
      ...(summary !== undefined ? { metadataSummary: summary } : {}),
      ...(correlationId !== undefined ? { metadataCorrelationId: correlationId } : {}),
      // The daemon stamps the write's author on the moment it records and
      // returns it from moments.list/get (store.rs `author_json`); a write
      // without one gets null. Dropping it here made every moment look
      // actor-neutral, so a caller could not tell agent-authored history from
      // the user's own.
      //
      // NORMALIZED, not copied. AgentAuthor is `JsonObject & {...}`, so a
      // caller may pass extension fields; the daemon accepts them and
      // `parsed_moment_author` returns only the recognized ones. Copying raw
      // made the loopback stricter than the daemon — the response failed the
      // client's own `strictObjectValue` on the extra key, so a write that
      // works against the engine broke against the fake.
      ...(() => {
        // Validated, not merely normalized — see validatedAuthorValue. Throws
        // `invalid-metadata` for a malformed author, exactly as the daemon
        // refuses the request before mutating anything.
        const author = this.validatedAuthorValue(params);
        return author === undefined ? {} : { authors: [author] };
      })(),
    };
  }

  private makeMoment(
    version: LoopbackVersion,
    path: string,
    momentId: string,
    operation: "write" | "delete" | "rename",
    after: LoopbackFile,
    before: LoopbackFile | undefined,
    recordedAtMs = this.clock++,
    metadata: JsonObject = {},
    fromPath?: string,
  ): MomentRecord {
    const afterText = after.contentKind === "text" ? (after.text ?? "") : null;
    const beforeText = before?.contentKind === "text" ? (before.text ?? "") : null;
    return {
      ...metadata,
      momentOrder: this.clock++,
      momentId,
      versionId: version.id,
      objectId: after.objectId,
      path,
      recordedAtMs,
      operation,
      afterContentKind: after.contentKind,
      // A delete and a rename record one digest on both sides: `delete_text_in_tx`
      // and the rename insert (store.rs) bind `before.blob_sha256` to
      // `after_blob_sha256` and `before_blob_sha256` alike, so their callers pass
      // an `after` that repeats the removed content.
      afterBlobSha256: after.contentKind === "text" ? sha256(afterText ?? "") : null,
      afterBinarySha256: after.binarySha ?? null,
      beforePresent: before !== undefined,
      beforeContentKind: before?.contentKind ?? "text",
      beforeBlobSha256: before?.contentKind === "text" ? sha256(beforeText ?? "") : null,
      beforeBinarySha256: before?.binarySha ?? null,
      beforeLatestMomentId: before?.latestMomentId ?? null,
      metadataOrigin: after.metadataOrigin,
      // Supplied through `metadata` by the write paths that carry one (see
      // momentMetadataFields); absent means actor-neutral, never undefined.
      authors: (metadata.authors as MomentRecord["authors"] | undefined) ?? null,
      syncRecordOnly: false,
      afterText,
      afterByteLength:
        after.contentKind === "text" ? utf8Length(afterText ?? "") : (after.bytes?.length ?? null),
      afterInbandLimitBytes: null,
      beforeText,
      beforeByteLength:
        before === undefined
          ? null
          : before.contentKind === "text"
            ? utf8Length(beforeText ?? "")
            : (before.bytes?.length ?? null),
      beforeInbandLimitBytes: null,
      // The path the preimage occupied. A write or delete replaced or removed
      // content at its own path (`payload_before_path` is
      // `CASE WHEN before_present = 2 THEN path` in store.rs:2909 and
      // conflicts.rs:1222, and the delete's own path in store.rs:3540); a
      // rename carries the path it moved FROM (store.rs:381). No preimage, no
      // before side.
      beforePath: before === undefined ? null : (fromPath ?? path),
    };
  }

  private capMoment(moment: MomentRecord): MomentRecord {
    const capped = { ...moment };
    if (
      moment.afterText !== null &&
      utf8Length(moment.afterText) > MAX_DESKTOP_CAPTURE_TEXT_BYTES
    ) {
      capped.afterText = null;
      capped.afterInbandLimitBytes = MAX_DESKTOP_CAPTURE_TEXT_BYTES;
    }
    if (
      moment.beforeText !== null &&
      utf8Length(moment.beforeText) > MAX_DESKTOP_CAPTURE_TEXT_BYTES
    ) {
      capped.beforeText = null;
      capped.beforeInbandLimitBytes = MAX_DESKTOP_CAPTURE_TEXT_BYTES;
    }
    return capped;
  }

  private makeSecretMoment(
    workspace: string,
    versionId: string,
    path: string,
    momentId: string,
    operation: "write" | "delete",
    origin: VersionedOrigin,
    summary: string | null = null,
    correlationId: string | null = null,
  ): SecretMomentRecord {
    return {
      id: momentId,
      workspaceId: workspace,
      versionId,
      path,
      recordedAtMs: this.clock++,
      operation,
      metadata: { origin, summary, correlationId },
      momentOrder: this.clock++,
      protected: true,
    };
  }

  private versionJson(version: LoopbackVersion): JsonObject {
    const value: JsonObject = {
      id: version.id,
      workspaceId: version.workspaceId,
      kind: version.kind,
      name: version.name,
      createdAtMs: version.createdAtMs,
    };
    if (version.archivedAtMs !== undefined) value.archivedAtMs = version.archivedAtMs;
    if (version.forkVersionId) {
      const forkPoint: JsonObject = { versionId: version.forkVersionId };
      if (version.forkMomentId) forkPoint.momentId = version.forkMomentId;
      value.forkPoint = forkPoint;
    }
    return value;
  }

  private latestMomentId(state: WorkspaceState, versionId: string): string | undefined {
    return [...state.moments.values()]
      .map((moment) => moment.wire)
      .filter((moment) => moment.versionId === versionId && !moment.syncRecordOnly)
      .sort((left, right) => right.momentOrder - left.momentOrder)[0]?.momentId;
  }

  private latestSecretMoment(
    state: WorkspaceState,
    versionId: string,
    path: string,
    text: string,
  ): SecretMomentRecord {
    const moments = [...state.secretMoments.values()]
      .filter((moment) => moment.wire.path === path && moment.after === text)
      .sort((left, right) => right.wire.momentOrder - left.wire.momentOrder);
    const exact = moments.find((moment) => moment.wire.versionId === versionId);
    const latest = exact ?? moments[0];
    if (!latest) throw new Error("state-corrupt");
    return latest.wire;
  }

  private filesEqual(left: LoopbackFile | undefined, right: LoopbackFile | undefined): boolean {
    if (!left || !right) return left === right;
    if (left.contentKind !== right.contentKind) return false;
    return left.contentKind === "text"
      ? left.text === right.text
      : left.binarySha === right.binarySha;
  }
}
