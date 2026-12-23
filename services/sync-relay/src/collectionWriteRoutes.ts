import { parseLiveUpdateIdentifier } from "@dohc/live-session-contract";
import { createHash } from "node:crypto";
import { jsonResponse, TokenBucketLimiter } from "@dohc/service-http";
import { LINK_SECRET_PATTERN } from "@dohc/security-contract/wire-patterns";
import {
  badRequest,
  errorResponse,
  notFound,
  relayError,
  RelayError,
  RELAY_ERRORS,
} from "./errors";
import type { LinkAuthorityResolver, PersonalAuthority } from "./linkAuthority";
import { hashLinkProfileSecret } from "./linkSecurity";
import { readStreamedBytes } from "./relayBytes";
import { parseString, parseWorkspaceId } from "./requestInputs";
import { grantEditsCollection, namedCollectionEditGrant } from "./collectionEditGrant";
import { accountDisplayName } from "./accountDisplayName";
import {
  collectionEditSelector,
  filterCollectionWriteForShare,
  MAIN_VERSION_ID,
  MAX_COLLECTION_WRITE_BYTES,
  MAX_NEW_COLLECTION_RECORDS,
  pathVisibleThroughShare,
} from "./shareFilter";
import { projectLayouts } from "./sharedLayout";
import {
  CollectionWriteStaleError,
  type CommitCollectionWriteInput,
  type SyncRelayStorage,
} from "./storage";
import type { CommittedCollectionWrite } from "./storage/collectionWrites";
import type { PersonalCredential } from "./storage/personalAgentChat";
import { assertMemberChanges } from "./memberActions";

export type CollectionWriteRoute = { route: "share-collection-writes"; shareId: string };
export type LinkCollectionWriteRoute = { route: "link-collection-writes" };
export type OwnerCollectionWriteRoute = {
  route: "owner-collection-writes";
  workspaceId: string;
  grantId: string;
};

// A burst of 30 requests per grant, then one every two seconds.
const COLLECTION_WRITE_BUCKET_CAPACITY = 30;
const COLLECTION_WRITE_REFILL_PER_SECOND = 0.5;
const COLLECTION_WRITE_MAX_GRANTS = 10_000;
const MAX_SUBMIT_ID_CHARS = 128;
// A new Collection's 502 changes with long paths fit well inside this.
export const MAX_COLLECTION_WRITE_BODY_BYTES = 1024 * 1024;
// The body streams in only after the grant and its rate token pass.
const COLLECTION_WRITE_BODY_TIMEOUT_MS = 60_000;
// A link sends its content in the request, as base64: the 4 MiB a write may
// carry, a third larger, and the same metadata a named write sends.
export const MAX_LINK_COLLECTION_WRITE_BODY_BYTES = 7 * 1024 * 1024;
// Link write bodies held in memory at once: one per link, four per relay.
export const LINK_COLLECTION_WRITES_IN_FLIGHT = 4;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/u;

export function createCollectionWriteRateLimiter(): TokenBucketLimiter {
  return new TokenBucketLimiter(
    COLLECTION_WRITE_BUCKET_CAPACITY,
    COLLECTION_WRITE_REFILL_PER_SECOND,
    COLLECTION_WRITE_MAX_GRANTS,
  );
}

/**
 * `POST /sync/shares/:shareId/collection-writes`: a recipient with Edit
 * writes a Collection's own files directly. The relay mints the owner's
 * moments at once, under a named author, instead of holding a proposal.
 * Everything the decision refuses stays on proposals.
 */
