import { rm } from "node:fs/promises";
import { join } from "node:path";
import { isFolderMarkerPath } from "@dohc/security-contract/access-rules";
import { classifyEngineFilePath } from "@dohc/security-contract/engine-path-floor";
import {
  isCaptureRecoveryOrigin,
  MAX_VERSIONED_BINARY_FILE_BYTES,
  OPERATION_ID_PREFIX,
} from "@dohc/workspace-contracts/engine";
import {
  ArrangeCanvas,
  CreateCanvas,
  DrawCanvas,
  type KnownCard,
  marker,
} from "@dohc/workspace-contracts/canvas";
import { isCanvasLayoutPath, isCanvasDrawing } from "./canvasPaths";
import { liveDocumentKindForPath } from "@dohc/workspace-contracts/live-documents";
import {
  workspaceDestinationError,
  workspaceNameError,
} from "@dohc/workspace-contracts/workspace-paths";
import { meetsEnginePathBounds, validateUserWritePath } from "@dohc/workspace-core";
import {
  LIVE_MARKDOWN_MAX_BYTES,
  LIVE_MARKDOWN_SEED_MAX_BYTES,
} from "@dohc/live-session-contract/limits";
import {
  DaemonRefusalError,
  openEngineYdocProviderSession,
  VersionedLiveAdapter,
  type SeedClients,
  type WriteAuthor,
} from "@dohc/workspace-engine-client";
import { currentAccountFeedCursor, hiddenFile } from "./accountFeed";
import { pathCollisionKey } from "@dohc/workspace-contracts/path-floor";
import { badRequest, RelayError, relayError, unconfirmed } from "./errors";
import { liveEditors } from "./liveEditors";
import { LiveRoomUnsavedError, type LiveRooms } from "./liveRoom";
import { untilAborted } from "./namedLiveFrameHost";
import type { CanvasLibrary } from "./phoneWorkReferences";
import { editPhoneCanvas, createPhoneCanvas } from "./phoneCanvases";
import { hasOpenTextConflict } from "./phoneSketches";
import { readPageHistory } from "./pageVersionHistory";
import { observeRelayWrites } from "./relayWriteChanges";
import type { CopyVisitor, ServerCopies } from "./serverCopies";
import type { SyncRelayStorage } from "./storage";
import {
  ServiceHostRetirementConflict,
  endIdleRetireHold,
  type RetireIdleServiceHostEnrollmentResult,
  type ServiceHostEnrollment,
  type ServiceHostRetirementPreparation,
  LiveHostingRefusal,
} from "./storage/serviceHostEnrollment";

export type AccountFileWriteOperation =
  | "drawCanvas"
  | "arrangeCanvas"
  | "createCanvas"
  | "createPage"
  | "uploadFile"
  | "renameFile"
  | "deleteFile"
  | "restoreDeletedFile"
  | "restorePageVersion";
export const isAccountFileWriteOperation = (name: string): name is AccountFileWriteOperation =>
  name === "drawCanvas" ||
  name === "arrangeCanvas" ||
  name === "createCanvas" ||
  name === "createPage" ||
  name === "uploadFile" ||
  name === "renameFile" ||
  name === "deleteFile" ||
  name === "restoreDeletedFile" ||
  name === "restorePageVersion";

export const MAX_UPLOAD_FILE_BYTES = MAX_VERSIONED_BINARY_FILE_BYTES;
const MAX_UPLOAD_FILE_BASE64_CHARS = 4 * Math.ceil(MAX_UPLOAD_FILE_BYTES / 3);
export const UPLOAD_FILE_MAX_BODY_BYTES = MAX_UPLOAD_FILE_BASE64_CHARS + 64 * 1024;
const RESERVED_UPLOAD_BASENAMES = new Set([
  "collection.yaml",
  "dataset.json",
  "schema.sql",
  "operations.js",
  "automations.yaml",
]);

export type AccountFileWriteRefusal =
  | "path-exists"
  | "not-found"
  | "stale-object"
  | "live-active"
  | "live-unsettled"
  | "live-shared"
  | "conflicted"
  | "live-mismatch"
  | "restore-refused"
  | "restore-unavailable";

export type AccountFileWriteResult =
  | {
      readonly ok: true;
      readonly path: string;
      readonly objectId: string;
      readonly fromPath?: string;
      readonly linksUpdated?: number;
      readonly insertedCard?: KnownCard;
      readonly deleteMomentId?: string;
      /** What `restorePageVersion` wrote. Restoring from it undoes that. */
      readonly restoredMomentId?: string;
    }
  | { readonly ok: false; readonly refusal: AccountFileWriteRefusal; readonly reason: string };

export interface AccountFileWriteLiveHost {
  stop<T>(
    document: { workspaceId: string; objectId: string },
    fence: (prepared?: ServiceHostRetirementPreparation) => T,
    signal?: AbortSignal,
  ): Promise<T | "waiting">;
  reconcile(): void;
}

const REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,96}$/u;
const ENROLLMENT_DRAIN_WAIT_MS = 10_000;
const UNSETTLED_CODES = new Set([
  "conflict",
  "edits-pending",
  "host-diverged",
  "host-moved",
  "host-no-edit-grant",
  "host-not-loaded",
  "host-paused",
  "host-start-failed",
  "restore-in-progress",
]);
const UNSETTLED_MSG =
  "Recent live edits have not finished saving yet. Wait a moment, then try again.";
const ACTIVE_MSG = "Someone is editing this page right now. Close it everywhere, then try again.";
const SHARED_MSG =
  "Other people can edit this page live, so an earlier version can't be restored here.";
export const parentDir = (path: string) =>
  path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
const refuse = (refusal: AccountFileWriteRefusal, reason: string): AccountFileWriteResult => ({
  ok: false,
  refusal,
  reason,
});

const COLLECTION_MARKER_BATCH_TARGETS = 64;
const COLLECTION_MARKER_BATCH_BYTES = 32 * 1024;

