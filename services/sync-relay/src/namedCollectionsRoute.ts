import { readBoundedJson, type TokenBucketLimiter } from "@dohc/service-http";
import { parseLiveUpdateIdentifier } from "@dohc/live-session-contract/live-update-admission";
import { isRecord } from "@dohc/workspace-core";
import { APP_BACKEND_REQUEST_BYTES } from "@dohc/security-contract/app-backend";
import {
  UnauthorizedError,
  type AccountSession,
  type ResolveAccountSession,
} from "@dohc/workspace-auth/session";
import { isServerBusy, notFound, sessionRateLimited } from "./errors";
import type { PhoneCollections } from "./phoneCollections";
import { workspaceIdOrNotFound } from "./requestInputs";
import { authorizeShareGrantAction } from "./shareAuthorization";
import type { SyncRelayStorage } from "./storage";
import { accountIsFenced } from "./storage/accountDeletion";

export const NAMED_COLLECTIONS_PATH = "/sync/live/named-collections";
export const NAMED_COLLECTION_ATTACHMENT_UPLOAD_PATH =
  "/sync/live/named-collection-attachment/upload";
export const NAMED_COLLECTION_ATTACHMENT_READ_PATH = "/sync/live/named-collection-attachment/read";
export const NAMED_COLLECTION_TARGET_HEADER = "x-dohc-collection-target";

const TARGET_HEADER_MAX_BYTES = 512;

const OPERATIONS = new Set([
  "collections",
  "collection",
  "collectionRecords",
  "collectionEdit",
  "collectionCreate",
  "collectionSaved",
  "collectionDelete",
  "collectionRelationOptions",
]);

interface NamedCollectionRouteOptions {
  storage: SyncRelayStorage;
  collections: PhoneCollections;
  resolveAccountSession: ResolveAccountSession;
  publicOrigin: string;
  hasExchangeKey(request: Request): boolean;
  limiter: TokenBucketLimiter;
  nowMs(): number;
}

/**
 * A `browser` session's request, sent by share-web with the account cookie, its Origin and the exchange key. A cookie
 * whose sign-in ended answers `ended`; every other refusal is a 404.
 */
export async function admitBrowserCaller(
  request: Request,
  options: Omit<NamedCollectionRouteOptions, "collections" | "limiter"> & {
    limiter: Pick<TokenBucketLimiter, "allow">;
  },
  requireJsonContentType: boolean,
  ended: "not-found" | "unauthorized" = "not-found",
): Promise<{
  caller: AccountSession;
  session(): Promise<AccountSession>;
}> {
  const cookie = request.headers.get("cookie");
  if (
    request.method !== "POST" ||
    new URL(request.url).search ||
    !cookie ||
    request.headers.has("authorization") ||
    request.headers.get("origin") !== options.publicOrigin ||
    !options.hasExchangeKey(request) ||
    (requireJsonContentType &&
      request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
        "application/json")
  ) {
    throw notFound();
  }
  const session = () =>
    options
      .resolveAccountSession(
        new Request(request.url, { headers: { cookie }, signal: request.signal }),
      )
      .catch((error: unknown) => {
        throw isServerBusy(error) ||
          (ended === "unauthorized" && error instanceof UnauthorizedError)
          ? error
          : notFound();
      });
  const caller = await session();
  if (caller.clientKind !== "browser" || accountIsFenced(options.storage, caller.userId)) {
    throw notFound();
  }
  if (!options.limiter.allow(caller.sessionId, options.nowMs())) {
    throw sessionRateLimited();
  }
  return { caller, session };
}

