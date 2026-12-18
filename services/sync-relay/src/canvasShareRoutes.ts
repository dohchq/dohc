import { DatasetHostError } from "@dohc/app-backend-runtime/dataset-error";
import { datasetPrincipalKey } from "@dohc/security-contract/dataset-artifacts";
import { normalizeShareLabel } from "@dohc/security-contract/share-labels";
import { jsonResponse } from "@dohc/service-http";
import { CanvasFolder } from "@dohc/workspace-contracts/canvas";
import type { RelayDatasetHost } from "./datasetHost";
import { badRequest, notFound, relayError } from "./errors";
import type { RelayRouteDeclarations } from "./relayRoutes";
import { parseString, parseWorkspaceId, readJsonObject } from "./requestInputs";
import { selectorTargetsBlockedChannel } from "./shareAuthorization";
import {
  validateFileShareAccess,
  validateGroupShareSelector,
  validateShareSelector,
} from "./shareFilter";
import type { createShareInvitationEmailer } from "./shareInvitationEmail";
import type { createShareSummaries } from "./shareSummaries";
import type { SyncRelayStorage } from "./storage";
import {
  createCanvasShareInTransaction,
  pendingCanvasDataKey,
  roomAccessFor,
} from "./storage/canvasShares";
import type { StorageContext } from "./storage/context";

// Share a canvas with one person by email (ADR 0023): its folder at View,
// Comment or Edit, its Room to talk in, and the lists the owner includes, each
// with the operations the owner chose. Level, end, Undo and leave use the share's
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

const MAX_EMAIL_CHARS = 320;
const MAX_LISTS = 64;
const FIELDS = [
  "canvasFolder",
  "channelWireId",
  "access",
  "recipientEmail",
  "subjectName",
  "lists",
];
class RecipientFenced extends Error {}