function collectionMarkerPaths(path: string, allowDocumentCollection = false): string[] {
  const segments = path.split("/");
  const markers: string[] = [];
  for (let i = 0; i < segments.length; i += 1) {
    const prefix = segments.slice(0, i).join("/");
    markers.push(prefix ? `${prefix}/dataset.json` : "dataset.json");
    if (!allowDocumentCollection)
      markers.push(prefix ? `${prefix}/collection.yaml` : "collection.yaml");
  }
  return markers;
}

export async function assertOutsideCollection(
  files: VersionedLiveAdapter,
  workspaceId: string,
  path: string,
  allowDocumentCollection = false,
): Promise<void> {
  const markers = collectionMarkerPaths(path, allowDocumentCollection);
  let batch: Array<{ path: string }> = [];
  let batchBytes = 0;
  const flush = async () => {
    if (!batch.length) return;
    const resolved = await files.resolveFiles({ workspaceId, targets: batch });
    if (resolved.results.some((entry) => entry.status === "found"))
      throw badRequest("This path cannot be changed here.");
    batch = [];
    batchBytes = 0;
  };
  for (const marker of markers) {
    const bytes = Buffer.byteLength(marker, "utf8");
    if (
      batch.length >= COLLECTION_MARKER_BATCH_TARGETS ||
      (batch.length > 0 && batchBytes + bytes > COLLECTION_MARKER_BATCH_BYTES)
    )
      await flush();
    batch.push({ path: marker });
    batchBytes += bytes;
  }
  await flush();
}

const EFFECTIVE_DELETE_PAGE = 20;

/**
 * The delete that left main without this file, and the newest thing recorded
 * about it. They differ when another device's delete or edit arrived later and
 * changed nothing here. Null when the file wasn't deleted.
 */
export async function effectiveDelete(
  files: Pick<VersionedLiveAdapter, "listMoments">,
  workspaceId: string,
  objectId: string,
  signal: AbortSignal,
) {
  let headMomentId: string | undefined;
  let beforeMomentOrder: number | undefined;
  for (;;) {
    signal.throwIfAborted();
    const page = await files.listMoments({
      workspaceId,
      versionId: "main",
      objectId,
      limit: EFFECTIVE_DELETE_PAGE,
      metadataOnly: true,
      ...(beforeMomentOrder === undefined ? {} : { beforeMomentOrder }),
    });
    headMomentId ??= page.moments[0]?.momentId;
    const moment = page.moments.find(
      (m) => !m.syncRecordOnly && !isCaptureRecoveryOrigin(m.metadataOrigin),
    );
    if (moment)
      return moment.operation === "delete" && headMomentId !== undefined
        ? { moment, headMomentId }
        : null;
    if (page.nextBeforeMomentOrder === null) return null;
    beforeMomentOrder = page.nextBeforeMomentOrder;
  }
}

/**
 * Tells whether a file or folder on main has a path now, in any spelling a disk may hold as one. The server's
 * copy decides: the relay's own index can keep a name after a settled conflict.
 */
