import { parseApprovalAgent } from "@dohc/security-contract/approval-provenance";
import { DRAIN_TIMEOUT_HEADER, readBoundedBytes } from "@dohc/service-http";
import { isAppBackendRuntimeError } from "@dohc/app-backend-runtime";
import type { createAppExternalCalls } from "./appExternalCalls";
import { JournalError, type DatasetCursor } from "@dohc/app-backend-runtime/journal";
import {
  DatasetHostError,
  DatasetBindingPendingAttemptError,
  DatasetChangedError,
  DatasetNotArchivedError,
} from "@dohc/app-backend-runtime/dataset-error";
import {
  isDatasetReopenWaitError,
  isDatasetWorkerFailure,
} from "@dohc/app-backend-runtime/supervisor";
import { APP_PUBLICATION_MAX_METADATA_BYTES } from "@dohc/security-contract/app-publication";
import { appGrantRefusal } from "@dohc/security-contract/app-grants";
import { APP_DATASET_MAX_BINDINGS, parseDatasetRevision } from "@dohc/security-contract/dataset";
import { parseDatasetAttemptRequest } from "@dohc/security-contract/dataset-attempts";
import {
  APP_BACKEND_BULK_LIMITS,
  APP_BACKEND_PROFILE_HEADER,
  APP_BACKEND_REQUEST_BYTES,
  AppBackendLimitError,
  DATASET_BATCH_REQUEST_BYTES,
  APP_BACKEND_CATCH_UP_BYTES,
  APP_BACKEND_CATCH_UP_HEADER,
  parseAppBackendJson,
  appBackendChanges,
  appBackendPageRows,
  parseAppBackendInvokeRequest,
  parseAppBackendUploadMeta,
  type AppBackendFile,
} from "@dohc/security-contract/app-backend";
import { DATASET_AUTOMATION_CHAIN_DEPTH } from "@dohc/app-backend-runtime/dataset-automation-claims";
import { CHAIN_STOPPED_PRESS } from "@dohc/automation-executor/automation-failed-notice";
import type { DatasetServerPress } from "./datasetAutomations";
import type { CollectionAutomations } from "@dohc/automation-executor/collection-automations";
import type { RelayDatasetHost } from "./datasetHost";
import type { AppBackendAuth } from "./appBackendAuthority";
import type { AppBackendRoute } from "./appBackendRoutes";
import { createAppBackendAdmission, type AppBackendAdmissionLimits } from "./appBackendAdmission";
import { badRequest, notFound, relayError, RelayError } from "./errors";
import { isIntakeRevision } from "./intakeScope";
import type { AppEventWaits } from "./appEventWaits";
import { parseLinkLogHold } from "./requestInputs";
import type { SyncRelayStorage } from "./storage";
import type { StorageContext } from "./storage/context";
import { sharedSuccessor } from "./storage/publications";
import { guardedStreamResponse, type createLinkResponseStreams } from "./linkResponseStreams";
import { streamedBody } from "./streamedBody";

/** The largest JSON body a dataset action reads. */
export function datasetRequestBytes(action: DatasetRoute["action"], owner = false): number {
  if (owner && action === "invoke") return APP_BACKEND_BULK_LIMITS.requestBytes;
  if (owner && action === "invoke-many") return DATASET_BATCH_REQUEST_BYTES;
  return action === "activate" || action === "prepare-migration"
    ? 1024 * 1024
    : // An app candidate up to its bound, inside the `localApp` wrapper.
      action === "binding" || action === "local-app"
      ? APP_PUBLICATION_MAX_METADATA_BYTES + 1024
      : APP_BACKEND_REQUEST_BYTES;
}

/**
 * The journal from `after` to the head, with each change's bytes, or null when
 * it holds a checkpoint, more than one page, or more than the response carries.
 * The kept copy then catches up through its own routes.
 */
function journalAfter(
  host: RelayDatasetHost,
  auth: Extract<AppBackendAuth, { kind: "named" }>,
  scope: { workspaceId: string; datasetId: string },
  after: DatasetCursor,
) {
  try {
    const { head } = host.replicaCapture(auth, scope);
    if (head.revision < after.revision) return null;
    const page =
      head.revision === after.revision
        ? { records: [] }
        : host.replicaPage(auth, { ...scope, through: head, after, limit: 32 });
    if (page.records.length !== head.revision - after.revision) return null;
    let bytes = 0;
    const changesets: string[] = [];
    for (const record of page.records) {
      if (record.kind !== "event") return null;
      bytes += record.byteLength;
      if (bytes > APP_BACKEND_CATCH_UP_BYTES / 2) return null;
      const changeset = host.replicaBlob(auth, {
        ...scope,
        record,
        offset: 0,
        length: record.byteLength,
      });
      changesets.push(Buffer.from(changeset).toString("base64"));
    }
    const catchUp = { head, records: page.records, changesets };
    return Buffer.byteLength(JSON.stringify(catchUp)) > APP_BACKEND_CATCH_UP_BYTES ? null : catchUp;
  } catch {
    // The change is committed either way; the copy's own catch-up reports any problem.
    return null;
  }
}

