import { DatasetHostError } from "@dohc/app-backend-runtime/dataset-error";
import { datasetPrincipalKey } from "@dohc/security-contract/dataset-artifacts";
import { normalizeShareLabel } from "@dohc/security-contract/share-labels";
import { MAX_CANVAS_SHARE_LISTS } from "@dohc/security-contract/share-selector";
import { jsonResponse } from "@dohc/service-http";
import { CanvasFolder } from "@dohc/workspace-contracts/canvas";
import type { RelayDatasetHost } from "./datasetHost";
import { datasetId as parseDatasetId, parseDataGrant } from "./datasetRoutes";
import { badRequest, notFound, passed, relayError } from "./errors";
import type { RelayRouteDeclarations } from "./relayRoutes";
import { parseString, parseWorkspaceId, readJsonObject } from "./requestInputs";
import {
  namedInvitationReply,
  namedShareRows,
  parseRecipientUserId,
  resolveRecipientEmail,
  type NamedInvitations,
  type NamedShare,
} from "./namedShareRecipient";
import { selectorTargetsBlockedChannel } from "./shareAuthorization";
import {
  validateFileShareAccess,
  validateGroupShareSelector,
  validateShareSelector,
} from "./shareFilter";
import type { SyncRelayStorage } from "./storage";
import type { DiscussionActivityHub } from "./discussionActivity";
import {
  canvasShareOf,
  createCanvasShareInTransaction,
  pendingCanvasDataKey,
  roomAccessFor,
} from "./storage/canvasShares";
import type { StorageContext } from "./storage/context";
import { parseSharedCollectionPaths, sharedCollectionRecords } from "./storage/sharedCollections";

// Share a canvas with one person by email (ADR 0023): its folder at View,
// Comment or Edit, its Room to talk in, and the lists the owner includes, each
// with the operations the owner chose for a Data Collection, or the share's own
// level for a Document Collection. Level, end, Undo and leave use the share's
// own routes, and storage moves the Room and lists with the canvas grant.

export type CanvasShareRoute = { route: "canvas-shares-create"; workspaceId: string };

export const CANVAS_SHARE_ROUTE_DECLARATIONS = {
  "canvas-shares-create": { tier: "owner", pattern: "/sync/:workspaceId/canvas-shares" },
} as const satisfies RelayRouteDeclarations<CanvasShareRoute>;

export function parseCanvasShareRoute(parts: readonly string[]): CanvasShareRoute | null {
  if (parts.length !== 3 || parts[0] !== "sync" || parts[2] !== "canvas-shares") return null;
  try {
    return { route: "canvas-shares-create", workspaceId: parseWorkspaceId(parts[1]) };
  } catch {
    return null;
  }
}

/** Wakes a canvas share's Room with the canvas share, so its readers and composers update. */
export function canvasShareActivity(
  storage: SyncRelayStorage,
  activity: Pick<DiscussionActivityHub, "wake" | "wakeLog">,
): Pick<DiscussionActivityHub, "wake" | "wakeLog"> {
  return {
    wake: (shareId) => {
      activity.wake(shareId);
      const link = canvasShareOf(storage as StorageContext, shareId);
      if (link?.part === "canvas") activity.wake(link.roomShareId);
    },
    wakeLog: (workspaceId) => activity.wakeLog(workspaceId),
  };
}

const KEYS = ["canvasFolder", "channelWireId", "access", "subjectName", "lists", "collections"];
const RECIPIENT = ["recipientUserId", "recipientEmail"];
class RecipientFenced extends Error {}