export function createCollectionWriteRoutes(input: {
  storage: SyncRelayStorage;
  rateLimiter: TokenBucketLimiter;
  nowMs: () => number;
  newId: () => string;
  claimPendingShares: (userId: string) => Promise<void>;
  lookupUserDisplayName?: (userId: string) => Promise<string | null> | string | null;
}) {
  const { storage } = input;
  // Preflights have their own bounded budget and cannot spend write tokens.
  const preflightRateLimiter = createCollectionWriteRateLimiter();

  return async function respondToCollectionWrites(
    request: Request,
    route: CollectionWriteRoute,
    actorUserId: string,
  ): Promise<Response> {
    if (request.method !== "POST" && request.method !== "GET")
      throw relayError("method_not_allowed");
    await input.claimPendingShares(actorUserId);
    const authorized = namedCollectionEditGrant(storage, route.shareId, actorUserId);
    const { share, grant } = authorized;
    const rateLimiter = request.method === "GET" ? preflightRateLimiter : input.rateLimiter;
    if (!rateLimiter.allow(grant.grantId, input.nowMs())) {
      throw relayError("collection_write_rate_limited");
    }
    if (request.method === "GET") {
      const collectionPath = parseString(
        new URL(request.url).searchParams.get("collectionPath"),
        "collectionPath",
        4096,
      );
      if (!grantEditsCollection(storage, authorized, collectionPath)) throw notFound();
      return jsonResponse(
        {
          ok: true,
          canSwitch: storage.automationSwitchableFolder(share.workspaceId, collectionPath),
        },
        200,
        { "cache-control": "private, no-store" },
      );
    }
    const humanName = accountDisplayName(input.lookupUserDisplayName, actorUserId).then((name) => {
      try {
        return parseLiveUpdateIdentifier(name);
      } catch {
        return "Unnamed";
      }
    });
    const body = await readBody(request);
    if (Object.keys(body).some((key) => key !== "submitId" && key !== "changes")) {
      throw relayError("share_op_rejected");
    }
    const submitId = parseString(body.submitId, "submitId", MAX_SUBMIT_ID_CHARS);
    assertMemberChanges(
      storage,
      authorized.effectiveSelector,
      actorUserId,
      body.changes,
      input.nowMs(),
      true,
    );
    const decision = filterCollectionWriteForShare(
      authorized.effectiveSelector,
      body.changes,
      {
        channelKind: (wireId) => storage.findChannelCreateKind(share.workspaceId, wireId),
      },
      storage.memberFolders(share.workspaceId, actorUserId, grant.grantId),
    );
    if (!decision.allowed) throw relayError("share_op_rejected", decision.reason);
    return commit(storage, {
      shareId: share.shareId,
      grantId: grant.grantId,
      grantGeneration: grant.generation,
      writer: { kind: "named", userId: actorUserId, humanName: await humanName },
      submitId,
      rawChanges: body.changes,
      write: decision.write,
      nowMs: input.nowMs(),
      newId: input.newId,
    });
  };
}

// The shared commit, and how the two routes answer it: a stale base names
// the current file so its writer keeps their text and tries again.
function commit(
  storage: SyncRelayStorage,
  input: CommitCollectionWriteInput,
  headers: Record<string, string> = {},
): Response {
  const { workspaceId } = storage.getShare(input.shareId)!;
  // A canvas layout is named by the copy the share serves, as every read names it.
  const served = (path: string, sha256: string) => {
    const layouts = projectLayouts(storage, workspaceId);
    const hash = layouts.project(path, sha256, MAIN_VERSION_ID);
    layouts.save();
    return hash;
  };
  return answer(storage, workspaceId, () => storage.commitCollectionWrite(input), headers, served);
}

function answer(
  storage: Pick<SyncRelayStorage, "largeFiles">,
  workspaceId: string,
  write: () => CommittedCollectionWrite,
  headers: Record<string, string>,
  served: (path: string, sha256: string) => string | null = (_, sha256) => sha256,
): Response {
  let committed: CommittedCollectionWrite;
  try {
    committed = write();
  } catch (error) {
    if (!(error instanceof CollectionWriteStaleError)) throw error;
    const { path, currentBlobSha256: current } = error;
    // The writer can't read a file kept in parts, so it isn't named to them.
    const named = current !== null && !storage.largeFiles.holds(workspaceId, current);
    return jsonResponse(
      {
        ok: false,
        error: error.message,
        code: RELAY_ERRORS.stale.code,
        path,
        currentBlobSha256: named ? served(path, current) : null,
      },
      RELAY_ERRORS.stale.status,
      headers,
    );
  }
  return jsonResponse({ ok: true, ...committed.receipt, created: committed.created }, 200, headers);
}

/** How many link write bodies the relay holds at once: one per link, and a few in all. */
export function createLinkCollectionWriteAdmission(limit = LINK_COLLECTION_WRITES_IN_FLIGHT) {
  const reading = new Set<string>();
  return {
    /** A release for the caller to call when the body is done with, or null when the relay is full. */
    admit(grantId: string): (() => void) | null {
      if (reading.has(grantId) || reading.size >= limit) return null;
      reading.add(grantId);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        reading.delete(grantId);
      };
    },
  };
}
export type LinkCollectionWriteAdmission = ReturnType<typeof createLinkCollectionWriteAdmission>;

