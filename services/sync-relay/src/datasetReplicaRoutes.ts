import { readBoundedJson } from "@dohc/service-http";
import { DatasetHostError } from "@dohc/app-backend-runtime/dataset-host";
import {
  APP_BACKEND_CATCH_UP_BYTES,
  DATASET_COPY_CHANGES_HEADER,
} from "@dohc/security-contract/app-backend";
import { JOURNAL_RECORD_BYTES, JournalError } from "@dohc/app-backend-runtime/journal";
import type { DatasetCursor, JournalExportRecord } from "@dohc/app-backend-runtime/journal";
import type { RelayDatasetHost } from "./datasetHost";
import type { AppBackendAuth } from "./appBackendAuthority";
import type { SyncRelayStorage } from "./storage";
import { createAppBackendAdmission, type AppBackendAdmissionLimits } from "./appBackendAdmission";
import { badRequest, notFound, relayError, RelayError } from "./errors";

export function datasetReplicaRequestBytes(action: DatasetReplicaRoute["action"]): number {
  return action === "blob" ? JOURNAL_RECORD_BYTES + 4096 : 1024 * 1024;
}

export interface DatasetReplicaRoute {
  route: "dataset-replica";
  workspaceId: string;
  datasetId: string;
  action: "capture" | "page" | "blob";
}
const headers = {
  "cache-control": "private, no-store",
  "cross-origin-resource-policy": "same-origin",
  "x-content-type-options": "nosniff",
};

/**
 * The page with each change's bytes beside its record, up to APP_BACKEND_CATCH_UP_BYTES for the whole answer.
 * Null marks a change with no bytes, and a checkpoint or a change that doesn't fit, which the copy fetches on its own.
 */
function withChanges(
  host: RelayDatasetHost,
  auth: Extract<AppBackendAuth, { kind: "named" }>,
  scope: { workspaceId: string; datasetId: string },
  page: ReturnType<RelayDatasetHost["replicaPage"]>,
) {
  const changes = page.records.map((): string | null => null);
  let bytes = Buffer.byteLength(JSON.stringify({ ...page, changes }));
  for (const [index, record] of page.records.entries()) {
    const encoded = 4 * Math.ceil(record.byteLength / 3) + 2;
    if (
      record.kind !== "event" ||
      !record.byteLength ||
      bytes + encoded > APP_BACKEND_CATCH_UP_BYTES
    )
      continue;
    changes[index] = Buffer.from(host.replicaBlob(auth, { ...scope, record, offset: 0 })).toString(
      "base64",
    );
    bytes += encoded;
  }
  return changes.some((change) => change !== null) ? { ...page, changes } : page;
}

export function createDatasetReplicaRoutes(
  host: RelayDatasetHost,
  storage: SyncRelayStorage,
  options: { limits?: Partial<AppBackendAdmissionLimits>; nowMs(): number },
) {
  const admit = createAppBackendAdmission(options.limits);
  return async (
    request: Request,
    route: DatasetReplicaRoute,
    auth: Extract<AppBackendAuth, { kind: "named" }>,
  ) => {
    if (!storage.workspaces.isOwnedBy(route.workspaceId, auth.userId) || auth.grantId)
      throw notFound();
    if (request.method !== (route.action === "capture" ? "GET" : "POST"))
      throw relayError("method_not_allowed");
    if (new URL(request.url).search)
      throw badRequest("Collection copy requests do not accept a query.");
    const signal = AbortSignal.any([
        request.signal,
        storage.unavailable,
        AbortSignal.timeout(30_000),
      ]),
      scope = { workspaceId: route.workspaceId, datasetId: route.datasetId };
    // Read before admission, so a slow sender holds no slot.
    let body: unknown;
    if (route.action !== "capture") {
      if (request.headers.get("content-type")?.split(";")[0] !== "application/json")
        throw badRequest("Collection copy requests require JSON.");
      try {
        body = await readBoundedJson(request, datasetReplicaRequestBytes(route.action), signal);
      } catch (error) {
        if (error instanceof RangeError) throw relayError("payload_too_large", error.message);
        throw badRequest("Invalid Collection copy request.");
      }
    }
    const release = admit(
      {
        dataset: JSON.stringify([route.workspaceId, route.datasetId]),
        participant: auth.userId,
        owner: auth.userId,
      },
      "export",
      options.nowMs(),
    );
    try {
      signal.throwIfAborted();
      if (route.action === "capture") {
        const captured = host.replicaCapture(auth, scope);
        return Response.json(captured, {
          headers:
            host.collectionFilePresent?.(scope) === false
              ? { ...headers, "x-dohc-collection-file-missing": "1" }
              : headers,
        });
      }
      if (!body || typeof body !== "object" || Array.isArray(body))
        throw badRequest("Invalid Collection copy request.");
      const row = body as Record<string, unknown>;
      const expected =
        route.action === "page" ? ["through", "after", "limit"] : ["record", "offset", "length"];
      if (
        Object.keys(row).length !== expected.length ||
        expected.some((key) => !Object.hasOwn(row, key))
      )
        throw badRequest("Invalid Collection copy request.");
      signal.throwIfAborted();
      if (route.action === "page") {
        const page = host.replicaPage(auth, {
          ...scope,
          through: row.through as DatasetCursor,
          after: row.after as DatasetCursor,
          limit: row.limit as number,
        });
        // Nothing here waits, so one page is built at a time and overlapping pages are not refused.
        return Response.json(
          request.headers.get(DATASET_COPY_CHANGES_HEADER) === "1"
            ? withChanges(host, auth, scope, page)
            : page,
          { headers },
        );
      }
      const bytes = host.replicaBlob(auth, {
        ...scope,
        record: row.record as JournalExportRecord,
        offset: row.offset as number,
        length: row.length as number,
      });
      return new Response(Buffer.from(bytes), {
        headers: {
          ...headers,
          "content-type": "application/octet-stream",
          "content-length": String(bytes.byteLength),
        },
      });
    } catch (error) {
      if (error instanceof RelayError) throw error;
      if (error instanceof DatasetHostError)
        throw relayError(
          error.code === "not_authorized"
            ? "not_found"
            : error.code === "conflict"
              ? "conflict"
              : "bad_request",
        );
      if (error instanceof JournalError)
        throw relayError(error.code === "invalid" ? "bad_request" : "conflict");
      if (error instanceof Error) throw relayError("conflict");
      throw error;
    } finally {
      release();
    }
  };
}