export interface DatasetRoute {
  route: "dataset";
  workspaceId: string;
  datasetId?: string;
  transferId?: string;
  named?: boolean;
  action:
    | "press"
    | "list"
    | "activate"
    | "describe"
    | "artifacts"
    | "approval"
    | "confirm-approval"
    | "invoke"
    | "invoke-many"
    | "prepare-migration"
    | "approve-migration"
    | "discard-migration"
    | "migration-preview-page"
    | "permissions"
    | "grant"
    | "binding"
    | "local-app"
    | "upload"
    | "file"
    | "history"
    | "history-revision"
    | "import"
    | "export"
    | "lifecycle"
    | "archive"
    | "restore"
    | "pending-attempts"
    | "reconcile-attempt"
    | "cancel-attempt"
    | "delete-preview"
    | "delete"
    | "deletion-status"
    | "trace";
}
const headers = {
  "cache-control": "private, no-store",
  "cross-origin-resource-policy": "same-origin",
  "x-content-type-options": "nosniff",
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export function datasetId(value: string | undefined): string {
  if (!value || !uuid.test(value)) throw notFound();
  return value;
}
function record(
  raw: unknown,
  required: string[],
  optional: string[] = [],
): Record<string, unknown> {
  if (
    !raw ||
    typeof raw !== "object" ||
    Array.isArray(raw) ||
    required.some((key) => !Object.hasOwn(raw, key)) ||
    Object.keys(raw).some((key) => !required.includes(key) && !optional.includes(key))
  )
    throw badRequest("Invalid dataset request.");
  return raw as Record<string, unknown>;
}
function text(value: unknown, max = 256): string {
  if (
    typeof value !== "string" ||
    !value.length ||
    value.includes("\0") ||
    Buffer.byteLength(value) > max
  )
    throw badRequest("Invalid dataset value.");
  return value;
}
function positive(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 1)
    throw badRequest("Invalid dataset revision.");
  return Number(value);
}
function digest(value: unknown): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value))
    throw badRequest("Invalid dataset digest.");
  return value;
}
/** A Collection operation grant as a request names it. A caller that sets `discover` leaves it out of the body. */
export function parseDataGrant(raw: unknown, discover?: boolean) {
  const keys = ["operationIds", "revision", "revisionSha256"];
  const value = record(raw, discover === undefined ? [...keys, "discover"] : keys);
  const shown = discover ?? value.discover;
  if (
    !Array.isArray(value.operationIds) ||
    value.operationIds.length > 128 ||
    typeof shown !== "boolean"
  )
    throw badRequest("Invalid dataset grant.");
  return {
    operationIds: value.operationIds.map((value) => datasetId(text(value))),
    discover: shown,
    revision: positive(value.revision),
    revisionSha256: digest(value.revisionSha256),
  };
}
function cursor(value: unknown, scope: { workspaceId: string; datasetId: string }): DatasetCursor {
  const row = record(value, [
    "workspaceId",
    "datasetId",
    "hostEpoch",
    "approvedRevisionHash",
    "revision",
    "digest",
  ]);
  if (
    row.workspaceId !== scope.workspaceId ||
    row.datasetId !== scope.datasetId ||
    !Number.isSafeInteger(row.revision) ||
    Number(row.revision) < 0
  )
    throw badRequest("Invalid dataset cursor.");
  return {
    ...scope,
    hostEpoch: text(row.hostEpoch),
    approvedRevisionHash: digest(row.approvedRevisionHash),
    revision: Number(row.revision),
    digest: digest(row.digest),
  };
}
/** An upload's metadata, sent ahead of its bytes in `x-dohc-app-meta`. */
function uploadMeta<T>(request: Request, parse: (value: unknown) => T): T {
  const raw = request.headers.get("x-dohc-app-meta");
  if (!raw || raw.length > 4096) throw badRequest("Invalid app upload.");
  try {
    return parse(JSON.parse(decodeURIComponent(raw)));
  } catch (error) {
    if (error instanceof AppBackendLimitError) throw relayError("payload_too_large", error.message);
    throw badRequest("Invalid app upload.");
  }
}
/** An owner or named upload's metadata: an app upload's, pinned to the Collection's revision. */
const datasetUploadMeta = (named?: boolean) => (value: unknown) => {
  const { revision, revisionSha256, fieldId, ...file } = record(value, [
    "revision",
    "revisionSha256",
    "idempotencyKey",
    "name",
    "contentType",
    "byteLength",
    ...(named ? ["fieldId"] : []),
  ]);
  const { authorityRevision, ...meta } = parseAppBackendUploadMeta({
    ...file,
    authorityRevision: revision,
  });
  return {
    ...meta,
    revision: authorityRevision,
    revisionSha256: digest(revisionSha256),
    fieldId: named ? datasetId(text(fieldId)) : "",
  };
};
/** A Collection file's bytes as they stream, named in `x-dohc-app-file`. */
function fileResponse(
  read: { file: AppBackendFile; bytes: AsyncIterable<Uint8Array> },
  options: Parameters<typeof guardedStreamResponse>[2],
) {
  return guardedStreamResponse(
    read.bytes,
    {
      ...headers,
      "content-type": "application/octet-stream",
      "content-length": String(read.file.byteLength),
      "x-dohc-app-file": encodeURIComponent(JSON.stringify(read.file)),
      [DRAIN_TIMEOUT_HEADER]: "1",
    },
    options,
  );
}
function input(value: unknown) {
  try {
    return parseAppBackendJson(value, 64 * 1024);
  } catch {
    throw badRequest("Invalid operation input.");
  }
}
async function json(
  request: Request,
  signal: AbortSignal,
  maximum: number,
): Promise<{ raw: unknown; requestBytes: number }> {
  if (
    request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
    "application/json"
  )
    throw badRequest("Dataset requests require JSON.");
  try {
    const bytes = await readBoundedBytes(request, maximum, signal);
    return {
      raw: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown,
      requestBytes: bytes.byteLength,
    };
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof RangeError) throw relayError("payload_too_large", error.message);
    throw badRequest("Invalid dataset JSON.");
  }
}
export async function response(run: () => unknown, deadline?: AbortSignal): Promise<Response> {
  try {
    const value = await run();
    return value instanceof Response ? value : Response.json(value, { headers });
  } catch (error) {
    if (
      error instanceof AppBackendLimitError ||
      (error instanceof Error && error.name === "AppBackendLimitError")
    )
      throw relayError("payload_too_large", error.message);
    if (isAppBackendRuntimeError(error))
      return Response.json(
        { code: error.refusal.code, message: error.refusal.message },
        { status: 409, headers },
      );
    if (isDatasetReopenWaitError(error) || isDatasetWorkerFailure(error))
      return Response.json(
        { code: error.code, message: error.message },
        {
          status: 503,
          headers: {
            ...headers,
            ...(error.retryAfterMs
              ? { "retry-after": String(Math.ceil(error.retryAfterMs / 1000)) }
              : {}),
          },
        },
      );
    if (deadline?.aborted && error === deadline.reason) throw relayError("server_busy");
    if (error instanceof JournalError)
      throw relayError(error.code === "invalid" ? "bad_request" : "conflict");
    if (
      error instanceof DatasetBindingPendingAttemptError ||
      error instanceof DatasetNotArchivedError ||
      error instanceof DatasetChangedError
    )
      throw relayError("conflict", error.message);
    if (error instanceof DatasetHostError)
      throw relayError(
        error.code === "not_authorized"
          ? "not_found"
          : error.code === "invalid"
            ? "bad_request"
            : "conflict",
      );
    if (error instanceof Error && error.name === "PersistentRuntimeError") {
      const code = (error as { code?: unknown }).code;
      if (
        code === "stale_revision" ||
        code === "pending_operation" ||
        (code === "operation_failed" && error.message.includes("intake_not_empty:"))
      )
        throw relayError("conflict", error.message);
      if (code === "invalid_schema" || code === "invalid_input") throw badRequest(error.message);
    }
    throw error;
  }
}

function invocationResponse({
  profile,
  ...result
}: Awaited<ReturnType<RelayDatasetHost["invoke"]>> & {
  catchUp?: ReturnType<typeof journalAfter>;
}): Response {
  return Response.json(result, {
    headers: profile === "bulk" ? { ...headers, [APP_BACKEND_PROFILE_HEADER]: profile } : headers,
  });
}