const NO_STORE = { "cache-control": "private, no-store" };

/**
 * `POST /sync/link/collection-writes`: whoever holds an Edit share link
 * writes a Collection's own files directly (ADR 0013), a person in a
 * browser or an agent alike. Authority comes from the link capability and
 * the profile secret alone: the request names content, paths, bases, and a
 * submit id, never a workspace, share, grant, or author. The relay hashes
 * the content, and the write is authorized again inside its transaction.
 * An account cookie is refused, so it can never change who the author is.
 */
export function createLinkCollectionWriteRoute(input: {
  storage: SyncRelayStorage;
  rateLimiter: TokenBucketLimiter;
  admission: LinkCollectionWriteAdmission;
  linkKey: string | Uint8Array;
  linkAuthority: Pick<LinkAuthorityResolver, "resolve">;
  nowMs: () => number;
  newId: () => string;
}) {
  const { storage } = input;
  return async function respondToLinkCollectionWrites(request: Request): Promise<Response> {
    if (request.headers.has("cookie") || new URL(request.url).search !== "") throw notFound();
    const capability = input.linkAuthority.resolve(request);
    const { credential } = capability;
    // A holder writes as the browser its profile names; an agent as its connection's principal.
    let writer:
      | { kind: "link"; capabilityHash: string; profileTokenHash: string }
      | { kind: "agent"; accessTokenHash: string; resourceHash: string };
    if (credential.kind === "holder") {
      const secret = request.headers.get("x-dohc-link-profile-secret");
      if (!secret || !LINK_SECRET_PATTERN.test(secret)) throw notFound();
      writer = {
        kind: "link",
        capabilityHash: credential.capability.session.capabilityHash,
        profileTokenHash: hashLinkProfileSecret(secret, input.linkKey),
      };
    } else if (credential.kind === "agent") {
      writer = { kind: "agent", ...credential.check };
    } else {
      // A member's account reads through the link routes and never writes here.
      throw notFound();
    }
    // An Edit link only. A View or
    // Comment link learns nothing a missing share would not tell it.
    if (capability.access !== "edit") {
      throw notFound();
    }
    const pinned = {
      shareId: capability.shareId,
      grantId: capability.grantId,
      grantGeneration: capability.generation,
    };
    // The agent's check reads its token again with the current clock, so a
    // token that expired or a connection that ended since stops the write.
    const requireCurrentWriter = () =>
      writer.kind === "link"
        ? storage.authorizeLinkCollectionWrite({
            ...pinned,
            capabilityHash: writer.capabilityHash,
            profileTokenHash: writer.profileTokenHash,
            nowMs: input.nowMs(),
          })
        : storage.authorizeAgentCollectionWrite({
            ...pinned,
            accessTokenHash: writer.accessTokenHash,
            resourceHash: writer.resourceHash,
            nowMs: input.nowMs(),
          });
    const { share } = requireCurrentWriter();
    let release: (() => void) | null = null;
    let body: Record<string, unknown> | undefined;
    const requireScope = (current: ReturnType<typeof requireCurrentWriter>) => {
      const selector = collectionEditSelector(current.effectiveSelector);
      if (!selector) throw notFound();
      if (!Array.isArray(body?.changes)) return;
      // linkChanges rejects oversized batches without inspecting their entries.
      if (body.changes.length > MAX_NEW_COLLECTION_RECORDS + 2) return;
      for (const change of body.changes) {
        for (const path of [change?.basedOnPath, change?.afterPath]) {
          if (typeof path === "string" && !pathVisibleThroughShare(selector, path))
            throw notFound();
        }
      }
    };
    try {
      if (request.method !== "POST") throw relayError("method_not_allowed");
      if (
        request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
        "application/json"
      ) {
        throw badRequest("Collection writes require JSON.");
      }
      // Every holder of the link, in every browser and after any rotation,
      // spends the link's own tokens, before any body is read.
      if (!input.rateLimiter.allow(capability.grantId, input.nowMs())) {
        throw relayError("collection_write_rate_limited");
      }
      release = input.admission.admit(capability.grantId);
      if (!release) throw relayError("collection_write_rate_limited");
      body = await readBody(request, MAX_LINK_COLLECTION_WRITE_BODY_BYTES);
      const current = requireCurrentWriter();
      requireScope(current);
      // Only what a write is: who writes comes from the capability.
      if (Object.keys(body).some((key) => key !== "submitId" && key !== "changes")) {
        throw relayError("share_op_rejected");
      }
      const submitId = parseString(body.submitId, "submitId", MAX_SUBMIT_ID_CHARS);
      const { changes, content } = linkChanges(body.changes);
      const decision = filterCollectionWriteForShare(current.effectiveSelector, changes, {
        channelKind: (wireId) => storage.findChannelCreateKind(share.workspaceId, wireId),
      });
      if (!decision.allowed) throw relayError("share_op_rejected");
      return commit(
        storage,
        {
          shareId: capability.shareId,
          grantId: capability.grantId,
          grantGeneration: capability.generation,
          writer: {
            ...writer,
            content,
            now: input.nowMs,
          },
          submitId,
          rawChanges: changes,
          write: decision.write,
          nowMs: input.nowMs(),
          newId: input.newId,
        },
        NO_STORE,
      );
    } catch (error) {
      requireScope(requireCurrentWriter());
      if (!(error instanceof RelayError) || error.code === "not_found") throw error;
      const response = errorResponse(error);
      response.headers.set("cache-control", "private, no-store");
      return response;
    } finally {
      release?.();
    }
  };
}