export function createCanvasShareRoutes(
  options: NamedInvitations &
    Parameters<typeof resolveRecipientEmail>[2] & {
      storage: SyncRelayStorage;
      datasetHost: RelayDatasetHost | undefined;
      nowMs: () => number;
      newShareId: () => string;
      newGrantId: () => string;
    },
) {
  const { datasetHost } = options;
  const storage = options.storage as StorageContext;
  return async function respondToCanvasShares(
    request: Request,
    route: CanvasShareRoute,
    actor: { userId: string },
  ): Promise<Response> {
    if (request.method !== "POST") throw relayError("method_not_allowed");
    const input = await readJsonObject(request);
    if (Object.keys(input).some((key) => !KEYS.includes(key) && !RECIPIENT.includes(key)))
      throw badRequest(`A canvas share accepts only ${[...KEYS, ...RECIPIENT].join(", ")}.`);
    if (RECIPIENT.filter((key) => input[key] !== undefined).length !== 1)
      throw badRequest("Name the person by exactly one of recipientUserId or recipientEmail.");
    const { workspaceId } = route;
    const { access } = passed(validateFileShareAccess(input.access));
    if (
      typeof input.canvasFolder !== "string" ||
      !CanvasFolder.safeParse(input.canvasFolder).success
    )
      throw relayError("invalid_path", "canvasFolder must name a canvas folder, canvas-<id>.");
    const canvasFolder = input.canvasFolder;
    const files = passed(validateShareSelector({ paths: [canvasFolder], versionId: null }));
    // The Room is the canvas's own ordinary channel, already in the owner's log.
    const room = validateGroupShareSelector(
      { channelWireId: input.channelWireId, paths: [canvasFolder] },
      {
        channelKind: (wireId) => storage.findChannelCreateKind(workspaceId, wireId),
        channelFolderPath: (wireId) => storage.findChannelCreateFolderPath(workspaceId, wireId),
      },
    );
    if (!room.ok)
      throw relayError(
        room.code,
        room.code === "invalid_path" ? "This Room belongs to another canvas." : room.message,
      );
    const roomSelector = { kind: "chat" as const, channelWireId: room.selector.channelWireId };
    const lists = parseLists(input.lists);
    const collections = parseSharedCollectionPaths(input.collections);
    if (lists.length + collections.length > MAX_CANVAS_SHARE_LISTS)
      throw badRequest(
        `A canvas share includes at most ${MAX_CANVAS_SHARE_LISTS} lists. This one names ${lists.length + collections.length}.`,
      );
    if (lists.length && !datasetHost) throw notFound();
    // The owner already knows an account id, so naming one reveals nothing; an address stays hidden.
    const { email, resolved } =
      input.recipientUserId !== undefined
        ? { email: null, resolved: parseRecipientUserId(input.recipientUserId, actor.userId) }
        : await resolveRecipientEmail(input.recipientEmail, actor.userId, options);
    // Checked after the lookups: the channel may have changed while they waited.
    if (selectorTargetsBlockedChannel(storage, workspaceId, roomSelector))
      throw relayError("invalid_chat", "chat is not shareable");

    const canvas: NamedShare = {
      shareId: options.newShareId(),
      grantId: options.newGrantId(),
      workspaceId,
      granterUserId: actor.userId,
      selector: files.selector,
      subjectName: normalizeShareLabel(input.subjectName),
      access,
      createdAtMs: options.nowMs(),
    };
    const roomShare: NamedShare = {
      ...canvas,
      shareId: options.newShareId(),
      grantId: options.newGrantId(),
      selector: roomSelector,
      access: roomAccessFor(access),
    };
    // False when the recipient's account is being deleted; nothing lands then.
    const createFor = (userId: string | null) => {
      const commit = () => {
        const created = createCanvasShareInTransaction(storage, {
          canvas: namedShareRows(canvas, userId, email),
          room: namedShareRows(roomShare, userId, email),
          email,
          collections,
        });
        if (created) return;
        if (!storage.workspaces.isOwnedBy(workspaceId, actor.userId)) throw notFound();
        throw new RecipientFenced();
      };
      const principalKey = userId
        ? datasetPrincipalKey(workspaceId, canvas.grantId, userId)
        : pendingCanvasDataKey(workspaceId, canvas.grantId);
      try {
        if (!lists.length) storage.tx(commit);
        else
          datasetHost!.setCanvasDataGrants(
            { kind: "named", workspaceId, userId: actor.userId },
            { workspaceId, principalKey, access, lists },
            commit,
          );
        return true;
      } catch (error) {
        if (error instanceof RecipientFenced) return false;
        throw error;
      }
    };
    try {
      // An account being deleted counts as no account: its address gets a pending invite.
      if (!((resolved && createFor(resolved)) || (email !== null && createFor(null))))
        throw notFound();
    } catch (error) {
      if (error instanceof DatasetHostError)
        throw error.code === "not_authorized"
          ? relayError("not_found", "Only lists you own in this home can come with a canvas.")
          : relayError(error.code === "invalid" ? "bad_request" : "conflict", error.message);
      throw error;
    }
    // Like any share by email, the reply is the same whether or not the address has an account.
    return jsonResponse({
      ok: true,
      shareId: canvas.shareId,
      grantId: canvas.grantId,
      roomShareId: roomShare.shareId,
      roomGrantId: roomShare.grantId,
      access,
      ...(collections.length
        ? { collections: sharedCollectionRecords(storage, workspaceId, collections) }
        : {}),
      ...(email === null ? { recipientUserId: resolved } : {}),
      ...(await namedInvitationReply(options, canvas, email)),
    });
  };
}

function parseLists(value: unknown) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_CANVAS_SHARE_LISTS)
    throw badRequest(`lists must be an array of at most ${MAX_CANVAS_SHARE_LISTS} lists.`);
  const seen = new Set<string>();
  return value.map((raw: unknown) => {
    if (!raw || typeof raw !== "object") throw badRequest("Each list is an object.");
    const { datasetId: id, ...grant } = raw as Record<string, unknown>;
    const datasetId = parseDatasetId(parseString(id, "datasetId", 64));
    if (seen.has(datasetId)) throw badRequest("Name each list once.");
    seen.add(datasetId);
    const ids: unknown = grant.operationIds;
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      new Set(ids).size !== ids.length ||
      !ids.every((id) => typeof id === "string" && isDatasetId(id))
    )
      throw badRequest("Each list names at least one operation by its id, each once.");
    // A list that comes with a canvas shows in it.
    return { datasetId, grant: parseDataGrant(grant, true) };
  });
}

function isDatasetId(id: string): boolean {
  try {
    return parseDatasetId(id) === id;
  } catch {
    return false;
  }
}