export function createDatasetRoutes(
  host: RelayDatasetHost,
  storage: SyncRelayStorage,
  options: {
    limits?: Partial<AppBackendAdmissionLimits>;
    nowMs: () => number;
    pressDataset?: (
      auth: Extract<AppBackendAuth, { kind: "named" }>,
      input: DatasetServerPress,
      signal: AbortSignal,
    ) => ReturnType<CollectionAutomations["pressDataset"]>;
  },
) {
  const admit = createAppBackendAdmission(options.limits);
  return async (
    request: Request,
    route: DatasetRoute,
    auth: Extract<AppBackendAuth, { kind: "named" }>,
    fromDesktop: () => Promise<boolean> = async () => false,
    /** Checks the caller is still signed in, before each chunk of a file they read. */
    signedIn?: () => Promise<void>,
  ): Promise<Response> => {
    const localApp = async (raw: object, signal: AbortSignal) => {
      const candidate = record(raw, ["localApp"]).localApp;
      const external = Object.hasOwn(Object(candidate), "external");
      const refused = appGrantRefusal("approve", { external }, false);
      if (refused) {
        const desktop = await fromDesktop();
        signal.throwIfAborted();
        if (!desktop) throw relayError("conflict", refused.reason);
      }
      signal.throwIfAborted();
      return candidate;
    };
    if (route.action === "import") {
      if (!route.transferId || !["GET", "POST"].includes(request.method))
        throw relayError("method_not_allowed");
      if (!storage.workspaces.isOwnedBy(route.workspaceId, auth.userId)) throw notFound();
      if (new URL(request.url).search) throw badRequest("Dataset imports do not accept a query.");
      const scope = {
        workspaceId: route.workspaceId,
        datasetId: route.datasetId!,
        transferId: route.transferId,
      };
      if (request.method === "GET") return response(() => host.recoveryImportStatus(auth, scope));
      const body = streamedBody(request, {
        refusal: "Dataset import requires a recovery stream.",
        idleMs: 120_000,
        signal: AbortSignal.any([request.signal, storage.unavailable]),
        check: () => {
          if (!storage.workspaces.isOwnedBy(scope.workspaceId, auth.userId)) throw notFound();
        },
      });
      const rawCursor = request.headers.get("x-dohc-dataset-source-cursor");
      if (!rawCursor || Buffer.byteLength(rawCursor) > 1024)
        throw badRequest("Invalid recovery source cursor.");
      let value;
      try {
        value = JSON.parse(rawCursor);
      } catch {
        throw badRequest("Invalid recovery source cursor.");
      }
      const cursor = record(value, [
        "workspaceId",
        "datasetId",
        "hostEpoch",
        "approvedRevisionHash",
        "revision",
        "digest",
      ]);
      if (
        cursor.workspaceId !== scope.workspaceId ||
        cursor.datasetId !== scope.datasetId ||
        !Number.isSafeInteger(cursor.revision) ||
        Number(cursor.revision) < 0
      )
        throw badRequest("Invalid recovery source cursor.");
      const sourceCursor = {
        workspaceId: scope.workspaceId,
        datasetId: scope.datasetId,
        hostEpoch: text(cursor.hostEpoch),
        approvedRevisionHash: digest(cursor.approvedRevisionHash),
        revision: Number(cursor.revision),
        digest: digest(cursor.digest),
      };
      const manifestSha256 = digest(request.headers.get("x-dohc-dataset-manifest-sha256"));
      const release = admit(
        {
          dataset: JSON.stringify([scope.workspaceId, scope.datasetId]),
          participant: auth.userId,
          organizer: true,
        },
        "restore",
        options.nowMs(),
      );
      try {
        return await response(() =>
          host.importRecovery(auth, {
            ...scope,
            manifestSha256,
            sourceCursor,
            stream: body.chunks,
            activate: true,
            signal: body.signal,
          }),
        );
      } finally {
        body.end();
        release();
      }
    }
    const read = [
      "list",
      "describe",
      "artifacts",
      "approval",
      "permissions",
      "history",
      "history-revision",
      "lifecycle",
      "pending-attempts",
      "delete-preview",
      "deletion-status",
      "trace",
    ].includes(route.action);
    if (request.method !== (read ? "GET" : "POST")) throw relayError("method_not_allowed");
    const query = new URL(request.url).searchParams;
    const allowedQuery =
      route.action === "history"
        ? ["beforeRevision", "limit", "metadataOnly"]
        : route.action === "history-revision"
          ? ["revisionSha256"]
          : route.action === "list"
            ? ["after", "limit", "includeArchived"]
            : route.action === "describe"
              ? ["includeArchived"]
              : route.action === "permissions" ||
                  route.action === "lifecycle" ||
                  route.action === "pending-attempts" ||
                  route.action === "delete-preview"
                ? ["after", "limit"]
                : route.action === "trace"
                  ? ["limit"]
                  : [];
    if (
      [...query.keys()].some((key) => !allowedQuery.includes(key)) ||
      allowedQuery.some((key) => query.getAll(key).length > 1) ||
      (query.has("metadataOnly") && !["true", "false"].includes(query.get("metadataOnly")!)) ||
      (query.has("includeArchived") && !["true", "false"].includes(query.get("includeArchived")!))
    )
      throw badRequest("Invalid dataset query.");
    const meta =
      route.action === "upload" && request.method === "POST"
        ? uploadMeta(request, datasetUploadMeta(route.named))
        : undefined;
    // An upload's body arrives at no less than 128 KiB/s, after a minute's grace.
    const deadline = AbortSignal.timeout(
      meta ? 60_000 + Math.ceil(meta.byteLength / 131.072) : 30_000,
    );
    const live = AbortSignal.any([request.signal, storage.unavailable]);
    const signal = AbortSignal.any([live, deadline]);
    const scope = { workspaceId: route.workspaceId, datasetId: route.datasetId! };
    // Read before admission, so a slow sender holds no slot. An upload's body
    // streams after it, bounded by its deadlines and one upload per participant.
    const owner = !auth.grantId && storage.workspaces.isOwnedBy(scope.workspaceId, auth.userId);
    const { raw, requestBytes } =
      read || meta
        ? { raw: undefined, requestBytes: undefined }
        : await json(request, signal, datasetRequestBytes(route.action, owner));
    let upload: ReturnType<RelayDatasetHost["ownerUpload"]> | undefined;
    if (meta) {
      const refused = await response(
        () =>
          (upload = route.named
            ? host.dataUpload(auth, { ...scope, ...meta }, signal)
            : host.ownerUpload(auth, { ...scope, ...meta }, signal)) && null,
      );
      if (!upload) return refused;
    }
    let streamed = false,
      uploaded: ReturnType<typeof streamedBody> | undefined;
    const release = admit(
      {
        dataset: JSON.stringify([route.workspaceId, route.datasetId ?? "catalog"]),
        participant: auth.userId,
        organizer:
          storage.workspaces.isOwnedBy(route.workspaceId, auth.userId) ||
          host.memberAdmin(auth, route.workspaceId),
      },
      route.action,
      options.nowMs(),
    );
    try {
      if (upload)
        uploaded = streamedBody(request, {
          refusal: "Invalid dataset upload.",
          idleMs: 30_000,
          byteLength: meta!.byteLength,
          signal,
          check: upload.check,
        });
      return await response(async () => {
        signal.throwIfAborted();
        const page = {
          after: query.has("after") ? text(query.get("after")) : undefined,
          limit: query.has("limit") ? positive(Number(query.get("limit"))) : undefined,
        };
        if (route.action === "pending-attempts") {
          if (
            page.after !== undefined &&
            (!/^(0|[1-9][0-9]*)$/.test(page.after) || !Number.isSafeInteger(Number(page.after)))
          )
            throw badRequest("Invalid pending attempt cursor.");
          if (page.limit !== undefined && page.limit > 100)
            throw badRequest("Invalid pending attempt page size.");
          return host.pendingAttempts(auth, {
            ...scope,
            after: page.after === undefined ? undefined : Number(page.after),
            limit: page.limit,
          });
        }
        const includeArchived = query.get("includeArchived") === "true";
        if (route.action === "list")
          return host.list(auth, { workspaceId: route.workspaceId, ...page, includeArchived });
        if (route.action === "describe") return host.describe(auth, { ...scope, includeArchived });
        if (route.action === "trace") {
          if (!owner) throw notFound();
          return host.trace(auth, { ...scope, limit: page.limit });
        }
        if (route.action === "deletion-status") {
          if (!storage.workspaces.isOwnedBy(scope.workspaceId, auth.userId)) throw notFound();
          return host.deletionStatus(auth, scope);
        }
        if (route.action === "delete-preview") {
          if (!storage.workspaces.isOwnedBy(scope.workspaceId, auth.userId)) throw notFound();
          if (page.limit !== undefined && page.limit > 100)
            throw badRequest("Invalid deletion preview page size.");
          return host.deletePreview(auth, { ...scope, ...page });
        }
        if (route.action === "lifecycle") return host.lifecycle(auth, { ...scope, ...page });
        if (route.action === "artifacts") {
          try {
            return host.approvedArtifacts(auth, scope);
          } catch (error) {
            // A Collection this server never held is new to it, as the desktop's staging reads a 404.
            if (
              error instanceof JournalError &&
              error.message === "This Collection is not set up yet."
            )
              throw notFound();
            throw error;
          }
        }
        if (route.action === "approval") return host.approval(auth, scope);
        if (route.action === "confirm-approval") {
          const body = record(raw, ["revisionSha256"]);
          return host.confirmApproval(auth, {
            ...scope,
            revisionSha256: digest(body.revisionSha256),
          });
        }
        if (route.action === "permissions") return host.permissions(auth, { ...scope, ...page });
        if (route.action === "history-revision")
          return host.historyRevision(auth, {
            ...scope,
            revisionSha256: digest(query.get("revisionSha256")),
          });
        if (route.action === "history")
          return host.history(auth, {
            ...scope,
            metadataOnly: query.get("metadataOnly") === "true",
            limit: page.limit,
            beforeRevision: query.has("beforeRevision")
              ? positive(Number(query.get("beforeRevision")))
              : undefined,
          });
        if (
          route.action === "approve-migration" ||
          route.action === "discard-migration" ||
          route.action === "migration-preview-page"
        ) {
          const body = record(
            raw,
            ["candidateId", ...(route.action === "approve-migration" ? ["checkpointSha256"] : [])],
            route.action === "migration-preview-page"
              ? ["after", "limit"]
              : route.action === "approve-migration"
                ? ["approvalAgent", "changeSha256"]
                : [],
          );
          const candidate = { ...scope, candidateId: datasetId(text(body.candidateId)), signal };
          if (route.action === "approve-migration") {
            const pin = storage.workspaces.intake(scope.workspaceId);
            if (pin && body.approvalAgent !== undefined)
              throw relayError(
                "conflict",
                "This deployment hosts only its registered intake revision.",
              );
            return host.approveMigration(auth, {
              ...candidate,
              checkpointSha256: digest(body.checkpointSha256),
              ...(body.changeSha256 === undefined
                ? {}
                : { changeSha256: digest(body.changeSha256) }),
              ...(body.approvalAgent === undefined
                ? {}
                : { approvalAgent: approvalAgent(body.approvalAgent) }),
            });
          }
          if (route.action === "discard-migration") {
            await host.discardMigration(auth, candidate);
            return { discarded: true };
          }
          return host.migrationPreviewPage(auth, {
            ...candidate,
            after: body.after === undefined ? undefined : text(body.after, 1024),
            limit: body.limit === undefined ? undefined : positive(body.limit),
          });
        }
        if (route.action === "reconcile-attempt" || route.action === "cancel-attempt") {
          const body = record(raw, ["reference", "acknowledge"]);
          if (body.acknowledge !== true)
            throw badRequest("Attempt reconciliation requires acknowledgment.");
          const input = { ...scope, reference: digest(body.reference), acknowledge: true as const };
          return route.action === "cancel-attempt"
            ? host.cancelAttempt(auth, input)
            : host.reconcileAttempt(auth, input);
        }
        if (route.action === "delete") {
          if (!storage.workspaces.isOwnedBy(scope.workspaceId, auth.userId)) throw notFound();
          const body = record(raw, ["expected", "reviewToken", "acknowledge"]);
          if (body.acknowledge !== true)
            throw badRequest("Permanent deletion requires acknowledgment.");
          const expected = record(body.expected, [
            "workspaceId",
            "datasetId",
            "hostEpoch",
            "approvedRevisionHash",
            "revision",
            "digest",
          ]);
          if (
            expected.workspaceId !== scope.workspaceId ||
            expected.datasetId !== scope.datasetId ||
            !Number.isSafeInteger(expected.revision) ||
            Number(expected.revision) < 0
          )
            throw badRequest("Invalid dataset cursor.");
          return host.deleteDataset(auth, {
            ...scope,
            acknowledge: true,
            reviewToken: digest(body.reviewToken),
            expected: {
              ...scope,
              hostEpoch: text(expected.hostEpoch),
              approvedRevisionHash: digest(expected.approvedRevisionHash),
              revision: Number(expected.revision),
              digest: digest(expected.digest),
            },
          });
        }
        if (route.action === "archive" || route.action === "restore") {
          record(raw, []);
          return route.action === "archive"
            ? host.archiveDataset(auth, scope)
            : host.restoreDataset(auth, scope);
        }
        if (upload) return await upload.write(uploaded!.chunks);
        if (route.action === "file") {
          const body = record(raw, [
            "revision",
            "revisionSha256",
            "fileId",
            ...(route.named ? ["read"] : []),
          ]);
          const pinned = {
            ...scope,
            revision: positive(body.revision),
            revisionSha256: digest(body.revisionSha256),
            fileId: text(body.fileId, 128),
          };
          if (route.named) {
            const read = record(body.read, ["operationId", "fieldId", "input"]);
            const opened = await host.dataReadFile(
              auth,
              {
                ...pinned,
                operationId: datasetId(text(read.operationId)),
                fieldId: datasetId(text(read.fieldId)),
                input: input(read.input),
              },
              signal,
            );
            streamed = true;
            return fileResponse(opened, {
              register: () => () => undefined,
              release,
              terminatedMessage: "Collection file access changed during stream",
              ...(signedIn ? { refresh: signedIn } : {}),
              guard: opened.permitted,
              signal: live,
            });
          }
          const opened = host.ownerReadFile(auth, pinned, signal);
          streamed = true;
          return fileResponse(opened, {
            register: () => () => undefined,
            release,
            terminatedMessage: "Collection file access changed during stream",
            ...(signedIn ? { refresh: signedIn } : {}),
            signal: live,
          });
        }
        if (route.action === "activate" || route.action === "prepare-migration") {
          const body = record(
            raw,
            [
              "revision",
              "schemaSql",
              "operationSource",
              ...(route.action === "prepare-migration" ? ["expected", "migrationSql"] : []),
            ],
            ["capacityBytes", ...(route.action === "activate" ? ["approvalAgent"] : ["restore"])],
          );
          let revision;
          try {
            revision = parseDatasetRevision(body.revision);
          } catch {
            throw badRequest("Invalid dataset revision.");
          }
          if (revision.datasetId !== scope.datasetId)
            throw badRequest("Dataset identity does not match this route.");
          const pin = storage.workspaces.intake(scope.workspaceId);
          if (
            pin &&
            (route.action === "activate"
              ? !isIntakeRevision(pin, revision)
              : body.restore === true ||
                !isIntakeRevision(pin, revision, { allowRevisionAdvance: true }))
          )
            throw relayError(
              "conflict",
              "This deployment hosts only its registered intake revision.",
            );
          const input = {
            ...scope,
            revision,
            schemaSql: text(body.schemaSql, 256 * 1024),
            operationSource: text(body.operationSource, 256 * 1024),
            signal,
          };
          if (route.action === "activate")
            return host.activate(auth, {
              ...input,
              ...(body.approvalAgent === undefined
                ? {}
                : { approvalAgent: approvalAgent(body.approvalAgent) }),
              ...(body.capacityBytes === undefined
                ? {}
                : { capacityBytes: positive(body.capacityBytes) }),
            });
          if (body.capacityBytes !== undefined)
            throw badRequest("Dataset migrations cannot change capacity through this route.");
          if (body.restore !== undefined && body.restore !== true)
            throw badRequest("Invalid restore flag.");
          const expected = record(body.expected, [
            "workspaceId",
            "datasetId",
            "hostEpoch",
            "approvedRevisionHash",
            "revision",
            "digest",
          ]);
          if (
            expected.workspaceId !== scope.workspaceId ||
            expected.datasetId !== scope.datasetId ||
            !Number.isSafeInteger(expected.revision) ||
            Number(expected.revision) < 0
          )
            throw badRequest("Invalid dataset cursor.");
          return host.prepareMigration(auth, {
            ...input,
            migrationSql: text(body.migrationSql, 256 * 1024),
            ...(body.restore === true ? { restore: true as const } : {}),
            expected: {
              ...scope,
              hostEpoch: text(expected.hostEpoch),
              approvedRevisionHash: digest(expected.approvedRevisionHash),
              revision: Number(expected.revision),
              digest: digest(expected.digest),
            },
          });
        }
        if (route.action === "press") {
          if (!options.pressDataset) throw notFound();
          const body = record(
            raw,
            ["table", "field", "recordId", "pressId", "confirmed"],
            ["agent"],
          );
          if (!Array.isArray(body.confirmed) || body.confirmed.length > 128)
            throw badRequest("Invalid dataset request.");
          return options.pressDataset(
            auth,
            {
              datasetId: scope.datasetId,
              table: text(body.table),
              field: text(body.field),
              recordId: text(body.recordId, 1024),
              pressId: text(body.pressId, 256),
              by: pressingActor(body.agent),
              confirmed: body.confirmed.map((value) => text(value)),
            },
            signal,
          );
        }
        if (route.action === "invoke") {
          const body = record(
            raw,
            ["revision", "revisionSha256", "operationId", "input", "idempotencyKey"],
            ["agent"],
          );
          const agent = owningAgent(body.agent);
          if (
            agent &&
            (auth.grantId || !storage.workspaces.isOwnedBy(scope.workspaceId, auth.userId))
          )
            throw notFound();
          const named = request.headers.get(APP_BACKEND_CATCH_UP_HEADER);
          let after: DatasetCursor | undefined;
          if (named !== null) {
            if (Buffer.byteLength(named) > 1024) throw badRequest("Invalid dataset cursor.");
            let value: unknown;
            try {
              value = JSON.parse(named);
            } catch {
              throw badRequest("Invalid dataset cursor.");
            }
            after = cursor(value, scope);
          }
          const result = await host.invoke(agent ? { ...auth, agent } : auth, {
            ...scope,
            revision: positive(body.revision),
            revisionSha256: digest(body.revisionSha256),
            operationId: datasetId(text(body.operationId)),
            input: body.input,
            requestBytes,
            idempotencyKey: text(body.idempotencyKey, 128),
            signal,
          });
          // The owner's kept copy names where it is, and gets the journal after it, so it
          // needs no other request. Only the owner reads the journal, as on the copy's routes.
          if (
            after === undefined ||
            !storage.workspaces.isOwnedBy(scope.workspaceId, auth.userId) ||
            auth.grantId
          )
            return invocationResponse(result);
          const catchUp = journalAfter(host, auth, scope, after);
          return invocationResponse(catchUp ? { ...result, catchUp } : result);
        }
        if (route.action === "invoke-many") {
          if (auth.grantId || !storage.workspaces.isOwnedBy(scope.workspaceId, auth.userId))
            throw notFound();
          const body = record(
            raw,
            ["revision", "revisionSha256", "operationId", "rows"],
            ["agent"],
          );
          if (!Array.isArray(body.rows)) throw badRequest("Invalid operation rows.");
          const agent = owningAgent(body.agent);
          return host.invokeMany(agent ? { ...auth, agent } : auth, {
            ...scope,
            revision: positive(body.revision),
            revisionSha256: digest(body.revisionSha256),
            operationId: datasetId(text(body.operationId)),
            rows: body.rows.map((value: unknown) => {
              const row = record(value, ["input", "idempotencyKey"]);
              return { input: row.input, idempotencyKey: text(row.idempotencyKey, 128) };
            }),
            requestBytes,
            signal,
          });
        }
        if (route.action === "local-app") {
          if (auth.grantId) throw notFound();
          if (raw && typeof raw === "object" && Object.hasOwn(raw, "localApp")) {
            return host.approveLocalAppWorkspace(auth, {
              workspaceId: route.workspaceId,
              candidate: await localApp(raw, signal),
            });
          }
          const body = record(raw, ["publicationId", "enabled"]);
          if (body.enabled !== false) throw badRequest("Invalid app binding.");
          host.withdrawLocalAppWorkspace(auth, {
            workspaceId: route.workspaceId,
            publicationId: digest(body.publicationId),
          });
          return { ok: true };
        }
        if (route.action === "binding") {
          // An app the owner approved on their own computer, which runs here as itself.
          if (raw && typeof raw === "object" && Object.hasOwn(raw, "localApp"))
            return host.approveLocalApp(auth, {
              ...scope,
              candidate: await localApp(raw, signal),
            });
          const body = record(raw, ["publicationId", "enabled"]);
          if (typeof body.enabled !== "boolean") throw badRequest("Invalid app binding.");
          const input = { ...scope, publicationId: digest(body.publicationId) };
          if (body.enabled) host.bindPublication(auth, input);
          else host.unbindPublication(auth, input);
          return { ok: true };
        }
        if (raw && typeof raw === "object" && Object.hasOwn(raw, "defaults")) {
          const value = record(record(raw, ["defaults"]).defaults, [
            "view",
            "comment",
            "edit",
            "revision",
            "revisionSha256",
          ]);
          const operations = (list: unknown) => {
            if (!Array.isArray(list) || list.length > 128)
              throw badRequest("Invalid Collection defaults.");
            return [...new Set(list.map((value) => datasetId(text(value))))];
          };
          return host.setWorkspaceDefaults(auth, {
            ...scope,
            defaults: {
              view: operations(value.view),
              comment: operations(value.comment),
              edit: operations(value.edit),
              revision: positive(value.revision),
              revisionSha256: digest(value.revisionSha256),
            },
          });
        }
        const body = record(raw, ["grant"], ["grantId", "principalKey"]);
        if (Object.hasOwn(body, "principalKey")) {
          if (body.grant !== null || Object.hasOwn(body, "grantId"))
            throw badRequest("Invalid dataset grant removal.");
          host.removeDataGrant(auth, { ...scope, principalKey: text(body.principalKey) });
          return { ok: true };
        }
        const grant = body.grant === null ? null : parseDataGrant(body.grant);
        host.setDataGrant(auth, { ...scope, grantId: text(body.grantId), grant });
        return { ok: true };
      }, deadline);
    } catch (error) {
      if (
        error instanceof RelayError &&
        error.code === "not_found" &&
        GOVERNANCE_ACTIONS.includes(route.action) &&
        !storage.workspaces.isOwnedBy(route.workspaceId, auth.userId) &&
        storage.members.roleOf(route.workspaceId, auth.userId)?.role !== "admin"
      )
        throw relayError("members_forbidden");
      if (
        error instanceof RelayError &&
        error.code === "not_found" &&
        GOVERNANCE_ACTIONS.includes(route.action) &&
        route.datasetId &&
        host.memberAdmin(auth, route.workspaceId) &&
        !host.keeps(route.workspaceId, route.datasetId)
      )
        throw relayError("dataset_kept_by_owner");
      throw error;
    } finally {
      uploaded?.end();
      if (!streamed) release();
    }
  };
}