/** A personal agent's write names its workspace here, URI-encoded, ahead of its body. */
export const PERSONAL_WRITE_WORKSPACE_HEADER = "x-dohc-agent-workspace";

/**
 * `POST /sync/link/personal-agent/collection-writes`: a personal agent at
 * Edit writes a Collection's own files directly, in a workspace its account
 * owns. The request names the workspace in a header and again in its body,
 * with a submit id and the changes with their content as base64, as an Edit
 * link sends them, never an author. The agent's access to the workspace is
 * checked before the body is read. The fence is read again once the body is
 * in, and the write reads the agent's authority at that fence, the
 * workspace's ownership, and Edit reach again inside its transaction.
 */
export function createPersonalCollectionWriteRoute(input: {
  storage: Pick<
    SyncRelayStorage,
    "checkPersonalCollectionWriter" | "commitPersonalCollectionWrite" | "largeFiles"
  >;
  rateLimiter: TokenBucketLimiter;
  admission: LinkCollectionWriteAdmission;
  nowMs: () => number;
  newId: () => string;
  lookupUserDisplayName?: (userId: string) => Promise<string | null> | string | null;
}) {
  return async function respondToPersonalCollectionWrite(
    request: Request,
    authority: PersonalAuthority,
    fresh: () => Promise<PersonalCredential>,
  ): Promise<Response> {
    if (
      request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
      "application/json"
    ) {
      throw badRequest("Collection writes require JSON.");
    }
    // A workspace the agent may not edit refuses the write before it holds a slot or reads a byte.
    // The commit reads the agent's access there again.
    const workspaceId = headerWorkspaceId(request);
    input.storage.checkPersonalCollectionWriter(
      {
        check: authority.check,
        connectionId: authority.connectionId,
        fenceEpoch: authority.fenceEpoch,
        workspaceId,
      },
      input.nowMs(),
    );
    // One agent's writes spend one bucket and hold one body, whichever connection sends them.
    const key = `personal:${authority.agentId}`;
    if (!input.rateLimiter.allow(key, input.nowMs()))
      throw relayError("collection_write_rate_limited");
    const release = input.admission.admit(key);
    if (!release) throw relayError("collection_write_rate_limited");
    try {
      // History names the agent on its owner's behalf, so the owner's name is looked up while the body arrives.
      const ownerName = accountDisplayName(input.lookupUserDisplayName, authority.ownerUserId).then(
        (name) => {
          try {
            return parseLiveUpdateIdentifier(name);
          } catch {
            return "Unnamed";
          }
        },
      );
      const body = await readBody(request, MAX_LINK_COLLECTION_WRITE_BODY_BYTES);
      if (
        Object.keys(body).some(
          (field) => field !== "workspaceId" && field !== "submitId" && field !== "changes",
        )
      ) {
        throw badRequest("invalid request");
      }
      if (parseWorkspaceId(body.workspaceId) !== workspaceId) throw badRequest("invalid request");
      const submitId = parseString(body.submitId, "submitId", MAX_SUBMIT_ID_CHARS);
      const credential = await fresh();
      const { changes, content } = personalChanges(body.changes);
      const owner = await ownerName;
      return answer(
        input.storage,
        workspaceId,
        () =>
          input.storage.commitPersonalCollectionWrite({
            ...credential,
            workspaceId,
            submitId,
            ownerName: owner,
            rawChanges: changes,
            content,
            now: input.nowMs,
            newId: input.newId,
          }),
        NO_STORE,
      );
    } finally {
      release();
    }
  };
}