export function createCanvasShareRoutes(options: {
  storage: SyncRelayStorage;
  datasetHost: RelayDatasetHost | undefined;
  nowMs: () => number;
  newShareId: () => string;
  newGrantId: () => string;
  resolveUserIdByEmail: ((email: string) => Promise<string | null> | string | null) | undefined;
  lookupUserEmail: ((userId: string) => Promise<string | null> | string | null) | undefined;
  namedBrowserInvitation: ReturnType<typeof createShareSummaries>["namedBrowserInvitation"];
  emailShareInvitation: ReturnType<typeof createShareInvitationEmailer>;
}) {
  const { datasetHost } = options;
  const storage = options.storage as StorageContext;
  return async function respondToCanvasShares(
    request: Request,
    route: CanvasShareRoute,
    actor: { userId: string },
  ): Promise<Response> {
    if (request.method !== "POST") throw relayError("method_not_allowed");
    const input = await readJsonObject(request);
    if (Object.keys(input).some((key) => !FIELDS.includes(key)))
      throw badRequest(`A canvas share accepts only ${FIELDS.join(", ")}.`);
    const { workspaceId } = route;
    const accessValidation = validateFileShareAccess(input.access);
    if (!accessValidation.ok) throw relayError(accessValidation.code, accessValidation.message);
    const access = accessValidation.access;
    if (
      typeof input.canvasFolder !== "string" ||
      !CanvasFolder.safeParse(input.canvasFolder).success
    )
      throw relayError("invalid_path", "canvasFolder must name a canvas folder, canvas-<id>.");
    const canvasFolder = input.canvasFolder;
    const files = validateShareSelector({ paths: [canvasFolder], versionId: null });
    if (!files.ok) throw relayError(files.code, files.message);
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
    if (lists.length && !datasetHost) throw notFound();
    const email = parseString(input.recipientEmail, "recipientEmail", MAX_EMAIL_CHARS)
      .trim()
      .toLowerCase();
    if (!options.resolveUserIdByEmail)
      throw badRequest("recipient email lookup is not available on this relay");
    const granterEmail = await options.lookupUserEmail?.(actor.userId);
    if (granterEmail?.trim().toLowerCase() === email) throw relayError("self_share");
    const resolved = await options.resolveUserIdByEmail(email);
    if (resolved === actor.userId) throw relayError("self_share");
    // Checked after the lookups: the channel may have changed while they waited.
    if (selectorTargetsBlockedChannel(storage, workspaceId, roomSelector))
      throw relayError("invalid_chat", "chat is not shareable");

    const subjectName = normalizeShareLabel(input.subjectName);
    const createdAtMs = options.nowMs();
    const ids = {
      shareId: options.newShareId(),
      grantId: options.newGrantId(),
      roomShareId: options.newShareId(),
      roomGrantId: options.newGrantId(),
    };
    const part = (
      shareId: string,
      grantId: string,
      selector: object,
      grantAccess: string,
      userId: string | null,
    ) => ({
      share: {
        shareId,
        workspaceId,
        granterUserId: actor.userId,
        selectorJson: JSON.stringify(selector),
        labels: { subjectName },
        createdAtMs,
      },
      grant: {
        grantId,
        shareId,
        principalKind: userId ? ("user" as const) : ("email" as const),
        principalUserId: userId,
        principalEmail: userId ? null : email,
        access: grantAccess,
        generation: 1,
        status: "active" as const,
        createdAtMs,
        revokedAtMs: null,
        parentGrantId: null,
      },
    });
    const createFor = (userId: string | null) => {
      const commit = () => {
        const created = createCanvasShareInTransaction(storage, {
          canvas: part(ids.shareId, ids.grantId, files.selector, access, userId),
          room: part(ids.roomShareId, ids.roomGrantId, roomSelector, roomAccessFor(access), userId),
          canvasFolder,
          channelWireId: roomSelector.channelWireId,
        });
        if (created) return;
        if (!storage.workspaces.isOwnedBy(workspaceId, actor.userId)) throw notFound();
        throw new RecipientFenced();
      };
      if (!lists.length) return storage.tx(commit);
      const principalKey = userId
        ? datasetPrincipalKey(workspaceId, ids.grantId, userId)
        : pendingCanvasDataKey(workspaceId, ids.grantId);
      datasetHost!.setCanvasDataGrants(
        { kind: "named", workspaceId, userId: actor.userId },
        { workspaceId, principalKey, access, lists },
        commit,
      );
    };
    try {
      try {
        createFor(resolved);
      } catch (error) {
        // An account being deleted counts as no account: its address gets a pending invite.
        if (!(error instanceof RecipientFenced) || resolved === null) throw error;
        createFor(null);
      }
    } catch (error) {
      if (error instanceof RecipientFenced) throw notFound();
      if (error instanceof DatasetHostError)
        throw error.code === "not_authorized"
          ? relayError("not_found", "Only lists you own in this home can come with a canvas.")
          : relayError(error.code === "invalid" ? "bad_request" : "conflict", error.message);
      throw error;
    }
    const browserInvitation: { browserInvitationUrl?: string } = options.namedBrowserInvitation(
      workspaceId,
      ids.grantId,
      files.selector,
      access,
    );
    // Like any share by email, the reply is the same whether or not the address has an account.
    return jsonResponse({
      ok: true,
      ...ids,
      access,
      ...browserInvitation,
      createdAtMs,
      ...(await options.emailShareInvitation({
        inviterUserId: actor.userId,
        recipientEmail: email,
        shareId: ids.shareId,
        grantId: ids.grantId,
        subjectName,
        access,
        browserInvitationUrl: browserInvitation.browserInvitationUrl ?? null,
      })),
    });
  };
}

function parseLists(value: unknown) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_LISTS)
    throw badRequest(`lists must be an array of at most ${MAX_LISTS} lists.`);
  const seen = new Set<string>();
  return value.map((raw: unknown) => {
    const list = raw as Record<string, unknown> | null;
    if (
      !list ||
      typeof list !== "object" ||
      Object.keys(list).some(
        (key) => !["datasetId", "operationIds", "revision", "revisionSha256"].includes(key),
      ) ||
      !Array.isArray(list.operationIds) ||
      list.operationIds.length > 128 ||
      !list.operationIds.every((id) => typeof id === "string") ||
      !Number.isSafeInteger(list.revision) ||
      typeof list.revisionSha256 !== "string"
    )
      throw badRequest(
        "Each list names datasetId, operationIds, revision and revisionSha256, and nothing else.",
      );
    const datasetId = parseString(list.datasetId, "datasetId", 64);
    if (seen.has(datasetId)) throw badRequest("Name each list once.");
    seen.add(datasetId);
    return {
      datasetId,
      grant: {
        operationIds: list.operationIds as string[],
        discover: true,
        revision: Number(list.revision),
        revisionSha256: list.revisionSha256,
      },
    };
  });
}
