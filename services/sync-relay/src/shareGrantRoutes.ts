import { parseApprovalAgent } from "@dohc/security-contract/approval-provenance";
import { isChatShareAccessValue } from "@dohc/security-contract/share-grant";
import { normalizeShareLabel } from "@dohc/security-contract/share-labels";
import { jsonResponse } from "@dohc/service-http";
import type { PublicEditRelease } from "@dohc/security-contract";
import type { DiscussionActivityHub } from "./discussionActivity";
import { badRequest, notFound, RELAY_ERRORS, relayError } from "./errors";
import type { createLinkResponseStreams } from "./linkResponseStreams";
import type { LiveRooms } from "./liveRoom";
import {
  composePublicLinkUrl,
  hashLinkBearer,
  isPublicLinkAccess,
  recoverPublicLinkUrl,
  sealLinkBearer,
} from "./linkSecurity";
import { parseShareId, parseString, parseWorkspaceId, readJsonObject } from "./requestInputs";
import { selectorTargetsBlockedChannel } from "./shareAuthorization";
import {
  fileHalfOfGroup,
  linkAccessLevels,
  parseStoredAnyShareSelectorJson,
  validateChatChannelShareSelector,
  validateChatShareAccess,
  validateFileShareAccess,
  validateGroupShareSelector,
  validateShareSelector,
} from "./shareFilter";
import type { createShareInvitationEmailer } from "./shareInvitationEmail";
import type { createShareSummaries } from "./shareSummaries";
import type {
  SyncRelayShareGrantRow,
  SyncRelayShareWithGrantRow,
  SyncRelayStorage,
} from "./storage";
import type { WorkspaceOwnerCheck, Workspaces } from "./storage/workspaces";
import { MAX_ORIGIN_ID_CHARS, MAX_SHARE_ID_CHARS } from "./wireLimits";

// A response that carries a link URL is a bearer secret: never cached.
const NO_STORE = { "cache-control": "private, no-store" };

export type ShareGrantTransitionRoute =
  | { route: "share-link-rotate"; shareId: string; grantId: string }
  | { route: "share-link-retune"; shareId: string; grantId: string }
  | { route: "share-grant-promote"; shareId: string; grantId: string }
  | { route: "share-grant-retune"; shareId: string; grantId: string }
  | { route: "share-grant-revoke"; shareId: string; grantId: string }
  | { route: "share-grant-invitation-email"; shareId: string; grantId: string }
  | { route: "share-undo"; shareId: string }
  | { route: "share-leave"; shareId: string }
  | { route: "share-revoke"; shareId: string };

export type WorkspaceShareCreationRoute =
  | { route: "shares-create"; workspaceId: string }
  | { route: "share-link-create-atomic"; workspaceId: string }
  | { route: "share-link-create"; workspaceId: string; shareId: string };

function validatePublicLinkAccess(
  value: unknown,
  release?: PublicEditRelease,
): "view" | "comment" | "edit" {
  const validation = validateFileShareAccess(value);
  if (!validation.ok) {
    throw relayError(validation.code, validation.message);
  }
  if (!isPublicLinkAccess(validation.access, release)) {
    throw relayError(
      "invalid_access",
      release
        ? 'access must be "view", "comment", or "edit"'
        : 'access must be "view" or "comment"',
    );
  }
  return validation.access;
}

const MAX_EMAIL_CHARS = 320;

// The share and an active grant of `kind` on it, when the actor owns both
// the share and its workspace right now. Anything else is a generic 404.
// Lifecycle steps must reach any active grant, including one that is no
// longer current, so this is not the current-grant rule.
export function requireOwnedShareGrant(
  storage: Pick<SyncRelayStorage, "getShare" | "getShareGrant"> & WorkspaceOwnerCheck,
  kind: "link" | "user" | "person",
  shareId: string,
  grantId: string,
  actor: { userId: string },
  allowRevoked = false,
): SyncRelayShareWithGrantRow {
  const share = storage.getShare(shareId);
  const grant = storage.getShareGrant(grantId);
  const claimed = grant?.principalKind === "user" && Boolean(grant.principalUserId);
  const ofKind =
    kind === "link"
      ? grant?.principalKind === "link"
      : claimed || (kind === "person" && grant?.principalKind === "email");
  if (
    !share ||
    share.granterUserId !== actor.userId ||
    !storage.workspaces.isOwnedBy(share.workspaceId, actor.userId) ||
    !grant ||
    grant.shareId !== share.shareId ||
    !ofKind ||
    (!allowRevoked && (grant.status !== "active" || grant.revokedAtMs !== null))
  ) {
    throw notFound();
  }
  return { share, grant };
}

// A room's save takes well under a second. Access ends after this whether or not it is done.
const ACCESS_END_SAVE_MS = 5_000;