function resolveCollectionTarget(
  storage: SyncRelayStorage,
  { caller, session }: Awaited<ReturnType<typeof admitBrowserCaller>>,
  target: Record<string, unknown>,
) {
  const resolved = (workspaceId: string, grant: { grantId: string } | null, holds: () => void) => ({
    caller,
    workspaceId,
    grant,
    holds,
    authorize: async () => {
      const current = await session();
      if (current.sessionId !== caller.sessionId || current.userId !== caller.userId)
        throw notFound();
      holds();
    },
  });
  const hasGrant = Object.hasOwn(target, "grantId");
  const hasWorkspace = Object.hasOwn(target, "workspaceId");
  if (hasGrant === hasWorkspace) throw notFound();
  if (hasWorkspace) {
    const workspaceId = workspaceIdOrNotFound(target.workspaceId);
    const checkOwner = () => {
      if (
        accountIsFenced(storage, caller.userId) ||
        !storage.workspaces.isOwnedBy(workspaceId, caller.userId)
      ) {
        throw notFound();
      }
    };
    checkOwner();
    return resolved(workspaceId, null, checkOwner);
  }
  let grantId: string;
  try {
    grantId = parseLiveUpdateIdentifier(target.grantId);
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
    ) {
      throw notFound();
    }
    return result;
  };
  const first = invitation();
  const workspaceId = first.share.workspaceId;
  return resolved(workspaceId, { grantId }, () => {
    const current = invitation();
    if (
      accountIsFenced(storage, caller.userId) ||
      current.share.workspaceId !== workspaceId ||
      current.grant.generation !== first.grant.generation
    ) {
      throw notFound();
    }
  });
}

async function readCollectionBody(request: Request) {
  const body = await readBoundedJson(request, APP_BACKEND_REQUEST_BYTES, request.signal).catch(
    () => {
      throw notFound();
    },
  );
  if (!isRecord(body)) throw notFound();
  return body;
}

/**
 * A signed-in browser's transactional Collections through one invitation it holds, or through a
 * workspace it owns: share-web forwards the account cookie with its Origin and exchange key.
 * For an invitation (`grantId`), the grant must be the caller's own, by name, not a redeemed link.
 * For an owner (`workspaceId`), ownership and fence standing are verified on entry and rechecked on
 * every read and commit. Only standard record CRUD and relation lookups are exposed (never custom
 * actions, bulk operations, webhooks, or raw SQL).
 */
export function createNamedCollectionsRoute(options: NamedCollectionRouteOptions) {
  return async (request: Request): Promise<Response> => {
    const browser = await admitBrowserCaller(request, options, true);
    const body = await readCollectionBody(request);
    const keyShape = Object.keys(body).sort().join();
    if (keyShape !== "args,grantId,operation" && keyShape !== "args,operation,workspaceId") {
      throw notFound();
    }
    const { operation, args } = body;
    if (typeof operation !== "string" || !OPERATIONS.has(operation)) throw notFound();

    return options.collections.respond({
      ...resolveCollectionTarget(options.storage, browser, body),
      operation,
      args,
      signal: request.signal,
    });
  };
}

/**
 * Streaming upload and download endpoints for browser Collection attachments.
 * Upload authenticates and validates target + `x-dohc-app-meta` before reading
 * any body bytes; download streams bytes with mid-stream session/standing rechecks.
 */
export function createNamedCollectionAttachmentsRoute(options: NamedCollectionRouteOptions) {
  return {
    async upload(request: Request): Promise<Response> {
      const browser = await admitBrowserCaller(request, options, false);
      const rawTarget = request.headers.get(NAMED_COLLECTION_TARGET_HEADER);
      if (!rawTarget || rawTarget.length > TARGET_HEADER_MAX_BYTES) throw notFound();
      let parsedTarget: unknown;
      try {
        parsedTarget = JSON.parse(rawTarget);
      } catch {
        throw notFound();
      }
      if (!isRecord(parsedTarget) || Object.keys(parsedTarget).length !== 1) throw notFound();
      return options.collections.respond({
        ...resolveCollectionTarget(options.storage, browser, parsedTarget),
        operation: "collectionAttachmentUpload",
        args: {},
        upload: request,
        signal: request.signal,
      });
    },

    async read(request: Request): Promise<Response> {
      const browser = await admitBrowserCaller(request, options, true);
      const body = await readCollectionBody(request);
      const keyShape = Object.keys(body).sort().join();
      if (keyShape !== "args,grantId" && keyShape !== "args,workspaceId") throw notFound();
      return options.collections.respond({
        ...resolveCollectionTarget(options.storage, browser, body),
        operation: "collectionAttachmentRead",
        args: body.args,
        signal: request.signal,
      });
    },
  };
}
