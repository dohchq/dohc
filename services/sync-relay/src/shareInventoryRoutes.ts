import { accountDisplayName, type LookupUserDisplayName } from "./accountDisplayName";
import { recoverPublicLinkUrl } from "./linkSecurity";
import { createReceivedIdentity } from "./receivedIdentity";
import { readCurrentShareGrant } from "./storage/currentShareGrant";
import { RelayShareCopyResult } from "@dohc/workspace-contracts/share-copy";
import { normalizeShareLabel, shareSenderLabel } from "@dohc/security-contract/share-labels";
import { isShareablePath } from "@dohc/security-contract/share-selector";
import { parseWorkspaceId, readJsonObject } from "./requestInputs";
import { jsonResponse, TokenBucketLimiter } from "@dohc/service-http";
import type { PublicEditRelease } from "@dohc/security-contract";
import { badRequest, notFound, relayError } from "./errors";
import { cursorCodec } from "./requestInputs";
import {
  isOldDirectMessageShare,
  resolveReceivedShareAuthority,
  selectorTargetsBlockedChannel,
  type AuthorizedShareAction,
} from "./shareAuthorization";
import {
  fileSideOf,
  isWorkspaceSelector,
  parseStoredAnyShareSelectorJson,
  storedSelectorReadable,
  type AnyShareSelector,
} from "./shareFilter";
import { showsGranterEmail, type createShareSummaries } from "./shareSummaries";
import type {
  SyncRelayGrantedInventoryCursor,
  SyncRelayReceivedInventoryCursor,
  SyncRelayIndependentGrantInventoryCursor,
  SyncRelayLinkInventoryCursor,
  SyncRelayShareWithGrantRow,
  SyncRelayStorage,
} from "./storage";
import type { WorkspaceOwnerCheck } from "./storage/workspaces";

const MOVED_FILES_MAX = 1000;
const isMovedFile = (value: unknown): value is { path: string; sha256: string } =>
  typeof value === "object" &&
  value !== null &&
  "path" in value &&
  "sha256" in value &&
  isShareablePath(value.path) &&
  typeof value.sha256 === "string" &&
  /^[0-9a-f]{64}$/.test(value.sha256);

export type ShareInventoryRoute =
  | { route: "share-copy"; workspaceId: string; shareId: string; grantId: string }
  | { route: "shares-list" }
  | { route: "share-move-path"; shareId: string }
  | { route: "share-access"; shareId: string }
  | { route: "share"; shareId: string };

// The file level a share's access answer names. A Group's chat level becomes
// its file level; a membership names its members' level.
function fileAccessOf(selector: AnyShareSelector) {
  if (isWorkspaceSelector(selector)) return selector.reach.evaluated.level;
  const files = fileSideOf(selector);
  return files && "access" in files ? files.access : "view";
}

