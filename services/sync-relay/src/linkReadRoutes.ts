import { createHash, randomBytes } from "node:crypto";
import { createReceivedIdentity } from "./receivedIdentity";
import { accountDisplayName, type LookupUserDisplayName } from "./accountDisplayName";
import { matchesIfNoneMatch, type TokenBucketLimiter } from "@dohc/service-http";
import { visibleSharePath } from "@dohc/security-contract/share-selector";
import { createAccountlessPathProjection } from "./accountlessPathProjection";
import {
  DiscussionActivityCapacityError,
  linkLogWaitGroup,
  type DiscussionActivityHub,
} from "./discussionActivity";
import { notFound, relayError } from "./errors";
import type { createLinkResponseStreams } from "./linkResponseStreams";
import {
  isAccountRequest,
  isMemberRequest,
  readsAsAccount,
  type LinkAuthority,
  type LinkAuthorityResolver,
  type LinkJsonResponse,
} from "./linkAuthority";
import { linkRefusal } from "./linkRefusal";
import type { LinkEgressRateLimiter } from "./linkSecurity";
import { type BlobSource, matchesSource, projectLayouts, readSharedLayout } from "./sharedLayout";
import { assertSha256, parseCursor, parseLimit, parseLinkLogHold } from "./requestInputs";
import { authorizeLinkChatAction } from "./shareAuthorization";
import { pathLevel, targetVersionId, type ShareSelector } from "./shareFilter";
import type { createShareReadQueries } from "./shareReadQueries";
import type { SyncRelayStorage } from "./storage";
import type { WorkspaceOwnerCheck } from "./storage/workspaces";
import { MAX_BLOB_BYTES } from "./wireLimits";

export type LinkReadRoute =
  | { route: "link-share" }
  | { route: "link-current" }
  | { route: "link-log" }
  | { route: "link-blob"; sha256: string };

// The current files are read before reach filters them, so the read is capped at this many times the listing limit.
// Past the cap the relay refuses as for an unknown grant: the answer must not say how much work a member cannot see.
const CURRENT_SCAN_FACTOR = 10;

