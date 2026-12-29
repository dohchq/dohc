import { parseNamedLiveBrowserClientLimits } from "./namedLiveBrowserClient";
import { isRecord } from "@dohc/workspace-core/records";
import {
  type NamedClientOptions,
  createAccountDoor,
  createNamedRelayCalls,
  cacheHeaders,
  refuse,
  unavailable,
  signedOut,
  rateLimited,
} from "./namedRelayCalls";
import { APP_BACKEND_REQUEST_BYTES } from "@dohc/security-contract/app-backend";
import { readBoundedJson } from "@dohc/service-http";
import { namedAccountCookie } from "./namedAccountCookie";

export const NAMED_COLLECTIONS_API = "/api/named/collections";
export const NAMED_COLLECTIONS_REQUEST_BYTES = APP_BACKEND_REQUEST_BYTES;
const RESPONSE_BYTES = 1024 * 1024;
const OPERATIONS = [
  "collections",
  "collection",
  "collectionRecords",
  "collectionEdit",
  "collectionCreate",
  "collectionSaved",
  "collectionDelete",
  "collectionRelationOptions",
];

/**
 * A signed-in page's transactional Collections through one of its invitations: share-web forwards the account cookie to
 * the relay, which decides who the person is, which invitation is theirs, and what the owner lets them read and change.
 */
export function createNamedCollectionsClient(options: NamedClientOptions) {
  const limits = parseNamedLiveBrowserClientLimits(options.limits),
    door = createAccountDoor(options, "Invalid named Collections configuration.");
  const calls = createNamedRelayCalls({
    maxPending: limits.maxPendingRequests,
    timeoutMs: limits.timeoutMs,
    refuse,
    unavailable,
    fetchRelay: options.fetchRelay,
  });
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (
      url.pathname !== NAMED_COLLECTIONS_API ||
      request.method !== "POST" ||
      !door.admits(request)
    )
      return refuse();
    const cookie = namedAccountCookie(request.headers.get("cookie"), options.publicOrigin);
    if (!cookie) return signedOut();
    if (calls.full) return rateLimited();
    return calls.run(request, async (signal, relay) => {
      const input = await readBoundedJson(request, NAMED_COLLECTIONS_REQUEST_BYTES, signal);
      const keyShape = isRecord(input) ? Object.keys(input).sort().join() : "";
      if (
        !isRecord(input) ||
        (keyShape !== "args,grantId,operation" && keyShape !== "args,operation,workspaceId") ||
        (keyShape === "args,grantId,operation"
          ? typeof input.grantId !== "string"
          : typeof input.workspaceId !== "string") ||
        typeof input.operation !== "string" ||
        !OPERATIONS.includes(input.operation) ||
        !isRecord(input.args)
      )
        return refuse();
      const response = await relay(
        door.relayRequest("/sync/live/named-collections", {
          method: "POST",
          signal,
          cookie,
          body: JSON.stringify(input),
        }),
      );
      // A 404 tells a receipt caller to fall back to the old server behavior.
      // A broken reply says nothing about whether the record saved.
      const receipt = input.operation === "collectionSaved";
      const invalidReply = receipt ? unavailable : refuse;
      if (response.redirected || response.headers.has("location")) return invalidReply();
      if (response.status >= 500 || response.status === 429) return unavailable();
      if (
        response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
          "application/json" ||
        ![200, 400, 404, 409].includes(response.status)
      )
        return invalidReply();
      const result = await readBoundedJson(response, RESPONSE_BYTES, signal).catch(() => null);
      if (
        !isRecord(result) ||
        (response.status === 200
          ? Object.keys(result).sort().join() !== "ok,result" ||
            result.ok !== true ||
            !isRecord(result.result) ||
            (receipt && typeof result.result.saved !== "boolean")
          : result.ok !== false || typeof result.code !== "string")
      )
        return invalidReply();
      if (response.status === 404) return refuse();
      return Response.json(response.status === 200 ? result : { ok: false, code: result.code }, {
        status: response.status,
        headers: cacheHeaders,
      });
    });
  };
}
