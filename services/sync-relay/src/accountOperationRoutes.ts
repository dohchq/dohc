import { isFolderMarkerPath } from "@dohc/security-contract/access-rules";
import { visibleSharePath } from "@dohc/security-contract/share-selector";
import {
  jsonResponse,
  matchesIfNoneMatch,
  readBoundedJson,
  TokenBucketLimiter,
} from "@dohc/service-http";
import type { ResolveAccountSession } from "@dohc/workspace-auth/session";
import type { BrowserSearch } from "@dohc/workspace-contracts/browser-search";
import { meetsEnginePathBounds, validateUserWritePath } from "@dohc/workspace-core";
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
import { accountDisplayName, type LookupUserDisplayName } from "./accountDisplayName";
import { pathShown, readAccountFeed, type AccountFeedWaits } from "./accountFeed";
import {
  isAccountOperation,
  runAccountOperation,
  withAccountReadDeadline,
} from "./accountOperations";
import { untilAborted } from "./namedLiveFrameHost";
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
import type { ActiveRuns } from "./activeRuns";
import type { ChatWakeWaits } from "./chatWakeRoutes";
import {
  badRequest,
  isServerBusy,
  notFound,
  sessionRateLimited,
  RelayError,
  relayError,
} from "./errors";
import type { PhonePages } from "./phonePages";
import { runDeletedFiles } from "./deletedFiles";
import { isPageVersionsOperation, runPageVersions } from "./pageVersions";
import { runPhoneSearch, SearchNeedsTextError } from "./phoneSearch";
import {
  isPhoneSketchOperation,
  runPhoneSketchOperation,
  SAVE_SKETCH_MAX_BODY_BYTES,
  SKETCH_REVISION_BODY_BYTES,
} from "./phoneSketches";
import { MAX_INBOX_IMAGE_BYTES } from "@dohc/workspace-contracts/inbox";
import {
  PHONE_SHARE_FILE_LINK,
  runPhoneShareFileLink,
  type PhoneShareLinksConfig,
} from "./phoneShareLinks";
import { PHONE_FILE_CHANGES, runPhoneFileChanges } from "./phoneFileChanges";
import { PHONE_PAGE_PEOPLE, runPhonePagePeople, type PeopleOnPage } from "./phonePagePeople";
import { PHONE_WORK_REFERENCES, runPhoneWorkReferences } from "./phoneWorkReferences";
import { listRosterGrants, type RosterListing } from "@dohc/automation-executor/roster-listing";
import { accountIsFenced } from "./storage/accountDeletion";
import { workspaceIdOrNotFound } from "./requestInputs";
import type { CopyVisitor, ServerCopies } from "./serverCopies";
import { fileSideOf } from "./shareFilter";
import { type SyncRelayStorage } from "./storage";
import { parseLogHold } from "./workspaceReplicationRoutes";

/** The owner's browser asked to search a home whose copy Show on phone keeps closed. */
class SearchOffError extends Error {
  constructor(readonly answer: Response) {
    super("search is off for this home");
  }
}

const browserSearchAnswer = (
  userId: string,
  workspaceId: string,
  result: BrowserSearch["result"],
): Response =>
  jsonResponse({ ok: true, userId, workspaceId, result } satisfies BrowserSearch, 200, {
    "cache-control": "private, no-store",
  });

export type AccountOperationRoute = {
  route: "account-operation";
  workspaceId: string;
  operation: string;
};

const ACCOUNT_OPERATION_MAX_BODY_BYTES = 256 * 1024;
/** Incoming's image limit as base64, the text that a capture without one can hold, and the JSON around them. */
const CAPTURE_PHOTO_MAX_BODY_BYTES =
  4 * Math.ceil(MAX_INBOX_IMAGE_BYTES / 3) + ACCOUNT_OPERATION_MAX_BODY_BYTES + 1024;
/**
 * How many photo captures this server takes in at once, in all and for one account. Each counts as its whole body limit,
 * about 7 MiB, from before its body is read until its answer. A phone sends one at a time.
 */
const MAX_PHOTOS_IN_FLIGHT = 8;
const MAX_ACCOUNT_PHOTOS_IN_FLIGHT = 2;