export function createLinkReadRoutes(
  storage: Pick<
    SyncRelayStorage,
    | "canvasListFolders"
    | "findChannelCreateKind"
    | "getShare"
    | "getShareGrant"
    | "getShareLabels"
    | "getEpochLogFloor"
    | "largeFiles"
    | "readCurrentFileState"
    | "currentFileBlobByteLength"
    | "currentFileBlobContentKind"
    | "getBlob"
    | "indexSharedLayouts"
    | "sharedLayoutHash"
    | "movedLayout"
    | "sharedLayoutSources"
    | "automationSwitchableFolder"
    | "currentFileObjectId"
    | "indexReceivedWorkTargets"
    | "members"
    | "readShareTx"
    | "listAccountWorkspaces"
  > &
    WorkspaceOwnerCheck,
  nowMs: () => number,
  linkCurrentFileLimit: number,
  linkAuthority: Pick<LinkAuthorityResolver, "require" | "requireMember" | "fresh">,
  linkJsonResponse: LinkJsonResponse,
  filteredLogPage: ReturnType<typeof createShareReadQueries>["filteredLogPage"],
  newestFilteredOpFreshness: ReturnType<typeof createShareReadQueries>["newestFilteredOpFreshness"],
  linkRevisionByteLength: ReturnType<typeof createShareReadQueries>["linkRevisionByteLength"],
  linkReadRateLimiter: TokenBucketLimiter,
  linkGrantReadRateLimiter: TokenBucketLimiter,
  linkLogReadRateLimiter: TokenBucketLimiter,
  linkGrantLogReadRateLimiter: TokenBucketLimiter,
  linkGrantEgressRateLimiter: Pick<LinkEgressRateLimiter, "reserve">,
  discussionActivity: Pick<DiscussionActivityHub, "wait">,
  admitLinkBlobBytes: (grantId: string, byteLength: number) => (() => void) | null,
  respondWithLinkBytes: ReturnType<typeof createLinkResponseStreams>["respondWithLinkBytes"],
  linkKey?: string | Uint8Array,
  lookupUserDisplayName?: LookupUserDisplayName,
) {
  const identity = createReceivedIdentity(linkKey);
  // A member's answers carry their keyed reach signature. A change tells the browser to read the files again.
  const reachKey = linkKey ?? randomBytes(32);
  const memberReach = (fresh: LinkAuthority) =>
    readsAsAccount(fresh.credential) &&
    "reach" in fresh.effectiveSelector &&
    fresh.effectiveSelector.reach
      ? { reach: fresh.effectiveSelector.reach.keyedSignature(reachKey) }
      : {};

  // A Group link also reads, or with read-write access posts in, the Group's
  // channel. The share's answer and its files' answer both name it.
  const linkChannel = (grantId: string) => {
    const group = authorizeLinkChatAction({ storage, grantId, action: "read" });
    return group.ok
      ? {
          channel: {
            channelWireId: group.effectiveSelector.channelWireId,
            access: group.effectiveSelector.access,
          },
        }
      : {};
  };
  // A membership's share names its workspace; a link's share keeps its own label.
  // A member reads the label's file links through their own fresh reach. The owner reads their workspace's own name.
  const subjectName = (fresh: LinkAuthority, request: Request, ownerName: string | null) =>
    fresh.credential.kind === "owner"
      ? ownerName
      : linkSubjectName(fresh.shareId, request, fresh.effectiveSelector);
  const ownedWorkspaceName = (userId: string, workspaceId: string) =>
    storage.listAccountWorkspaces(userId).find((owned) => owned.workspaceId === workspaceId)
      ?.name ?? null;
  const linkSubjectName = (shareId: string, request: Request, readerFiles: ShareSelector) =>
    storage.getShareLabels(shareId, isMemberRequest(request) ? "member" : "link", readerFiles)
      .subjectName ??
    (isMemberRequest(request) ? storage.members.membershipByShare(shareId)?.workspaceName : null) ??
    null;
  // A member hears who last set the members' level, named from the relay's own record of the change.
  const levelChangedBy = async (workspaceId: string, userId: string) => {
    if (storage.members.roleOf(workspaceId, userId)?.role !== "member") return {};
    const changedBy = storage.members.levelChangedBy(workspaceId);
    const name =
      changedBy === null ? null : await accountDisplayName(lookupUserDisplayName, changedBy);
    return name === null ? {} : { levelChangedBy: name };
  };
  const notModified = (etag: string, vary?: string): Response =>
    new Response(null, {
      status: 304,
      headers: { etag, "cache-control": "private, no-cache", ...(vary ? { vary } : {}) },
    });
  const conditionalLinkJson = (request: Request, fresh: LinkAuthority, body: unknown): Response => {
    const bytes = Buffer.from(JSON.stringify(body), "utf8");
    const etag = `"${createHash("sha256").update(bytes).digest("hex")}"`;
    if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag))
      return notModified(etag, "Accept-Encoding");
    const settleEgress = linkGrantEgressRateLimiter.reserve(
      fresh.grantId,
      bytes.byteLength,
      nowMs(),
    );
    if (!settleEgress) throw relayError("link_read_rate_limited");
    return respondWithLinkBytes(
      bytes,
      fresh.shareId,
      fresh.grantId,
      () => undefined,
      settleEgress,
      { "content-type": "application/json", etag, "cache-control": "private, no-cache" },
      fresh.credential.kind === "agent"
        ? { signal: request.signal, guard: () => void linkAuthority.fresh(fresh) }
        : undefined,
    );
  };
  return async function respondToLinkRead(
    request: Request,
    route: LinkReadRoute,
  ): Promise<Response> {
    const capabilityRateLimiter =
      route.route === "link-log" ? linkLogReadRateLimiter : linkReadRateLimiter;
    const grantRateLimiter =
      route.route === "link-log" ? linkGrantLogReadRateLimiter : linkGrantReadRateLimiter;
    const capability = isAccountRequest(request)
      ? await linkAuthority.requireMember(request, capabilityRateLimiter, grantRateLimiter)
      : linkAuthority.require(request, capabilityRateLimiter, grantRateLimiter);
    const owner = capability.credential.kind === "owner";
    const requireFresh = () => linkAuthority.fresh(capability);
    if (request.method !== "GET") throw relayError("method_not_allowed");
    // The owner's read names their workspace and holds no share.
    const share =
      capability.credential.kind === "owner"
        ? { shareId: capability.shareId, workspaceId: capability.credential.workspaceId }
        : storage.getShare(capability.shareId);
    if (!share) throw notFound();
    // Read before a read's transaction, as the account's list opens its own.
    const ownerName =
      capability.credential.kind === "owner" &&
      (route.route === "link-share" || route.route === "link-current")
        ? ownedWorkspaceName(capability.credential.userId, share.workspaceId)
        : null;

    if (route.route === "link-share") {
      const epochLogFloor = storage.getEpochLogFloor(share.workspaceId);
      const freshness = newestFilteredOpFreshness(
        share.workspaceId,
        () => requireFresh().effectiveSelector,
        epochLogFloor,
      );
      const fresh = requireFresh();
      const presentation = createAccountlessPathProjection(fresh.effectiveSelector);
      const changed =
        fresh.credential.kind === "member"
          ? await levelChangedBy(share.workspaceId, fresh.credential.userId)
          : {};
      requireFresh();
      return conditionalLinkJson(request, fresh, {
        ...changed,
        ...memberReach(fresh),
        ok: true,
        receivedSource: identity.source(["link", fresh.grantId], share.workspaceId),
        effectiveSelector: presentation.selector,
        access: fresh.access,
        subjectName: subjectName(fresh, request, ownerName),
        ...linkChannel(fresh.grantId),
        ...freshness,
        // share-web learns a holder's grant at exchange. It learns an agent's
        // here, to count the agent with the link's holders, and keeps it to itself.
        ...(fresh.credential.kind === "agent" ? { grantId: fresh.grantId } : {}),
      });
    }

    if (route.route === "link-current") {
      // A member hears that the list is too long, once their grant proves fresh. A link holder's
      // refusal stays generic.
      const tooManyFiles = () => {
        if (!readsAsAccount(requireFresh().credential)) throw notFound();
        return linkRefusal("link_too_many_files");
      };
      // The page reads the files again after a level change, so this answer names who made it too.
      const changed =
        capability.credential.kind === "member"
          ? await levelChangedBy(share.workspaceId, capability.credential.userId)
          : {};
      const layouts = projectLayouts(storage, share.workspaceId, owner);
      const observed: Parameters<SyncRelayStorage["indexReceivedWorkTargets"]>[0][number][] = [];
      const read = () => {
        const snapshot = storage.readCurrentFileState({
          workspaceId: share.workspaceId,
          versionId: targetVersionId(capability.effectiveSelector),
          selectorPaths: capability.effectiveSelector.paths,
          limit: linkCurrentFileLimit * CURRENT_SCAN_FACTOR,
        });
        // A member's refusal stays generic, so it can't hint at hidden work. Nothing is hidden from the owner.
        if (snapshot.tooMany) {
          if (capability.credential.kind === "owner") return tooManyFiles();
          throw notFound();
        }
        const freshness = newestFilteredOpFreshness(
          share.workspaceId,
          () => requireFresh().effectiveSelector,
          snapshot.epochLogFloor,
        );
        const fresh = requireFresh();
        const presentation = createAccountlessPathProjection(fresh.effectiveSelector);
        const requestedFolder = new URL(request.url).searchParams.get("collectionPath");
        const identity = createReceivedIdentity(
          linkKey,
          (recipient, workspaceId, objectId, objectToken) => {
            const sourceHandle = identity.source(recipient, workspaceId);
            if (sourceHandle)
              observed.push({ recipient, workspaceId, objectId, objectToken, sourceHandle });
          },
        );
        // Only the owner's own list names files kept in parts. A share doesn't carry them.
        const large = storage.largeFiles.stored(
          share.workspaceId,
          owner ? [] : snapshot.files.map((file) => file.blobSha256),
        );
        // The listing selects by path prefix; a folder marker under it stays hidden.
        const visible = snapshot.files.filter(
          (file) =>
            visibleSharePath(fresh.effectiveSelector, file.path) !== null &&
            !large.has(file.blobSha256),
        );
        if (visible.length > linkCurrentFileLimit) return tooManyFiles();
        const files = visible.map((file) => {
          const path = presentation.projectPath(file.path);
          const blobSha256 = layouts.project(
            file.path,
            file.blobSha256,
            targetVersionId(fresh.effectiveSelector),
          );
          if (path === null || !blobSha256) throw notFound();
          return {
            path,
            objectId: identity.object(
              ["link", fresh.grantId],
              share.workspaceId,
              storage.currentFileObjectId({
                workspaceId: share.workspaceId,
                versionId: targetVersionId(fresh.effectiveSelector),
                path: file.path,
              }),
            ),
            blobSha256,
            contentKind: file.contentKind,
            ...(readsAsAccount(fresh.credential)
              ? { access: pathLevel(fresh.effectiveSelector, file.path) }
              : {}),
            ...(requestedFolder !== null && path === `${requestedFolder}/automations.yaml`
              ? {
                  automationSwitchable:
                    pathLevel(fresh.effectiveSelector, file.path) === "edit" &&
                    fresh.effectiveSelector.versionId === null &&
                    (fresh.effectiveSelector.wholeWorkspace === true ||
                      fresh.effectiveSelector.paths.some(
                        (root) =>
                          file.path.slice(0, -"/automations.yaml".length) === root ||
                          file.path.startsWith(`${root}/`),
                      )) &&
                    storage.automationSwitchableFolder(
                      share.workspaceId,
                      file.path.slice(0, -"/automations.yaml".length),
                    ),
                }
              : {}),
          };
        });
        return conditionalLinkJson(request, fresh, {
          ...changed,
          ok: true,
          ...memberReach(fresh),
          effectiveSelector: presentation.selector,
          access: fresh.access,
          subjectName: subjectName(fresh, request, ownerName),
          ...linkChannel(fresh.grantId),
          files,
          nextCursor: snapshot.nextCursor,
          epochLogFloor: snapshot.epochLogFloor,
          ...freshness,
        });
      };
      const response = readsAsAccount(capability.credential) ? storage.readShareTx(read) : read();
      layouts.save();
      // The owner holds no grant to file these under.
      if (capability.credential.kind !== "owner") storage.indexReceivedWorkTargets(observed);
      return response;
    }

    const epochLogFloor = storage.getEpochLogFloor(share.workspaceId);
    if (route.route === "link-log") {
      const url = new URL(request.url);
      const currentOnly = url.searchParams.get("current") === "true";
      if (!currentOnly && !readsAsAccount(capability.credential) && capability.access !== "edit")
        throw notFound();
      const freshRead = () => {
        const fresh = requireFresh();
        if (!currentOnly && !readsAsAccount(fresh.credential) && fresh.access !== "edit")
          throw notFound();
        return fresh;
      };
      const requestedSince = parseCursor(url.searchParams.get("since"));
      const since = Math.max(requestedSince, epochLogFloor);
      const limit = parseLimit(url.searchParams.get("limit"));
      const hold = parseLinkLogHold(url.searchParams.get("hold"));
      let page = filteredLogPage(
        share.workspaceId,
        share.shareId,
        () => freshRead().effectiveSelector,
        since,
        limit,
        "accountless",

        undefined,

        ["link", capability.grantId],
        currentOnly,
        epochLogFloor,
        undefined,
        owner,
      );
      if (
        hold > 0 &&
        page.ops.length === 0 &&
        page.hasMore === false &&
        page.nextCursor === since
      ) {
        const deadlineAtMs = Date.now() + hold;
        let scanSince = since;
        for (;;) {
          freshRead();
          const remainingHoldMs = Math.max(0, deadlineAtMs - Date.now());
          if (remainingHoldMs === 0) break;
          try {
            await discussionActivity.wait(
              linkLogWaitGroup(share.workspaceId),
              `link:${capability.callerKey}`,
              {
                holdMs: remainingHoldMs,
                signal: request.signal,
                shouldPark: () => {
                  try {
                    const currentEpochLogFloor = storage.getEpochLogFloor(share.workspaceId);
                    if (currentEpochLogFloor !== epochLogFloor) return false;
                    const checked = filteredLogPage(
                      share.workspaceId,
                      share.shareId,
                      () => freshRead().effectiveSelector,
                      scanSince,
                      limit,
                      "accountless",

                      undefined,

                      ["link", capability.grantId],
                      currentOnly,
                      currentEpochLogFloor,
                      undefined,
                      owner,
                    );
                    if (checked.ops.length > 0 || checked.hasMore) return false;
                    scanSince = checked.nextCursor;
                    return true;
                  } catch {
                    return false;
                  }
                },
              },
            );
          } catch (error) {
            if (error instanceof DiscussionActivityCapacityError) {
              throw relayError("link_read_rate_limited");
            }
            throw error;
          }

          const currentEpochLogFloor = storage.getEpochLogFloor(share.workspaceId);
          page = filteredLogPage(
            share.workspaceId,
            share.shareId,
            () => freshRead().effectiveSelector,
            Math.max(scanSince, currentEpochLogFloor),
            limit,
            "accountless",

            undefined,

            ["link", capability.grantId],
            currentOnly,
            currentEpochLogFloor,
            undefined,
            owner,
          );
          scanSince = page.nextCursor;
          if (
            page.ops.length > 0 ||
            page.hasMore ||
            currentEpochLogFloor !== epochLogFloor ||
            Date.now() >= deadlineAtMs ||
            request.signal.aborted
          ) {
            freshRead();
            return linkJsonResponse(
              capability,
              {
                ok: true,
                ...page,
                epochLogFloor: currentEpochLogFloor,
              },
              request.signal,
            );
          }
        }
        const currentEpochLogFloor = storage.getEpochLogFloor(share.workspaceId);
        page = filteredLogPage(
          share.workspaceId,
          share.shareId,
          () => freshRead().effectiveSelector,
          Math.max(scanSince, currentEpochLogFloor),
          limit,
          "accountless",

          undefined,

          ["link", capability.grantId],
          currentOnly,
          currentEpochLogFloor,
          undefined,
          owner,
        );
        freshRead();
        return linkJsonResponse(
          capability,
          {
            ok: true,
            ...page,
            epochLogFloor: currentEpochLogFloor,
          },
          request.signal,
        );
      }
      freshRead();
      return linkJsonResponse(
        capability,
        {
          ok: true,
          ...page,
          epochLogFloor,
        },
        request.signal,
      );
    }

    assertSha256(route.sha256);
    // A current file first, then an earlier revision of a file still in the share.
    const blobLookup = (selector: ShareSelector, sha256: string, source: BlobSource) => ({
      workspaceId: share.workspaceId,
      versionId: targetVersionId(selector),
      selectorPaths: selector.paths,
      sha256,
      epochLogFloor,
      visible: (path: string) =>
        matchesSource(
          storage,
          share.workspaceId,
          targetVersionId(selector),
          sha256,
          path,
          source,
        ) && visibleSharePath(selector, path) !== null,
      // Page past hidden folders and files of the other source kind.
      pastHidden: true as const,
    });
    const permitted = (sha: string, source: BlobSource) => {
      if (!owner && storage.largeFiles.holds(share.workspaceId, sha)) return null;
      const current = storage.currentFileBlobByteLength(
        blobLookup(capability.effectiveSelector, sha, source),
      );
      if (current !== null) return { current: true, length: current };
      if (!readsAsAccount(capability.credential) && capability.access !== "edit") return null;
      const previous = linkRevisionByteLength(
        share.workspaceId,
        () => requireFresh().effectiveSelector,
        sha,
        epochLogFloor,
        source,
      );
      return previous === null ? null : { current: false, length: previous };
    };
    const findBlob = () => {
      const ordinary = permitted(route.sha256, owner ? "owner" : "ordinary");
      if (ordinary) return { ...ordinary, source: null };
      if (!owner)
        for (const source of storage.sharedLayoutSources(
          share.workspaceId,
          route.sha256,
          targetVersionId(capability.effectiveSelector),
          readsAsAccount(capability.credential) || capability.access === "edit",
        )) {
          const layout = permitted(source.sha256, "layout");
          if (layout)
            return { current: layout.current, length: source.byteLength, source: source.sha256 };
        }
      return null;
    };
    const allowed = storage.readShareTx(findBlob);
    if (!allowed) throw notFound();
    const { length: byteLength, current, source } = allowed;
    if (!Number.isSafeInteger(byteLength) || byteLength < 0 || byteLength > MAX_BLOB_BYTES) {
      throw notFound();
    }

    const releaseBytes = admitLinkBlobBytes(capability.grantId, byteLength);
    if (!releaseBytes) throw relayError("link_read_rate_limited");
    const settleEgress = linkGrantEgressRateLimiter.reserve(
      capability.grantId,
      byteLength,
      nowMs(),
    );
    if (!settleEgress) {
      releaseBytes();
      throw relayError("link_read_rate_limited");
    }
    let streamOwnsAdmission = false;
    try {
      const blob = source
        ? readSharedLayout(storage.getBlob(share.workspaceId, source), route.sha256)
        : storage.getBlob(share.workspaceId, route.sha256);
      if (!blob || blob.byteLength !== byteLength) throw notFound();
      const fresh = requireFresh();
      if (!current && !readsAsAccount(fresh.credential) && fresh.access !== "edit")
        throw notFound();
      const etag = `"${route.sha256}"`;
      if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) return notModified(etag);
      // An agent's download checks its token before every chunk, so it stops
      // once the token expires or its connection or link ends.
      const guard =
        capability.credential.kind === "agent" || readsAsAccount(capability.credential)
          ? () => {
              requireFresh();
            }
          : undefined;
      const response = respondWithLinkBytes(
        blob,
        capability.shareId,
        capability.grantId,
        releaseBytes,
        settleEgress,
        {
          "content-length": String(byteLength),
          "content-type": "application/octet-stream",
          etag,
          "cache-control": "private, no-cache",
          "x-dohc-content-kind":
            !current || source
              ? "text"
              : (storage.currentFileBlobContentKind(
                  blobLookup(fresh.effectiveSelector, route.sha256, owner ? "owner" : "ordinary"),
                ) ?? "text"),
        },
        guard ? { signal: request.signal, guard } : undefined,
      );
      streamOwnsAdmission = true;
      return response;
    } finally {
      if (!streamOwnsAdmission) {
        releaseBytes();
        settleEgress(0, nowMs());
      }
    }
  };
}