export function createShareGrantRoutes(
  storage: Pick<
    SyncRelayStorage,
    | "getShare"
    | "getShareGrant"
    | "getShareLabels"
    | "getCurrentLinkCredential"
    | "rotateLinkGrant"
    | "retuneShareGrant"
    | "retuneNamedShareGrant"
    | "promoteShareGrant"
    | "revokeShareGrant"
    | "revokeShare"
    | "removeShareAccess"
    | "serviceHostEnrollmentsCoveredByShare"
    | "undoShareRemoval"
    | "leaveShare"
    | "listActiveShareGrantsForRecipient"
    | "readLinkCreation"
    | "createFileLinkShare"
    | "createLinkGrant"
    | "createShare"
    | "findChannelCreateKind"
    | "findChannelCreateFolderPath"
    | "listLinkGrantsByWorkspace"
  > &
    WorkspaceOwnerCheck & { readonly workspaces: Pick<Workspaces, "intake"> },
  nowMs: () => number,
  newShareId: () => string,
  newGrantId: () => string,
  newId: () => string,
  newLinkBearer: () => string,
  resolveUserIdByEmail: ((email: string) => Promise<string | null> | string | null) | undefined,
  lookupUserEmail: ((userId: string) => Promise<string | null> | string | null) | undefined,
  linkKey: string | Uint8Array | undefined,
  shareWebOrigin: string | undefined,
  requireShareWorkspace: (share: { workspaceId: string }, workspaceId: string) => void,
  terminateLinkStreamsForGrant: ReturnType<
    typeof createLinkResponseStreams
  >["terminateLinkStreamsForGrant"],
  terminateLinkStreamsForShare: ReturnType<
    typeof createLinkResponseStreams
  >["terminateLinkStreamsForShare"],
  discussionActivity: Pick<DiscussionActivityHub, "wake" | "wakeLog">,
  linkGrantBody: ReturnType<typeof createShareSummaries>["linkGrantBody"],
  namedGrantTransitionBody: ReturnType<typeof createShareSummaries>["namedGrantTransitionBody"],
  dependentGrantSummary: ReturnType<typeof createShareSummaries>["dependentGrantSummary"],
  namedBrowserInvitation: ReturnType<typeof createShareSummaries>["namedBrowserInvitation"],
  emailShareInvitation: ReturnType<typeof createShareInvitationEmailer>,
  publicEditRelease?: PublicEditRelease,
  liveRooms: () => Pick<LiveRooms, "saveFirst"> | undefined = () => undefined,
) {
  // Ending Edit access can end the hosting of the notes it covered, and a note's live room saves
  // through that hosting, so the edits its room took are saved first. A note still hosted after,
  // as when another Edit grant covers it, keeps its room, so the people still editing it stay
  // connected. Access always ends, whatever becomes of the request: edits not saved in time stay
  // in the room and go to the note's copy when it pauses. Only an error from ending access itself
  // reaches the caller.
  const endAccess = async <T>(shareId: string, endsEdit: boolean, end: () => T): Promise<T> => {
    const rooms = liveRooms();
    if (!endsEdit || !rooms) return end();
    let ended = undefined as { result: T } | { error: unknown } | undefined;
    try {
      const deadline = AbortSignal.timeout(ACCESS_END_SAVE_MS);
      await storage
        .serviceHostEnrollmentsCoveredByShare(shareId)
        .reduceRight<() => Promise<unknown>>(
          (then, { workspaceId, objectId }) =>
            () =>
              rooms.saveFirst({ workspaceId, objectId }, then, deadline, { whileHosted: true }),
          async () => {
            try {
              ended = { result: end() };
            } catch (error) {
              // Rethrown so the rooms stay open when access did not end.
              ended = { error };
              throw error;
            }
          },
        )();
    } catch {}
    if (!ended) return end();
    if ("error" in ended) throw ended.error;
    return ended.result;
  };
  const requireEditableSelector = (access: string, selectorJson: string) => {
    const selector = parseStoredAnyShareSelectorJson(selectorJson);
    if (access === "edit" && (!selector || "kind" in selector || selector.versionId !== null)) {
      throw relayError("invalid_access", "Edit links require files on the main version.");
    }
  };
  // A link on a Group share holds Group access. Read-write edits the Group's
  // folder, so it needs the release an Edit link needs.
  const validateShareLinkAccess = (value: unknown, selectorJson: string): string => {
    const selector = parseStoredAnyShareSelectorJson(selectorJson);
    if (selector && "kind" in selector && selector.kind === "group") {
      if (!isChatShareAccessValue(value)) {
        throw relayError("invalid_access", 'access must be "read-only" or "read-write"');
      }
      if (
        !isPublicLinkAccess(
          fileHalfOfGroup({ ...selector, access: value }).access,
          publicEditRelease,
        )
      ) {
        throw relayError("invalid_access", 'access must be "read-only"');
      }
      return value;
    }
    const access = validatePublicLinkAccess(value, publicEditRelease);
    requireEditableSelector(access, selectorJson);
    return access;
  };
  const requireOwnedGrant = (
    kind: "link" | "user" | "person",
    shareId: string,
    grantId: string,
    actor: { userId: string },
    allowRevoked = false,
  ): SyncRelayShareWithGrantRow =>
    requireOwnedShareGrant(storage, kind, shareId, grantId, actor, allowRevoked);

  const dependentSetConflict = async (
    dependents: SyncRelayShareGrantRow[],
    workspaceId: string,
    actorUserId: string,
  ): Promise<Response> => {
    const projected = await Promise.all(dependents.map(dependentGrantSummary));
    if (!storage.workspaces.isOwnedBy(workspaceId, actorUserId)) throw notFound();
    return jsonResponse(
      {
        ok: false,
        error: "active dependent grants changed",
        code: RELAY_ERRORS.dependents_changed.code,
        dependents: projected,
      },
      RELAY_ERRORS.dependents_changed.status,
    );
  };

  async function respondToShareGrantTransition(
    request: Request,
    route: ShareGrantTransitionRoute,
    actor: { userId: string },
  ): Promise<Response> {
    if (route.route === "share-leave") {
      if (request.method !== "POST") throw relayError("method_not_allowed");
      const input = await readJsonObject(request);
      if (Object.keys(input).some((key) => key !== "ended") || typeof input.ended !== "boolean") {
        throw badRequest("ended must be true or false, and the only field");
      }
      const onlyEnded = input.ended;
      const leavesEdit =
        !onlyEnded &&
        storage
          .listActiveShareGrantsForRecipient(route.shareId, actor.userId)
          .some((grant) => grant.access === "edit");
      const result = await endAccess(route.shareId, leavesEdit, () =>
        storage.leaveShare({
          shareId: route.shareId,
          userId: actor.userId,
          nowMs: nowMs(),
          onlyEnded,
        }),
      );
      if (!result.ok) throw notFound();
      if (result.workspaceId !== null) {
        discussionActivity.wake(route.shareId);
        discussionActivity.wakeLog(result.workspaceId);
      }
      return jsonResponse({ ok: true, left: result.left });
    }

    if (route.route === "share-undo") {
      if (request.method !== "POST") throw relayError("method_not_allowed");
      const input = await readJsonObject(request);
      if (Object.keys(input).some((key) => key !== "undoId"))
        throw badRequest("request body contains an unknown field");
      storage.undoShareRemoval({
        shareId: route.shareId,
        actorUserId: actor.userId,
        undoId: parseString(input.undoId, "undoId", 100),
        nowMs: nowMs(),
      });
      discussionActivity.wake(route.shareId);
      discussionActivity.wakeLog(storage.getShare(route.shareId)!.workspaceId);
      return jsonResponse({ ok: true, shareId: route.shareId });
    }
    if (route.route === "share-link-rotate" && request.method === "POST") {
      const input = await readJsonObject(request);
      const workspaceId = parseWorkspaceId(input.workspaceId);
      const { share, grant } = requireOwnedGrant("link", route.shareId, route.grantId, actor);
      requireShareWorkspace(share, workspaceId);
      validateShareLinkAccess(grant.access, share.selectorJson);
      const expectedDependentGrantIds = parseExpectedDependentGrantIds(input, [
        "workspaceId",
        "expectedDependentGrantIds",
      ]);
      let secret: string | null = null;
      const result = storage.rotateLinkGrant({
        shareId: share.shareId,
        grantId: grant.grantId,
        rotatedAtMs: nowMs(),
        expectedDependentGrantIds,
        guard: () => {
          const current = requireOwnedGrant("link", share.shareId, grant.grantId, actor);
          requireShareWorkspace(current.share, workspaceId);
          validateShareLinkAccess(current.grant.access, current.share.selectorJson);
        },
        mintCredential: () => {
          secret = newLinkBearer();
          const credentialId = newId();
          return {
            credentialId,
            secretSealed: sealLinkBearer(secret, linkKey!, credentialId, grant.grantId),
            secretHash: hashLinkBearer(secret, linkKey!),
          };
        },
      });
      if (!result.ok) {
        if ("reason" in result && result.reason === "dependents-changed") {
          return dependentSetConflict(result.dependents, share.workspaceId, actor.userId);
        }
        throw notFound();
      }
      if (!secret) throw notFound();
      terminateLinkStreamsForGrant(result.grant.grantId);
      discussionActivity.wake(share.shareId);
      discussionActivity.wakeLog(share.workspaceId);
      return jsonResponse(
        {
          ok: true,
          ...linkGrantBody(result.grant),
          url: composePublicLinkUrl(shareWebOrigin!, secret),
        },
        200,
        NO_STORE,
      );
    }
    if (route.route === "share-link-rotate") throw relayError("method_not_allowed");

    if (route.route === "share-link-retune" && request.method === "POST") {
      const input = await readJsonObject(request);
      const workspaceId = parseWorkspaceId(input.workspaceId);
      const { share, grant } = requireOwnedGrant("link", route.shareId, route.grantId, actor);
      requireShareWorkspace(share, workspaceId);
      const levels = linkAccessLevels(parseStoredAnyShareSelectorJson(share.selectorJson));
      if (!levels.includes(grant.access)) throw notFound();
      const expectedDependentGrantIds = parseExpectedDependentGrantIds(input, [
        "workspaceId",
        "access",
        "expectedDependentGrantIds",
        "preserveUrl",
      ]);
      if (input.preserveUrl !== undefined && typeof input.preserveUrl !== "boolean") {
        throw badRequest("preserveUrl must be a boolean");
      }
      const preserveUrl = input.preserveUrl === true;
      const access = validateShareLinkAccess(input.access, share.selectorJson);
      const widening = levels.indexOf(access) > levels.indexOf(grant.access);
      const rotate = widening && !preserveUrl;
      if (rotate && (!linkKey || !shareWebOrigin)) throw notFound();
      let secret: string | null = null;
      const retune = () =>
        storage.retuneShareGrant({
          shareId: share.shareId,
          grantId: grant.grantId,
          access,
          changedAtMs: nowMs(),
          expectedDependentGrantIds,
          preserveUrl,
          guard: () => {
            const current = requireOwnedGrant("link", share.shareId, grant.grantId, actor);
            requireShareWorkspace(current.share, workspaceId);
          },
          ...(rotate
            ? {
                mintCredential: () => {
                  secret = newLinkBearer();
                  const credentialId = newId();
                  return {
                    credentialId,
                    secretSealed: sealLinkBearer(secret, linkKey!, credentialId, grant.grantId),
                    secretHash: hashLinkBearer(secret, linkKey!),
                  };
                },
              }
            : {}),
        });
      const result = await endAccess(
        share.shareId,
        grant.access === "edit" && access !== "edit",
        retune,
      );
      if (!result.ok) {
        if ("reason" in result && result.reason === "dependents-changed") {
          return dependentSetConflict(result.dependents, share.workspaceId, actor.userId);
        }
        throw notFound();
      }
      if (rotate) terminateLinkStreamsForGrant(result.grant.grantId);
      discussionActivity.wake(share.shareId);
      discussionActivity.wakeLog(share.workspaceId);
      return jsonResponse(
        {
          ok: true,
          ...linkGrantBody(result.grant),
          direction: widening ? "widened" : "narrowed",
          ...(secret === null ? {} : { url: composePublicLinkUrl(shareWebOrigin!, secret) }),
        },
        200,
        NO_STORE,
      );
    }
    if (route.route === "share-link-retune") throw relayError("method_not_allowed");

    if (route.route === "share-grant-promote" && request.method === "POST") {
      const input = await readJsonObject(request);
      const workspaceId = parseWorkspaceId(input.workspaceId);
      const { share } = requireOwnedGrant("user", route.shareId, route.grantId, actor);
      requireShareWorkspace(share, workspaceId);
      const { expectedParentGrantId, expectedParentGeneration } = parsePromotionExpectation(input);
      const result = storage.promoteShareGrant({
        shareId: route.shareId,
        grantId: route.grantId,
        expectedParentGrantId,
        expectedParentGeneration,
        guard: () => {
          const current = requireOwnedGrant("user", route.shareId, route.grantId, actor);
          requireShareWorkspace(current.share, workspaceId);
        },
      });
      if (!result.ok) throw notFound();
      discussionActivity.wake(route.shareId);
      discussionActivity.wakeLog(share.workspaceId);
      return jsonResponse({
        ok: true,
        ...namedGrantTransitionBody(result.grant),
      });
    }
    if (route.route === "share-grant-promote") throw relayError("method_not_allowed");

    if (route.route === "share-grant-retune" && request.method === "POST") {
      const input = await readJsonObject(request);
      if (Object.keys(input).some((key) => key !== "workspaceId" && key !== "access")) {
        throw badRequest("request body contains an unknown field");
      }
      const workspaceId = parseWorkspaceId(input.workspaceId);
      const accessValidation = validateFileShareAccess(input.access);
      if (!accessValidation.ok) {
        throw relayError(accessValidation.code, accessValidation.message);
      }
      const access = accessValidation.access;
      const owned = () => {
        const share = storage.getShare(route.shareId);
        const grant = storage.getShareGrant(route.grantId);
        if (
          !share ||
          share.granterUserId !== actor.userId ||
          !storage.workspaces.isOwnedBy(share.workspaceId, actor.userId) ||
          !grant ||
          grant.shareId !== share.shareId ||
          grant.principalKind === "link" ||
          grant.status !== "active" ||
          grant.revokedAtMs !== null
        ) {
          throw notFound();
        }
        requireShareWorkspace(share, workspaceId);
        return { share, grant };
      };
      const { share, grant } = owned();
      const result = await endAccess(
        share.shareId,
        grant.access === "edit" && access !== "edit",
        () =>
          storage.retuneNamedShareGrant({
            shareId: share.shareId,
            grantId: grant.grantId,
            access,
            changedAtMs: nowMs(),
            guard: () => void owned(),
          }),
      );
      if (!result.ok) throw notFound();
      discussionActivity.wake(share.shareId);
      discussionActivity.wakeLog(share.workspaceId);
      return jsonResponse({
        ok: true,
        ...namedGrantTransitionBody(result.grant),
      });
    }
    if (route.route === "share-grant-retune") throw relayError("method_not_allowed");

    if (route.route === "share-grant-revoke" && request.method === "POST") {
      const input = await readJsonObject(request);
      const workspaceId = parseWorkspaceId(input.workspaceId);
      if (Object.keys(input).some((key) => key !== "workspaceId")) {
        throw badRequest("request body contains an unknown field");
      }
      const { share, grant } = requireOwnedGrant(
        "person",
        route.shareId,
        route.grantId,
        actor,
        true,
      );
      requireShareWorkspace(share, workspaceId);
      const result = await endAccess(route.shareId, grant.access === "edit", () =>
        storage.removeShareAccess({
          shareId: route.shareId,
          grantId: route.grantId,
          actorUserId: actor.userId,
          nowMs: nowMs(),
          guard: () => {
            requireShareWorkspace(
              requireOwnedGrant("person", route.shareId, route.grantId, actor, true).share,
              workspaceId,
            );
          },
        }),
      );
      if (!result.ok) throw notFound();
      discussionActivity.wake(route.shareId);
      discussionActivity.wakeLog(share.workspaceId);
      return jsonResponse({
        ok: true,
        ...namedGrantTransitionBody(result.grant!),
        undo: result.undo,
      });
    }
    if (route.route === "share-grant-revoke") throw relayError("method_not_allowed");

    if (route.route === "share-grant-invitation-email" && request.method === "POST") {
      const input = await readJsonObject(request);
      if (Object.keys(input).some((key) => key !== "workspaceId")) {
        throw badRequest("request body contains an unknown field");
      }
      const workspaceId = parseWorkspaceId(input.workspaceId);
      const invited = () => {
        const { share, grant } = requireOwnedGrant("person", route.shareId, route.grantId, actor);
        requireShareWorkspace(share, workspaceId);
        const selector = parseStoredAnyShareSelectorJson(share.selectorJson);
        const recipient = grant.principalUserId
          ? { recipientUserId: grant.principalUserId }
          : grant.principalEmail
            ? { recipientEmail: grant.principalEmail }
            : null;
        if (!selector || "kind" in selector || grant.parentGrantId !== null || !recipient) {
          throw notFound();
        }
        return { share, grant, selector, recipient };
      };
      const granted = () => {
        const { share, grant, selector } = invited();
        const browserInvitation: { browserInvitationUrl?: string } = namedBrowserInvitation(
          share.workspaceId,
          grant.grantId,
          selector,
          grant.access,
        );
        return {
          access: grant.access,
          browserInvitationUrl: browserInvitation.browserInvitationUrl ?? null,
        };
      };
      const { share, grant, recipient } = invited();
      return jsonResponse({
        ok: true,
        ...(await emailShareInvitation({
          inviterUserId: actor.userId,
          ...recipient,
          shareId: share.shareId,
          grantId: grant.grantId,
          subjectName: storage.getShareLabels(share.shareId, "member").subjectName,
          ...granted(),
          beforeResend: granted,
        })),
      });
    }
    if (route.route === "share-grant-invitation-email") throw relayError("method_not_allowed");

    if (route.route === "share-revoke" && request.method === "POST") {
      const share = storage.getShare(route.shareId);
      // Only the granter may revoke; anyone else (including the recipient)
      // sees the byte-identical generic 404.
      if (!share || share.granterUserId !== actor.userId) {
        throw notFound();
      }
      if (!storage.workspaces.isOwnedBy(share.workspaceId, actor.userId)) throw notFound();
      const input = await readOptionalJsonObject(request);
      if (input !== null) {
        const grantId = parseShareId(typeof input.grantId === "string" ? input.grantId : undefined);
        const workspaceId = parseWorkspaceId(input.workspaceId);
        requireShareWorkspace(share, workspaceId);
        const grant = storage.getShareGrant(grantId);
        if (!grant || grant.shareId !== share.shareId || grant.principalKind !== "link") {
          throw notFound();
        }
        const expectedDependentGrantIds = parseExpectedDependentGrantIds(input, [
          "grantId",
          "workspaceId",
          "expectedDependentGrantIds",
        ]);
        const result = await endAccess(share.shareId, grant.access === "edit", () =>
          storage.removeShareAccess({
            shareId: share.shareId,
            grantId,
            actorUserId: actor.userId,
            nowMs: nowMs(),
            guard: () => {
              requireShareWorkspace(
                requireOwnedGrant("link", share.shareId, grantId, actor, true).share,
                workspaceId,
              );
            },
            expectedDependentGrantIds,
          }),
        );
        if (!result.ok) {
          if ("reason" in result && result.reason === "dependents-changed") {
            return dependentSetConflict(result.dependents, share.workspaceId, actor.userId);
          }
          throw notFound();
        }
        terminateLinkStreamsForGrant(result.grant!.grantId);
        discussionActivity.wake(share.shareId);
        discussionActivity.wakeLog(share.workspaceId);
        return jsonResponse({ ok: true, ...linkGrantBody(result.grant!), undo: result.undo });
      }
      const result = await endAccess(route.shareId, true, () =>
        storage.removeShareAccess({
          shareId: route.shareId,
          actorUserId: actor.userId,
          nowMs: nowMs(),
        }),
      );
      if (result.ok) {
        terminateLinkStreamsForShare(route.shareId);
        discussionActivity.wake(route.shareId);
        discussionActivity.wakeLog(share.workspaceId);
      }
      if (!result.ok) throw notFound();
      return jsonResponse({ ok: true, shareId: route.shareId, undo: result.undo });
    }
    throw relayError("method_not_allowed");
  }

  async function respondToWorkspaceShareCreation(
    request: Request,
    route: WorkspaceShareCreationRoute,
    actor: { userId: string },
  ): Promise<Response> {
    if (route.route === "share-link-create-atomic" && request.method === "POST") {
      const input = await readJsonObject(request);
      if (
        Object.keys(input).some(
          (key) =>
            key !== "paths" &&
            key !== "versionId" &&
            key !== "access" &&
            key !== "subjectName" &&
            key !== "operationId" &&
            key !== "agent",
        )
      ) {
        throw badRequest(
          "A link accepts only access, paths, versionId, subjectName, operationId, and agent.",
        );
      }
      const access = validatePublicLinkAccess(input.access, publicEditRelease);
      const validation = validateShareSelector({
        paths: input.paths,
        versionId: input.versionId,
      });
      if (!validation.ok) {
        throw relayError(validation.code, validation.message);
      }
      const selector = validation.selector;
      let agent;
      try {
        agent = parseApprovalAgent(input.agent);
      } catch {
        throw badRequest("Invalid link agent.");
      }
      const operationId =
        input.operationId === undefined
          ? undefined
          : parseString(input.operationId, "operationId", 36);
      if (
        operationId !== undefined &&
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(operationId)
      )
        throw badRequest("Invalid link operation id.");
      if (agent && !operationId) throw badRequest("An agent link requires an operation id.");
      const requestJson = JSON.stringify({
        selector,
        access,
        subjectName: normalizeShareLabel(input.subjectName),
        agent,
      });
      const receipt =
        operationId && storage.readLinkCreation(route.workspaceId, operationId, actor.userId);
      if (receipt) {
        if (receipt.requestJson !== requestJson)
          throw relayError("conflict", "Link operation changed.");
        // A link whose access changed since is not the link this request made.
        const grant = storage.getShareGrant(receipt.grantId);
        const url =
          grant?.access === access
            ? recoverPublicLinkUrl(
                grant,
                storage.getCurrentLinkCredential(receipt.grantId),
                linkKey,
                shareWebOrigin,
              )
            : null;
        return jsonResponse(
          {
            ok: true,
            workspaceId: route.workspaceId,
            selector,
            access,
            shareId: receipt.shareId,
            grantId: receipt.grantId,
            ...(url === null ? { urlUnavailable: true } : { url }),
          },
          200,
          NO_STORE,
        );
      }
      // An intake has one link ever: View, to its app's folder, for no agent.
      const intake = storage.workspaces.intake(route.workspaceId) !== null;
      const intakeLinkRefusal = () =>
        relayError("conflict", "An intake has one View link to its app folder.");
      if (
        intake &&
        (access !== "view" ||
          agent ||
          selector.versionId !== null ||
          selector.paths.join() !== "app")
      )
        throw intakeLinkRefusal();
      requireEditableSelector(access, JSON.stringify(selector));
      const shareId = newShareId();
      const grantId = newGrantId();
      const createdAtMs = nowMs();
      const secret = newLinkBearer();
      const share = {
        shareId,
        workspaceId: route.workspaceId,
        granterUserId: actor.userId,
        selectorJson: JSON.stringify(selector),
        labels: { subjectName: normalizeShareLabel(input.subjectName) },
        createdAtMs,
      };
      const grant = {
        grantId,
        shareId,
        principalKind: "link" as const,
        principalUserId: null,
        principalEmail: null,
        access,
        generation: 1,
        status: "active" as const,
        createdAtMs,
        revokedAtMs: null,
        parentGrantId: null,
      };
      const credentialId = newId();
      const created = storage.createFileLinkShare({
        ...(operationId ? { operation: { operationId, requestJson } } : {}),
        share,
        grant,
        credential: {
          credentialId,
          secretSealed: sealLinkBearer(secret, linkKey!, credentialId, grantId),
          grantId,
          secretHash: hashLinkBearer(secret, linkKey!),
          generation: 1,
          mintedAtMs: createdAtMs,
          retiredAtMs: null,
        },
        guard: () => {
          if (!storage.workspaces.isOwnedBy(route.workspaceId, actor.userId)) throw notFound();
          if (intake && storage.listLinkGrantsByWorkspace(route.workspaceId).links.length)
            throw intakeLinkRefusal();
        },
      });
      if (!created) throw notFound();
      return jsonResponse(
        {
          ok: true,
          workspaceId: route.workspaceId,
          selector,
          ...linkGrantBody(grant),
          url: composePublicLinkUrl(shareWebOrigin!, secret),
        },
        200,
        NO_STORE,
      );
    }
    if (route.route === "share-link-create-atomic") throw relayError("method_not_allowed");

    if (route.route === "share-link-create" && request.method === "POST") {
      const input = await readJsonObject(request);
      if (Object.keys(input).some((key) => key !== "access")) {
        throw badRequest("A link accepts only access.");
      }
      // Refused before the lookup, so the answer never depends on the share.
      if (!isChatShareAccessValue(input.access))
        validatePublicLinkAccess(input.access, publicEditRelease);
      const share = storage.getShare(route.shareId);
      const selector = share ? parseStoredAnyShareSelectorJson(share.selectorJson) : null;
      // A file share or a Group share. A chat-only share has no files.
      const kind = (selector as { kind?: unknown } | null)?.kind;
      if (
        !share ||
        share.workspaceId !== route.workspaceId ||
        share.granterUserId !== actor.userId ||
        !storage.workspaces.isOwnedBy(share.workspaceId, actor.userId) ||
        !selector ||
        (kind !== undefined && kind !== "group") ||
        selectorTargetsBlockedChannel(storage, share.workspaceId, selector)
      ) {
        throw notFound();
      }
      const access = validateShareLinkAccess(input.access, share.selectorJson);
      const secret = newLinkBearer();
      const grantId = newGrantId();
      const createdAtMs = nowMs();
      const grant = {
        grantId,
        shareId: share.shareId,
        principalKind: "link" as const,
        principalUserId: null,
        principalEmail: null,
        access,
        generation: 1,
        status: "active" as const,
        createdAtMs,
        revokedAtMs: null,
        parentGrantId: null,
      };
      const credentialId = newId();
      const created = storage.createLinkGrant({
        grant,
        credential: {
          credentialId,
          secretSealed: sealLinkBearer(secret, linkKey!, credentialId, grantId),
          grantId,
          secretHash: hashLinkBearer(secret, linkKey!),
          generation: 1,
          mintedAtMs: createdAtMs,
          retiredAtMs: null,
        },
      });
      if (!created) throw notFound();
      return jsonResponse(
        {
          ok: true,
          ...linkGrantBody(grant),
          url: composePublicLinkUrl(shareWebOrigin!, secret),
        },
        200,
        NO_STORE,
      );
    }
    if (route.route === "share-link-create") throw relayError("method_not_allowed");

    if (route.route === "shares-create" && request.method === "POST") {
      const input = await readJsonObject(request);
      if ("sharerName" in input) throw badRequest("The relay supplies the sender.");
      // Two grant kinds share one create surface: a chat grant (addressed by
      // channelWireId + optional access) or the path/version grant. The
      // recipient addressing, pending-invite, and anti-enumeration behavior
      // below is identical for both.
      const { selector, access } = (() => {
        if (input.channelWireId !== undefined && input.paths !== undefined) {
          // One share for a group: the channel and its folder together.
          if (input.versionId !== undefined && input.versionId !== null) {
            throw relayError(
              "ambiguous_selector",
              "a group share follows the live folder, never a version",
            );
          }
          const groupValidation = validateGroupShareSelector(
            { channelWireId: input.channelWireId, paths: input.paths },
            {
              channelKind: (wireId) => storage.findChannelCreateKind(route.workspaceId, wireId),
              channelFolderPath: (wireId) =>
                storage.findChannelCreateFolderPath(route.workspaceId, wireId),
            },
          );
          if (!groupValidation.ok) {
            throw relayError(groupValidation.code, groupValidation.message);
          }
          const accessValidation = validateChatShareAccess(input.access);
          if (!accessValidation.ok) {
            throw relayError(accessValidation.code, accessValidation.message);
          }
          const selector = groupValidation.selector;
          if (selectorTargetsBlockedChannel(storage, route.workspaceId, selector)) {
            throw relayError("invalid_chat", "chat is not shareable");
          }
          return { selector, access: accessValidation.access };
        }
        if (input.channelWireId !== undefined) {
          // Fail closed on an ambiguous body: a chat selector must not
          // also carry a version selector. (A channel with paths is a group
          // share, handled above.)
          if (input.versionId !== undefined) {
            throw relayError("ambiguous_selector", "a chat share must not also carry versionId");
          }
          const chatValidation = validateChatChannelShareSelector({
            channelWireId: input.channelWireId,
          });
          if (!chatValidation.ok) {
            throw relayError(chatValidation.code, chatValidation.message);
          }
          const accessValidation = validateChatShareAccess(input.access);
          if (!accessValidation.ok) {
            throw relayError(accessValidation.code, accessValidation.message);
          }
          const selector = chatValidation.selector;
          if (selectorTargetsBlockedChannel(storage, route.workspaceId, selector)) {
            throw relayError("invalid_chat", "chat is not shareable");
          }
          return { selector, access: accessValidation.access };
        }

        const accessValidation = validateFileShareAccess(input.access);
        if (!accessValidation.ok) {
          throw relayError(accessValidation.code, accessValidation.message);
        }
        const validation = validateShareSelector({
          paths: input.paths,
          versionId: input.versionId,
        });
        if (!validation.ok) {
          throw relayError(validation.code, validation.message);
        }
        const selector = validation.selector;
        return { selector, access: accessValidation.access };
      })();
      const shareId = newShareId();
      const grantId = newGrantId();
      const createdAtMs = nowMs();

      // Sharing by explicit user id: the granter already knows the id, so
      // there is no account existence to leak — echo it back.
      if (input.recipientUserId !== undefined) {
        const recipientUserId = parseString(
          input.recipientUserId,
          "recipientUserId",
          MAX_ORIGIN_ID_CHARS,
        );
        if (recipientUserId === actor.userId) throw relayError("self_share");
        if (selectorTargetsBlockedChannel(storage, route.workspaceId, selector)) {
          throw relayError("invalid_chat", "chat is not shareable");
        }
        const created = storage.createShare({
          share: {
            shareId,
            workspaceId: route.workspaceId,
            granterUserId: actor.userId,
            selectorJson: JSON.stringify(selector),
            labels: { subjectName: normalizeShareLabel(input.subjectName) },
            createdAtMs,
          },
          grant: {
            grantId,
            shareId,
            principalKind: "user",
            principalUserId: recipientUserId,
            principalEmail: null,
            access,
            generation: 1,
            status: "active",
            createdAtMs,
            revokedAtMs: null,
            parentGrantId: null,
          },
        });
        // The recipient's or the granter's account is being deleted.
        if (!created) throw notFound();
        return jsonResponse({
          ok: true,
          shareId,
          workspaceId: route.workspaceId,
          recipientUserId,
          selector,
          access,
          grantId,
          ...namedBrowserInvitation(route.workspaceId, grantId, selector, access),
          generation: 1,
          createdAtMs,
        });
      }

      // Sharing by email. To close the account-enumeration oracle, the
      // response is identical whether or not the email has a dohc account:
      // a verified account becomes an immediate recipient. Other addresses
      // become pending invites, claimed on a relay request after verification.
      // Either way the response never echoes a recipient user
      // id, so the granter cannot distinguish "has an account" from "does
      // not" by inspecting the reply.
      const email = parseString(input.recipientEmail, "recipientEmail", MAX_EMAIL_CHARS);
      if (!resolveUserIdByEmail) {
        throw badRequest("recipient email lookup is not available on this relay");
      }
      const granterEmail = await lookupUserEmail?.(actor.userId);
      if (granterEmail?.trim().toLowerCase() === email.trim().toLowerCase())
        throw relayError("self_share");
      const resolved = await resolveUserIdByEmail(email);
      if (resolved === actor.userId) throw relayError("self_share");
      // Re-check after the asynchronous account lookup: a pre-provisioned
      // wire may have become an agent channel while this request was waiting.
      if (selectorTargetsBlockedChannel(storage, route.workspaceId, selector)) {
        throw relayError("invalid_chat", "chat is not shareable");
      }
      const subjectName = normalizeShareLabel(input.subjectName);
      const createFor = (recipientUserId: string | null) =>
        storage.createShare({
          share: {
            shareId,
            workspaceId: route.workspaceId,
            granterUserId: actor.userId,
            selectorJson: JSON.stringify(selector),
            labels: { subjectName },
            createdAtMs,
          },
          grant: {
            grantId,
            shareId,
            principalKind: recipientUserId ? "user" : "email",
            principalUserId: recipientUserId,
            principalEmail: recipientUserId ? null : email.trim().toLowerCase(),
            access,
            generation: 1,
            status: "active",
            createdAtMs,
            revokedAtMs: null,
            parentGrantId: null,
          },
        });
      // An account being deleted counts as no account: its address gets the
      // pending invite any other address gets, and the reply stays the same.
      // Only a granter who no longer owns the workspace is refused both.
      if (!((resolved && createFor(resolved)) || createFor(null))) throw notFound();
      const browserInvitation: { browserInvitationUrl?: string } = namedBrowserInvitation(
        route.workspaceId,
        grantId,
        selector,
        access,
      );
      return jsonResponse({
        ok: true,
        shareId,
        workspaceId: route.workspaceId,
        selector,
        access,
        grantId,
        ...browserInvitation,
        generation: 1,
        createdAtMs,
        ...("kind" in selector
          ? {}
          : await emailShareInvitation({
              inviterUserId: actor.userId,
              recipientEmail: email.trim().toLowerCase(),
              shareId,
              grantId,
              subjectName,
              access,
              browserInvitationUrl: browserInvitation.browserInvitationUrl ?? null,
            })),
      });
    }
    throw relayError("method_not_allowed");
  }

  return { respondToShareGrantTransition, respondToWorkspaceShareCreation };
}

