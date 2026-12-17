import { readBoundedJson, type TokenBucketLimiter } from "@dohc/service-http";
import { parseLiveUpdateIdentifier } from "@dohc/live-session-contract/live-update-admission";
import { APP_BACKEND_REQUEST_BYTES } from "@dohc/security-contract/app-backend";
import type { ResolveAccountSession } from "@dohc/workspace-auth/session";
import { notFound, RelayError } from "./errors";
import type { PhoneCollections } from "./phoneCollections";
import { parseWorkspaceId } from "./requestInputs";
import { authorizeShareGrantAction } from "./shareAuthorization";
import type { SyncRelayStorage } from "./storage";
import { accountIsFenced } from "./storage/accountDeletion";

export const NAMED_COLLECTIONS_PATH = "/sync/live/named-collections";

const OPERATIONS = new Set([
  "collections",
  "collection",
  "collectionRecords",
  "collectionEdit",
  "collectionCreate",
  "collectionDelete",
  "collectionRelationOptions",
]);

/**
 * A signed-in browser's transactional Collections through one invitation it holds, or through a
 * workspace it owns: share-web forwards the account cookie with its Origin and exchange key.
 * For an invitation (`grantId`), the grant must be the caller's own, by name, not a redeemed link.
 * For an owner (`workspaceId`), ownership and fence standing are verified on entry and rechecked on
 * every read and commit. Only standard record CRUD and relation lookups are exposed (never custom
 * actions, bulk operations, webhooks, or raw SQL).
 */
export function createNamedCollectionsRoute(options: {
  storage: SyncRelayStorage;
  collections: PhoneCollections;
  resolveAccountSession: ResolveAccountSession;
  publicOrigin: string;
  hasExchangeKey(request: Request): boolean;
  limiter: TokenBucketLimiter;
  nowMs(): number;
}) {
  const { storage } = options;
  return async (request: Request): Promise<Response> => {
    const cookie = request.headers.get("cookie");
    if (
      request.method !== "POST" ||
      new URL(request.url).search ||
      !cookie ||
      request.headers.has("authorization") ||
      request.headers.get("origin") !== options.publicOrigin ||
      !options.hasExchangeKey(request) ||
      request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
        "application/json"
    )
      throw notFound();
    const session = () =>
      options
        .resolveAccountSession(
          new Request(request.url, { headers: { cookie }, signal: request.signal }),
        )
        .catch(() => {
          throw notFound();
        });
    const caller = await session();
    if (caller.clientKind !== "browser" || accountIsFenced(storage, caller.userId))
      throw notFound();
    if (!options.limiter.allow(caller.sessionId, options.nowMs()))
      throw new RelayError(
        "server_busy",
        "This sign-in is asking faster than your server answers. Try again shortly.",
      );
    let body: unknown;
    try {
      body = await readBoundedJson(request, APP_BACKEND_REQUEST_BYTES, request.signal);
    } catch {
      throw notFound();
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) throw notFound();
    const keyShape = Object.keys(body).sort().join();
    if (keyShape !== "args,grantId,operation" && keyShape !== "args,operation,workspaceId") {
      throw notFound();
    }
    const {
      grantId: rawGrantId,
      workspaceId: rawWorkspaceId,
      operation,
      args,
    } = body as Record<string, unknown>;
    if (typeof operation !== "string" || !OPERATIONS.has(operation)) throw notFound();

    let workspaceId: string;
    let member: { grantId: string } | null;
    let holds: () => void;

    if (keyShape === "args,operation,workspaceId") {
      try {
        workspaceId = parseWorkspaceId(typeof rawWorkspaceId === "string" ? rawWorkspaceId : "");
      } catch {
        throw notFound();
      }
      const checkOwner = () => {
        if (
          accountIsFenced(storage, caller.userId) ||
          !storage.workspaces.isOwnedBy(workspaceId, caller.userId)
        ) {
          throw notFound();
        }
      };
      checkOwner();
      member = null;
      holds = checkOwner;
    } else {
      let grantId: string;
      try {
        grantId = parseLiveUpdateIdentifier(rawGrantId);
      } catch {
        throw notFound();
      }
      const invitation = () => {
        const result = authorizeShareGrantAction({
          storage,
          grantId,
          action: "read",
          principal: { kind: "user", userId: caller.userId },
        });
        if (
          !result.ok ||
          result.grant.principalKind !== "user" ||
          result.grant.principalUserId !== caller.userId ||
          result.grant.parentGrantId !== null
        )
          throw notFound();
        return result;
      };
      const first = invitation();
      workspaceId = first.share.workspaceId;
      member = { grantId };
      holds = () => {
        const current = invitation();
        if (
          accountIsFenced(storage, caller.userId) ||
          current.share.workspaceId !== workspaceId ||
          current.grant.generation !== first.grant.generation
        )
          throw notFound();
      };
    }

    return options.collections.respond({
      caller,
      member,
      holds,
      workspaceId,
      operation,
      args,
      authorize: async () => {
        const current = await session();
        if (current.sessionId !== caller.sessionId || current.userId !== caller.userId)
          throw notFound();
        holds();
      },
      signal: request.signal,
    });
  };
}
