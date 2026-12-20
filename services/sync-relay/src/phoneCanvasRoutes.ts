import { visibleSharePath } from "@dohc/security-contract/share-selector";
import { jsonResponse, type TokenBucketLimiter } from "@dohc/service-http";
import type { ResolveAccountSession } from "@dohc/workspace-auth/session";
import { CanvasFolder } from "@dohc/workspace-contracts/canvas";
import { hiddenFile } from "./accountFeed";
import { bearerAccountSession } from "./accountWorkspaceRoutes";
import { isCanvasDrawing, isCanvasLayoutPath } from "./canvasPaths";
import { badRequest, notFound, relayError } from "./errors";
import { cursorCodec } from "./requestInputs";
import { authorizeShareAction } from "./shareAuthorization";
import type { SyncRelayStorage } from "./storage";

export type PhoneCanvasRoute =
  | { route: "phone-canvases" }
  | { route: "phone-canvas"; shareId: string };

const cursor = cursorCodec<{ shareId: string }>({ shareId: "id" }, "cursor");
const PAGE = 50;
const answer = (value: object) =>
  jsonResponse({ ok: true, ...value }, 200, { "cache-control": "private, no-store" });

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
  return { share: read.share, selector, root };
}

export function createPhoneCanvasRoutes(options: {
  storage: SyncRelayStorage;
  resolveAccountSession: ResolveAccountSession;
  lookupVerifiedUserEmail?: (userId: string) => Promise<string | null> | string | null;
  sender(userId: string): Promise<string>;
  limiter: TokenBucketLimiter;
  maxFiles: number;
  nowMs(): number;
}) {
  const { storage } = options;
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
      const { share, selector, root, summary } = current[0];
      const snapshot = storage.readCurrentFileState({
        workspaceId: share.workspaceId,
        versionId: "main",
        selectorPaths: selector.paths,
        limit: options.maxFiles,
        // A layout renamed without changes keeps the owner's private view settings, so it stays out.
        visible: (path, blobSha256) =>
          path.startsWith(root + "/") &&
          visibleSharePath(selector, path) === path &&
          !hiddenFile(path) &&
          !isCanvasLayoutPath(path) &&
          !isCanvasDrawing(path) &&
          !storage.movedLayout(share.workspaceId, "main", path, blobSha256),
      });
      if (snapshot.tooMany)
        throw relayError(
          "payload_too_large",
          `A phone can list ${options.maxFiles} files. This canvas has at least ${options.maxFiles + 1}.`,
        );
      return answer({
        ...summary,
        files: snapshot.files.map((file) => ({
          path: file.path.slice(root.length + 1),
          contentKind: file.contentKind,
        })),
      });
    });
  };
}