export async function namesInUse(
  files: Pick<VersionedLiveAdapter, "listTextFileMetadata">,
  workspaceId: string,
): Promise<(path: string) => boolean> {
  const fileKeys = new Set<string>();
  const folderKeys = new Set<string>();
  const above = (key: string) =>
    [...key.matchAll(/\//gu)].map((slash) => key.slice(0, slash.index));
  for (const file of await files.listTextFileMetadata({ workspaceId, versionId: "main" })) {
    const key = pathCollisionKey(file.path);
    fileKeys.add(key);
    for (const folder of above(key)) folderKeys.add(folder);
  }
  return (path) => {
    const key = pathCollisionKey(path);
    return (
      fileKeys.has(key) || folderKeys.has(key) || above(key).some((folder) => fileKeys.has(folder))
    );
  };
}

export function parseFields(args: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (
    !args ||
    typeof args !== "object" ||
    Array.isArray(args) ||
    Object.keys(args).some((k) => !allowed.includes(k))
  )
    throw badRequest("Invalid file operation arguments.");
  return args as Record<string, unknown>;
}
export async function seedRichDocLineage(
  storage: SyncRelayStorage,
  replica: {
    readonly client: Parameters<typeof openEngineYdocProviderSession>[0]["transport"];
    readonly workspace: string;
  },
  input: {
    readonly workspaceId: string;
    readonly path: string;
    readonly objectId: string;
    readonly force?: boolean;
    readonly buildExactRichdocSeed?: (
      markdown: string,
      clients: SeedClients,
    ) => Promise<Uint8Array>;
  },
): Promise<void> {
  if (
    !input.force &&
    storage.mainLiveLineageExists({ workspaceId: input.workspaceId, objectId: input.objectId })
  )
    return;
  const session = await openEngineYdocProviderSession({
    transport: replica.client,
    workspace: replica.workspace,
    versionId: "main",
    path: input.path,
    expectedObjectId: input.objectId,
    contentKind: "richdoc",
    seedAbsentLineage: true,
    ...(input.buildExactRichdocSeed && {
      buildExactRichdocSeed: input.buildExactRichdocSeed,
      largeSeed: { workspaceId: input.workspaceId, maxBytes: LIVE_MARKDOWN_SEED_MAX_BYTES },
    }),
    onRemoteUpdate: () => undefined,
  });
  try {
    await session.close(
      input.buildExactRichdocSeed ? { settle: false, settleOnRefusal: false } : { settle: false },
    );
  } catch (error) {
    await session.evict().catch(() => undefined);
    throw error;
  }
}
export const parseRequestId = (v: unknown) => {
  if (typeof v !== "string" || !REQUEST_ID_RE.test(v) || v.includes(":undo:"))
    throw badRequest("A valid requestId is required.");
  return v;
};
const parseId = (v: unknown, label: string) => {
  if (typeof v !== "string" || !v.length || v.length > 128)
    throw badRequest(`A valid ${label} is required.`);
  return v;
};
export const parseObjectId = (v: unknown) => parseId(v, "expectedObjectId");
export const parseMomentId = (v: unknown) => parseId(v, "momentId");

function assertSafeUserPath(value: unknown, message: string): string {
  if (
    typeof value !== "string" ||
    !value.length ||
    !meetsEnginePathBounds(value) ||
    hiddenFile(value) ||
    isFolderMarkerPath(value) ||
    value.split("/").some((s) => s.startsWith("."))
  )
    throw badRequest(message);
  const checked = validateUserWritePath(value);
  if (!checked.ok || checked.normalized !== value) throw badRequest(message);
  return value;
}

export function validateAllowedFileWritePath(
  value: unknown,
  options: { readonly allowSketch: boolean; readonly checkDestination: boolean | "name" },
): { readonly path: string; readonly kind: "page" | "sketch" } {
  const path = assertSafeUserPath(value, "This path cannot be changed here.");
  const base = path.slice(path.lastIndexOf("/") + 1);
  const kind =
    /\.md$/i.test(base) && base.length > 3
      ? "page"
      : /\.excalidraw$/i.test(base) && base.length > 11
        ? "sketch"
        : null;
  const badDestination =
    options.checkDestination === "name"
      ? workspaceNameError(base, "win32") !== null
      : options.checkDestination && workspaceDestinationError(path, "win32") !== null;
  if (
    kind === null ||
    isCanvasDrawing(path) ||
    (!options.allowSketch && kind !== "page") ||
    badDestination
  )
    throw badRequest("This path cannot be changed here.");
  return { path, kind };
}

export function validateBinaryUploadPath(value: unknown): string {
  const path = assertSafeUserPath(value, "This path cannot be uploaded here.");
  const base = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  if (
    classifyEngineFilePath(path).kind !== "tracked" ||
    workspaceDestinationError(path, "win32") !== null ||
    /\.(md|markdown|excalidraw)$/i.test(base) ||
    isCanvasLayoutPath(path) ||
    RESERVED_UPLOAD_BASENAMES.has(base)
  )
    throw badRequest("This path cannot be uploaded here.");
  return path;
}

export function parseBase64Bytes(value: unknown, maxBytes: number, what: string): Uint8Array {
  if (typeof value !== "string" || !value.length) throw badRequest("File content is required.");
  const pad = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const byteLength = Math.floor(value.length / 4) * 3 - pad;
  if (byteLength > maxBytes)
    throw relayError(
      "payload_too_large",
      `${what} can be up to ${maxBytes / (1024 * 1024)} MiB (${maxBytes} bytes). This one is ${byteLength} bytes.`,
    );
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) throw badRequest("Invalid file content encoding.");
  return bytes;
}

export function parseAccountFileWrite(operation: AccountFileWriteOperation, args: unknown) {
  if (operation === "drawCanvas") {
    const result = DrawCanvas.safeParse(args);
    if (!result.success) throw badRequest("Invalid canvas drawing.");
    return { operation, ...result.data, path: marker(result.data.id) } as const;
  }
  if (operation === "arrangeCanvas") {
    const result = ArrangeCanvas.safeParse(args);
    if (!result.success) throw badRequest("Invalid canvas arrangement.");
    return { operation, ...result.data, path: marker(result.data.id) } as const;
  }
  if (operation === "createCanvas") {
    const result = CreateCanvas.safeParse(args);
    if (!result.success) throw badRequest("A canvas needs a name and a creation ID.");
    return { operation, ...result.data, path: marker(result.data.requestId) } as const;
  }
  if (operation === "createPage") {
    const body = parseFields(args, ["path", "requestId"]);
    const { path } = validateAllowedFileWritePath(body.path, {
      allowSketch: false,
      checkDestination: true,
    });
    return { operation, path, requestId: parseRequestId(body.requestId) } as const;
  }
  if (operation === "uploadFile") {
    const body = parseFields(args, ["path", "requestId", "bytesBase64"]);
    return {
      operation,
      path: validateBinaryUploadPath(body.path),
      requestId: parseRequestId(body.requestId),
      bytes: parseBase64Bytes(body.bytesBase64, MAX_UPLOAD_FILE_BYTES, "Files"),
    } as const;
  }
  if (operation === "renameFile") {
    const body = parseFields(args, ["fromPath", "toPath", "expectedObjectId", "requestId"]);
    const from = validateAllowedFileWritePath(body.fromPath, {
      allowSketch: true,
      checkDestination: false,
    });
    const to = validateAllowedFileWritePath(body.toPath, {
      allowSketch: true,
      checkDestination: "name",
    });
    if (
      from.kind !== to.kind ||
      from.path === to.path ||
      parentDir(from.path) !== parentDir(to.path)
    )
      throw badRequest(
        "Rename must keep the same folder and file kind and choose a different name.",
      );
    return {
      operation,
      fromPath: from.path,
      toPath: to.path,
      expectedObjectId: parseObjectId(body.expectedObjectId),
      requestId: parseRequestId(body.requestId),
    } as const;
  }
  if (operation === "restoreDeletedFile") {
    const body = parseFields(args, ["path", "objectId", "deleteMomentId", "requestId"]);
    const { path } = validateAllowedFileWritePath(body.path, {
      allowSketch: true,
      checkDestination: false,
    });
    return {
      operation,
      path,
      objectId: parseObjectId(body.objectId),
      deleteMomentId: parseId(body.deleteMomentId, "deleteMomentId"),
      requestId: parseRequestId(body.requestId),
    } as const;
  }
  if (operation === "restorePageVersion") {
    const body = parseFields(args, [
      "path",
      "objectId",
      "momentId",
      "expectedHeadMomentId",
      "requestId",
    ]);
    const { path } = validateAllowedFileWritePath(body.path, {
      allowSketch: false,
      checkDestination: false,
    });
    return {
      operation,
      path,
      objectId: parseObjectId(body.objectId),
      momentId: parseMomentId(body.momentId),
      expectedHeadMomentId: parseId(body.expectedHeadMomentId, "expectedHeadMomentId"),
      requestId: parseRequestId(body.requestId),
    } as const;
  }
  const body = parseFields(args, ["path", "expectedObjectId", "requestId"]);
  const { path } = validateAllowedFileWritePath(body.path, {
    allowSketch: true,
    checkDestination: false,
  });
  return {
    operation,
    path,
    expectedObjectId: parseObjectId(body.expectedObjectId),
    requestId: parseRequestId(body.requestId),
  } as const;
}

/** Reuse an earlier create only when its correlation ID matches this request. */
export async function createIdempotentFile(
  files: VersionedLiveAdapter,
  input: {
    readonly workspaceId: string;
    readonly path: string;
    readonly text: string;
    readonly requestId: string;
    readonly correlationId: string;
    readonly author: WriteAuthor;
  },
): Promise<{ readonly ok: true; readonly objectId: string } | { readonly ok: false }> {
  try {
    const written = await files.writeTextFile({
      workspaceId: input.workspaceId,
      versionId: "main",
      path: input.path,
      text: input.text,
      publish: true,
      createOnly: true,
      requestId: input.requestId,
      metadata: { origin: "api", correlationId: input.correlationId },
      author: input.author,
    });
    return { ok: true, objectId: written.object.id };
  } catch (error) {
    if (!(error instanceof DaemonRefusalError)) throw error;
    const existing = await files.readTextFile({
      workspaceId: input.workspaceId,
      versionId: "main",
      path: input.path,
    });
    if (existing)
      return existing.metadataCorrelationId === input.correlationId
        ? { ok: true, objectId: existing.objectId }
        : { ok: false };
    if (
      error.message === "target-path-exists" ||
      error.message === "invalid-input" ||
      (
        await files.listTextFileMetadata({
          workspaceId: input.workspaceId,
          versionId: "main",
          under: input.path,
        })
      ).length > 0
    )
      return { ok: false };
    throw error;
  }
}

/** Writes a new file, or finds the one an earlier try wrote. Null when another file holds its path. */
export async function createIdempotentBinaryFile(
  files: VersionedLiveAdapter,
  input: {
    readonly workspaceId: string;
    readonly path: string;
    readonly bytes: Uint8Array;
    readonly requestId: string;
    readonly correlationId: string;
    readonly author: WriteAuthor;
  },
): Promise<{ readonly objectId: string; readonly replayed: boolean } | null> {
  const { workspaceId, path, bytes, requestId, correlationId, author } = input;
  try {
    const written = await files.writeBinaryFile({
      workspaceId,
      versionId: "main",
      path,
      bytes,
      createOnly: true,
      requestId,
      metadata: { origin: "api", correlationId },
      author,
    });
    return { objectId: written.object.id, replayed: false };
  } catch (error) {
    if (!(error instanceof DaemonRefusalError)) throw error;
    const hit = (await files.resolveFiles({ workspaceId, targets: [{ path }] })).results[0];
    if (hit?.status !== "found") {
      if (error.message === "target-path-exists") return null;
      throw error;
    }
    const { moments } = await files.listMoments({
      workspaceId,
      versionId: "main",
      objectId: hit.objectId,
      limit: 10,
      metadataOnly: true,
    });
    return moments.some(
      (moment) =>
        moment.path === path &&
        moment.operation === "write" &&
        moment.metadataCorrelationId === correlationId,
    )
      ? { objectId: hit.objectId, replayed: true }
      : null;
  }
}

const isDrained = (storage: SyncRelayStorage, workspaceId: string, objectId: string) => {
  const row = storage.readServiceHostEnrollmentByObjectId(workspaceId, objectId);
  return (
    !row ||
    (row.retired &&
      row.hostDrainedAtMs !== null &&
      !storage.isHostedForLiveEditing(workspaceId, objectId))
  );
};

async function waitForDrain(
  storage: SyncRelayStorage,
  workspaceId: string,
  objectId: string,
  signal: AbortSignal,
) {
  if (isDrained(storage, workspaceId, objectId)) return true;
  return await new Promise<boolean>((resolve, reject) => {
    let done = false;
    const stop = (fn: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      unwatch();
      signal.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = () => stop(() => reject(signal.reason));
    const check = () => {
      if (isDrained(storage, workspaceId, objectId)) stop(() => resolve(true));
    };
    const unwatch = observeRelayWrites(storage, check);
    const deadline = setTimeout(
      () => stop(() => resolve(isDrained(storage, workspaceId, objectId))),
      ENROLLMENT_DRAIN_WAIT_MS,
    );
    deadline.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    else check();
  });
}

async function prepareLiveMutation(
  deps: {
    storage: SyncRelayStorage;
    liveHost?: () => AccountFileWriteLiveHost | undefined;
    liveRooms?: () => Pick<LiveRooms, "saveFirst"> | undefined;
  },
  workspaceId: string,
  objectId: string,
  toPath: string | undefined,
  ownerUserId: string,
  nowMs: () => number,
  signal: AbortSignal,
  { hold = false, unlessShared = false }: { hold?: boolean; unlessShared?: boolean } = {},
): Promise<
  | { readonly blocked: AccountFileWriteResult }
  | { readonly blocked: null; readonly release: () => void }
> {
  if (liveEditors(deps.storage).connected({ workspaceId, objectId }))
    return { blocked: refuse("live-active", ACTIVE_MSG) };
  // Checked before the host stops, and again as it retires, since a share can start in between.
  if (unlessShared && deps.storage.isLiveForSharing(workspaceId, objectId))
    return { blocked: refuse("live-shared", SHARED_MSG) };
  const host = deps.liveHost?.();
  const rooms = deps.liveRooms?.();
  const fence = (
    prepared?: ServiceHostRetirementPreparation,
  ): RetireIdleServiceHostEnrollmentResult =>
    deps.storage.retireIdleServiceHostEnrollment({
      workspaceId,
      objectId,
      toPath,
      ownerUserId,
      prepared,
      drainNow: host === undefined,
      hold,
      unlessShared,
      nowMs: nowMs(),
      guard: () => signal.throwIfAborted(),
    });
  const stop = async (): Promise<RetireIdleServiceHostEnrollmentResult | "waiting"> => {
    const enrolled = deps.storage.readServiceHostEnrollmentByObjectId(workspaceId, objectId);
    return enrolled && host ? await host.stop({ workspaceId, objectId }, fence, signal) : fence();
  };
  let outcome: RetireIdleServiceHostEnrollmentResult | "waiting";
  try {
    outcome = rooms
      ? await rooms
          .saveFirst({ workspaceId, objectId }, stop, signal, { whileHosted: true })
          .catch((error: unknown) => {
            if (error instanceof LiveRoomUnsavedError) return "waiting" as const;
            throw error;
          })
      : await stop();
  } catch (error) {
    if (
      error instanceof ServiceHostRetirementConflict ||
      (error instanceof RelayError && UNSETTLED_CODES.has(error.code))
    )
      return { blocked: refuse("live-unsettled", UNSETTLED_MSG) };
    throw error;
  }
  if (outcome === "waiting" || outcome.status === "unsettled")
    return { blocked: refuse("live-unsettled", UNSETTLED_MSG) };
  if (outcome.status === "active") return { blocked: refuse("live-active", ACTIVE_MSG) };
  if (outcome.status === "shared") {
    host?.reconcile();
    return { blocked: refuse("live-shared", SHARED_MSG) };
  }
  if (outcome.status === "retired" && host) {
    host.reconcile();
    try {
      if (!(await waitForDrain(deps.storage, workspaceId, objectId, signal))) {
        outcome.release();
        return { blocked: refuse("live-unsettled", UNSETTLED_MSG) };
      }
    } catch (error) {
      outcome.release();
      throw error;
    }
  }
  return { blocked: null, release: outcome.release };
}

/**
 * Opens a page for live editing. When a deleted page still holds the name, lets go of that page
 * first. Null while the host is still letting it go: nothing waits here, so the caller asks again
 * with access and a page read afresh. A delete made on a phone does this itself, and one that syncs
 * in from a computer leaves it to the next open.
 */
export function openLivePage(
  storage: SyncRelayStorage,
  input: Parameters<SyncRelayStorage["ensureOwnedLiveDocument"]>[0] & {
    /** Whether the live host detached the copy it holds an enrollment in. */
    diverged(enrollment: ServiceHostEnrollment): boolean;
  },
): ServiceHostEnrollment | null {
  try {
    return storage.ensureOwnedLiveDocument(input);
  } catch (error) {
    if (!(error instanceof RelayError) || error.code !== "conflict") throw error;
    const released = storage.releaseDeletedServiceHostEnrollment(input);
    if (released === "draining") return null;
    if (released === "diverged") throw new LiveHostingRefusal("session-host-diverged");
    if (released !== "released") throw error;
    return storage.ensureOwnedLiveDocument(input);
  }
}

export async function retireIdleLiveNote(
  deps: Parameters<typeof prepareLiveMutation>[0],
  input: {
    workspaceId: string;
    objectId: string;
    ownerUserId: string;
    nowMs: () => number;
    signal: AbortSignal;
  },
): Promise<"retired" | "active" | "unsettled"> {
  let retired = false;
  try {
    const prepared = await prepareLiveMutation(
      deps,
      input.workspaceId,
      input.objectId,
      undefined,
      input.ownerUserId,
      input.nowMs,
      input.signal,
      { hold: true },
    );
    if (prepared.blocked)
      return !prepared.blocked.ok && prepared.blocked.refusal === "live-active"
        ? "active"
        : "unsettled";
    prepared.release();
    retired = true;
    return "retired";
  } finally {
    if (!retired) endIdleRetireHold(deps.storage, input.workspaceId, input.objectId, true);
  }
}

export async function runAccountFileWrite(
  deps: CanvasLibrary & {
    copies: ServerCopies;
    liveHost?: () => AccountFileWriteLiveHost | undefined;
    liveRooms?: () => Pick<LiveRooms, "saveFirst"> | undefined;
  },
  input: {
    workspaceId: string;
    owner: string;
    operation: AccountFileWriteOperation;
    args: unknown;
    visitor: Extract<CopyVisitor, { reason: "account" }>;
    authorize(): Promise<void>;
    nowMs(): number;
  },
): Promise<{ result: AccountFileWriteResult; cursor: string }> {
  const parsed = parseAccountFileWrite(input.operation, input.args);
  const { workspaceId, owner, visitor } = input;
  const signal = visitor.signal;
  const authorize = () => untilAborted(input.authorize(), signal);
  const author: WriteAuthor = { kind: "human", humanId: owner };
  // Whether the server's own copy sent its change, also when Main then refused it.
  const objectAt = (path: string) =>
    deps.storage.objectIdAtPathInVersion({ workspaceId, versionId: "main", path, orRefused: true });
  const complete = async (answer: AccountFileWriteResult) => {
    await authorize();
    deps.copies.hold(visitor.userId, workspaceId);
    return answer;
  };

  const result = await deps.copies.withServerCopy(owner, workspaceId, visitor, (replica) =>
    replica.withRecordWork(async (): Promise<AccountFileWriteResult> => {
      await authorize();
      await replica.sync(signal);
      await authorize();
      const files = new VersionedLiveAdapter(replica.client, replica.workspace, { workspaceId });

      if (parsed.operation === "arrangeCanvas" || parsed.operation === "drawCanvas") {
        await assertOutsideCollection(files, workspaceId, parsed.path);
        const saved = await editPhoneCanvas(replica, files, deps, parsed, authorize, signal);
        return await complete(
          saved ?? refuse("stale-object", "This canvas has changed. Open it again."),
        );
      }

      if (parsed.operation === "createCanvas") {
        await files.ensureMainVersion({ workspaceId });
        await assertOutsideCollection(files, workspaceId, parsed.path);
        const created = await createPhoneCanvas(
          replica,
          files,
          deps.storage,
          parsed,
          authorize,
          signal,
        );
        if (!created) return refuse("path-exists", "This folder is already in use.");
        return await complete(created);
      }

      if (parsed.operation === "createPage") {
        await files.ensureMainVersion({ workspaceId });
        await assertOutsideCollection(files, workspaceId, parsed.path);
        const correlationId = `phone-create:${parsed.requestId}`;
        const created = await createIdempotentFile(files, {
          workspaceId,
          path: parsed.path,
          text: "",
          requestId: parsed.requestId,
          correlationId,
          author,
        });
        if (!created.ok) return refuse("path-exists", "A file with this name already exists.");
        const { objectId } = created;
        await seedRichDocLineage(deps.storage, replica, {
          workspaceId,
          path: parsed.path,
          objectId,
        });
        await replica.sync(signal);
        if (
          objectAt(parsed.path) !== objectId ||
          !deps.storage.mainLiveLineageExists({ workspaceId, objectId })
        )
          throw unconfirmed("the new page");
        return await complete({ ok: true, path: parsed.path, objectId });
      }

      if (parsed.operation === "uploadFile") {
        await files.ensureMainVersion({ workspaceId });
        await assertOutsideCollection(files, workspaceId, parsed.path);
        const correlationId = `phone-upload:${parsed.requestId}`;
        const created = await createIdempotentBinaryFile(files, {
          workspaceId,
          path: parsed.path,
          bytes: parsed.bytes,
          requestId: parsed.requestId,
          correlationId,
          author,
        });
        if (!created) return refuse("path-exists", "A file with this name already exists.");
        const { objectId } = created;
        if (created.replayed) {
          const existing = await files.readBinaryFile({
            workspaceId,
            versionId: "main",
            path: parsed.path,
          });
          if (!existing || Buffer.compare(existing, parsed.bytes) !== 0)
            throw relayError(
              "conflict",
              "This requestId was already used for different file content.",
            );
        }
        await replica.sync(signal);
        if (objectAt(parsed.path) !== objectId) throw unconfirmed("the uploaded file");
        return await complete({ ok: true, path: parsed.path, objectId });
      }

      if (parsed.operation === "restoreDeletedFile") {
        const rich = liveDocumentKindForPath(parsed.path) === "richdoc";
        await assertOutsideCollection(files, workspaceId, parsed.path, rich);
        const moment = await files.getMoment({ workspaceId, momentId: parsed.deleteMomentId });
        const unavailable = () =>
          refuse("restore-unavailable", "This deleted file can no longer be restored.");
        if (
          !moment ||
          moment.versionId !== "main" ||
          moment.operation !== "delete" ||
          moment.objectId !== parsed.objectId ||
          moment.path !== parsed.path ||
          !moment.beforePresent ||
          moment.beforeContentKind !== "text"
        )
          return unavailable();
        const text =
          moment.beforeText ??
          (moment.beforeBlobSha256
            ? await files.readTextBlob({ workspaceId, sha256: moment.beforeBlobSha256 })
            : null);
        if (text === null) return unavailable();
        const correlationId = `phone-restore:${parsed.requestId}`;
        const hadLineage =
          rich && deps.storage.mainLiveLineageExists({ workspaceId, objectId: parsed.objectId });
        const confirmRestored = async (replayed: boolean): Promise<AccountFileWriteResult> => {
          if (
            rich &&
            !(
              replayed &&
              liveEditors(deps.storage).connected({ workspaceId, objectId: parsed.objectId })
            )
          ) {
            try {
              await seedRichDocLineage(deps.storage, replica, {
                workspaceId,
                path: parsed.path,
                objectId: parsed.objectId,
                force: true,
              });
            } catch (error) {
              if (hadLineage || !(error instanceof DaemonRefusalError)) throw error;
            }
          }
          await replica.sync(signal);
          if (objectAt(parsed.path) !== parsed.objectId) throw unconfirmed("the restore");
          return await complete({ ok: true, path: parsed.path, objectId: parsed.objectId });
        };
        const checkExisting = async (): Promise<AccountFileWriteResult | "replay" | null> => {
          const hit = (await files.resolveFiles({ workspaceId, targets: [{ path: parsed.path }] }))
            .results[0];
          if (hit?.status !== "found") return null;
          if (hit.objectId === parsed.objectId) {
            const { moments } = await files.listMoments({
              workspaceId,
              versionId: "main",
              objectId: parsed.objectId,
              limit: 10,
              metadataOnly: true,
            });
            if (
              moments.some(
                (m) =>
                  m.path === parsed.path &&
                  m.metadataOrigin === "restore" &&
                  m.metadataCorrelationId === correlationId,
              )
            )
              return "replay";
          }
          return refuse("path-exists", "A file with this name already exists.");
        };
        const runMutation = <T>(work: () => Promise<T>) =>
          replica.withSyncPaused ? replica.withSyncPaused(work, signal) : work();
        const outcome = await runMutation(
          async (): Promise<AccountFileWriteResult | "replay" | null> => {
            const already = await checkExisting();
            if (already) return already;
            const deleted = await effectiveDelete(files, workspaceId, parsed.objectId, signal);
            if (deleted?.moment.momentId !== parsed.deleteMomentId) return unavailable();
            // Read before the name is checked, so a file that takes it after the check is refused.
            const { latestMomentOrder } = await files.listMoments({
              workspaceId,
              versionId: "main",
              limit: 1,
              metadataOnly: true,
            });
            const taken = await checkExisting();
            if (taken) return taken;
            if ((await namesInUse(files, workspaceId))(parsed.path))
              return refuse("path-exists", "A file with this name already exists.");
            await assertOutsideCollection(files, workspaceId, parsed.path, rich);
            await authorize();
            if (replica.root)
              await rm(join(replica.root, parsed.path), { force: true }).catch(() => undefined);
            try {
              const written = await files.writeTextFile({
                workspaceId,
                versionId: "main",
                path: parsed.path,
                text,
                publish: true,
                createOnly: true,
                expectedPathClearSinceOrder: latestMomentOrder,
                expectedPathClearObjectId: parsed.objectId,
                expectedPathClearHeadMomentId: deleted.headMomentId,
                restoreBeforeMomentId: parsed.deleteMomentId,
                requestId: parsed.requestId,
                metadata: { origin: "restore", correlationId },
                author,
              });
              if (written.object.id !== parsed.objectId) throw unconfirmed("the restore");
              return null;
            } catch (error) {
              if (!(error instanceof DaemonRefusalError)) throw error;
              const code = error.message;
              if (code === "live-page-owned" || code === "live-document-binding-active")
                return refuse("live-active", ACTIVE_MSG);
              if (code === "target-path-exists" || code === "restore-path-collision")
                return refuse("path-exists", "A file with this name already exists.");
              if (
                code === "synced-deletion-revival-refused" ||
                code === "restore-head-changed" ||
                code === "invalid-input"
              )
                return (await checkExisting()) ?? unavailable();
              throw error;
            }
          },
        );
        if (outcome && outcome !== "replay") return outcome;
        return await confirmRestored(outcome === "replay");
      }

      if (parsed.operation === "restorePageVersion") {
        const { path, objectId } = parsed;
        const main = { workspaceId, versionId: "main", path };
        const correlationId = `phone-version:${parsed.requestId}:${parsed.momentId}`;
        const changed = () =>
          refuse("stale-object", "This page changed since its versions were listed. Try again.");
        const unavailable = () =>
          refuse("restore-unavailable", "This version can no longer be restored.");
        /** A recent write might still be waiting for publication. */
        const localWrite = async () =>
          (
            await files.listMoments({
              workspaceId,
              versionId: "main",
              objectId,
              limit: 50,
              metadataOnly: true,
            })
          ).moments.find(
            (moment) =>
              moment.path === path &&
              moment.metadataOrigin === "restore" &&
              moment.metadataCorrelationId === correlationId,
          )?.momentId;
        const finish = async (restoredMomentId: string) => {
          await replica.sync(signal);
          await authorize();
          const status = deps.storage.mainWriteStatus({
            workspaceId,
            objectId,
            momentId: restoredMomentId,
            path,
          });
          // This copy has already written the text. Main declining it can leave
          // different copies, unlike a stale selection rejected before the write.
          if (status === "refused")
            return refuse(
              "restore-refused",
              "The change did not sync. Check the page and any conflicts on desktop.",
            );
          if (!status || deps.storage.objectIdAtPathInVersion(main) !== objectId)
            throw unconfirmed("the restore");
          return await complete({ ok: true, path, objectId, restoredMomentId });
        };
        await assertOutsideCollection(files, workspaceId, path, true);
        if (deps.storage.objectIdAtPathInVersion(main) !== objectId)
          return refuse("not-found", "This page is no longer here.");
        const already =
          deps.storage.mainRestoreMoment({ workspaceId, objectId, path, correlationId }) ??
          (await localWrite());
        if (already) return await finish(already);
        // Don't retire a live host for an unusable selection. Settlement can add
        // history, so check the selection again while sync is paused below.
        const selection = async () => {
          const history = await readPageHistory(files, { workspaceId, path, objectId, signal });
          if (!history) return refuse("not-found", "This page is no longer here.");
          if (!history.unchangedSince.has(parsed.expectedHeadMomentId)) return changed();
          if (await hasOpenTextConflict(files, workspaceId, "main", path))
            return refuse(
              "conflicted",
              "This page has a sync conflict. Resolve it on desktop, then try again.",
            );
          const version = history.versions.find((one) => one.momentId === parsed.momentId);
          const text =
            version && (await files.readTextBlob({ workspaceId, sha256: version.blobSha256 }));
          if (typeof text !== "string") return unavailable();
          return { history, text };
        };
        const first = await selection();
        if (!("history" in first)) return first;
        await authorize();
        const prepared = await prepareLiveMutation(
          deps,
          workspaceId,
          objectId,
          undefined,
          owner,
          input.nowMs,
          signal,
          { unlessShared: true },
        );
        if (prepared.blocked) return prepared.blocked;
        try {
          await replica.sync(signal);
          await authorize();
          const restore = async (): Promise<AccountFileWriteResult | string> => {
            // Guard the path from the start of this check. The separate object
            // head guard still covers every edit since the phone listed versions.
            const { latestMomentOrder } = await files.listMoments({
              workspaceId,
              versionId: "main",
              limit: 1,
              metadataOnly: true,
            });
            await assertOutsideCollection(files, workspaceId, path, true);
            const selected = await selection();
            if (!("history" in selected)) return selected;
            const { history, text } = selected;
            await authorize();
            try {
              const { moment } = await files.writeTextFile({
                ...main,
                text,
                publish: true,
                expectedSha256: history.blobSha256,
                expectedPathClearSinceOrder: latestMomentOrder,
                expectedPathClearObjectId: objectId,
                expectedPathClearHeadMomentId: history.head.momentId,
                restoreBeforeMomentId: parsed.momentId,
                requestId: parsed.requestId,
                metadata: { origin: "restore", correlationId },
                author,
              });
              return moment.momentId;
            } catch (error) {
              if (!(error instanceof DaemonRefusalError)) throw error;
              switch (error.message) {
                case "live-page-owned":
                case "live-document-binding-active":
                  return refuse("live-active", ACTIVE_MSG);
                case "write-precondition-failed":
                  // The file can already show the chosen text while the live document
                  // still differs. Listing the very same versions again won't fix that.
                  if (
                    (await files.readTextFile({ ...main, maxBytes: LIVE_MARKDOWN_MAX_BYTES }))
                      ?.blobSha256 === history.blobSha256
                  )
                    return refuse(
                      "live-mismatch",
                      "The live and saved copies could not be verified. Nothing was restored.",
                    );
                  return changed();
                case "restore-path-collision":
                case "restore-head-changed":
                  return changed();
                case "ydoc-note-uses-a-newer-body-format":
                case "ydoc-resolution-not-representable":
                case "invalid-input":
                  return unavailable();
                default:
                  throw error;
              }
            }
          };
          const outcome = replica.withSyncPaused
            ? await replica.withSyncPaused(restore, signal)
            : await restore();
          return typeof outcome === "string" ? await finish(outcome) : outcome;
        } finally {
          prepared.release();
        }
      }

      const operationId = `${OPERATION_ID_PREFIX}${parsed.requestId}`;
      const isRename = parsed.operation === "renameFile";
      const srcPath = isRename ? parsed.fromPath : parsed.path;
      const dstPath = isRename ? parsed.toPath : null;
      const caseOnly = dstPath !== null && srcPath.toLowerCase() === dstPath.toLowerCase();
      const rich = liveDocumentKindForPath(srcPath) === "richdoc";
      const resolve = async () => {
        await assertOutsideCollection(files, workspaceId, srcPath, !isRename && rich);
        const targets = dstPath ? [{ path: srcPath }, { path: dstPath }] : [{ path: srcPath }];
        const { versionId, results } = await files.resolveFiles({ workspaceId, targets });
        return { versionId, from: results[0], to: dstPath ? results[1] : undefined };
      };
      const blockedTarget = (to: Awaited<ReturnType<typeof resolve>>["to"]) =>
        to?.status === "found" && (!caseOnly || to.objectId !== parsed.expectedObjectId);
      const stale = () =>
        refuse(
          "stale-object",
          `This file changed before it could be ${isRename ? "renamed" : "deleted"}. Try again.`,
        );
      const finish = async (
        objectId: string,
        deleteMomentId?: string,
      ): Promise<AccountFileWriteResult> => {
        if (dstPath !== null) {
          const linksUpdated = caseOnly
            ? 0
            : (
                await files.rewriteHistoryLinks({
                  workspaceId,
                  operationId,
                  requestId: `${parsed.requestId}:links`,
                  author,
                  cancelSignal: signal,
                })
              ).links;
          await replica.sync(signal);
          if (objectAt(dstPath) !== objectId || (!caseOnly && objectAt(srcPath) === objectId))
            throw unconfirmed("the rename");
          if (rich) {
            const rebound = deps.storage.rebindRetiredServiceHostEnrollment({
              workspaceId,
              objectId,
              toPath: dstPath,
              ownerUserId: owner,
              guard: () => signal.throwIfAborted(),
            });
            if (rebound.status === "blocked") throw unconfirmed("the rename");
          }
          return await complete({
            ok: true,
            fromPath: srcPath,
            path: dstPath,
            objectId,
            linksUpdated,
          });
        }
        await replica.sync(signal);
        if (objectAt(srcPath) === objectId) throw unconfirmed("the deletion");
        deps.storage.clearDrainedDeletedServiceHostEnrollment({
          workspaceId,
          objectId,
          ownerUserId: owner,
          guard: () => signal.throwIfAborted(),
        });
        return await complete({
          ok: true,
          path: srcPath,
          objectId,
          ...(deleteMomentId ? { deleteMomentId } : {}),
        });
      };

      let { versionId, from, to } = await resolve();
      if (from?.status !== "found" || from.objectId !== parsed.expectedObjectId) {
        const canReplay =
          versionId === "main" &&
          (dstPath === null || (to?.status === "found" && to.objectId === parsed.expectedObjectId));
        if (canReplay) {
          const opMoments = (
            await files.readHistoryPage({
              workspaceId,
              versionId: "main",
              objectId: parsed.expectedObjectId,
              operationId,
              limit: 10,
            })
          ).moments;
          const replayed = opMoments.find((m) =>
            dstPath !== null
              ? m.operation === "rename" &&
                m.objectId === parsed.expectedObjectId &&
                m.beforePath === srcPath &&
                m.path === dstPath &&
                m.metadataCorrelationId === operationId
              : m.operation === "delete" &&
                m.objectId === parsed.expectedObjectId &&
                m.path === srcPath &&
                m.metadataCorrelationId === operationId,
          );
          if (replayed)
            return await finish(
              parsed.expectedObjectId,
              dstPath === null ? replayed.momentId : undefined,
            );
        }
        return from?.status === "found"
          ? stale()
          : refuse("not-found", "This file is no longer here.");
      }
      if (blockedTarget(to)) return refuse("path-exists", "A file with this name already exists.");
      let releaseLiveFence: (() => void) | undefined;
      try {
        if (rich) {
          const prepared = await prepareLiveMutation(
            deps,
            workspaceId,
            parsed.expectedObjectId,
            dstPath ?? undefined,
            owner,
            input.nowMs,
            signal,
          );
          if (prepared.blocked) return prepared.blocked;
          releaseLiveFence = prepared.release;
          await replica.sync(signal);
          await authorize();
        }
        const runMutation = <T>(work: () => Promise<T>) =>
          replica.withSyncPaused ? replica.withSyncPaused(work, signal) : work();
        let deleteMomentId: string | undefined;
        const refused = await runMutation(async (): Promise<AccountFileWriteResult | null> => {
          const hold = await files.holdCapture({ operationId });
          try {
            ({ from, to } = await resolve());
            if (from?.status !== "found")
              return refuse("not-found", "This file is no longer here.");
            if (from.objectId !== parsed.expectedObjectId) return stale();
            if (blockedTarget(to))
              return refuse("path-exists", "A file with this name already exists.");
            if (dstPath !== null) {
              const renamed = await files.renameTextFile({
                workspaceId,
                versionId: "main",
                fromPath: srcPath,
                toPath: dstPath,
                requestId: parsed.requestId,
                captureHoldId: hold.holdId,
                metadata: { origin: "api" },
                author,
              });
              if (renamed.object.id !== parsed.expectedObjectId) throw unconfirmed("the rename");
            } else {
              const deleted = await files.deleteTextFile({
                workspaceId,
                versionId: "main",
                path: srcPath,
                expectedObjectId: parsed.expectedObjectId,
                requestId: parsed.requestId,
                captureHoldId: hold.holdId,
                metadata: { origin: "api" },
                author,
              });
              if (replica.root)
                await rm(join(replica.root, srcPath), { force: true }).catch(() => undefined);
              deleteMomentId = deleted.moment.momentId;
            }
            return null;
          } finally {
            await files.releaseCapture(hold.holdId).catch(() => undefined);
          }
        });
        if (refused) return refused;
        return await finish(parsed.expectedObjectId, deleteMomentId);
      } finally {
        releaseLiveFence?.();
      }
    }),
  );
  return { result, cursor: currentAccountFeedCursor(deps.storage, workspaceId) };
}
