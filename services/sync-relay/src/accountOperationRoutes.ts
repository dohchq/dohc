import { createHash } from "node:crypto";
import { isCanvasLayoutPath } from "./canvasPaths";
import { sharedLayout } from "./sharedLayout";
import { isFolderMarkerPath } from "@dohc/security-contract/access-rules";
import {
  jsonResponse,
  matchesIfNoneMatch,
  readBoundedJson,
  TokenBucketLimiter,
} from "@dohc/service-http";
import type { ResolveAccountSession } from "@dohc/workspace-auth/session";
import {
  meetsEnginePathBounds,
  validateUserReadPath,
  validateUserWritePath,
} from "@dohc/workspace-core";
import {
  isAccountFileWriteOperation,
  runAccountFileWrite,
  UPLOAD_FILE_MAX_BODY_BYTES,
  type AccountFileWriteLiveHost,
} from "./accountFileWrites";
import { guardedStreamResponse } from "./linkResponseStreams";
import { MAX_BLOB_BYTES } from "./wireLimits";
import type { LiveRooms } from "./liveRoom";
import {
  isPhoneWriteOperation,
  parseMarkRead,
  parsePhoneWrite,
  parseRetryWake,
  runAccountMarkRead,
  runAccountRetryWake,
  runAccountWrite,
} from "./accountChatWrites";
import {
  accountDisplayName,
  type LookupUserDisplayName,
  type RefreshMentionAccountNames,
} from "./accountDisplayName";
import {
  cursorReaches,
  currentAccountFeedCursor,
  readAccountFeed,
  type AccountFeedWaits,
} from "./accountFeed";
import {
  isAccountOperation,
  runAccountOperation,
  withAccountReadDeadline,
} from "./accountOperations";
import { untilAborted } from "./namedLiveFrameHost";
import { appendNamedChatMessage } from "./namedRecipientChat";
import { COULD_NOT_SEND, FILE_CHANGED } from "./operationPublication";
import { parseChatContext, readWakeChanges, runAccountChatContext } from "./accountTalkContext";
import { isPhoneAppOperation, type PhoneApps } from "./phoneApps";
import { isPhoneCollectionOperation, type PhoneCollections } from "./phoneCollections";
import {
  isPhoneDocumentCollectionReadOperation,
  isPhoneDocumentCollectionWriteOperation,
  runPhoneDocumentCollectionRead,
  runPhoneDocumentCollectionWrite,
} from "./phoneDocumentCollections";
import { bearerAccountSession } from "./accountWorkspaceRoutes";
import type { ChatWakeWaits } from "./chatWakeRoutes";
import { badRequest, notFound, RelayError, relayError } from "./errors";
import type { PhonePages } from "./phonePages";
import { runPhoneSearch } from "./phoneSearch";
import {
  isPhoneSketchOperation,
  runPhoneSketchOperation,
  SAVE_SKETCH_MAX_BODY_BYTES,
} from "./phoneSketches";
import { pathShown, type PhoneMember } from "./phoneMember";
import {
  PHONE_SHARE_FILE_LINK,
  runPhoneShareFileLink,
  type PhoneShareLinksConfig,
} from "./phoneShareLinks";
import { PHONE_WORK_REFERENCES, runPhoneWorkReferences } from "./phoneWorkReferences";
import { memberShare } from "./storage/workspaceStanding";
import { listRosterGrants, type RosterListing } from "@dohc/automation-executor/roster-listing";
import { authorizeShareGrantAction } from "./shareAuthorization";
import { isWorkspaceSelector } from "./shareFilter";
import { accountIsFenced } from "./storage/accountDeletion";
import { commentFileOf, currentFileAt, type CommentFile } from "./storage/personalAgentChat";
import { parseWorkspaceId } from "./requestInputs";
import type { ServerCopies } from "./serverCopies";
import { SyncRelayConflictError, type SyncRelayStorage } from "./storage";
import { workspaceChatAccess, workspaceGroupReachable } from "./workspaceReach";
import { parseLogHold } from "./workspaceReplicationRoutes";

export type AccountOperationRoute = {
  route: "account-operation";
  workspaceId: string;
  operation: string;
};

const ACCOUNT_OPERATION_MAX_BODY_BYTES = 256 * 1024;

export function accountOperationMaxBodyBytes(operation: string): number {
  return operation === "uploadFile"
    ? UPLOAD_FILE_MAX_BODY_BYTES
    : operation === "saveSketch" || operation === "drawCanvas"
      ? SAVE_SKETCH_MAX_BODY_BYTES
      : ACCOUNT_OPERATION_MAX_BODY_BYTES;
}
// How long the arguments take to arrive.
const BODY_RECEIPT_MS = 10_000;
const SAVE_SKETCH_BODY_RECEIPT_MS = 30_000;
const UPLOAD_BODY_RECEIPT_MS = 60_000;

