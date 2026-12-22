import { jsonResponse, readBoundedJson, type TokenBucketLimiter } from "@dohc/service-http";
import { parseLiveUpdateIdentifier } from "@dohc/live-session-contract/live-update-admission";
import type { ResolveAccountSession } from "@dohc/workspace-auth/session";
import { DatasetHostError } from "@dohc/app-backend-runtime/dataset-host";
import { readAccountDisplayNames, type LookupUserDisplayName } from "./accountDisplayName";
import { hiddenFile } from "./accountFeed";
import type { RelayDatasetHost } from "./datasetHost";
import { notFound, RelayError } from "./errors";
import { parseWorkspaceId } from "./requestInputs";
import { authorizeShareGrantAction } from "./shareAuthorization";
import { isWorkspaceSelector } from "./shareFilter";
import type { SyncRelayStorage } from "./storage";
import { accountIsFenced } from "./storage/accountDeletion";
import type { StorageContext } from "./storage/context";
import { workspaceAppPage } from "./storage/memberApps";

export const NAMED_APPS_PATH = "/sync/live/named-apps";

const MAX_REQUEST_BYTES = 4096;
export const MAX_APP_PAGES = 20;
const MAX_RETURNED_APPS = 200;
const APP_ROUTE_WORKSPACE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const APP_ROUTE_PUBLICATION_ID = /^[a-f0-9]{64}$/;

export interface NamedBrowserApp {
  publicationId: string;
  name: string;
  kind: "workspace" | "member";
  authorName: string | null;
  url: string;
}

type ServesPublications = Pick<RelayDatasetHost, "servedPublication">;

/** The published app a browser may open now, or null. */
export function browserPublication(
  datasetHost: ServesPublications | undefined,
  auth: Extract<Parameters<ServesPublications["servedPublication"]>[0], { kind: "named" }>,
  publicationId: string,
) {
  if (!datasetHost) return null;
  let served: ReturnType<ServesPublications["servedPublication"]>;
  try {
    served = datasetHost.servedPublication(auth, publicationId);
  } catch (error) {
    if (error instanceof RelayError || error instanceof DatasetHostError) return null;
    throw error;
  }
  if (
    !served ||
    served.local ||
    hiddenFile(served.candidate.appRoot) ||
    served.candidate.capabilities.some((capability) => capability.kind !== "dataset")
  )
    return null;
  return served;
}

/** The address a browser opens a published app at, or null for an ID no address can carry. */
export const browserAppUrl = (workspaceId: string, publicationId: string) =>
  APP_ROUTE_WORKSPACE_ID.test(workspaceId) && APP_ROUTE_PUBLICATION_ID.test(publicationId)
    ? `/s/apps/${workspaceId}/${publicationId}`
    : null;

/**
 * Lists the Workspace Publications and Member apps a signed-in browser user can
 * open in a workspace they own (`workspaceId`) or joined (`grantId`). Only
 * currently reachable apps are returned; inaccessible apps are omitted.
 */
