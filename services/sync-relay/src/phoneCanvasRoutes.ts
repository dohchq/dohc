import { visibleSharePath } from "@dohc/security-contract/share-selector";
import { jsonResponse, type TokenBucketLimiter } from "@dohc/service-http";
import type { ResolveAccountSession } from "@dohc/workspace-auth/session";
import { CanvasFolder } from "@dohc/workspace-contracts/canvas";
import { createHmac, randomBytes } from "node:crypto";
import { hiddenFile } from "./accountFeed";
import { bearerAccountSession } from "./accountWorkspaceRoutes";
import { isCanvasDrawing, isCanvasLayoutPath } from "./canvasPaths";
import { badRequest, notFound, relayError } from "./errors";
import { guardedStreamResponse, type createLinkResponseStreams } from "./linkResponseStreams";
import { cursorCodec } from "./requestInputs";
import { authorizeShareAction } from "./shareAuthorization";
import type { SyncRelayStorage } from "./storage";

export type PhoneCanvasRoute =
  | { route: "phone-canvases" }
  | { route: "phone-canvas"; shareId: string }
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

/** A canvas invitation cannot be inferred from a path, workspace membership, or a Room. */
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
  > & {
    storage: SyncRelayStorage;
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
      visible: (path, blobSha256) =>
        visible(canvas, path) &&
        !storage.movedLayout(canvas.share.workspaceId, "main", path, blobSha256),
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
  return async (request: Request, route: PhoneCanvasRoute) => {
    if (request.method !== "GET") throw relayError("method_not_allowed");
    const session = async () => {
      const current = await bearerAccountSession(storage, options.resolveAccountSession, request);
      request.signal.throwIfAborted();
      if (current.clientKind !== "phone") throw notFound();
      return current;
    };
    const { userId, sessionId } = await session();
    if (!options.limiter.allow("received:" + sessionId, options.nowMs()))
      throw relayError("server_busy");
    const recheck = async () => {
      const current = await session();
      if (userId !== current.userId || sessionId !== current.sessionId) throw notFound();
    };
    const query = new URL(request.url).searchParams;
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