/**
 * The answer while this server has no copies to read from, as when it is still starting. It is the copies' own refusal
 * of a visit they can't take (serverCopies.ts), and every workspace gets it alike, before any is looked at.
 */
const copiesUnavailable = () =>
  new RelayError(
    "server_busy",
    "Your server can't open workspaces for the phone right now. Try again later.",
  );

/** One sign-in's reads: a burst for opening a workspace, then a steady pace. */
export function createAccountOperationRateLimiter(): TokenBucketLimiter {
  return new TokenBucketLimiter(60, 2, 4096);
}

const COMPRESSIBLE_READ_OPS: ReadonlySet<string> = new Set([
  "listFiles",
  "readText",
  "groups",
  "threads",
  "groupsFull",
  "fileChats",
  "chat",
  "show",
  "documentRead",
  "chatContext",
  "searchWorkspace",
  "apps",
  "memberApps",
  "appReview",
  "appSource",
  "collections",
  "collection",
  "collectionRecords",
  "collectionRelationOptions",
  "documentCollections",
  "documentCollectionRecords",
  "documentRecordLinks",
  "readSketch",
]);

const NON_WS_PREFIX =
  /^(?:internal|link|live|named-chat|account|notices|direct|shares|workspaces|wakes|hooks|personal-agents|members|push|work-references)$/u;
const LINK_GET_PATH =
  /^\/sync\/(?:link\/(?:share|current|log|discussion(?:\/activity)?|chat\/(?:channels|messages))|named-chat\/.+)$/u;
const LINK_ANY_PATH = /^\/sync\/live\/named-(?:documents|collections)$/u;
const BEARER_GLOBAL_GET =
  /^\/sync\/(?:account\/workspaces|notices|shares|shares\/[^/]+\/(?:log|discussion(?:\/activity)?|blobs\/(?!have$)[^/]+))$/u;
const WS_GET_SUBPATH =
  /^(?:log|live-pauses|proposals|blobs\/(?!have$)[^/]+|hosted\/(?:log|blobs\/(?!have$)[^/]+)|live-host(?:\/(?:kept-edits|journal))?|ops\/(?:changes|wakeChanges)|app-publications(?:\/.+)?)$/u;

/** Explicit BREACH-safe allowlist of relay reads safe to compress (excludes auth/secrets/tickets/link URLs/guarded streams). */
export function isCompressibleRelayRead(url: URL, request: Request, response?: Response): boolean {
  const method = request.method;
  if (response?.headers.has("set-cookie") || (method !== "GET" && method !== "POST")) return false;
  let parts: string[];
  try {
    parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    return false;
  }
  if (parts[0] !== "sync" || parts.length < 2 || parts.at(-1) === "redeem") return false;
  if (parts.some((p) => p.includes("/"))) return false;
  const path = `/${parts.join("/")}`;
  if (LINK_ANY_PATH.test(path) || (method === "GET" && LINK_GET_PATH.test(path))) return true;
  if (!request.headers.get("authorization")?.startsWith("Bearer ") || request.headers.has("cookie"))
    return false;
  if (method === "GET" && BEARER_GLOBAL_GET.test(path)) return true;
  if (parts[1] === "shares") return parts.length === 4 && parts[3] === "presence";
  if (NON_WS_PREFIX.test(parts[1]!) || parts.length < 3) return false;
  const sub = parts.slice(2).join("/");
  return (
    sub === "presence" ||
    (parts[2] === "datasets" && parts.at(-1) !== "export" && parts.at(-1) !== "file") ||
    (method === "GET"
      ? WS_GET_SUBPATH.test(sub)
      : parts.length === 4 && parts[2] === "ops" && COMPRESSIBLE_READ_OPS.has(parts[3]!))
  );
}

/** Parses `/sync/:workspaceId/ops/:operation`, already split into segments. */
export function parseAccountOperationRoute(parts: readonly string[]): AccountOperationRoute {
  // An ID that cannot be a workspace answers as one this account does not own.
  try {
    return {
      route: "account-operation",
      workspaceId: parseWorkspaceId(parts[1]),
      operation: parts[3]!,
    };
  } catch {
    throw notFound();
  }
}

/**
 * A signed-in account's reads, chat writes, read marks, wake retries,
 * conversation contexts, and a phone's page opens for live editing in a
 * workspace it owns, through this server's copy of it, while it shows on the
 * phone; its published apps (phoneApps.ts); its transactional Collections
 * (phoneCollections.ts); its change feed, at `GET .../ops/changes?since=&hold=`;
 * and its wake changes there, at `GET .../ops/wakeChanges?since=&hold=`. A
 * Member or an Admin reaches only the reads, the change feed, the apps and the
 * Collections of a workspace they joined, while it shows on their own phone,
 * each narrowed by their reach. Only a Bearer session
 * reaches them, except a page open share-web forwards for the owner's browser.
 * The route checks the operation and the owner before it
 * reads the arguments or the cursor. The sign-in, its fence, the owner and
 * "Show on phone" are checked again once the arguments arrive, after the
 * account's name is looked up for a write, once the copy is open, once it
 * has synced, after every wait, and once the answer is ready. A workspace
 * the account does not own, one that does not exist, and an ID that cannot
 * be one answer alike. Each read carries the feed's cursor for what its
 * copy had synced before it ran. A write's cursor is the relay's position
 * when it ran, which its copy may not have pulled, so it never moves a
 * read's starting point.
 */
