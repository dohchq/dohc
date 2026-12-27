import { isShareAccessValue } from "@dohc/security-contract/share-selector";
import { jsonResponse } from "@dohc/service-http";
import { sha256Hex } from "@dohc/workspace-core/hash";
import { chatMentionBodies, type RefreshMentionAccountNames } from "./accountDisplayName";
import {
  DiscussionActivityCapacityError,
  linkLogWaitGroup,
  type DiscussionActivityHub,
} from "./discussionActivity";
import { badRequest, notFound, RelayError, relayError } from "./errors";
import { arrayBufferForBytes, readBytes } from "./relayBytes";
import {
  assertChatAuthorship,
  assertClientLogProvenance,
  MESSAGE_TOMBSTONE_OP_KIND,
  namedShareOrigin,
  type LogAuthorNameLookup,
} from "./relayLogInputs";
import { accountNames, prepareNamedShareAppendOps } from "./namedRecipientChat";
import {
  assertSha256,
  parseCursor,
  parseLimit,
  parseLinkLogHold,
  parseString,
  readJsonObject,
} from "./requestInputs";
import type { AuthorizedShareAction } from "./shareAuthorization";
import {
  chatSideFor,
  fileAccessOf,
  filterOpForShareAppend,
  isGroupSelector,
  isWorkspaceSelector,
  statedShareScope,
  type AnyShareSelector,
} from "./shareFilter";
import { PROPOSAL_ORIGIN_PREFIX } from "./shareProposals";
import type { createShareReadQueries } from "./shareReadQueries";
import type { SyncRelayStorage } from "./storage";
import { StaleReferenceCollection } from "./storage/workReferences";
import { MAX_BLOB_BYTES, MAX_OPS_PER_REQUEST, MAX_ORIGIN_ID_CHARS } from "./wireLimits";

export type NamedShareTransportRoute =
  | { route: "share-log"; shareId: string }
  | { route: "share-blob"; shareId: string; sha256: string };

/** What a share reaches, without its level. A list that ended is still named: the log says it left. */
function shareScopeKey(selector: AnyShareSelector): string {
  if (isWorkspaceSelector(selector)) return JSON.stringify({ kind: "workspace" });
  if (!("access" in selector))
    return JSON.stringify({ paths: selector.paths, versionId: selector.versionId });
  const scope = { ...statedShareScope(selector), access: undefined };
  return JSON.stringify(scope);
}

type ServedOp = Record<string, unknown>;

/**
 * Every share names each person by their account, never as the author's own computer named them: that computer calls a person
 * with no profile name "You". An agent's or automation's message
 * names the account it ran for the same way. Each account is looked up once
 * per page.
 */
async function nameAuthorsByAccount(
  ops: ServedOp[],
  lookup: LogAuthorNameLookup | undefined,
): Promise<ServedOp[]> {
  const nameOf = accountNames(lookup, "No name");
  return Promise.all(
    ops.map(async (op) => {
      const payload = op.payload;
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return op;
      const fields = payload as Record<string, unknown>;
      if (
        (op.opKind === "chat.message.append" || op.opKind === MESSAGE_TOMBSTONE_OP_KIND) &&
        typeof fields.authorUserId === "string"
      ) {
        if (fields.authorKind === "human") {
          return {
            ...op,
            payload: { ...fields, authorDisplayName: await nameOf(fields.authorUserId) },
          };
        }
        if (
          (fields.authorKind === "agent" || fields.authorKind === "automation") &&
          typeof fields.authorOwnerDisplayName === "string"
        ) {
          return {
            ...op,
            payload: { ...fields, authorOwnerDisplayName: await nameOf(fields.authorUserId) },
          };
        }
      }
      if (
        op.opKind === "chat.reaction.set" &&
        fields.authorKind === "human" &&
        typeof fields.authorId === "string"
      ) {
        return { ...op, payload: { ...fields, authorDisplayName: await nameOf(fields.authorId) } };
      }
      return op;
    }),
  );
}

