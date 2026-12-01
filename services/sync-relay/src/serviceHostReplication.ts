import {
  createMentionAccountNameRefresher,
  type LookupUserDisplayNames,
} from "./accountDisplayName";
import { createWorkspaceReplicationRoutes } from "./workspaceReplicationRoutes";
import { createWorkspaceBlobRoutes } from "./workspaceBlobRoutes";
import { createServiceHostFeed } from "./serviceHostFeed";
import { vouchedForFormatTwoNotes } from "./formatTwoVouch";
import type { SyncRelayStorage } from "./storage";
import { errorResponse, notFound } from "./errors";
import type { LogAuthorNameLookup } from "./relayLogInputs";
import type { DiscussionActivityHub } from "./discussionActivity";

/**
 * Replication for a credential this server derived for its own replica.
 * `authorize` answers the workspace owner the credential acts for, or null.
 * With `hostedFeed`, the credential also reads the service host's scoped feed
 * under `/sync/:workspaceId/hosted/`. Credentials never enter an account
 * resolver or share route. A write wakes the workspace's waits through
 * `activity`, the hub every other log route wakes.
 */
export function createServiceHostReplication(options: {
  storage: SyncRelayStorage;
  prefix: string;
  activity: Pick<DiscussionActivityHub, "wakeLog">;
  authorize(input: {
    workspaceId: string;
    bearer: string;
    method: string;
    pathname: string;
  }): string | null;
  // Only the service host principal enables this route.
  hostedFeed?: boolean;
  formatTwoNotes?: boolean;
  // The owner's account name for the history of the hosted feed's edits.
  lookupUserDisplayName?: LogAuthorNameLookup;
  lookupUserDisplayNames?: LookupUserDisplayNames;
}) {
  const recordAuthorDisplayName =
    options.lookupUserDisplayName &&
    (async (userId: string) => {
      const token = options.storage.beginAccountNameLookup();
      try {
        const name = await options.lookupUserDisplayName!(userId);
        options.storage.recordAccountName(userId, name, undefined, token.generation);
        return name;
      } finally {
        token.finish();
      }
    });
  const refreshMentionAccountNames = createMentionAccountNameRefresher({
    storage: options.storage,
    lookupUserDisplayNames: options.lookupUserDisplayNames,
    lookupUserDisplayName: options.lookupUserDisplayName,
  });
  // It passes no session reauthentication, so a held log read answers at once.
  const replication = createWorkspaceReplicationRoutes(
    options.storage,
    Date.now,
    { wakeLog: (workspaceId) => options.activity.wakeLog(workspaceId), wait: async () => {} },
    { watched: () => false },
    recordAuthorDisplayName,
    refreshMentionAccountNames,
  );
  const blobs = createWorkspaceBlobRoutes(options.storage, Date.now);
  const feed = options.hostedFeed
    ? createServiceHostFeed(options.storage, options.activity, options.lookupUserDisplayName)
    : undefined;
  const respond = async (request: Request): Promise<Response> => {
    try {
      const url = new URL(request.url),
        parts = url.pathname.split("/");
      if (parts[1] !== "sync" || parts.length < 4) throw notFound();
      const workspaceId = decodeURIComponent(parts[2]!);
      const authorization = request.headers.get("authorization") ?? "";
      if (!authorization.startsWith(`Bearer ${options.prefix}`) || request.headers.has("cookie"))
        throw notFound();
      const credential = {
        workspaceId,
        bearer: authorization.slice(7),
        method: request.method,
        pathname: url.pathname,
      };
      const ownerUserId = options.authorize(credential);
      if (!ownerUserId) throw notFound();
      const guard = () => {
        request.signal.throwIfAborted();
        if (options.authorize(credential) !== ownerUserId) throw notFound();
      };
      const actor = { userId: ownerUserId };
      if (parts[3] === "hosted") {
        if (!feed) throw notFound();
        let route: string[];
        try {
          route = parts.slice(4).map(decodeURIComponent);
        } catch {
          throw notFound();
        }
        return await feed(request, { workspaceId, route, actor, guard });
      }
      if (parts[3] === "bootstrap")
        return await replication.respondToWorkspaceReplication(
          request,
          { route: "bootstrap", workspaceId },
          actor,
          guard,
        );
      if (parts[3] === "log" && parts.length === 4)
        return await replication.respondToWorkspaceReplication(
          request,
          { route: "log", workspaceId },
          actor,
          guard,
        );
      if (parts[3] === "log" && parts.length === 6)
        return await replication.respondToWorkspaceReplication(
          request,
          {
            route: "log-coordinate",
            workspaceId,
            originId: decodeURIComponent(parts[4]!),
            originSeq: Number(parts[5]),
          },
          actor,
          guard,
        );
      if (parts[3] === "blobs" && parts[4] === "have")
        return await blobs(request, { route: "blob-have", workspaceId }, guard);
      if (parts[3] === "blobs" && parts[4])
        return await blobs(request, { route: "blob", workspaceId, sha256: parts[4] }, guard);
      throw notFound();
    } catch (error) {
      return errorResponse(error);
    }
  };
  return async (request: Request): Promise<Response> => {
    const answer = await respond(request);
    return options.formatTwoNotes ? vouchedForFormatTwoNotes(answer) : answer;
  };
}