class MemberWriteRefusal extends Error {
  constructor(
    readonly refusal: "missing" | "refused",
    readonly reason: string,
  ) {
    super(reason);
  }
}

export function createAccountOperationRoute(options: {
  storage: SyncRelayStorage;
  resolveAccountSession: ResolveAccountSession;
  copies(): ServerCopies | undefined;
  nowMs(): number;
  /** Keyed by sign-in. */
  limiter: TokenBucketLimiter;
  feedWaits: AccountFeedWaits;
  /** The account's wake reads, which wake changes park in. */
  wakeWaits: Pick<ChatWakeWaits, "wait">;
  /** Reads the account's verified email again when it is old, so a folder or Group rule that names it reaches them. */
  refreshAccountEmail?(userId: string, signal: AbortSignal): Promise<void>;
  /** The account's name, which a write's author takes. */
  lookupUserDisplayName?: LookupUserDisplayName;
  refreshMentionAccountNames?: RefreshMentionAccountNames;
  /** This server's public origin, which issues its accounts' actor keys. Writes need it. */
  serverUrl?: string;
  /** The workspace's published apps, their review and approval, and launch grants. */
  phoneApps?: PhoneApps;
  /** Owner-only single-file link creation from a phone session. */
  phoneShareLinks?: PhoneShareLinksConfig;
  /** The workspace's transactional Collections, read through the dataset host. */
  phoneCollections?: PhoneCollections;
  /** Opens a page for the phone to edit live. Absent while this server hosts no live pages. */
  phonePages?: () => PhonePages | undefined;
  /** The self-hosted live host, for cleanly retiring idle enrollments on rename/delete. */
  liveHost?: () => AccountFileWriteLiveHost | undefined;
  /** Live rooms, so rename/delete saves buffered live edits before retiring idle enrollments. */
  liveRooms?: () => Pick<LiveRooms, "saveFirst"> | undefined;
  /** share-web's origin and its exchange key check, with which it forwards the owner's browser to open a page. */
  browser?: { origin: string; hasExchangeKey(request: Request): boolean };
  /** Admits bytes for an in-flight binary file stream, bounded per caller. */
  admitBlobBytes?(callerKey: string, byteLength: number): (() => void) | null;
  /** A GET of the owner's share listings, answered in process, from which a chat's file rule is read. */
  readOwnerShares?(ownerUserId: string, path: string): Promise<{ status: number; body: unknown }>;
}) {
  const { storage, limiter } = options;
  const roster = async (owner: string, workspaceId: string): Promise<RosterListing | null> => {
    const read = options.readOwnerShares;
    if (!read) return null;
    const answer = await listRosterGrants(workspaceId, (path) => read(owner, path));
    return answer.kind === "answered" ? answer.listing : null;
  };
  const session = async (request: Request, browser = false) => {
    if (!browser) return bearerAccountSession(storage, options.resolveAccountSession, request);
    const cookie = request.headers.get("cookie");
    if (
      !cookie ||
      request.headers.get("origin") !== options.browser?.origin ||
      !options.browser?.hasExchangeKey(request)
    )
      throw notFound();
    const caller = await options
      .resolveAccountSession(
        new Request(request.url, { headers: { cookie }, signal: request.signal }),
      )
      .catch(() => {
        throw notFound();
      });
    if (caller.clientKind !== "browser" || accountIsFenced(storage, caller.userId))
      throw notFound();
    return caller;
  };

  const respond = async (
    request: Request,
    route: AccountOperationRoute,
    readSignal: AbortSignal | undefined,
  ): Promise<Response> => {
    const feed = route.operation === "changes" && request.method === "GET";
    const wakeFeed = route.operation === "wakeChanges" && request.method === "GET";
    const fileBytes = route.operation === "fileBytes" && request.method === "GET";
    if (!feed && !wakeFeed && !fileBytes && request.method !== "POST")
      throw relayError("method_not_allowed");
    const page = route.operation === "openPage";
    const browser = page && !request.headers.has("authorization");
    const checkSignIn = () =>
      readSignal ? untilAborted(session(request, browser), readSignal) : session(request, browser);
    const caller = await checkSignIn();
    if (page && !browser && caller.clientKind !== "phone") throw notFound();
    if (
      !limiter.allow(caller.sessionId, options.nowMs()) ||
      // An open can enroll a page, so the account's sign-ins also share one pace for it.
      (page && !limiter.allow(`account:${caller.userId}`, options.nowMs()))
    ) {
      throw new RelayError(
        "server_busy",
        "This sign-in is asking faster than your server answers. Try again shortly.",
      );
    }
    const app = options.phoneApps !== undefined && isPhoneAppOperation(route.operation);
    const collection =
      options.phoneCollections !== undefined && isPhoneCollectionOperation(route.operation);
    const sketch = isPhoneSketchOperation(route.operation);
    const fileWrite = isAccountFileWriteOperation(route.operation);
    const docCollectionRead = isPhoneDocumentCollectionReadOperation(route.operation);
    const docCollectionWrite = isPhoneDocumentCollectionWriteOperation(route.operation);
    const write = isPhoneWriteOperation(route.operation);
    const search = route.operation === "searchWorkspace";
    const workReferences = route.operation === PHONE_WORK_REFERENCES;
    const shareFileLink =
      options.phoneShareLinks !== undefined && route.operation === PHONE_SHARE_FILE_LINK;
    const memberWrite =
      route.operation === "post" || route.operation === "reply" || route.operation === "comment";
    if (
      !feed &&
      !wakeFeed &&
      !fileBytes &&
      !app &&
      !collection &&
      !page &&
      !sketch &&
      !fileWrite &&
      !write &&
      !docCollectionRead &&
      !docCollectionWrite &&
      !workReferences &&
      !shareFileLink &&
      options.copies() === undefined
    )
      throw copiesUnavailable();
    const joinedAllowed =
      feed ||
      fileBytes ||
      app ||
      collection ||
      page ||
      route.operation === "readSketch" ||
      search ||
      workReferences ||
      memberWrite ||
      isAccountOperation(route.operation);
    const owner = storage.workspaces.owner(route.workspaceId);
    const reaches = (userId: string) => {
      if (browser) return storage.workspaces.isOwnedBy(route.workspaceId, userId);
      const role = storage.phoneRole(userId, route.workspaceId);
      return role === "owner" || (role !== null && joinedAllowed);
    };
    const memberOf = (userId: string): PhoneMember | null => {
      if (userId === owner) return null;
      const found = memberShare(storage, route.workspaceId, userId, "read");
      if (found === null) throw notFound();
      return found;
    };
    const mark = route.operation === "markRead";
    const retry = route.operation === "retryWake";
    const context = route.operation === "chatContext";
    if (
      !(
        feed ||
        wakeFeed ||
        fileBytes ||
        app ||
        collection ||
        docCollectionRead ||
        docCollectionWrite ||
        fileWrite ||
        write ||
        search ||
        workReferences ||
        shareFileLink ||
        sketch ||
        mark ||
        retry ||
        context ||
        page ||
        isAccountOperation(route.operation)
      ) ||
      !reaches(caller.userId) ||
      owner === null
    )
      throw notFound();
    if ((sketch || fileWrite || docCollectionWrite) && options.copies() === undefined)
      throw copiesUnavailable();
    if (caller.userId !== owner)
      await options.refreshAccountEmail?.(caller.userId, readSignal ?? request.signal);
    const member = memberOf(caller.userId);
    const check = async (sameReach: boolean) => {
      const current = await checkSignIn();
      if (
        current.sessionId !== caller.sessionId ||
        current.userId !== caller.userId ||
        !reaches(caller.userId) ||
        storage.workspaces.owner(route.workspaceId) !== owner
      )
        throw notFound();
      if (
        sameReach &&
        memberOf(caller.userId)?.selector.reach.signature() !== member?.selector.reach.signature()
      )
        throw new RelayError(
          "server_busy",
          "Your access to this workspace changed. Try again.",
          503,
        );
    };
    const authorize = () => check(true);
    if (feed) {
      const url = new URL(request.url);
      const hold = url.searchParams.get("hold");
      const answer = await readAccountFeed(storage, options.feedWaits, {
        workspaceId: route.workspaceId,
        userId: caller.userId,
        caller: caller.sessionId,
        since: url.searchParams.get("since"),
        holdMs: hold === null ? 0 : parseLogHold(hold),
        signal: request.signal,
        member: () => memberOf(caller.userId),
        authorize: () => check(false),
      });
      await check(false);
      const now = memberOf(caller.userId);
      if (!cursorReaches(answer.cursor, now))
        return jsonResponse({
          ok: true,
          cursor: currentAccountFeedCursor(storage, route.workspaceId, now),
          replace: true,
        });
      return jsonResponse({ ok: true, ...answer });
    }
    if (wakeFeed) {
      const url = new URL(request.url);
      const hold = url.searchParams.get("hold");
      // It checks access last, then judges the threads it answers, with nothing awaited between.
      const answer = await readWakeChanges(storage, options.wakeWaits, {
        workspaceId: route.workspaceId,
        accountId: caller.userId,
        sessionId: caller.sessionId,
        since: url.searchParams.get("since"),
        holdMs: hold === null ? 0 : parseLogHold(hold),
        signal: request.signal,
        authorize,
      });
      return jsonResponse({ ok: true, ...answer });
    }
    if (fileBytes) {
      const params = new URL(request.url).searchParams;
      const rawPath = params.get("path");
      const expectedObjectId = params.get("expectedObjectId");
      if (!rawPath?.length || !meetsEnginePathBounds(rawPath))
        throw badRequest("A file path is required.");
      const validated = validateUserWritePath(rawPath);
      if (!validated.ok || validated.normalized !== rawPath) throw notFound();
      const lookup = () => {
        if (!pathShown(memberOf(caller.userId), rawPath) || isFolderMarkerPath(rawPath))
          throw notFound();
        const current = storage.readCurrentFileState({
          workspaceId: route.workspaceId,
          versionId: "main",
          selectorPaths: [rawPath],
          limit: 1,
        });
        const found = current.files[0];
        if (found?.path !== rawPath) throw notFound();
        if (member !== null && storage.largeFiles.holds(route.workspaceId, found.blobSha256))
          throw notFound();
        const file = { workspaceId: route.workspaceId, versionId: "main", path: rawPath };
        if (expectedObjectId !== null && storage.currentFileObjectId(file) !== expectedObjectId)
          throw notFound();
        const byteLength = storage.currentFileBlobByteLength({
          workspaceId: route.workspaceId,
          versionId: "main",
          selectorPaths: [rawPath],
          sha256: found.blobSha256,
          epochLogFloor: current.epochLogFloor,
          visible: (candidate) => candidate === rawPath,
        });
        if (
          byteLength === null ||
          !Number.isSafeInteger(byteLength) ||
          byteLength < 0 ||
          byteLength > MAX_BLOB_BYTES
        )
          throw notFound();
        const project =
          member !== null &&
          (isCanvasLayoutPath(rawPath) ||
            storage.movedLayout(route.workspaceId, "main", rawPath, found.blobSha256));
        return { found, byteLength, project };
      };
      let { found, byteLength, project } = lookup();
      let etag = `"${found.blobSha256}"`;
      if (!project && matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
        await authorize();
        ({ found, byteLength, project } = lookup());
        etag = `"${found.blobSha256}"`;
        if (!project && matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
          return new Response(null, {
            status: 304,
            headers: { etag, "cache-control": "private, no-cache" },
          });
        }
      }
      const releaseBytes =
        options.admitBlobBytes?.(`account:${caller.sessionId}`, byteLength) ??
        (options.admitBlobBytes ? null : () => undefined);
      if (!releaseBytes)
        throw new RelayError(
          "server_busy",
          "Too many downloads are in flight. Try again shortly.",
          429,
        );
      let streamed = false;
      try {
        const original = storage.getBlob(route.workspaceId, found.blobSha256);
        if (!original || original.byteLength !== byteLength) throw notFound();
        const bytes = project ? sharedLayout(original) : original;
        if (project) etag = '"' + createHash("sha256").update(bytes).digest("hex") + '"';
        if (project && matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
          await authorize();
          if (lookup().found.blobSha256 !== found.blobSha256) throw notFound();
          return new Response(null, {
            status: 304,
            headers: { etag, "cache-control": "private, no-cache" },
          });
        }
        const response = guardedStreamResponse(
          bytes,
          {
            "content-type": "application/octet-stream",
            "x-content-type-options": "nosniff",
            "cache-control": "private, no-cache",
            etag,
            "content-length": String(bytes.byteLength),
          },
          {
            register: () => () => undefined,
            release: () => releaseBytes(),
            terminatedMessage: "account file access changed during stream",
            refresh: authorize,
            guard: () => {
              const fresh = lookup();
              if (fresh.project !== project || fresh.found.blobSha256 !== found.blobSha256)
                throw notFound();
            },
            signal: request.signal,
          },
        );
        streamed = true;
        return response;
      } finally {
        if (!streamed) releaseBytes();
      }
    }
    // A Collection file's bytes are its body, read only after the checks above and the host's own.
    if (collection && route.operation === "collectionAttachmentUpload") {
      await authorize();
      return await options.phoneCollections!.respond({
        caller,
        member,
        workspaceId: route.workspaceId,
        operation: route.operation,
        args: undefined,
        upload: request,
        authorize,
        signal: request.signal,
      });
    }
    const maxBodyBytes = accountOperationMaxBodyBytes(route.operation);
    const bodyReceiptMs =
      route.operation === "uploadFile"
        ? UPLOAD_BODY_RECEIPT_MS
        : route.operation === "saveSketch" || route.operation === "drawCanvas"
          ? SAVE_SKETCH_BODY_RECEIPT_MS
          : BODY_RECEIPT_MS;
    let args: unknown;
    try {
      args = await readBoundedJson(
        request,
        maxBodyBytes,
        AbortSignal.any([request.signal, AbortSignal.timeout(bodyReceiptMs)]),
      );
    } catch (error) {
      throw error instanceof RangeError
        ? relayError("payload_too_large")
        : badRequest("request body must be valid JSON");
    }
    await authorize();
    // It checks the sign-in again once its Collection proofs are ready, and before it answers.
    if (workReferences)
      return jsonResponse({
        ok: true,
        result: await runPhoneWorkReferences(storage, {
          workspaceId: route.workspaceId,
          userId: caller.userId,
          ownerPhone: caller.clientKind === "phone" && member === null,
          apps: options.phoneApps,
          collections: options.phoneCollections,
          member,
          args,
          authorize,
        }),
      });
    if (shareFileLink) {
      const result = runPhoneShareFileLink(storage, options.phoneShareLinks!, {
        caller,
        workspaceId: route.workspaceId,
        args,
        nowMs: options.nowMs(),
      });
      return jsonResponse({ ok: true, result }, 200, { "cache-control": "no-store" });
    }
    // Synchronous on the relay's tables, so nothing changes between the check above and the answer. A read that shows
    // authors' names looks them up first, then checks the sign-in again.
    if (app) {
      const names = await options.phoneApps!.names(route.workspaceId, route.operation, args);
      if (names) await authorize();
      return jsonResponse({
        ok: true,
        result: options.phoneApps!.run(
          caller,
          route.workspaceId,
          route.operation,
          args,
          names ?? undefined,
        ),
      });
    }
    // A read checks the sign-in, the owner and Show on phone again after its wait, and before it answers.
    if (collection)
      return await options.phoneCollections!.respond({
        caller,
        member,
        workspaceId: route.workspaceId,
        operation: route.operation,
        args,
        authorize,
        signal: request.signal,
      });
    if (isPhoneDocumentCollectionReadOperation(route.operation)) {
      const { result, cursor } = runPhoneDocumentCollectionRead(storage, {
        workspaceId: route.workspaceId,
        operation: route.operation,
        args,
      });
      return jsonResponse({ ok: true, result, cursor });
    }
    // A page open reads only the relay's own tables and the live host.
    if (page) {
      const pages = options.phonePages?.();
      const result = pages
        ? await pages.open({
            caller,
            member,
            workspaceId: route.workspaceId,
            args,
            authorize,
            signal: request.signal,
          })
        : { status: "refused", reason: "live_hosting_unsupported" };
      return jsonResponse({ ok: true, result });
    }
    // A Bearer session reaches what shows on the phone, whatever the request says.
    const visitor = {
      reason: "account",
      userId: caller.userId,
      caller: caller.sessionId,
      signal: readSignal ?? request.signal,
      phone: true,
    } as const;
    if (write) {
      const parsed = parsePhoneWrite(route.operation, args);
      if (member !== null) {
        if (
          parsed.operation !== "post" &&
          parsed.operation !== "reply" &&
          parsed.operation !== "comment"
        )
          throw notFound();
        if (
          parsed.args.needsDecision !== undefined ||
          parsed.args.options !== undefined ||
          (parsed.operation === "reply" && parsed.args.resolves !== undefined)
        )
          throw badRequest("decisions are not supported");
        const replyAnswer = async (result: unknown) => {
          await check(false);
          return jsonResponse({
            ok: true,
            result,
            cursor: currentAccountFeedCursor(storage, route.workspaceId, memberOf(caller.userId)),
          });
        };
        let channelWireId: string | null = null;
        let fileTarget: CommentFile | null = null;
        if (parsed.operation === "post") {
          channelWireId = parsed.args.groupId;
        } else if (parsed.operation === "comment") {
          const validated = validateUserReadPath(parsed.args.path, { platform: process.platform });
          if (!validated.ok) throw badRequest("invalid path");
          if (!pathShown(member, validated.normalized))
            return await replyAnswer({
              ok: false,
              refusal: "missing",
              reason: `No document at ${validated.normalized}.`,
            });
          fileTarget = { objectId: parsed.args.expectedObjectId, filePath: validated.normalized };
        } else {
          const found = storage.findThreadCreateChannelWireId(
            route.workspaceId,
            parsed.args.threadId,
          );
          if (typeof found === "string") channelWireId = found;
          else if (found === null)
            fileTarget = commentFileOf(storage, route.workspaceId, parsed.args.threadId);
        }
        if (channelWireId === null && fileTarget === null)
          return await replyAnswer({
            ok: false,
            refusal: "missing",
            reason: `chat thread not found: ${parsed.operation === "reply" ? parsed.args.threadId : ""}`,
          });
        const authorizeMemberWrite = (action: "read" | "append") => {
          const role = storage.phoneRole(caller.userId, route.workspaceId);
          if (
            role === null ||
            role === "owner" ||
            storage.workspaces.owner(route.workspaceId) !== owner
          )
            throw notFound();
          const fresh = memberShare(storage, route.workspaceId, caller.userId, "read");
          if (
            fresh === null ||
            fresh.shareId !== member.shareId ||
            fresh.grantId !== member.grantId
          )
            throw notFound();
          let resolvedFile = fileTarget;
          if (channelWireId !== null) {
            if (
              !workspaceGroupReachable(fresh.selector, channelWireId, {
                channelKind: (wireId) => storage.findChannelCreateKind(route.workspaceId, wireId),
              })
            )
              throw new MemberWriteRefusal(
                "missing",
                parsed.operation === "post"
                  ? `no such group: ${channelWireId}`
                  : `chat thread not found: ${parsed.operation === "reply" ? parsed.args.threadId : ""}`,
              );
          } else if (parsed.operation === "comment") {
            if (!pathShown(fresh, fileTarget!.filePath))
              throw new MemberWriteRefusal("missing", `No document at ${fileTarget!.filePath}.`);
          } else if (parsed.operation === "reply") {
            resolvedFile = commentFileOf(storage, route.workspaceId, parsed.args.threadId);
            if (
              resolvedFile === null ||
              resolvedFile.objectId !== fileTarget!.objectId ||
              !pathShown(fresh, resolvedFile.filePath) ||
              !fresh.selector.reach.objectVisible(resolvedFile.objectId)
            )
              throw new MemberWriteRefusal(
                "missing",
                `chat thread not found: ${parsed.args.threadId}`,
              );
          }
          if (action === "read") {
            return {
              share: { shareId: fresh.shareId, workspaceId: route.workspaceId },
              effectiveSelector: fresh.selector,
            };
          }
          const granted = authorizeShareGrantAction({
            storage,
            grantId: fresh.grantId,
            action: "append",
            principal: { kind: "user", userId: caller.userId },
          });
          if (!granted.ok)
            throw granted.reason === "denied" ? relayError("share_read_only") : notFound();
          if (
            granted.share.workspaceId !== route.workspaceId ||
            granted.share.shareId !== member.shareId ||
            !isWorkspaceSelector(granted.effectiveSelector)
          )
            throw notFound();
          if (channelWireId !== null) {
            if (workspaceChatAccess(granted.effectiveSelector, channelWireId) !== "read-write")
              throw relayError("share_read_only");
            if (
              parsed.operation === "post" &&
              storage
                .listChannelCreates(route.workspaceId)
                .find((group) => group.channelWireId === channelWireId)?.type === "chat"
            )
              throw relayError("share_op_rejected");
          } else {
            const missingReason =
              parsed.operation === "reply"
                ? `chat thread not found: ${parsed.args.threadId}`
                : `No document at ${resolvedFile!.filePath}.`;
            const level = granted.effectiveSelector.reach.levelAt(resolvedFile!.filePath);
            if (level === null) throw new MemberWriteRefusal("missing", missingReason);
            if (level === "view") throw relayError("share_read_only");
            if (parsed.operation === "comment") {
              const live = currentFileAt(storage, route.workspaceId, resolvedFile!.filePath);
              if (live === null || !granted.effectiveSelector.reach.objectVisible(live.objectId))
                throw new MemberWriteRefusal("missing", missingReason);
              if (live.objectId !== resolvedFile!.objectId)
                throw new MemberWriteRefusal("refused", FILE_CHANGED);
            } else if (
              parsed.operation === "reply" &&
              typeof storage.objectCurrentPath(route.workspaceId, resolvedFile!.objectId) !==
                "string"
            ) {
              throw new MemberWriteRefusal("missing", missingReason);
            }
          }
          return {
            share: { shareId: granted.share.shareId, workspaceId: granted.share.workspaceId },
            effectiveSelector: granted.effectiveSelector,
          };
        };
        try {
          const saved = await appendNamedChatMessage({
            storage,
            workspaceId: route.workspaceId,
            shareId: member.shareId,
            userId: caller.userId,
            humanOnly: true,
            allowPostParent: true,
            redactFileLinks: true,
            bindRequest: true,
            channelWireId,
            file: fileTarget,
            id: parsed.args.operationId,
            body: parsed.args.body,
            ...(parsed.operation === "post"
              ? { lane: "posts" as const, title: parsed.args.title }
              : parsed.operation === "reply"
                ? { threadId: parsed.args.threadId, parentMessageId: parsed.args.parentMessageId }
                : {}),
            nowMs: () => options.nowMs(),
            signal: visitor.signal,
            lookupUserDisplayName: options.lookupUserDisplayName,
            refreshMentionAccountNames: options.refreshMentionAccountNames,
            authorizeRetry: () => {
              authorizeMemberWrite("read");
            },
            authorizeAppend: () => authorizeMemberWrite("append"),
            requireParentMessage: (tid, parentId) => {
              if (!storage.hasThreadMessage(route.workspaceId, tid, parentId))
                throw new MemberWriteRefusal("missing", `chat message not found: ${parentId}`);
            },
            afterNameLookup: () => check(false),
          });
          return await replyAnswer({
            ok: true,
            state: "saved",
            threadId: saved.threadId,
            messageId: saved.messageId,
          });
        } catch (error) {
          if (error instanceof MemberWriteRefusal)
            return await replyAnswer({ ok: false, refusal: error.refusal, reason: error.reason });
          if (
            error instanceof SyncRelayConflictError ||
            (error instanceof RelayError &&
              (error.code === "share_read_only" || error.code === "share_op_rejected"))
          )
            return await replyAnswer({ ok: false, refusal: "refused", reason: COULD_NOT_SEND });
          throw error;
        }
      }
      // The author is the session's account, by the name it has now.
      const displayName = await accountDisplayName(options.lookupUserDisplayName, caller.userId);
      await authorize();
      const copies = options.copies();
      if (copies === undefined || options.serverUrl === undefined) throw copiesUnavailable();
      const { result, cursor } = await runAccountWrite(
        { storage, copies },
        {
          workspaceId: route.workspaceId,
          write: parsed,
          visitor,
          authorize,
          writer: { accountId: caller.userId, displayName, serverUrl: options.serverUrl },
          roster: () => roster(owner, route.workspaceId),
          // One clock with the runner declarations, so their leases read the same here.
          nowMs: () => options.nowMs(),
        },
      );
      return jsonResponse({ ok: true, result, cursor });
    }
    const copies = options.copies();
    if (copies === undefined) throw copiesUnavailable();
    if (isPhoneSketchOperation(route.operation)) {
      const { result, cursor } = await runPhoneSketchOperation(
        { storage, copies },
        {
          owner,
          member,
          resolveMember: () => memberOf(caller.userId),
          workspaceId: route.workspaceId,
          operation: route.operation,
          args,
          visitor,
          authorize,
        },
      );
      return jsonResponse({ ok: true, result, cursor });
    }
    if (isPhoneDocumentCollectionWriteOperation(route.operation)) {
      const { result, cursor } = await runPhoneDocumentCollectionWrite(
        { storage, copies },
        {
          workspaceId: route.workspaceId,
          owner,
          operation: route.operation,
          args,
          visitor,
          authorize,
          nowMs: () => options.nowMs(),
        },
      );
      return jsonResponse({ ok: true, result, cursor });
    }
    if (isAccountFileWriteOperation(route.operation)) {
      const { result, cursor } = await runAccountFileWrite(
        {
          storage,
          copies,
          liveHost: options.liveHost,
          liveRooms: options.liveRooms,
          phoneApps: options.phoneApps,
          phoneCollections: options.phoneCollections,
          serverUrl: options.serverUrl,
        },
        {
          workspaceId: route.workspaceId,
          owner,
          operation: route.operation,
          args,
          visitor,
          authorize,
          nowMs: () => options.nowMs(),
        },
      );
      return jsonResponse({ ok: true, result, cursor });
    }
    if (context) {
      const { result, cursor } = await runAccountChatContext(
        { storage, copies },
        {
          workspaceId: route.workspaceId,
          accountId: caller.userId,
          target: parseChatContext(args),
          visitor,
          authorize,
          // One clock with the runner declarations and the wakes, so leases and waits read the same here.
          nowMs: () => options.nowMs(),
        },
      );
      return jsonResponse({ ok: true, result, cursor });
    }
    if (retry) {
      const { result, cursor } = await runAccountRetryWake(
        { storage, copies },
        {
          workspaceId: route.workspaceId,
          accountId: caller.userId,
          retry: parseRetryWake(args),
          visitor,
          authorize,
          nowMs: () => options.nowMs(),
        },
      );
      return jsonResponse({ ok: true, result, cursor });
    }
    if (mark) {
      const { result, cursor } = await runAccountMarkRead(
        { storage, copies },
        {
          workspaceId: route.workspaceId,
          accountId: caller.userId,
          mark: parseMarkRead(args),
          visitor,
          authorize,
        },
      );
      return jsonResponse({ ok: true, result, cursor });
    }
    if (search) {
      const { result, cursor } = await runPhoneSearch(
        { storage, copies },
        {
          owner,
          member,
          workspaceId: route.workspaceId,
          args,
          visitor,
          authorize,
        },
      );
      return jsonResponse({ ok: true, result, cursor });
    }
    const { result, cursor } = await runAccountOperation(
      { storage, copies },
      {
        owner,
        member,
        workspaceId: route.workspaceId,
        operation: route.operation,
        args,
        authorize,
        visitor,
        roster: () => roster(owner, route.workspaceId),
      },
    );
    return jsonResponse({ ok: true, result, cursor });
  };

  return async function respondToAccountOperation(
    request: Request,
    route: AccountOperationRoute,
  ): Promise<Response> {
    if (
      request.method === "POST" &&
      (isAccountOperation(route.operation) ||
        route.operation === "searchWorkspace" ||
        route.operation === PHONE_WORK_REFERENCES)
    )
      return await withAccountReadDeadline(request.signal, (signal) =>
        respond(request, route, signal),
      );
    return await respond(request, route, undefined);
  };
}