function headerWorkspaceId(request: Request): string {
  let workspaceId: string;
  try {
    workspaceId = decodeURIComponent(request.headers.get(PERSONAL_WRITE_WORKSPACE_HEADER) ?? "");
  } catch {
    throw badRequest("invalid request");
  }
  return parseWorkspaceId(workspaceId);
}

// The changes as a link sends them. The agent's tool passes a refusal's reason on, so this one says what to fix.
function personalChanges(raw: unknown): ReturnType<typeof linkChanges> {
  try {
    return linkChanges(raw);
  } catch (error) {
    if (!(error instanceof RelayError) || error.code !== "share_op_rejected") throw error;
    throw relayError(
      "share_op_rejected",
      "dohc could not read these files. Send each file's complete text, or its content as standard base64, up to 4 MiB in all.",
    );
  }
}

// Each change as a link sends it: the fields a named write sends, except
// that the content comes as base64 in place of its hash and size, which the
// relay computes. A change that names a hash or a size of its own is
// refused, so a link can never point at bytes it did not send.
const LINK_CHANGE_KEYS = new Set([
  "basedOnPath",
  "basedOnBlobSha256",
  "operation",
  "afterPath",
  "afterContentKind",
  "afterContentBase64",
  "recordedAtMs",
]);

function linkChanges(raw: unknown): {
  changes: Record<string, unknown>[];
  content: Map<string, Uint8Array>;
} {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_NEW_COLLECTION_RECORDS + 2) {
    throw relayError("share_op_rejected");
  }
  const content = new Map<string, Uint8Array>();
  let total = 0;
  const changes = raw.map((entry: unknown) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
      throw relayError("share_op_rejected");
    const record = entry as Record<string, unknown>;
    if (Object.keys(record).some((key) => !LINK_CHANGE_KEYS.has(key)))
      throw relayError("share_op_rejected");
    const encoded = record.afterContentBase64;
    // Refuse before decoding: text a third longer than the write may carry.
    if (
      typeof encoded !== "string" ||
      encoded.length % 4 !== 0 ||
      !BASE64.test(encoded) ||
      encoded.length > Math.ceil(MAX_COLLECTION_WRITE_BYTES / 3) * 4
    ) {
      throw relayError("share_op_rejected");
    }
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.toString("base64") !== encoded) throw relayError("share_op_rejected");
    total += bytes.byteLength;
    if (total > MAX_COLLECTION_WRITE_BYTES) throw relayError("share_op_rejected");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    content.set(sha256, new Uint8Array(bytes));
    const { afterContentBase64: _sent, ...change } = record;
    return { ...change, afterBlobSha256: sha256, afterByteLength: bytes.byteLength };
  });
  return { changes, content };
}

/**
 * `GET /sync/:workspaceId/collection-writes/:grantId`: the owner reads one
 * grant's direct writes, a revoked grant's too, to restore what the person
 * changed. The server checked that the caller owns the workspace.
 */
export function readOwnerCollectionWrites(
  request: Request,
  route: OwnerCollectionWriteRoute,
  ownerUserId: string,
  storage: SyncRelayStorage,
): Response {
  if (request.method !== "GET") throw relayError("method_not_allowed");
  const query = new URL(request.url).searchParams;
  for (const key of query.keys()) {
    if (!["afterOriginSeq", "limit"].includes(key) || query.getAll(key).length !== 1) {
      throw badRequest("Invalid collection write selection.");
    }
  }
  const after = query.get("afterOriginSeq");
  const page = storage.readOwnerCollectionWrites({
    workspaceId: route.workspaceId,
    ownerUserId,
    grantId: route.grantId,
    ...(after === null ? {} : { afterOriginSeq: Number(after) }),
    limit: Number(query.get("limit") ?? 100),
  });
  return new Response(JSON.stringify(page), {
    headers: { "content-type": "application/json", "cache-control": "private, no-store" },
  });
}

async function readBody(
  request: Request,
  maxBytes = MAX_COLLECTION_WRITE_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const bytes = await readStreamedBytes(request, maxBytes, COLLECTION_WRITE_BODY_TIMEOUT_MS);
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw badRequest("request body must be valid JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw badRequest("request body must be a JSON object");
  }
  return value as Record<string, unknown>;
}