export function createNamedAppsRoute(options: {
  storage: SyncRelayStorage;
  datasetHost: Pick<RelayDatasetHost, "servedPublication"> | undefined;
  resolveAccountSession: ResolveAccountSession;
  lookupUserDisplayName?: LookupUserDisplayName;
  publicOrigin: string;
  hasExchangeKey(request: Request): boolean;
  limiter: TokenBucketLimiter;
  nowMs(): number;
}) {
  const { storage, datasetHost } = options;
  return async (request: Request): Promise<Response> => {
    const cookie = request.headers.get("cookie");
    if (
      request.method !== "POST" ||
      new URL(request.url).search ||
      !cookie ||
      request.headers.has("authorization") ||
      request.headers.get("origin") !== options.publicOrigin ||
      !options.hasExchangeKey(request) ||
      request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
        "application/json"
    ) {
      throw notFound();
    }
    const session = () =>
      options
        .resolveAccountSession(
          new Request(request.url, { headers: { cookie }, signal: request.signal }),
        )
        .catch(() => {
          throw notFound();
        });
    const caller = await session();
    if (caller.clientKind !== "browser" || accountIsFenced(storage, caller.userId)) {
      throw notFound();
    }
    if (!options.limiter.allow(caller.sessionId, options.nowMs())) {
      throw new RelayError(
        "server_busy",
        "This sign-in is asking faster than your server answers. Try again shortly.",
      );
    }
    let body: unknown;
    try {
      body = await readBoundedJson(request, MAX_REQUEST_BYTES, request.signal);
    } catch {
      throw notFound();
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) throw notFound();
    const keys = Object.keys(body);
    if (keys.length !== 1 || (keys[0] !== "grantId" && keys[0] !== "workspaceId")) {
      throw notFound();
    }

    let workspaceId: string;
    let memberGrantId: string | undefined;
    let holds: () => void;
    if (keys[0] === "workspaceId") {
      const raw = (body as Record<string, unknown>).workspaceId;
      try {
        workspaceId = parseWorkspaceId(typeof raw === "string" ? raw : "");
      } catch {
        throw notFound();
      }
      holds = () => {
        if (
          accountIsFenced(storage, caller.userId) ||
          !storage.workspaces.isOwnedBy(workspaceId, caller.userId)
        ) {
          throw notFound();
        }
      };
      holds();
    } else {
      let grantId: string;
      try {
        grantId = parseLiveUpdateIdentifier((body as Record<string, unknown>).grantId);
      } catch {
        throw notFound();
      }
      memberGrantId = grantId;
      const invitation = () => {
        const result = authorizeShareGrantAction({
          storage,
          grantId,
          action: "read",
          principal: { kind: "user", userId: caller.userId },
        });
        if (
          !result.ok ||
          result.grant.principalKind !== "user" ||
          result.grant.principalUserId !== caller.userId ||
          result.grant.parentGrantId !== null ||
          !isWorkspaceSelector(result.effectiveSelector)
        ) {
          throw notFound();
        }
        return result;
      };
      const first = invitation();
      workspaceId = first.share.workspaceId;
      holds = () => {
        const current = invitation();
        if (
          accountIsFenced(storage, caller.userId) ||
          current.share.workspaceId !== workspaceId ||
          current.grant.generation !== first.grant.generation
        ) {
          throw notFound();
        }
      };
    }

    const auth = {
      kind: "named" as const,
      workspaceId,
      userId: caller.userId,
      ...(memberGrantId ? { grantId: memberGrantId } : {}),
    };
    const reachablePublication = (publicationId: string) =>
      browserPublication(datasetHost, auth, publicationId);

    const candidates: Array<{
      publicationId: string;
      name: string;
      kind: "workspace" | "member";
      publisherUserId: string;
    }> = [];

    if (datasetHost && APP_ROUTE_WORKSPACE_ID.test(workspaceId)) {
      const context = storage as StorageContext;
      let cursor: string | null = "w";
      for (let pageIndex = 0; cursor !== null && pageIndex < MAX_APP_PAGES; pageIndex += 1) {
        const page = workspaceAppPage(context, workspaceId, cursor);
        for (const row of page.rows) {
          if (candidates.length >= MAX_RETURNED_APPS) break;
          if (!APP_ROUTE_PUBLICATION_ID.test(row.publicationId)) continue;
          const served = reachablePublication(row.publicationId);
          if (!served) continue;
          const fallbackName =
            served.candidate.appRoot.split("/").at(-1) ?? served.candidate.appRoot;
          candidates.push({
            publicationId: row.publicationId,
            name: row.slug ?? fallbackName,
            kind: row.kind,
            publisherUserId: row.publisherUserId,
          });
        }
        if (candidates.length >= MAX_RETURNED_APPS) break;
        cursor = page.nextCursor;
      }
    }

    const memberAuthorIds = candidates
      .filter((item) => item.kind === "member")
      .map((item) => item.publisherUserId);
    const authorNames = await readAccountDisplayNames(memberAuthorIds, {
      lookupUserDisplayName: options.lookupUserDisplayName,
    });

    // Re-check session, workspace standing, and each candidate's reachability
    // after async display-name lookups so withdrawn or newly unreachable apps
    // are never disclosed.
    const current = await session();
    if (current.sessionId !== caller.sessionId || current.userId !== caller.userId) {
      throw notFound();
    }
    holds();

    const apps: NamedBrowserApp[] = [];
    for (const item of candidates) {
      if (!reachablePublication(item.publicationId)) continue;
      apps.push({
        publicationId: item.publicationId,
        name: item.name,
        kind: item.kind,
        authorName: item.kind === "member" ? (authorNames.get(item.publisherUserId) ?? null) : null,
        url: `/s/apps/${workspaceId}/${item.publicationId}`,
      });
    }

    return jsonResponse({ ok: true, workspaceId, apps }, 200, {
      "cache-control": "private, no-store",
    });
  };
}
