import { visibleSharePath } from "@dohc/security-contract/share-selector";
import { APP_BACKEND_REQUEST_BYTES } from "@dohc/security-contract/app-backend";
import { jsonResponse, readBoundedJson, type TokenBucketLimiter } from "@dohc/service-http";
import { asRecord } from "@dohc/workspace-core";
import type { ResolveAccountSession } from "@dohc/workspace-auth/session";
import { CanvasFolder } from "@dohc/workspace-contracts/canvas";
import { createHmac, randomBytes } from "node:crypto";
import { hiddenFile } from "./accountFeed";
import { bearerAccountSession } from "./accountWorkspaceRoutes";
import { isCanvasDrawing, isCanvasLayoutPath } from "./canvasPaths";
import { badRequest, notFound, relayError } from "./errors";
import { guardedStreamResponse, type createLinkResponseStreams } from "./linkResponseStreams";
import { cursorCodec } from "./requestInputs";
import {
  accountNames,
  appendNamedChatMessage,
  asDeletedLine,
  type createNamedRecipientChat,
  namedByAccount,
  readSharedChannelPage,
} from "./namedRecipientChat";
import { deletedMessageKey } from "./storage/messageDeletes";
import { authorizeShareAction } from "./shareAuthorization";
import type { SyncRelayStorage } from "./storage";
import type { PhoneCollections } from "./phoneCollections";
import type { RelayDatasetHost } from "./datasetHost";
import { accountIsFenced } from "./storage/accountDeletion";

export type PhoneCanvasRoute =
  | { route: "phone-canvases" }
  | { route: "phone-canvas"; shareId: string }
  | { route: "phone-canvas-room"; shareId: string }
  | { route: "phone-canvas-lists"; shareId: string }
  | { route: "phone-canvas-file"; shareId: string; revision: string };

const cursor = cursorCodec<{ shareId: string }>({ shareId: "id" }, "cursor");
const PAGE = 50;
const answer = (value: object) =>
  jsonResponse({ ok: true, ...value }, 200, { "cache-control": "private, no-store" });

function previewRefusal(
  error: string,
  previewLimit:
    | { unit: "files"; limit: number; atLeast: number }
    | { unit: "bytes"; limit: number; actual: number },
) {
  return jsonResponse({ ok: false, code: "payload_too_large", error, previewLimit }, 413, {
    "cache-control": "private, no-store",
  });
}

async function readAction(request: Request, limit: number) {
  try {
    const value = asRecord(
      await readBoundedJson(
        request,
        limit,
        AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]),
      ),
    );
    if (value) return value;
  } catch (error) {
    if (error instanceof RangeError) throw relayError("payload_too_large");
  }
  throw badRequest("Expected a JSON object.");
}

/** A canvas invitation cannot be inferred from a path, a home the account owns, or a Room. */
function received(storage: SyncRelayStorage, userId: string, shareId: string) {
  if (storage.canvasShareRecipient(shareId)?.userId !== userId) return null;
  const read = authorizeShareAction({ storage, actorUserId: userId, shareId, action: "read" });
  if (!read.ok || read.grant.parentGrantId !== null || read.share.granterUserId === userId)
    return null;
  const selector = read.effectiveSelector;
  if (
    "kind" in selector ||
    !("access" in selector) ||
    selector.paths.length !== 1 ||
    selector.versionId !== null
  )
    return null;
  const root = selector.paths[0]!;
  if (!CanvasFolder.safeParse(root).success) return null;
  return { share: read.share, grant: read.grant, selector, root };
}

type Canvas = NonNullable<ReturnType<typeof received>>;

function roomFor(storage: SyncRelayStorage, userId: string, shareId: string, writing: boolean) {
  const canvas = received(storage, userId, shareId);
  const roomId = storage.canvasRoomShareId(shareId);
  if (!canvas || !roomId) throw notFound();
  const room = authorizeShareAction({
    storage,
    actorUserId: userId,
    shareId: roomId,
    action: writing ? "append" : "read",
  });
  const { workspaceId, granterUserId } = canvas.share;
  if (
    !room.ok ||
    room.grant.parentGrantId !== null ||
    room.grant.principalUserId !== userId ||
    room.share.workspaceId !== workspaceId ||
    room.share.granterUserId !== granterUserId
  )
    throw notFound();
  const selector = room.effectiveSelector;
  if (!("kind" in selector) || selector.kind !== "chat") throw notFound();
  const { channelWireId } = selector;
  const canPost =
    (canvas.selector.access === "comment" || canvas.selector.access === "edit") &&
    selector.access === "read-write";
  if (
    (writing && !canPost) ||
    storage.findChannelCreateKind(workspaceId, channelWireId) !== "channel" ||
    storage.findChannelCreateFolderPath(workspaceId, channelWireId) !== canvas.root ||
    storage.listChannelCreates(workspaceId).find((group) => group.channelWireId === channelWireId)
      ?.type !== "chat"
  )
    throw notFound();
  const revision = JSON.stringify([
    canvas.grant.grantId,
    canvas.grant.generation,
    room.grant.grantId,
    room.grant.generation,
    channelWireId,
  ]);
  return { room, revision, canPost, channelWireId };
}