export function createShareInventoryRoutes(
  storage: Pick<
    SyncRelayStorage,
    | "listSharesGrantedBy"
    | "listSharesGrantedPage"
    | "listSharesReceivedBy"
    | "listReceivedShareIdsPage"
    | "listRemovedSharesInRecipientList"
    | "getShare"
    | "moveSharePath"
    | "setShareLabels"
    | "shareHasActiveGrants"
    | "getShareGrant"
    | "getCurrentLinkCredential"
    | "listActiveShareGrantsForRecipient"
    | "canvasListFolders"
    | "findChannelCreateKind"
    | "listLinkGrantsByWorkspace"
    | "lookupHistoryAccounts"
    | "listActiveIndependentShareGrants"
    | "members"
  > &
    WorkspaceOwnerCheck,
  nowMs: () => number,
  claimPendingShares: (userId: string) => Promise<void>,
  lookupUserEmail: ((userId: string) => Promise<string | null> | string | null) | undefined,
  requireShareAction: (
    shareId: string,
    actorUserId: string,
    action: "read",
  ) => AuthorizedShareAction,
  grantedShareSummary: ReturnType<typeof createShareSummaries>["grantedShareSummary"],
  receivedShareSummary: ReturnType<typeof createShareSummaries>["receivedShareSummary"],
  independentGrantSummary: ReturnType<typeof createShareSummaries>["independentGrantSummary"],
  linkInventorySummary: ReturnType<typeof createShareSummaries>["linkInventorySummary"],
  namedBrowserInvitation: ReturnType<typeof createShareSummaries>["namedBrowserInvitation"],
  publicEditRelease?: PublicEditRelease,
  senderLabel?: (userId: string, email: string | null) => Promise<string>,
  accessRateLimiter = new TokenBucketLimiter(30, 1, 10_000),
  lookupUserEmails?: (userIds: readonly string[]) => Promise<ReadonlyMap<string, string>>,
  linkKey?: string | Uint8Array,
  shareWebOrigin?: string,
  lookupUserDisplayName?: LookupUserDisplayName,
  readNames?: (ids: readonly string[]) => Promise<ReadonlyMap<string, string | null>>,
  canvasInvitation: (shareId: string) => { canvasInvitationUrl?: string } = () => ({}),
) {
  async function pageEmails(ids: readonly (string | null)[], bestEffort = false) {
    const unique = [...new Set(ids.filter((id): id is string => !!id))];
    const emails = new Map<string, string>();
    if (!unique.length) return emails;
    if (lookupUserEmails) {
      try {
        return await lookupUserEmails(unique);
      } catch (error) {
        if (!bestEffort) throw error;
      }
    } else if (lookupUserEmail) {
      await Promise.all(
        unique.map(async (id) => {
          try {
            const email = await lookupUserEmail(id);
            if (email !== null) emails.set(id, email);
          } catch (error) {
            if (!bestEffort) throw error;
          }
        }),
      );
    }
    return emails;
  }

  async function granterEmailFor(share: {
    granterUserId: string;
    selectorJson: string;
  }): Promise<string | null> {
    return lookupUserEmail && showsGranterEmail(share.selectorJson)
      ? await lookupUserEmail(share.granterUserId)
      : null;
  }
  // An ended old direct message stays out too. One whose owner deleted their
  // account got no ended row (`fenceAccount`), since its share row is gone.
  function removedReceivedShares(userId: string, pageIds?: ReadonlySet<string>) {
    return storage
      .listRemovedSharesInRecipientList(userId)
      .filter((row) => !pageIds || pageIds.has(row.shareId))
      .filter((row) => {
        const share = storage.getShare(row.shareId);
        return !share || !isOldDirectMessageShare(storage, share);
      });
  }
  async function receivedSummaries(
    rows: readonly SyncRelayShareWithGrantRow[],
    actorUserId: string,
  ) {
    const [emails, names] = await Promise.all([
      pageEmails(
        rows.map(({ share }) =>
          showsGranterEmail(share.selectorJson) ? share.granterUserId : null,
        ),
      ),
      readNames?.(rows.map(({ share }) => share.granterUserId)),
    ]);
    return rows.flatMap(({ share }) => {
      const effective = resolveReceivedShareAuthority({
        storage,
        actorUserId,
        shareId: share.shareId,
      });
      const current = effective.ok ? effective : effective.fallback;
      if (!current || current.share.granterUserId !== share.granterUserId) return [];
      if (!effective.ok) {
        const selector = parseStoredAnyShareSelectorJson(current.share.selectorJson);
        if (
          selector &&
          selectorTargetsBlockedChannel(storage, current.share.workspaceId, selector, "received")
        )
          return [];
      }
      // The same person can share both a workspace (name only) and a file.
      const email =
        showsGranterEmail(current.share.selectorJson) && showsGranterEmail(share.selectorJson)
          ? (emails.get(share.granterUserId) ?? null)
          : null;
      return [
        receivedShareSummary(
          current,
          email,
          effective.genericChatWritable,
          shareSenderLabel(names?.get(share.granterUserId), email),
        ),
      ];
    });
  }
  async function respondToShareInventory(
    request: Request,
    route: ShareInventoryRoute,
    actor: { userId: string },
  ): Promise<Response> {
    if (route.route === "share-copy") {
      if (request.method !== "GET") throw relayError("method_not_allowed");
      const share = storage.getShare(route.shareId);
      const grant = storage.getShareGrant(route.grantId);
      if (
        !share ||
        share.workspaceId !== route.workspaceId ||
        share.granterUserId !== actor.userId ||
        !storage.workspaces.isOwnedBy(route.workspaceId, actor.userId) ||
        !grant ||
        grant.shareId !== share.shareId ||
        (grant.principalKind !== "user" && grant.principalKind !== "email")
      )
        throw notFound();
      const coordinates = {
        workspaceId: share.workspaceId,
        shareId: share.shareId,
        grantId: grant.grantId,
      };
      const ended = readCurrentShareGrant(storage, { grantId: grant.grantId }) === null;
      const selector = parseStoredAnyShareSelectorJson(share.selectorJson);
      if (!ended && (!selector || !storedSelectorReadable(selector, grant.access)))
        throw notFound();
      const result = ended
        ? { ...coordinates, status: "ended" as const }
        : {
            ...coordinates,
            status: "active" as const,
            ...(selector && grant.parentGrantId === null
              ? {
                  ...namedBrowserInvitation(
                    share.workspaceId,
                    grant.grantId,
                    selector,
                    grant.access,
                  ),
                  ...canvasInvitation(share.shareId),
                }
              : {}),
          };
      return jsonResponse(RelayShareCopyResult.parse(result), 200, {
        "cache-control": "private, no-store",
      });
    }
    if (route.route === "share-access") {
      if (request.method !== "GET") throw relayError("method_not_allowed");
      if (!accessRateLimiter.allow(actor.userId, nowMs()))
        throw relayError("share_access_rate_limited");
      const authorized = requireShareAction(route.shareId, actor.userId, "read");
      // A membership names the role too: the level alone cannot tell an
      // admin from a member at Edit.
      const role = isWorkspaceSelector(authorized.effectiveSelector)
        ? storage.members.roleOf(authorized.share.workspaceId, actor.userId)?.role
        : undefined;
      if (
        isWorkspaceSelector(authorized.effectiveSelector) &&
        role !== "admin" &&
        role !== "member"
      )
        throw notFound();
      // Opening a joined workspace keeps the member's name current, so mentions find them.
      if (role !== undefined) await accountDisplayName(lookupUserDisplayName, actor.userId);
      // The person who set the members' level, named from the relay's own record of the change.
      const changedBy =
        role === "member" ? storage.members.levelChangedBy(authorized.share.workspaceId) : null;
      const levelChangedBy =
        changedBy === null ? null : await accountDisplayName(lookupUserDisplayName, changedBy);
      return jsonResponse(
        {
          status: "current",
          access: fileAccessOf(authorized.effectiveSelector),
          // The reader's copy follows this when the grant that decides changes at the same level.
          ...(role === undefined
            ? { fromLink: authorized.grant.parentGrantId !== null }
            : { role }),
          ...(levelChangedBy === null ? {} : { levelChangedBy }),
        },
        200,
        { "cache-control": "private, no-store" },
      );
    }
    if (route.route === "shares-list" && request.method === "GET") {
      const url = new URL(request.url);
      if (
        url.searchParams.getAll("workspaceId").length > 1 ||
        url.searchParams.getAll("cursor").length > 1 ||
        url.searchParams.getAll("received").length > 1
      ) {
        throw badRequest("inventory coordinates are invalid");
      }
      if (url.searchParams.has("received")) {
        if (url.searchParams.get("received") !== "true" || url.searchParams.has("workspaceId"))
          throw badRequest("received inventory coordinates are invalid");
        const cursor = receivedInventoryCursor.decode(url.searchParams.get("cursor"));
        await claimPendingShares(actor.userId);
        const page = storage.listReceivedShareIdsPage(actor.userId, cursor);
        const active = page.shareIds.flatMap((shareId) => {
          const share = storage.getShare(shareId);
          const grant = storage.listActiveShareGrantsForRecipient(shareId, actor.userId)[0];
          return share && grant ? [{ share, grant }] : [];
        });
        const received = await receivedSummaries(active, actor.userId);
        // Re-read removals after asynchronous serialization; a grant can end during a page.
        const pageIds = new Set(page.shareIds);
        const removed = removedReceivedShares(actor.userId, pageIds);
        return jsonResponse({
          ok: true,
          received,
          removed,
          ...(page.nextCursor
            ? { nextCursor: receivedInventoryCursor.encode(page.nextCursor) }
            : {}),
        });
      }
      if (url.searchParams.has("workspaceId")) {
        const workspaceId = parseWorkspaceId(url.searchParams.get("workspaceId"));
        if (!storage.workspaces.isOwnedBy(workspaceId, actor.userId)) throw notFound();
        const cursor = grantedInventoryCursor.decode(url.searchParams.get("cursor"));
        const page = storage.listSharesGrantedPage(actor.userId, workspaceId, cursor);
        const emails = await pageEmails([
          actor.userId,
          ...page.granted.map(({ grant }) => grant.principalUserId),
        ]);
        const granterEmail = emails.get(actor.userId) ?? null;
        const granted = page.granted.map((row) =>
          grantedShareSummary(row, emails, { granterEmail }),
        );
        if (!storage.workspaces.isOwnedBy(workspaceId, actor.userId)) throw notFound();
        return jsonResponse({
          ok: true,
          granterUserId: actor.userId,
          granterEmail,
          granted,
          ...(page.nextCursor
            ? { nextCursor: grantedInventoryCursor.encode(page.nextCursor) }
            : {}),
        });
      }
      if (url.searchParams.has("cursor"))
        throw badRequest("workspaceId is required for granted pages");
      await claimPendingShares(actor.userId);
      const rows = storage
        .listSharesGrantedBy(actor.userId)
        .filter((row) => row.grant.principalKind !== "link");
      const emails = await pageEmails(rows.map(({ grant }) => grant.principalUserId));
      const granted = rows.map((row) => grantedShareSummary(row, emails));
      const receivedByShare = new Map<string, SyncRelayShareWithGrantRow[]>();
      for (const row of storage
        .listSharesReceivedBy(actor.userId)
        .filter((candidate) => candidate.grant.principalKind !== "link")) {
        const rows = receivedByShare.get(row.share.shareId);
        if (rows) rows.push(row);
        else receivedByShare.set(row.share.shareId, [row]);
      }
      const received = await receivedSummaries(
        [...receivedByShare.values()].map((rows) => rows[0]!),
        actor.userId,
      );
      return jsonResponse({
        ok: true,
        granted,
        received,
        removed: removedReceivedShares(actor.userId),
      });
    }
    if (route.route === "shares-list") throw relayError("method_not_allowed");

    if (route.route === "share-move-path") {
      if (request.method !== "POST") throw relayError("method_not_allowed");
      const { from, to, expectedSelectorJson, files } = await readJsonObject(request);
      if (Array.isArray(files) && files.length > MOVED_FILES_MAX)
        throw badRequest(
          `A share move can name at most ${MOVED_FILES_MAX} files. This one names ${files.length}.`,
        );
      const moved = new Map(
        isShareablePath(to) && Array.isArray(files) && files.length <= MOVED_FILES_MAX
          ? files.flatMap((file: unknown) =>
              isMovedFile(file) && (file.path === to || file.path.startsWith(`${to}/`))
                ? [[file.path, file.sha256] as const]
                : [],
            )
          : [],
      );
      if (
        !isShareablePath(from) ||
        !isShareablePath(to) ||
        typeof expectedSelectorJson !== "string" ||
        !Array.isArray(files) ||
        files.length === 0 ||
        moved.size !== files.length
      )
        throw badRequest(
          "A share move requires two shareable paths, the expected selector, and the moved files.",
        );
      storage.moveSharePath(
        route.shareId,
        actor.userId,
        from,
        to,
        expectedSelectorJson,
        moved,
        nowMs(),
      );
      return jsonResponse({ ok: true });
    }

    if (route.route === "share" && request.method === "PUT") {
      const input = await readJsonObject(request);
      const share = storage.getShare(route.shareId);
      if (
        !share ||
        share.granterUserId !== actor.userId ||
        !storage.workspaces.isOwnedBy(share.workspaceId, actor.userId) ||
        !storage.shareHasActiveGrants(share.shareId)
      )
        throw notFound();
      if (Object.keys(input).sort().join() !== "subjectName")
        throw badRequest("Share labels require subjectName.");
      storage.setShareLabels(
        share.shareId,
        { subjectName: normalizeShareLabel(input.subjectName) },
        nowMs(),
      );
      return jsonResponse({ ok: true });
    }
    if (route.route === "share" && request.method === "GET") {
      await claimPendingShares(actor.userId);
      const initial = requireShareAction(route.shareId, actor.userId, "read");
      const granterEmail = await granterEmailFor(initial.share);
      const sharerName =
        (await senderLabel?.(initial.share.granterUserId, granterEmail)) ?? granterEmail;
      const authorized = resolveReceivedShareAuthority({
        storage,
        actorUserId: actor.userId,
        shareId: route.shareId,
      });
      if (!authorized.ok) {
        requireShareAction(route.shareId, actor.userId, "read");
        throw notFound();
      }
      const summary = receivedShareSummary(
        { share: authorized.share, grant: authorized.grant },
        granterEmail,
        authorized.genericChatWritable,
        sharerName,
      );
      const receivedSource = createReceivedIdentity(linkKey).source(
        ["user", actor.userId],
        authorized.share.workspaceId,
      );
      // A member reaches Members by the workspace's id, which Members names
      // to every member anyway. Any other share keeps it private.
      const membership = (summary.selector as { kind?: unknown } | null)?.kind === "workspace";
      return jsonResponse({
        ok: true,
        ...summary,
        ...(membership ? { workspaceId: authorized.share.workspaceId } : {}),
        ...(receivedSource ? { receivedSource } : {}),
      });
    }
    throw relayError("method_not_allowed");
  }

  async function respondToWorkspaceLinkInventory(
    request: Request,
    workspaceId: string,
    actor: { userId: string },
  ): Promise<Response> {
    if (!storage.workspaces.isOwnedBy(workspaceId, actor.userId)) throw notFound();
    const url = new URL(request.url);
    if (
      url.searchParams.getAll("cursor").length > 1 ||
      url.searchParams.getAll("independentGrantCursor").length > 1
    ) {
      throw badRequest("cursor is invalid");
    }
    const linkCursor = linkInventoryCursor.decode(url.searchParams.get("cursor"));
    const independentGrantCursor = independentGrantInventoryCursor.decode(
      url.searchParams.get("independentGrantCursor"),
    );
    const grantIds = [...new Set(url.searchParams.getAll("historyGrantId"))];
    const userIds = [...new Set(url.searchParams.getAll("historyUserId"))];
    if (grantIds.length || userIds.length) {
      if (
        url.searchParams.getAll("historyGrantId").length +
          url.searchParams.getAll("historyUserId").length >
          200 ||
        [...grantIds, ...userIds].some((id) => id.length === 0 || id.length > 256) ||
        linkCursor ||
        independentGrantCursor
      )
        throw badRequest("History lookup ids are invalid");
      const accounts = storage.lookupHistoryAccounts(workspaceId, grantIds, userIds);
      const emails = accounts.length
        ? await lookupUserEmails?.([...new Set(accounts.map((account) => account.recipientUserId))])
        : undefined;
      if (!storage.workspaces.isOwnedBy(workspaceId, actor.userId)) throw notFound();
      return jsonResponse({
        ok: true,
        holders: accounts.map((account) => ({
          ...account,
          recipientEmail: emails?.get(account.recipientUserId) ?? null,
        })),
      });
    }
    const page = storage.listLinkGrantsByWorkspace(workspaceId, linkCursor);
    const independentGrantPage = storage.listActiveIndependentShareGrants({
      workspaceId: workspaceId,
      shareIds: page.links.map((row) => row.share.shareId),
      ...(independentGrantCursor ? { cursor: independentGrantCursor } : {}),
    });
    const linkRows = independentGrantCursor ? [] : page.links;
    const emails = await pageEmails(
      [
        ...linkRows.flatMap((row) => row.dependents.map((grant) => grant.principalUserId)),
        ...independentGrantPage.grants.map((grant) => grant.principalUserId),
      ],
      true,
    );
    const links = linkRows.map((row) => ({
      ...linkInventorySummary(row, emails),
      url: recoverPublicLinkUrl(
        row.grant,
        storage.getCurrentLinkCredential(row.grant.grantId),
        linkKey,
        shareWebOrigin,
      ),
    }));
    const independentGrants = independentGrantPage.grants.map((grant) =>
      independentGrantSummary(grant, emails),
    );
    if (!storage.workspaces.isOwnedBy(workspaceId, actor.userId)) throw notFound();
    return jsonResponse(
      {
        ok: true,
        links,
        independentGrants,
        supportedLinkAccess: publicEditRelease ? ["view", "comment", "edit"] : ["view", "comment"],
        preservesUrlOnWiden: true,
        ...(independentGrantPage.nextCursor
          ? {
              nextIndependentGrantCursor: independentGrantInventoryCursor.encode(
                independentGrantPage.nextCursor,
              ),
            }
          : {}),
        ...(page.nextCursor ? { nextCursor: linkInventoryCursor.encode(page.nextCursor) } : {}),
        // Each row carries its live link, so no cache keeps the page.
      },
      200,
      { "cache-control": "private, no-store" },
    );
  }

  return { respondToShareInventory, respondToWorkspaceLinkInventory };
}

const linkInventoryCursor = cursorCodec<SyncRelayLinkInventoryCursor>(
  { shareCreatedAtMs: "ms", shareId: "id", linkCreatedAtMs: "ms", grantId: "id" },
  "cursor",
);
const independentGrantInventoryCursor = cursorCodec<SyncRelayIndependentGrantInventoryCursor>(
  { shareId: "id", grantCreatedAtMs: "ms", grantId: "id" },
  "independentGrantCursor",
);

const grantedInventoryCursor = cursorCodec<SyncRelayGrantedInventoryCursor>(
  { grantId: "id" },
  "cursor",
);

const receivedInventoryCursor = cursorCodec<SyncRelayReceivedInventoryCursor>(
  { shareId: "id" },
  "cursor",
);