export function accountOperationMaxBodyBytes(operation: string): number {
  return operation === "uploadFile"
    ? UPLOAD_FILE_MAX_BODY_BYTES
    : operation === "captureInboxPhoto"
      ? CAPTURE_PHOTO_MAX_BODY_BYTES
      : operation === "saveSketch"
        ? SAVE_SKETCH_MAX_BODY_BYTES + SKETCH_REVISION_BODY_BYTES
        : operation === "drawCanvas"
          ? SAVE_SKETCH_MAX_BODY_BYTES
          : ACCOUNT_OPERATION_MAX_BODY_BYTES;
}
// How long a read waits for a copy still being filled before it says so. The browser or phone asks again.
const FILLING_WAIT_MS = 5_000;
// How long the arguments take to arrive.
const BODY_RECEIPT_MS = 10_000;
const SAVE_SKETCH_BODY_RECEIPT_MS = 30_000;
// Long enough for a large photo or file on a slow phone connection, and below the read limits of common proxies in front
// of the server, about 125 s, so the phone gets this server's answer and not the proxy's.
const UPLOAD_BODY_RECEIPT_MS = 120_000;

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
  "deletedFiles",
  "pageVersions",
  "readPageVersion",
  "fileChanges",
  "apps",
  "appReview",
  "appSource",
  "collections",
  "collection",
  "collectionRecords",
  "collectionRecordsById",
  "collectionRelationOptions",
  "documentCollections",
  "documentCollectionRecords",
  "documentRecordLinks",
  "readSketch",
]);

const NON_WS_PREFIX =
  /^(?:internal|link|live|named-chat|account|notices|direct|shares|workspaces|wakes|hooks|personal-agents|push|work-references)$/u;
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
  return {
    route: "account-operation",
    workspaceId: workspaceIdOrNotFound(parts[1]),
    operation: parts[3]!,
  };
}