const GOVERNANCE_ACTIONS: readonly string[] = [
  "artifacts",
  "approval",
  "activate",
  "prepare-migration",
  "migration-preview-page",
  "approve-migration",
  "discard-migration",
];

// Who pressed for the verified person: the person, or their agent at its
// run's chain depth. The agent is provenance only; access is the person's.
// A press at the chain's limit would start nothing, so it is refused here.
function pressingActor(value: unknown): DatasetServerPress["by"] {
  if (value === undefined) return { kind: "human" };
  const agent = record(value, ["originId", "depth"]);
  if (!Number.isSafeInteger(agent.depth) || Number(agent.depth) < 0)
    throw badRequest("Invalid dataset request.");
  if (Number(agent.depth) >= DATASET_AUTOMATION_CHAIN_DEPTH) throw badRequest(CHAIN_STOPPED_PRESS);
  return { kind: "agent", originId: text(agent.originId), depth: Number(agent.depth) };
}

// The owner's agent that makes a change through the owner's session, at its
// run's chain depth. Provenance only: access is the owner's.
function owningAgent(value: unknown): { depth: number; agentId?: string } | undefined {
  if (value === undefined) return undefined;
  const agent = record(value, ["depth"], ["agentId"]);
  if (!Number.isSafeInteger(agent.depth) || Number(agent.depth) < 0)
    throw badRequest("Invalid dataset request.");
  return agent.agentId === undefined
    ? { depth: Number(agent.depth) }
    : { depth: Number(agent.depth), agentId: text(agent.agentId) };
}

