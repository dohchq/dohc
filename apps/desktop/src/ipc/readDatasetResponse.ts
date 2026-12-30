import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { readBoundedBytes, readBoundedJson } from "@dohc/service-http";
import { AppBackendRuntimeError } from "@dohc/app-backend-runtime";
import {
  parseAppBackendRefusal,
  APP_BACKEND_BULK_LIMITS,
  APP_BACKEND_CATCH_UP_BYTES,
  APP_BACKEND_PROFILE_HEADER,
  APP_BACKEND_RESULT_BYTES,
  DATASET_BATCH_RESPONSE_BYTES,
  parseAppBackendFile,
} from "@dohc/security-contract/app-backend";

/** The relay's strict invoke parser rejected a field before dispatching the operation. */
export class InvalidDatasetRequestError extends Error {
  readonly status = 400;
}

const INVALID_DATASET_REQUEST = {
  ok: false,
  code: "bad_request",
  error: "Invalid dataset request.",
};

/** The answer readDatasetResponse reads for a request to the server's Collection routes or an app's change routes, or null for another route. */
export function datasetResponseAction(path: string): string | null {
  const dataset =
    /^\/sync\/(?:shares\/)?[^/]+\/datasets(?:\/([0-9a-f-]{36})(?:\/([a-z]+(?:-[a-z]+)*))?)?(?:\?|$)/.exec(
      path,
    );
  if (dataset) return dataset[2] ?? (dataset[1] ? "describe" : "list");
  if (/^\/sync\/[^/]+\/datasets\/[0-9a-f-]{36}\/imports\/[0-9a-f-]{36}$/.test(path))
    return "import";
  if (/^\/sync\/[^/]+\/local-apps$/.test(path)) return "local-app";
  return (
    /^\/sync\/[^/]+\/app-publications\/[0-9a-f]{64}\/backend\/(invoke|attempt|upload|file|external)$/.exec(
      path,
    )?.[1] ?? null
  );
}

/** Bounds owner responses and retains an operation's correction message. */
export async function readDatasetResponse(
  response: Response,
  action: string,
  signal: AbortSignal,
): Promise<unknown> {
  // An app's file read answers its bytes, named in `x-dohc-app-file`.
  if (response.ok && response.headers.get("content-type") === "application/octet-stream") {
    const invalid = () => new Error("Invalid Collection file response.");
    let file;
    try {
      file = parseAppBackendFile(
        JSON.parse(decodeURIComponent(response.headers.get("x-dohc-app-file") ?? "")),
      );
    } catch {
      throw invalid();
    }
    const bytes = await readBoundedBytes(response, file.byteLength, signal);
    if (
      action !== "file" ||
      bytes.byteLength !== file.byteLength ||
      createHash("sha256").update(bytes).digest("hex") !== file.sha256
    )
      throw invalid();
    return { file, bytes };
  }
  const profile =
    action === "invoke" && response.headers.get(APP_BACKEND_PROFILE_HEADER) === "bulk"
      ? "bulk"
      : undefined;
  const resultBytes =
    profile === "bulk" ? APP_BACKEND_BULK_LIMITS.resultBytes : APP_BACKEND_RESULT_BYTES;
  const limit = !response.ok
    ? 8192
    : action === "artifacts"
      ? 8 * 1024 * 1024
      : action === "list" ||
          action === "describe" ||
          action === "permissions" ||
          action === "lifecycle" ||
          action === "delete-preview" ||
          action === "prepare-migration" ||
          action === "migration-preview-page" ||
          action === "history-revision" ||
          action === "pending-attempts"
        ? 2 * 1024 * 1024
        : action === "invoke"
          ? resultBytes + APP_BACKEND_CATCH_UP_BYTES + 4096
          : action === "invoke-many"
            ? DATASET_BATCH_RESPONSE_BYTES
            : APP_BACKEND_RESULT_BYTES + 4096;
  const value: unknown = await readBoundedJson(response, limit, signal);
  if (
    response.status === 400 &&
    action === "invoke" &&
    isDeepStrictEqual(value, INVALID_DATASET_REQUEST)
  )
    throw new InvalidDatasetRequestError(INVALID_DATASET_REQUEST.error);
  if (profile === "bulk" && response.ok && value && typeof value === "object" && "result" in value)
    return { ...value, profile };
  if (response.status === 409 && (action === "invoke" || action === "external")) {
    let refusal;
    try {
      refusal = parseAppBackendRefusal(value);
    } catch {
      return value;
    }
    throw new AppBackendRuntimeError(refusal);
  }
  return value;
}