/**
 * A signed-in account's reads, chat writes, read marks, wake retries,
 * conversation contexts, and a phone's page opens for live editing in a
 * workspace it owns, through this server's copy of it, while it shows on the
 * phone; its published apps (phoneApps.ts); its transactional Collections
 * (phoneCollections.ts); its change feed, at `GET .../ops/changes?since=&hold=`;
 * and its wake changes there, at `GET .../ops/wakeChanges?since=&hold=&runs=`. Only
 * a Bearer session reaches them, except a page open or a search share-web forwards for the
 * owner's browser.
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
  /** The agents the account's computers say are running, which wake changes answer when asked. */
  runs: Pick<ActiveRuns, "read">;
  /** The account's name, which a write's author takes. */
  lookupUserDisplayName?: LookupUserDisplayName;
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
  /** Who has a page open now. Absent while this server hosts no live pages. */
  peopleOnPage?: PeopleOnPage;
  /** An account's name, looked up without recording it. */
  lookupPresenceName?: LookupUserDisplayName;
  /** The self-hosted live host, for cleanly retiring idle enrollments on rename/delete. */
  liveHost?: () => AccountFileWriteLiveHost | undefined;
  /** Live rooms, so rename/delete saves buffered live edits before retiring idle enrollments. */
  liveRooms?: () => Pick<LiveRooms, "saveFirst"> | undefined;
  /** share-web's origin and its exchange key check, with which it forwards the owner's browser to open a page or search. */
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
  const session = async (from: Request, browser: boolean, signal = from.signal) => {
    // A check that is given up on leaves its account's line.
    const request =
      signal === from.signal ? from : new Request(from.url, { headers: from.headers, signal });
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
      .catch((error: unknown) => {
        throw isServerBusy(error) ? error : notFound();
      });
    if (caller.clientKind !== "browser" || accountIsFenced(storage, caller.userId))
      throw notFound();
    return caller;
  };

  const photosInFlight = new Map<string, number>();
  const admitPhoto = (accountId: string) => {
    const mine = photosInFlight.get(accountId) ?? 0;
    const all = [...photosInFlight.values()].reduce((sum, count) => sum + count, 0);
    if (mine >= MAX_ACCOUNT_PHOTOS_IN_FLIGHT || all >= MAX_PHOTOS_IN_FLIGHT)
      throw new RelayError(
        "server_busy",
        mine >= MAX_ACCOUNT_PHOTOS_IN_FLIGHT
          ? `This account is sending ${mine} photos, and your server takes ${MAX_ACCOUNT_PHOTOS_IN_FLIGHT} at once from one. Try again shortly.`
          : `Your server is taking in ${all} photos, the most it takes at once. Try again shortly.`,
      );
    photosInFlight.set(accountId, mine + 1);
    return () => {
      const left = photosInFlight.get(accountId)! - 1;
      if (left > 0) photosInFlight.set(accountId, left);
      else photosInFlight.delete(accountId);
    };
  };

  const respond = async (
    request: Request,
    route: AccountOperationRoute,
    readSignal: AbortSignal | undefined,
    /** What to run once the answer is ready. */
    done: (() => void)[],
  ): Promise<Response> => {
    const feed = route.operation === "changes" && request.method === "GET";
    const wakeFeed = route.operation === "wakeChanges" && request.method === "GET";
    const fileBytes = route.operation === "fileBytes" && request.method === "GET";
    if (!feed && !wakeFeed && !fileBytes && request.method !== "POST")
      throw relayError("method_not_allowed");
    const page = route.operation === "openPage";
    const search = route.operation === "searchWorkspace";
    const browser = (page || search) && !request.headers.has("authorization");
    if (
      browser &&
      search &&
      (new URL(request.url).search ||
        request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
          "application/json")
    )
      throw notFound();
    const checkSignIn = () =>
      readSignal
        ? untilAborted(session(request, browser, readSignal), readSignal)
        : session(request, browser);
    const caller = await checkSignIn();
    const pagePeople = options.peopleOnPage !== undefined && route.operation === PHONE_PAGE_PEOPLE;
    // Only the owner's phone is told that a placed file changed, so only it reads what did.
    const fileChanges = route.operation === PHONE_FILE_CHANGES;
    const phoneDelete = route.operation === "collectionDelete";
    if (
      ((page && !browser) || pagePeople || fileChanges || phoneDelete) &&
      caller.clientKind !== "phone"
    )
      throw notFound();
    if (
      !limiter.allow(caller.sessionId, options.nowMs()) ||
      // An open can enroll a page, so the account's sign-ins also share one pace for it.
      (page && !limiter.allow(`account:${caller.userId}`, options.nowMs()))
    ) {
      throw sessionRateLimited();
    }
    const app = options.phoneApps !== undefined && isPhoneAppOperation(route.operation);
    const collection =
      options.phoneCollections !== undefined && isPhoneCollectionOperation(route.operation);
    const sketch = isPhoneSketchOperation(route.operation);
    const fileWrite = isAccountFileWriteOperation(route.operation);
    const docCollectionRead = isPhoneDocumentCollectionReadOperation(route.operation);
    const docCollectionWrite = isPhoneDocumentCollectionWriteOperation(route.operation);
    const write = isPhoneWriteOperation(route.operation);
    const deletedFiles = route.operation === "deletedFiles";
    const pageVersions = isPageVersionsOperation(route.operation);
    const workReferences = route.operation === PHONE_WORK_REFERENCES;
    const shareFileLink =
      options.phoneShareLinks !== undefined && route.operation === PHONE_SHARE_FILE_LINK;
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
      !fileChanges &&
      !pagePeople &&
      !shareFileLink &&
      // The owner's browser learns that search is off for this home before it learns the server has no copies.
      !(browser && search) &&
      options.copies() === undefined
    )
      throw copiesUnavailable();
    const owner = storage.workspaces.owner(route.workspaceId);
    const reaches = (userId: string) =>
      browser
        ? storage.workspaces.isOwnedBy(route.workspaceId, userId) &&
          // An intake's owner reads its records through its Collection, never as files.
          !(search && storage.workspaces.intake(route.workspaceId))
        : storage.phoneRole(userId, route.workspaceId) === "owner";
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
        deletedFiles ||
        pageVersions ||
        workReferences ||
        fileChanges ||
        pagePeople ||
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
    const authorize = async () => {
      const current = await checkSignIn();
      if (
        current.sessionId !== caller.sessionId ||
        current.userId !== caller.userId ||
        (phoneDelete && current.clientKind !== "phone") ||
        !reaches(caller.userId) ||
        storage.workspaces.owner(route.workspaceId) !== owner
      )
        throw notFound();
      // Only the verified owner gets here, so nobody else learns the setting.
      if (browser && search && !storage.showsOnPhone(caller.userId, route.workspaceId))
        throw new SearchOffError(
          browserSearchAnswer(caller.userId, route.workspaceId, { status: "off" }),
        );
    };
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
        authorize,
      });
      await authorize();
      return jsonResponse({ ok: true, ...answer });
    }
    if (wakeFeed) {
      const url = new URL(request.url);
      const hold = url.searchParams.get("hold");
      // Only the account's phone reads which agents run. Its other sign-ins read wakes as before.
      const runs = url.searchParams.get("runs");
      if (runs !== null && caller.clientKind !== "phone") throw notFound();
      // It checks access last, then judges the threads it answers, with nothing awaited between.
      const answer = await readWakeChanges(storage, options.wakeWaits, options.runs, {
        workspaceId: route.workspaceId,
        accountId: caller.userId,
        sessionId: caller.sessionId,
        since: url.searchParams.get("since"),
        runs,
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
      // A file kept in parts is here, but no phone reads one.
      const unreadable = (sha256: string) =>
        storage.largeFiles.holds(route.workspaceId, sha256)
          ? relayError("payload_too_large", "This file is over 10 MB. Open it on a computer.")
          : notFound();
      const lookup = () => {
        if (!pathShown(rawPath) || isFolderMarkerPath(rawPath)) throw notFound();
        const current = storage.readCurrentFileState({
          workspaceId: route.workspaceId,
          versionId: "main",
          selectorPaths: [rawPath],
          limit: 1,
        });
        const found = current.files[0];
        if (found?.path !== rawPath) throw notFound();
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
          throw unreadable(found.blobSha256);
        return { found, byteLength };
      };
      let { found, byteLength } = lookup();
      let etag = `"${found.blobSha256}"`;
      if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
        await authorize();
        ({ found, byteLength } = lookup());
        etag = `"${found.blobSha256}"`;
        if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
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
        const bytes = storage.getBlob(route.workspaceId, found.blobSha256);
        if (!bytes || bytes.byteLength !== byteLength) throw unreadable(found.blobSha256);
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
              if (lookup().found.blobSha256 !== found.blobSha256) throw notFound();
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
        grant: null,
        workspaceId: route.workspaceId,
        operation: route.operation,
        args: undefined,
        upload: request,
        authorize,
        signal: request.signal,
      });
    }
    if (route.operation === "captureInboxPhoto") done.push(admitPhoto(caller.userId));
    const maxBodyBytes = accountOperationMaxBodyBytes(route.operation);
    const bodyReceiptMs =
      route.operation === "uploadFile" || route.operation === "captureInboxPhoto"
        ? UPLOAD_BODY_RECEIPT_MS
        : route.operation === "saveSketch" || route.operation === "drawCanvas"
          ? SAVE_SKETCH_BODY_RECEIPT_MS
          : BODY_RECEIPT_MS;
    const late = AbortSignal.timeout(bodyReceiptMs);
    let args: unknown;
    try {
      args = await readBoundedJson(request, maxBodyBytes, AbortSignal.any([request.signal, late]));
    } catch (error) {
      // A slow connection can try again, where a phone takes a 400 as final.
      if (late.aborted)
        throw new RelayError("server_busy", "Your request took too long to arrive. Try again.");
      throw error instanceof RangeError
        ? relayError("payload_too_large")
        : badRequest("request body must be valid JSON");
    }
    await authorize();
    // It checks the sign-in again once its Collection proofs are ready, and before it answers.
    if (workReferences)
      return jsonResponse({
        ok: true,
        ...(await runPhoneWorkReferences(storage, {
          workspaceId: route.workspaceId,
          userId: caller.userId,
          ownerPhone: caller.clientKind === "phone",
          apps: options.phoneApps,
          collections: options.phoneCollections,
          args,
          authorize,
        })),
      });
    if (fileChanges)
      return jsonResponse({
        ok: true,
        result: runPhoneFileChanges(storage, {
          workspaceId: route.workspaceId,
          userId: caller.userId,
          args,
        }),
      });
    // It checks the sign-in again once the names are in, just before it answers.
    if (pagePeople)
      return jsonResponse(
        {
          ok: true,
          result: await runPhonePagePeople({
            storage,
            workspaceId: route.workspaceId,
            ownerId: caller.userId,
            args,
            peopleOnPage: options.peopleOnPage!,
            lookupName: options.lookupPresenceName,
            authorize,
          }),
        },
        200,
        { "cache-control": "no-store" },
      );
    if (shareFileLink) {
      const result = runPhoneShareFileLink(storage, options.phoneShareLinks!, {
        caller,
        workspaceId: route.workspaceId,
        args,
        nowMs: options.nowMs(),
      });
      return jsonResponse({ ok: true, result }, 200, { "cache-control": "no-store" });
    }
    // Synchronous on the relay's tables, so nothing changes between the check above and the answer.
    if (app)
      return jsonResponse({
        ok: true,
        result: options.phoneApps!.run(caller, route.workspaceId, route.operation, args),
      });
    // A read checks the sign-in, the owner and Show on phone again after its wait, and before it answers.
    if (collection)
      return await options.phoneCollections!.respond({
        caller,
        grant: null,
        workspaceId: route.workspaceId,
        operation: route.operation,
        args,
        authorize,
        // Only a phone reads records in batches.
        ...(caller.clientKind === "phone"
          ? { spend: () => limiter.allow(caller.sessionId, options.nowMs()) }
          : {}),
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
    /** Runs a read, or answers "preparing" once it has waited a while for a copy that is still being filled. */
    const unlessFilling = async <T>(
      read: (visitor: Extract<CopyVisitor, { reason: "account" }>) => Promise<T>,
    ): Promise<T | "preparing"> => {
      const filling = new AbortController();
      const timer = setTimeout(() => {
        if (!copies.filling(route.workspaceId)) return;
        // The copy stays for the next try, a second later.
        copies.hold(caller.userId, route.workspaceId, true);
        filling.abort();
      }, FILLING_WAIT_MS);
      try {
        return await read({
          ...visitor,
          signal: AbortSignal.any([visitor.signal, filling.signal]),
          filled: true,
        });
      } catch (error) {
        if (error !== filling.signal.reason || visitor.signal.aborted) throw error;
        await authorize();
        return "preparing";
      } finally {
        clearTimeout(timer);
      }
    };
    // Phone apps from before this answer can't read it, so a phone says that it can.
    const asksPreparing = new URL(request.url).searchParams.get("preparing") === "1";
    if (browser) {
      const found = await unlessFilling((visitor) =>
        runPhoneSearch(
          { storage, copies },
          {
            owner,
            workspaceId: route.workspaceId,
            args,
            visitor,
            authorize,
            opens: () => {
              const shown = fileSideOf({
                kind: "workspace",
                reach: storage.ownerReach(route.workspaceId),
              });
              return (path, objectId) => {
                const now = storage.currentFileObjectId({
                  workspaceId: route.workspaceId,
                  versionId: "main",
                  path,
                });
                return (
                  now !== undefined &&
                  objectId === now &&
                  shown !== null &&
                  visibleSharePath(shown, path) === path
                );
              };
            },
          },
        ),
      ).catch((error: unknown) => {
        if (error instanceof SearchNeedsTextError) return "needs-text" as const;
        throw error;
      });
      if (typeof found === "string")
        return browserSearchAnswer(caller.userId, route.workspaceId, { status: found });
      const { results, indexBuilding, truncated, complete } = found.result;
      return browserSearchAnswer(caller.userId, route.workspaceId, {
        status: "ready",
        results: [...results],
        indexBuilding,
        truncated,
        complete,
      });
    }
    if (search) {
      const read = (from: Extract<CopyVisitor, { reason: "account" }>) =>
        runPhoneSearch(
          { storage, copies },
          { owner, workspaceId: route.workspaceId, args, visitor: from, authorize },
        );
      const found = asksPreparing ? await unlessFilling(read) : await read(visitor);
      if (found === "preparing") return jsonResponse({ ok: true, preparing: true });
      return jsonResponse({ ok: true, result: found.result, cursor: found.cursor });
    }
    if (deletedFiles) {
      const { result, cursor } = await runDeletedFiles(
        { storage, copies },
        { owner, workspaceId: route.workspaceId, args, visitor, authorize },
      );
      return jsonResponse({ ok: true, result, cursor });
    }
    if (isPageVersionsOperation(route.operation)) {
      const { result, cursor } = await runPageVersions(
        { storage, copies },
        {
          owner,
          workspaceId: route.workspaceId,
          operation: route.operation,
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
    const done: (() => void)[] = [];
    try {
      if (
        request.method === "POST" &&
        (isAccountOperation(route.operation) ||
          route.operation === "searchWorkspace" ||
          route.operation === "deletedFiles" ||
          isPageVersionsOperation(route.operation) ||
          route.operation === PHONE_FILE_CHANGES ||
          route.operation === PHONE_WORK_REFERENCES)
      )
        return await withAccountReadDeadline(request.signal, (signal) =>
          respond(request, route, signal, done).catch((error: unknown) => {
            if (error instanceof SearchOffError) return error.answer;
            throw error;
          }),
        );
      return await respond(request, route, undefined, done);
    } finally {
      for (const end of done) end();
    }
  };
}