function parseExpectedDependentGrantIds(
  input: Record<string, unknown>,
  allowedKeys: readonly string[],
): string[] {
  if (Object.keys(input).some((key) => !allowedKeys.includes(key))) {
    throw badRequest("request body contains an unknown field");
  }
  const value = input.expectedDependentGrantIds;
  if (!Array.isArray(value)) {
    throw badRequest("expectedDependentGrantIds must be an array of grant ids");
  }
  const normalized = new Set<string>();
  for (const grantId of value) {
    if (
      typeof grantId !== "string" ||
      grantId.length === 0 ||
      grantId.length > MAX_SHARE_ID_CHARS ||
      !/^[a-z0-9][a-z0-9-]*$/u.test(grantId)
    ) {
      throw badRequest("expectedDependentGrantIds must be an array of grant ids");
    }
    normalized.add(grantId);
  }
  return [...normalized];
}

function parsePromotionExpectation(input: Record<string, unknown>): {
  expectedParentGrantId: string;
  expectedParentGeneration: number;
} {
  const allowedKeys = ["workspaceId", "expectedParentGrantId", "expectedParentGeneration"];
  if (Object.keys(input).some((key) => !allowedKeys.includes(key))) {
    throw badRequest("request body contains an unknown field");
  }
  const expectedParentGrantId = parseShareId(
    typeof input.expectedParentGrantId === "string" ? input.expectedParentGrantId : undefined,
  );
  if (
    !Number.isSafeInteger(input.expectedParentGeneration) ||
    Number(input.expectedParentGeneration) < 1
  ) {
    throw badRequest("expectedParentGeneration must be a positive integer");
  }
  return {
    expectedParentGrantId,
    expectedParentGeneration: Number(input.expectedParentGeneration),
  };
}

async function readOptionalJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  const text = await request.text();
  if (text.length === 0) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw badRequest("request body must be valid JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw badRequest("request body must be a JSON object");
  }
  return value as Record<string, unknown>;
}