function visible({ root, selector }: Canvas, path: string) {
  return (
    path.startsWith(root + "/") &&
    visibleSharePath(selector, path) === path &&
    !hiddenFile(path) &&
    !isCanvasLayoutPath(path) &&
    !isCanvasDrawing(path)
  );
}

export function createPhoneCanvasRoutes(
  options: Pick<
    ReturnType<typeof createLinkResponseStreams>,
    "registerLinkStream" | "admitLinkBlobBytes"
  > &
    Pick<
      Parameters<typeof createNamedRecipientChat>[0],
      "reads" | "activity" | "lookupUserDisplayName" | "refreshMentionAccountNames"
    > & {
      storage: SyncRelayStorage;
      phoneCollections: PhoneCollections;
      listRevision?: RelayDatasetHost["offlineAccessFingerprint"];
      linkKey?: string | Uint8Array;
      resolveAccountSession: ResolveAccountSession;
      lookupVerifiedUserEmail?: (userId: string) => Promise<string | null> | string | null;
      sender(userId: string): Promise<string>;
      limiter: TokenBucketLimiter;
      maxFiles: number;
      nowMs(): number;
    },
) {
  const { storage } = options;
  const key = options.linkKey ?? randomBytes(32);
  // A route keeps its place across saves. A download names just one version under the current grant.
  const reference = (canvas: Canvas, path: string, blob?: string) =>
    createHmac("sha256", key)
      .update(
        JSON.stringify([
          "phone-canvas-file-v1",
          canvas.grant.grantId,
          path,
          ...(blob ? [canvas.grant.generation, blob] : []),
        ]),
      )
      .digest("base64url");

  function index(canvas: Canvas) {
    const snapshot = storage.readCurrentFileState({
      workspaceId: canvas.share.workspaceId,
      versionId: "main",
      selectorPaths: canvas.selector.paths,
      limit: options.maxFiles,
      // A layout renamed without changes keeps the owner's private view settings, so it stays out.
      // So does a file kept in parts, which a share doesn't carry.
      visible: (path, blobSha256) =>
        visible(canvas, path) &&
        !storage.movedLayout(canvas.share.workspaceId, "main", path, blobSha256) &&
        !storage.largeFiles.holds(canvas.share.workspaceId, blobSha256),
    });
    if (snapshot.tooMany)
      return previewRefusal(
        `A phone can list ${options.maxFiles} files. This canvas has at least ${options.maxFiles + 1}.`,
        { unit: "files", limit: options.maxFiles, atLeast: options.maxFiles + 1 },
      );
    return snapshot;
  }

  function preview(
    request: Request,
    userId: string,
    shareId: string,
    revision: string,
    recheck: () => Promise<void>,
  ) {
    return storage.readShareTx(() => {
      const canvas = received(storage, userId, shareId);
      if (!canvas) throw notFound();
      const snapshot = index(canvas);
      if (snapshot instanceof Response) return snapshot;
      const { files, epochLogFloor } = snapshot;
      const file = files.find((f) => reference(canvas, f.path, f.blobSha256) === revision);
      if (!file) throw notFound();
      const { path, blobSha256 } = file;
      const workspaceId = canvas.share.workspaceId;
      const grantId = canvas.grant.grantId;
      const lookup = { workspaceId, versionId: "main", selectorPaths: [path] };
      const size = storage.currentFileBlobByteLength({
        ...lookup,
        sha256: blobSha256,
        epochLogFloor,
        visible: (candidate) => candidate === path,
      });
      if (size === null || !Number.isSafeInteger(size) || size < 0) throw notFound();
      const limit = /\.(png|jpe?g)$/i.test(path) ? 5 * 1024 * 1024 : 512 * 1024;
      if (size > limit)
        return previewRefusal(
          `A preview can be up to ${limit} bytes. This file is ${size} bytes.`,
          { unit: "bytes", limit, actual: size },
        );
      const release = options.admitLinkBlobBytes(grantId, size);
      if (!release) throw relayError("server_busy");
      try {
        const bytes = storage.getBlob(workspaceId, blobSha256);
        if (!bytes || bytes.byteLength !== size) throw notFound();
        return guardedStreamResponse(
          bytes,
          {
            "cache-control": "private, no-store",
            "content-type": "application/octet-stream",
            "x-content-type-options": "nosniff",
            "content-length": String(size),
          },
          {
            register: (terminate) => options.registerLinkStream(grantId, { shareId, terminate }),
            release,
            signal: request.signal,
            terminatedMessage: "Canvas file access changed",
            refresh: recheck,
            guard: () =>
              storage.readShareTx(() => {
                const fresh = received(storage, userId, shareId);
                if (
                  !fresh ||
                  !visible(fresh, path) ||
                  reference(fresh, path, blobSha256) !== revision
                )
                  throw notFound();
                const current = storage.readCurrentFileState({ ...lookup, limit: 1 });
                if (
                  current.epochLogFloor !== epochLogFloor ||
                  current.files[0]?.path !== path ||
                  current.files[0].blobSha256 !== blobSha256 ||
                  storage.movedLayout(workspaceId, "main", path, blobSha256)
                )
                  throw notFound();
              }),
          },
        );
      } catch (error) {
        release();
        throw error;
      }
    });
  }
  async function roomRequest(
    request: Request,
    userId: string,
    shareId: string,
    query: URLSearchParams,
    recheck: () => Promise<void>,
  ) {
    const writing = request.method === "POST";
    if (
      [...query.keys()].some((key) => writing || key !== "before") ||
      query.getAll("before").length > 1
    )
      throw badRequest("Invalid Room request.");
    const current = () => roomFor(storage, userId, shareId, writing);
    const initial = storage.readShareTx(current);
    const authorize = () => {
      request.signal.throwIfAborted();
      const fresh = current();
      if (fresh.revision !== initial.revision) throw notFound();
      return fresh.room;
    };
    const { workspaceId, shareId: roomId } = initial.room.share;
    const target = {
      storage,
      workspaceId,
      shareId: roomId,
      channelWireId: initial.channelWireId,
      signal: request.signal,
    };
    if (writing) {
      const input = await readAction(request, 400 * 1024);
      if (Object.keys(input).some((key) => key !== "id" && key !== "body"))
        throw badRequest("Expected id and body.");
      await recheck();
      const { messageId } = await appendNamedChatMessage({
        ...target,
        userId,
        id: input.id,
        body: input.body,
        humanOnly: true,
        bindRequest: true,
        lane: "chat",
        lookupUserDisplayName: options.lookupUserDisplayName,
        refreshMentionAccountNames: options.refreshMentionAccountNames,
        nowMs: options.nowMs,
        authorizeAppend: authorize,
        authorizeRetry: authorize,
        afterNameLookup: recheck,
        recheckRead: authorize,
      });
      await recheck();
      authorize();
      return answer({ messageId });
    }
    query.set("limit", "40");
    const maxResponseBytes = 1024 * 1024;
    const page = await readSharedChannelPage({
      ...target,
      query,
      resolver: () => options.reads.chatResolverFor(workspaceId),
      authorize: () => authorize().effectiveSelector,
      activity: options.activity,
      waiter: "phone:" + userId,
      maxResponseBytes,
      busyCode: "share_access_rate_limited",
      personOf: accountNames(options.lookupUserDisplayName),
      project: (message) => message,
    });
    const named = await namedByAccount(page.messages, options.lookupUserDisplayName);
    await recheck();
    return storage.readShareTx(() => {
      authorize();
      const deleted = storage.deletedMessageTimes(workspaceId, named);
      const messages = named.map((row) => {
        const at = deleted.get(deletedMessageKey(row));
        const m = at === undefined ? row : asDeletedLine(row, at);
        return {
          messageId: m.messageId,
          relaySeq: m.relaySeq,
          authorDisplayName: m.authorDisplayName,
          authorKind: m.authorKind,
          authorOwnerDisplayName: m.authorOwnerDisplayName,
          linkAgent: m.linkAgent,
          createdAtMs: m.createdAtMs,
          body: m.body,
          deletedAtMs: m.deletedAtMs,
        };
      });
      const result = {
        canPost: initial.canPost,
        messages,
        olderCursor: "olderCursor" in page ? page.olderCursor : null,
      };
      if (Buffer.byteLength(JSON.stringify(result)) > maxResponseBytes)
        throw relayError("payload_too_large");
      return answer(result);
    });
  }

  return async (request: Request, route: PhoneCanvasRoute) => {
    const room = route.route === "phone-canvas-room";
    const lists = route.route === "phone-canvas-lists";
    if (
      lists
        ? request.method !== "POST"
        : request.method !== "GET" && !(room && request.method === "POST")
    )
      throw relayError("method_not_allowed");
    const session = async () => {
      const current = await bearerAccountSession(storage, options.resolveAccountSession, request);
      request.signal.throwIfAborted();
      if (current.clientKind !== "phone") throw notFound();
      return current;
    };
    const caller = await session();
    const { userId, sessionId } = caller;
    if (
      !options.limiter.allow(
        (lists ? "received-lists:" : room ? "received-room:" : "received:") + sessionId,
        options.nowMs(),
      )
    )
      throw relayError("server_busy");
    const recheck = async () => {
      const current = await session();
      if (userId !== current.userId || sessionId !== current.sessionId) throw notFound();
    };
    const query = new URL(request.url).searchParams;
    if (lists) {
      const { shareId } = route;
      const initial = received(storage, userId, shareId);
      if (!initial || query.size) throw notFound();
      const { workspaceId } = initial.share;
      const { grantId, generation } = initial.grant;
      const input = await readAction(request, APP_BACKEND_REQUEST_BYTES);
      const { operation } = input;
      const args = asRecord(input.args);
      if (typeof operation !== "string" || !args) throw notFound();
      const writing = ["collectionEdit", "collectionCreate", "collectionDelete"].includes(
        operation,
      );
      const revision = () =>
        options.listRevision?.({ kind: "named", workspaceId, grantId, userId });
      const holds = () => {
        request.signal.throwIfAborted();
        const fresh = received(storage, userId, shareId);
        if (
          !fresh ||
          fresh.share.workspaceId !== workspaceId ||
          fresh.grant.grantId !== grantId ||
          fresh.grant.generation !== generation ||
          accountIsFenced(storage, userId) ||
          accountIsFenced(storage, fresh.share.granterUserId) ||
          storage.workspaces.isOwnedBy(workspaceId, userId) ||
          (writing &&
            (fresh.selector.access !== "edit" ||
              typeof input.writeRevision !== "string" ||
              input.writeRevision !== revision()))
        )
          throw notFound();
      };
      const authorize = async () => {
        await recheck();
        holds();
      };
      if (
        Object.keys(input).length !== (writing ? 3 : 2) ||
        (!writing &&
          !["collections", "collection", "collectionRecords", "collectionSaved"].includes(
            operation,
          ))
      )
        throw notFound();
      if (
        operation === "collectionRecords" &&
        Object.keys(args).some((key) => !["datasetId", "tableId", "after"].includes(key))
      )
        throw notFound();
      await authorize();
      const response = await options.phoneCollections.respond({
        caller,
        grant: { grantId },
        canvas: {
          writeRevision:
            operation === "collection" && initial.selector.access === "edit"
              ? revision()
              : undefined,
        },
        workspaceId,
        operation,
        args,
        holds,
        authorize,
        signal: request.signal,
      });
      holds();
      response.headers.set("cache-control", "private, no-store");
      return response;
    }
    if (room) return roomRequest(request, userId, route.shareId, query, recheck);
    const listing = route.route === "phone-canvases";
    if (
      [...query.keys()].some((key) => !listing || key !== "cursor") ||
      query.getAll("cursor").length > 1
    )
      throw badRequest("Invalid received canvas request.");
    if (route.route === "phone-canvas-file")
      return preview(request, userId, route.shareId, route.revision, recheck);
    const after = cursor.decode(query.get("cursor"));
    if (listing && !after) {
      const email = await options.lookupVerifiedUserEmail?.(userId);
      await recheck();
      if (email) storage.claimPendingCanvasesForEmail(email, userId);
    }
    const ids = listing
      ? storage.receivedCanvasIds(userId, after?.shareId ?? "", PAGE + 1)
      : [route.shareId];
    const page = ids.slice(0, PAGE);
    const owners = new Set(
      page.flatMap((id) => {
        const canvas = received(storage, userId, id);
        return canvas ? [canvas.share.granterUserId] : [];
      }),
    );
    const names = new Map(
      await Promise.all(
        [...owners].map(async (owner) => [owner, await options.sender(owner)] as const),
      ),
    );
    await recheck();
    // A grant can end or change while the sender names are loading.
    return storage.readShareTx(() => {
      const current = page.flatMap((shareId) => {
        const canvas = received(storage, userId, shareId);
        if (!canvas) return [];
        const { share, selector } = canvas;
        const sender = names.get(share.granterUserId);
        if (sender === undefined) return [];
        const title = storage.getShareLabels(shareId, "member", selector).subjectName;
        return [{ ...canvas, summary: { shareId, title, sender, access: selector.access } }];
      });
      if (listing)
        return answer({
          canvases: current.map((item) => item.summary),
          nextCursor: ids.length > PAGE ? cursor.encode({ shareId: page[PAGE - 1]! }) : null,
        });
      if (!current[0]) throw notFound();
      const canvas = current[0];
      const { root, summary } = canvas;
      const snapshot = index(canvas);
      if (snapshot instanceof Response) return snapshot;
      return answer({
        ...summary,
        files: snapshot.files.map((file) => ({
          fileId: reference(canvas, file.path),
          revision: reference(canvas, file.path, file.blobSha256),
          path: file.path.slice(root.length + 1),
          contentKind: file.contentKind,
        })),
      });
    });
  };
}