export function createNamedShareTransportRoutes(
  storage: Pick<
    SyncRelayStorage,
    | "findChannelCreateKind"
    | "findThreadCreateChannelWireId"
    | "findThreadCreateFileBinding"
    | "objectCurrentPath"
    | "objectIdAtPath"
    | "messageDeleted"
    | "deletedMessageCount"
    | "appendLogBatch"
    | "putShareBlob"
    | "listWorkReferences"
    | "shareLogHead"
    | "readShareTx"
  >,
  nowMs: () => number,
  claimPendingShares: (userId: string, signal?: AbortSignal, maxAgeMs?: number) => Promise<void>,
  requireShareAction: (
    shareId: string,
    actorUserId: string,
    action: "read" | "append" | "propose",
  ) => AuthorizedShareAction,
  filteredLogPage: ReturnType<typeof createShareReadQueries>["filteredLogPage"],
  namedShareBlob: ReturnType<typeof createShareReadQueries>["namedShareBlob"],
  discussionActivity: Pick<DiscussionActivityHub, "wait">,
  lookupUserDisplayName?: LogAuthorNameLookup,
  identityKey?: string | Uint8Array,
  refreshMentionAccountNames?: RefreshMentionAccountNames,
) {
  return async function respondToNamedShareTransport(
    request: Request,
    route: NamedShareTransportRoute,
    actor: { userId: string },
  ): Promise<Response> {
    if (route.route === "share-log" && request.method === "GET") {
      let authorized: AuthorizedShareAction;
      try {
        authorized = requireShareAction(route.shareId, actor.userId, "read");
      } catch (error) {
        if (
          !(error instanceof RelayError) ||
          (error.code !== "not_found" && error.code !== "share_access_removed")
        )
          throw error;
        await claimPendingShares(actor.userId);
        authorized = requireShareAction(route.shareId, actor.userId, "read");
      }
      const share = { ...authorized.share, selector: authorized.effectiveSelector };
      const url = new URL(request.url);
      const channelWireId = url.searchParams.get("channelWireId");
      const clientOrigin = url.searchParams.get("originId");
      const ownOriginId =
        clientOrigin === null || clientOrigin === ""
          ? null
          : namedShareOrigin(
              share.shareId,
              actor.userId,
              parseString(clientOrigin, "originId", MAX_ORIGIN_ID_CHARS),
            );
      const requireChannel = (selector: AnyShareSelector) => {
        if (
          channelWireId !== null &&
          !chatSideFor(selector, channelWireId, {
            channelKind: (id) => storage.findChannelCreateKind(share.workspaceId, id),
          })
        )
          throw notFound();
      };
      requireChannel(share.selector);
      const since = parseCursor(url.searchParams.get("since"));
      const limit = parseLimit(url.searchParams.get("limit"));
      const scan = url.searchParams.get("scan");
      if (scan !== null && scan !== "page") throw badRequest("scan must be page");
      // A group is read one half at a time. The channel pull names the
      // channel and gets its chat; the folder mount names nothing and gets
      // its files. Each client refuses the other half's ops, so one page
      // carrying both would only produce refusals.
      const half = isGroupSelector(share.selector)
        ? channelWireId !== null
          ? ("chat" as const)
          : ("files" as const)
        : undefined;
      // An older message can be deleted without moving the latest message's sequence.
      const markOf = (selector: AnyShareSelector) =>
        JSON.stringify({ selector, deleted: storage.deletedMessageCount(share.workspaceId) });
      let pageMark = "";
      const authorizeRead = () => {
        const selector = requireShareAction(route.shareId, actor.userId, "read").effectiveSelector;
        pageMark = markOf(selector);
        requireChannel(selector);
        return selector;
      };
      const readFrom = (cursor: number, maxRawRows?: number) =>
        filteredLogPage(
          share.workspaceId,
          share.shareId,
          authorizeRead,
          cursor,
          limit,
          "authenticated",
          half,
          ["user", actor.userId],
          false,
          0,
          maxRawRows,
        );
      let page = readFrom(since, scan === "page" ? limit : undefined);
      const hold = parseLinkLogHold(url.searchParams.get("hold"));
      const knew = url.searchParams.get("level");
      if (
        isShareAccessValue(knew) &&
        knew !== fileAccessOf(authorized.effectiveSelector) &&
        page.ops.length === 0 &&
        !page.hasMore
      ) {
        return jsonResponse({
          ok: true,
          ops: [],
          nextCursor: since,
          hasMore: false,
          ownOriginId,
          levelChanged: true,
        });
      }
      if (hold > 0 && page.ops.length === 0 && !page.hasMore && page.nextCursor === since) {
        const deadline = Date.now() + hold;
        let scanSince = since;
        let levelChanged = false;
        const readPage = (): typeof page => {
          const fresh = requireShareAction(route.shareId, actor.userId, "read");
          // A changed scope ends the hold. A changed level alone answers
          // with an empty page that says so, and the reader checks its access.
          if (
            fresh.share.workspaceId !== share.workspaceId ||
            shareScopeKey(fresh.effectiveSelector) !== shareScopeKey(authorized.effectiveSelector)
          )
            throw notFound();
          if (
            JSON.stringify(statedShareScope(fresh.effectiveSelector)) !==
            JSON.stringify(statedShareScope(authorized.effectiveSelector))
          ) {
            levelChanged = true;
            return page;
          }
          return readFrom(scanSince);
        };
        while (!request.signal.aborted && Date.now() < deadline) {
          try {
            await discussionActivity.wait(
              linkLogWaitGroup(share.workspaceId),
              `named:${actor.userId}`,
              {
                holdMs: Math.max(1, deadline - Date.now()),
                signal: request.signal,
                shouldPark: () => {
                  try {
                    page = readPage();
                    scanSince = page.nextCursor;
                    return !levelChanged && page.ops.length === 0 && !page.hasMore;
                  } catch {
                    return false;
                  }
                },
              },
            );
          } catch (error) {
            if (error instanceof DiscussionActivityCapacityError)
              throw relayError("share_access_rate_limited");
            throw error;
          }
          if (!levelChanged && page.ops.length === 0 && !page.hasMore) page = readPage();
          scanSince = page.nextCursor;
          if (levelChanged || page.ops.length > 0 || page.hasMore) break;
        }
        if (levelChanged) {
          return jsonResponse({
            ok: true,
            ops: [],
            nextCursor: since,
            hasMore: false,
            ownOriginId,
            levelChanged: true,
          });
        }
      }
      const referenceAfter = url.searchParams.get("referenceAfter") || undefined;
      // Builds the answer from `held`, a page already read, after its last
      // await. Throws not-found when the share or the pulled channel is gone;
      // returns null when the reader still holds it but what decided the page
      // changed while it was assembled.
      const buildAnswer = async (held: typeof page): Promise<Response | null> => {
        const mark = pageMark;
        const stillHeld = () => {
          const latest = requireShareAction(route.shareId, actor.userId, "read");
          requireChannel(latest.effectiveSelector);
          return latest;
        };
        let mappings: Awaited<ReturnType<typeof storage.listWorkReferences>>;
        try {
          mappings =
            !identityKey || url.searchParams.get("includeReferences") === "false" || held.hasMore
              ? { references: [], nextAfter: "", hasMore: false }
              : await storage.listWorkReferences({
                  workspaceId: share.workspaceId,
                  reader: { kind: "user", userId: actor.userId, grantId: authorized.grant.grantId },
                  identityKey,
                  after: referenceAfter,
                });
        } catch (error) {
          if (!(error instanceof StaleReferenceCollection)) throw error;
          stillHeld();
          return null;
        }
        const ops = await nameAuthorsByAccount(held.ops, lookupUserDisplayName);
        const latest = stillHeld();
        if (markOf(latest.effectiveSelector) !== mark) return null;
        const levelChanged =
          isShareAccessValue(knew) && knew !== fileAccessOf(latest.effectiveSelector);
        return jsonResponse({
          ok: true,
          ...(mappings.references.length || mappings.nextAfter
            ? {
                workReferences: mappings.references,
                nextReferenceAfter: mappings.nextAfter,
                referenceHasMore: mappings.hasMore,
              }
            : {}),
          ...held,
          ops,
          ownOriginId,
          ...(levelChanged ? { levelChanged: true } : {}),
        });
      };
      // A change while the answer was assembled drops all of it. The rerun
      // reads from the client's cursor with no hold, so no earlier window is
      // reused. A second change answers busy, and nothing from either read leaves.
      const answer = (await buildAnswer(page)) ?? (await buildAnswer(readFrom(since)));
      if (!answer) throw relayError("server_busy");
      return answer;
    }

    // Chat posts and file comments share a recipient-specific origin. Every op
    // must fit the grant, including its thread binding, or the whole batch fails.
    if (route.route === "share-log" && request.method === "POST") {
      await claimPendingShares(actor.userId);
      const appendable = () => requireShareAction(route.shareId, actor.userId, "append");
      const authorized = appendable();
      const share = { ...authorized.share, selector: authorized.effectiveSelector };
      const input = await readJsonObject(request);
      const originId = parseString(input.originId, "originId", MAX_ORIGIN_ID_CHARS);
      // A share's origin space is shared between the recipient's
      // own pushes and the streams accept mints for its proposals. The
      // recipient names its half; this prefix is the relay's, and a client
      // that claimed it could take sequence numbers out of an accept stream.
      if (originId.startsWith(PROPOSAL_ORIGIN_PREFIX)) {
        throw badRequest(`originId must not start with "${PROPOSAL_ORIGIN_PREFIX}"`);
      }
      if (originId === "browser-chat") {
        throw badRequest("originId is reserved for browser chat");
      }
      if (!Array.isArray(input.ops)) throw badRequest("ops must be an array");
      if (input.ops.length > MAX_OPS_PER_REQUEST) throw badRequest("too many ops");
      // Authorship runs before the filter and parseLogOp so neither admits nor
      // freezes a payload whose claimed author is missing or forged.
      assertChatAuthorship(input.ops, actor.userId);
      assertClientLogProvenance(originId, input.ops);
      const { ops, resolver } = await prepareNamedShareAppendOps(
        storage,
        share.workspaceId,
        share.selector,
        input.ops,
        actor.userId,
        lookupUserDisplayName,
      );
      if (refreshMentionAccountNames) {
        const mentionBodies = chatMentionBodies(ops);
        if (mentionBodies.length > 0)
          await refreshMentionAccountNames(share.workspaceId, mentionBodies);
      }
      const result = storage.appendLogBatch({
        workspaceId: share.workspaceId,
        // Authentication, not the caller, selects the member sequence space.
        originId: namedShareOrigin(share.shareId, actor.userId, originId),
        ops,
        // Check the current grant and workspace inside the same transaction as the append.
        guard: () => {
          const fresh = appendable();
          if (fresh.share.workspaceId !== share.workspaceId) throw notFound();
          for (const op of ops) {
            if (
              !filterOpForShareAppend(fresh.effectiveSelector, op.opKind, op.payloadJson, resolver)
                .allowed
            )
              throw relayError("share_op_rejected");
          }
        },
      });
      return jsonResponse({
        ok: true,
        accepted: ops.length,
        inserted: result.inserted,
        skipped: result.skipped,
        currentMaxOriginSeq: result.currentMaxOriginSeq,
      });
    }

    if (route.route === "share-blob" && request.method === "GET") {
      await claimPendingShares(actor.userId);
      const { share } = requireShareAction(route.shareId, actor.userId, "read");
      assertSha256(route.sha256);
      // A blob is served to a recipient only when at least one op that
      // passes the share filter legitimately references it, and below Edit
      // only while that op is still its file's current state. Everything
      // else — a replaced version, a blob of an unshared file, a secret
      // ciphertext blob, a random hash — is the same generic 404 as a
      // nonexistent share.
      // Chat shares expose no blob because their filter decisions name none.
      const blob = namedShareBlob(
        share.workspaceId,
        () => requireShareAction(route.shareId, actor.userId, "read").effectiveSelector,
        route.sha256,
      );
      if (!blob) throw notFound();
      // Re-check revocation immediately before returning the blob body: a
      // revoke that raced with this in-flight read must abort rather than
      // serve a final shared blob. The re-load throws the same generic 404.
      requireShareAction(route.shareId, actor.userId, "read");
      return new Response(arrayBufferForBytes(blob), {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    }
    if (route.route === "share-blob" && request.method === "PUT") {
      await claimPendingShares(actor.userId);
      const { share } = requireShareAction(route.shareId, actor.userId, "propose");
      assertSha256(route.sha256);
      const bytes = await readBytes(request, MAX_BLOB_BYTES);
      const actual = sha256Hex(bytes);
      if (actual !== route.sha256) {
        throw badRequest("blob content does not match sha256 path");
      }
      // Re-check the grant now the body is in: a revoke or an account's
      // deletion that landed while it was sent stores nothing.
      requireShareAction(route.shareId, actor.userId, "propose");
      const put = storage.putShareBlob({
        workspaceId: share.workspaceId,
        sha256: route.sha256,
        content: bytes,
        createdAtMs: nowMs(),
        userId: actor.userId,
      });
      return jsonResponse({
        ok: true,
        shareId: route.shareId,
        sha256: route.sha256,
        byteLength: put.byteLength,
      });
    }
    throw relayError("method_not_allowed");
  };
}