function parseEventsSince(value: string | null): Map<string, number> | null {
  if (value === null) return null;
  const since = new Map<string, number>();
  const pairs = value === "" ? [] : value.split(",");
  if (pairs.length > APP_DATASET_MAX_BINDINGS) return null;
  for (const pair of pairs) {
    const match = /^((?:[a-z][a-z0-9_-]{0,63})?):(0|[1-9][0-9]{0,15})$/.exec(pair);
    const revision = Number(match?.[2]);
    if (!match || since.has(match[1]!) || !Number.isSafeInteger(revision)) return null;
    since.set(match[1]!, revision);
  }
  return since;
}

function approvalAgent(value: unknown) {
  try {
    return parseApprovalAgent(value);
  } catch {
    throw badRequest("Invalid approval agent.");
  }
}

export function createDatasetAppRoutes(
  host: RelayDatasetHost,
  storage: SyncRelayStorage,
  options: {
    limits?: Partial<AppBackendAdmissionLimits>;
    nowMs: () => number;
    shareSenderLabel?: (userId: string) => Promise<string>;
    /** Without app publishing, only an app the owner approved on their own computer runs here. */
    publications: boolean;
    events?: AppEventWaits;
    external?: ReturnType<typeof createAppExternalCalls>;
    /** Ends a link's open file downloads when its grant changes. */
    registerLinkStream?: ReturnType<typeof createLinkResponseStreams>["registerLinkStream"];
  },
) {
  const admit = createAppBackendAdmission(options.limits);
  const serve = async (
    request: Request,
    route: AppBackendRoute,
    auth: AppBackendAuth,
    /** A phone launch: only a publication runs, never an app approved on a computer. */
    publishedOnly = false,
    /** Checks the caller's sign-in again. Throws once it has ended. */
    signedIn?: () => Promise<void>,
  ): Promise<Response> => {
    if (route.action === "events") {
      if (!options.events || !options.publications) throw notFound();
      if (request.method !== "GET") throw relayError("method_not_allowed");
      const query = new URL(request.url).searchParams;
      const authorityRevision = Number(query.get("authorityRevision"));
      const since = parseEventsSince(query.get("since"));
      const hold = parseLinkLogHold(query.get("hold"));
      if (query.size !== 3 || !Number.isSafeInteger(authorityRevision) || !since) throw notFound();
      const signal = AbortSignal.any([request.signal, storage.unavailable]);
      const deadlineAtMs = Date.now() + hold;
      for (;;) {
        if (auth.kind === "named") await (auth.launch ? auth.launch.recheck() : signedIn?.());
        const current = host.appEventRevisions(auth, route.publicationId, authorityRevision);
        const changed = current.collections
          .filter(({ dataset, revision }) => revision !== (since.get(dataset) ?? 0))
          .map(({ dataset, revision }) => ({ dataset, revision }));
        const holdMs = deadlineAtMs - Date.now();
        if (changed.length || holdMs <= 0 || signal.aborted)
          return Response.json({ changed }, { headers });
        await options.events.wait({
          workspaceId: current.workspaceId,
          actor: current.actor,
          since: current.collections,
          holdMs,
          signal,
        });
      }
    }
    if (route.action === "external") {
      if (!options.external) throw notFound();
      if (request.method !== "POST") throw relayError("method_not_allowed");
      if (new URL(request.url).search) throw badRequest("App operations do not accept a query.");
      const served = {
        publicationId: route.publicationId,
        ...host.externalPublication(auth, route.publicationId),
      };
      if (!options.publications && !served.local) throw notFound();
      const deadline = AbortSignal.timeout(30_000);
      const signal = AbortSignal.any([request.signal, storage.unavailable, deadline]);
      const { raw } = await json(request, signal, APP_BACKEND_REQUEST_BYTES);
      const stillServed = async () => {
        if (auth.kind === "named") await auth.launch?.recheck();
        if (
          host.externalPublication(auth, route.publicationId).authorityRevision !==
          served.authorityRevision
        )
          throw notFound();
      };
      await stillServed();
      const call = options.external;
      return response(() => call(served, raw, stillServed, signal), deadline);
    }
    // A signed-in person opening an app that was updated gets the version that replaced it.
    const successor =
      route.action === "descriptor" && auth.kind === "named" && !publishedOnly
        ? sharedSuccessor(storage as StorageContext, auth.workspaceId, route.publicationId)
        : null;
    if (successor)
      return serve(request, { ...route, publicationId: successor }, auth, publishedOnly, signedIn);
    const reviewing = route.action === "summary" || route.action === "blob";
    const activating = route.action === "activate";
    const published = host.servedPublication(auth, route.publicationId, reviewing, activating);
    const get =
      route.action === "descriptor" || route.action === "summary" || route.action === "blob";
    if (
      !published ||
      (!options.publications && !published.local) ||
      (publishedOnly && published.local) ||
      // An app with no dataset serves only its files.
      (!published.capabilities.length && !get)
    )
      throw notFound();
    const { authority, workspaceId, authorityRevision, capabilities } = published;
    const owner = authority.caller.kind === "owner";
    const meta =
      route.action === "upload" && request.method === "POST"
        ? uploadMeta(request, parseAppBackendUploadMeta)
        : undefined;
    // An upload's body arrives at no less than 128 KiB/s, after a minute's grace.
    const deadline = AbortSignal.timeout(
      meta ? 60_000 + Math.ceil(meta.byteLength / 131.072) : 30_000,
    );
    const live = AbortSignal.any([request.signal, storage.unavailable]);
    const signal = AbortSignal.any([live, deadline]);
    // Read before admission, so a slow sender holds no slot. An upload's body
    // streams after it, bounded by its deadlines and one upload per participant.
    const { raw, requestBytes } =
      get || meta || request.method !== "POST"
        ? { raw: meta, requestBytes: undefined }
        : await json(
            request,
            signal,
            route.action === "invoke" && owner
              ? APP_BACKEND_BULK_LIMITS.requestBytes
              : APP_BACKEND_REQUEST_BYTES,
          );
    // A phone launch's reach may have ended while its body arrived.
    if (raw !== undefined && auth.kind === "named") await auth.launch?.recheck();
    let targetCapability = published.capability;
    let targetDatasetAlias: string | undefined;
    if (!get && route.action !== "activate" && capabilities.length > 0) {
      if (raw && typeof raw === "object" && !Array.isArray(raw) && Object.hasOwn(raw, "dataset")) {
        const value = (raw as Record<string, unknown>).dataset;
        if (
          typeof value !== "string" ||
          !/^[a-z][a-z0-9_-]{0,63}$/.test(value) ||
          value === "prototype" ||
          value === "constructor"
        ) {
          throw auth.kind === "link" ? notFound() : badRequest("Invalid app dataset alias.");
        }
        targetDatasetAlias = value;
      }
      if (capabilities.length === 1) {
        const only = capabilities[0]!;
        if (targetDatasetAlias !== undefined && only.alias !== targetDatasetAlias) throw notFound();
        targetCapability = only;
      } else {
        if (targetDatasetAlias === undefined) {
          throw badRequest("Choose which Collection this app action targets.");
        }
        const matched = capabilities.find((cap) => cap.alias === targetDatasetAlias);
        if (!matched) throw notFound();
        targetCapability = matched;
      }
    }
    const pageRows = appBackendPageRows(request.headers);
    const changes = appBackendChanges(request.headers);
    const linkMayRun = () => {
      // An upload was authorized above.
      if (meta) return true;
      if (!targetCapability || !raw || typeof raw !== "object") return false;
      const asked = raw as Record<string, unknown>;
      const operation = targetCapability.operations.find(({ name }) => name === asked.operation);
      if (!operation || asked.authorityRevision !== authorityRevision) return false;
      if (route.action === "file" || (route.action === "invoke" && asked.readOnly === true)) {
        if (!operation.readOnly) return false;
      } else if (route.action === "attempt") {
        if (operation.readOnly) return false;
      } else if (route.action !== "invoke") return false;
      try {
        host.authorize(auth, {
          workspaceId,
          datasetId: targetCapability.datasetId,
          revision: targetCapability.revision,
          revisionSha256: targetCapability.revisionSha256,
          operationId: operation.operationId,
          access: { kind: "app", appId: route.publicationId },
        });
        return true;
      } catch {
        return false;
      }
    };
    const admissionDatasetId = targetCapability?.datasetId ?? published.datasetId;
    let upload: ReturnType<RelayDatasetHost["upload"]> | undefined;
    if (meta) {
      const refused = await response(
        () => (upload = host.upload(auth, route.publicationId, meta, signal)) && null,
      );
      if (!upload) return refused;
    }
    let release: () => void;
    let streamed = false,
      uploaded: ReturnType<typeof streamedBody> | undefined;
    try {
      release = admit(
        {
          dataset: JSON.stringify(
            admissionDatasetId === null
              ? [workspaceId, null, route.publicationId]
              : [workspaceId, admissionDatasetId],
          ),
          participant: authority.principalKey,
          ...(authority.caller.kind === "link"
            ? { link: JSON.stringify([workspaceId, authority.caller.grantId]) }
            : {}),
          organizer: authority.caller.kind === "owner",
        },
        route.action === "file" ? "app-file" : route.action,
        options.nowMs(),
      );
    } catch (error) {
      // A link learns that it asked too fast only for an operation it may run, so a refusal never says what exists.
      if (auth.kind === "link" && !linkMayRun()) throw notFound();
      throw error;
    }
    try {
      if (request.method !== (get ? "GET" : "POST")) throw relayError("method_not_allowed");
      const query = new URL(request.url).searchParams;
      if (route.action === "blob") {
        if (
          auth.kind !== "named" ||
          query.size !== 1 ||
          query.get("authorityRevision") !== String(authorityRevision)
        )
          throw notFound();
        const { member } = published;
        const file =
          published.candidate.files.find((file) => file.sha256 === route.sha256) ??
          (member
            ? published.candidate.inputs
                .map((input) => ({ ...input, contentType: "application/octet-stream" }))
                .find((input) => input.sha256 === route.sha256)
            : undefined);
        if (!file) throw notFound();
        const bytes = storage.getBlob(workspaceId, file.sha256);
        if (!bytes || bytes.byteLength !== file.byteLength) throw notFound();
        signal.throwIfAborted();
        return new Response(Uint8Array.from(bytes), {
          headers: { ...headers, "content-type": file.contentType },
        });
      }
      if (query.size) throw badRequest("App operations do not accept a query.");
      if (upload)
        uploaded = streamedBody(request, {
          refusal: "Invalid app upload.",
          idleMs: 30_000,
          byteLength: meta!.byteLength,
          signal,
          check: upload.check,
        });
      return await response(async () => {
        signal.throwIfAborted();
        if (route.action === "summary" && published.member) {
          const authorName =
            (await options
              .shareSenderLabel?.(published.member.publisherUserId)
              .catch(() => null)) ?? null;
          signal.throwIfAborted();
          const member = host.servedPublication(auth, route.publicationId, true)?.member;
          if (!member) throw notFound();
          return {
            subjectName: member.slug,
            sharerName: authorName,
            access: "member",
            review: {
              authorityRevision,
              consent: member.consent,
              scopeDigest: member.digest,
              collections: member.scope.map(({ datasetId, operationIds, access }) => {
                const declared = capabilities.find((value) => value.datasetId === datasetId)!;
                return {
                  name: declared.name,
                  access,
                  operations: declared.operations
                    .filter((operation) => operationIds.includes(operation.operationId))
                    .map(({ name, readOnly }) => ({ name, readOnly })),
                };
              }),
              source: published.candidate.inputs,
            },
          };
        }
        if (route.action === "summary") {
          if (auth.kind !== "named") throw notFound();
          if (authority.caller.kind === "owner")
            return { subjectName: published.candidate.appRoot, sharerName: null, access: "owner" };
          if (authority.caller.kind !== "named") throw notFound();
          const grant = storage.getShareGrant(authority.caller.grantId);
          if (!grant) throw notFound();
          const share = storage.getShare(grant.shareId);
          if (!share) throw notFound();
          const sharerName =
            (await options.shareSenderLabel?.(share.granterUserId).catch(() => null)) ?? null;
          signal.throwIfAborted();
          const current = host.servedPublication(auth, route.publicationId);
          if (!current || current.authority.caller.kind !== "named") throw notFound();
          return {
            ...storage.getShareLabels(grant.shareId, "member"),
            sharerName,
            access: current.authority.caller.access,
          };
        }
        if (route.action === "descriptor") {
          if (auth.kind !== "named") throw notFound();
          return {
            publicationId: route.publicationId,
            authorityRevision,
            files: published.candidate.files,
          };
        }
        if (route.action === "activate") {
          if (published.local || published.member) throw notFound();
          const body = record(raw, ["authorityRevision"], ["requireActiveBindingsFrom"]);
          if (body.authorityRevision !== authorityRevision) throw notFound();
          const requireActiveBindingsFrom =
            body.requireActiveBindingsFrom === undefined
              ? undefined
              : digest(body.requireActiveBindingsFrom);
          const datasetIds = host.bindPublication(auth, {
            workspaceId,
            publicationId: route.publicationId,
            ...(requireActiveBindingsFrom === undefined ? {} : { requireActiveBindingsFrom }),
          });
          return { publicationId: route.publicationId, authorityRevision, datasetIds };
        }
        if (!targetCapability) throw notFound();
        const targetDatasetId = targetCapability.datasetId;
        if (route.action === "attempt") {
          const body = record(
            raw,
            ["authorityRevision", "operation", "action"],
            ["idempotencyKey", "input", "token", "dataset"],
          );
          const { authorityRevision: expected, operation, dataset: _dataset, ...attempt } = body;
          let parsed;
          try {
            parsed = parseDatasetAttemptRequest(attempt);
          } catch {
            throw badRequest("Invalid pending submission request.");
          }
          return host.attempt(
            auth,
            route.publicationId,
            {
              authorityRevision: positive(expected),
              operation: text(operation),
              ...(targetDatasetAlias === undefined ? {} : { dataset: targetDatasetAlias }),
              request: parsed,
            },
            signal,
          );
        }
        if (upload) return await upload.write(uploaded!.chunks);
        if (route.action === "file") {
          const body = record(
            raw,
            ["authorityRevision", "fileId", "operation", "input"],
            ["dataset"],
          );
          const read = await host.readFile(
            auth,
            route.publicationId,
            {
              authorityRevision: positive(body.authorityRevision),
              fileId: text(body.fileId, 128),
              operation: text(body.operation),
              input: input(body.input),
              ...(targetDatasetAlias === undefined ? {} : { dataset: targetDatasetAlias }),
            },
            signal,
          );
          const caller = authority.caller;
          const grant = caller.kind === "link" ? caller.grantId : undefined;
          streamed = true;
          return fileResponse(read, {
            register: (terminate) =>
              grant && options.registerLinkStream
                ? options.registerLinkStream(grant, {
                    shareId: storage.getShareGrant(grant)?.shareId ?? "",
                    terminate,
                  })
                : () => undefined,
            release,
            terminatedMessage: "app file access changed during stream",
            ...(owner
              ? {}
              : {
                  refresh: async () => {
                    if (auth.kind === "named")
                      await (auth.launch ? auth.launch.recheck() : signedIn?.());
                  },
                  guard: read.permitted,
                }),
            signal: live,
          });
        }
        if (route.action !== "invoke") throw notFound();
        // The owner's computer names the agent that drives an app the owner approved there.
        let agent: ReturnType<typeof owningAgent>,
          readOnly = false,
          request: unknown = raw;
        if (published.local && raw && typeof raw === "object" && Object.hasOwn(raw, "agent")) {
          const { agent: named, ...rest } = raw as Record<string, unknown>;
          agent = owningAgent(named);
          request = rest;
        }
        if (request && typeof request === "object" && Object.hasOwn(request, "readOnly")) {
          const { readOnly: flag, ...rest } = request as Record<string, unknown>;
          if (flag !== true) throw badRequest("Invalid app operation.");
          readOnly = true;
          request = rest;
        }
        let body;
        try {
          body = parseAppBackendInvokeRequest(request, owner ? "bulk" : undefined);
        } catch (error) {
          if (error instanceof AppBackendLimitError && auth.kind !== "link") throw error;
          throw badRequest("Invalid app operation.");
        }
        if (body.authorityRevision !== authorityRevision) throw notFound();
        const operation = targetCapability.operations.find(
          (operation) => operation.name === body.operation && (!readOnly || operation.readOnly),
        );
        if (!operation) throw notFound();
        return invocationResponse(
          await host.invoke(agent && auth.kind === "named" ? { ...auth, agent } : auth, {
            workspaceId,
            datasetId: targetDatasetId,
            revision: targetCapability.revision,
            revisionSha256: targetCapability.revisionSha256,
            operationId: operation.operationId,
            input: body.input,
            requestBytes,
            idempotencyKey: body.idempotencyKey,
            access: { kind: "app", appId: route.publicationId },
            ...(readOnly ? { pageRows, changes } : {}),
            signal,
          }),
        );
      }, deadline);
    } finally {
      uploaded?.end();
      if (!streamed) release();
    }
  };
  return serve;
}
