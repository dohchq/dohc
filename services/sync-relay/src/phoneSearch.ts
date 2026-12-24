import { liveDocumentKindForPath } from "@dohc/workspace-contracts/live-documents";
import type { WorkspaceSearchResult } from "@dohc/workspace-contracts/retrieval";
import { asRecord } from "@dohc/workspace-core";
import { DaemonRefusalError, VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { EngineRequestError } from "@dohc/workspace-engine-client/daemon";
import { currentAccountFeedCursor, pathShown } from "./accountFeed";
import { badRequest } from "./errors";
import { untilAborted } from "./namedLiveFrameHost";
import { pathCollisionKey } from "./pathCollisionKey";
import type { CopyVisitor, ServerCopies } from "./serverCopies";
import type { SyncRelayStorage } from "./storage";

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const MAX_PREFIXES = 512;
const PREFIX_BUDGET_MS = 8_000;

export interface PhoneSearchHit {
  readonly path: string;
  readonly title: string;
  readonly snippet: string;
}

export interface PhoneSearchResult {
  readonly ok: true;
  readonly results: readonly PhoneSearchHit[];
  readonly indexBuilding: boolean;
  readonly truncated: boolean;
  readonly complete: boolean;
}

export interface PhoneSearchFiles {
  getActiveVersion(input: { workspaceId: string }): Promise<{ id: string } | null>;
  listTextFileMetadata(input: {
    workspaceId: string;
    versionId: string;
  }): Promise<readonly { path: string }[]>;
  retrieveWorkspace(input: {
    query: string;
    surfaces: ["page"];
    pathPrefix?: string;
    includeNeighbors: false;
    limit: number;
  }): Promise<WorkspaceSearchResult>;
}

/** The query has no letter or number for the index to look for. */
export class SearchNeedsTextError extends Error {}

const isInvalidQuery = (e: unknown) =>
  (e instanceof DaemonRefusalError && e.wireCode === "INVALID_PARAMS") ||
  (e instanceof EngineRequestError && e.wireError?.code === "INVALID_PARAMS");

const isMarkdownPage = (path: string) => liveDocumentKindForPath(path) === "richdoc";
const pageShown = (path: string) => isMarkdownPage(path) && pathShown(path);

function visiblePrefixes(
  allPaths: readonly string[],
  visiblePages: readonly string[],
  query: string,
): string[] {
  const blocked = new Set<string>();
  const blockAncestors = (foldedPath: string) => {
    let slash = foldedPath.lastIndexOf("/");
    while (slash > 0) {
      blocked.add(foldedPath.slice(0, slash));
      slash = foldedPath.lastIndexOf("/", slash - 1);
    }
  };
  for (const path of allPaths) {
    if (!isMarkdownPage(path)) blockAncestors(pathCollisionKey(path));
  }
  const folders = new Set<string>();
  const files = new Set<string>();
  for (const path of visiblePages) {
    const parts = path.split("/");
    let clean: string | null = null;
    for (let i = 1; i < parts.length; i += 1) {
      const dir = parts.slice(0, i).join("/");
      const folded = pathCollisionKey(dir);
      if (!blocked.has(folded)) {
        clean = dir;
        break;
      }
    }
    if (clean !== null) folders.add(clean);
    else files.add(path);
  }
  const tokens = query.toLowerCase().split(/\s+/u).filter(Boolean);
  const rank = (p: string) => (tokens.some((t) => p.toLowerCase().includes(t)) ? 0 : 1);
  return [
    ...[...folders].sort(),
    ...[...files].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b)),
  ];
}

export function parsePhoneSearchArgs(args: unknown): { query: string; limit: number } {
  const record = asRecord(args);
  if (!record || Object.keys(record).some((k) => k !== "query" && k !== "limit"))
    throw badRequest("the arguments do not fit searchWorkspace");
  const query = typeof record.query === "string" ? record.query.trim() : "";
  const limit = record.limit === undefined ? DEFAULT_LIMIT : record.limit;
  if (
    !query ||
    query.length > 512 ||
    typeof limit !== "number" ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > MAX_LIMIT
  )
    throw badRequest("the arguments do not fit searchWorkspace");
  return { query, limit };
}

export async function searchWorkspacePages(
  files: PhoneSearchFiles,
  input: {
    workspaceId: string;
    query: string;
    limit: number;
    signal: AbortSignal;
    nowMs?: () => number;
    /** Filled with the object each result's passage came from. */
    objectIds?: Map<string, string>;
    /** Throws `SearchNeedsTextError` where the phone gets an empty answer. */
    refuseTextless?: boolean;
  },
): Promise<PhoneSearchResult> {
  const { workspaceId, query, limit, signal } = input;
  const nowMs = input.nowMs ?? Date.now;
  const startedMs = nowMs();
  let cachedPaths: readonly string[] | null = null;
  const loadPaths = async () => {
    if (cachedPaths !== null) return cachedPaths;
    const version = await files.getActiveVersion({ workspaceId });
    cachedPaths = version
      ? (await files.listTextFileMetadata({ workspaceId, versionId: version.id })).map(
          (f) => f.path,
        )
      : [];
    return cachedPaths;
  };
  const run = async (pathPrefix?: string): Promise<WorkspaceSearchResult | null> => {
    signal.throwIfAborted();
    try {
      return await files.retrieveWorkspace({
        query,
        surfaces: ["page"],
        ...(pathPrefix === undefined ? {} : { pathPrefix }),
        includeNeighbors: false,
        limit: MAX_LIMIT,
      });
    } catch (error) {
      if (isInvalidQuery(error)) return null;
      throw error;
    }
  };
  const byPath = new Map<string, { hit: PhoneSearchHit; terms: number; rank: number }>();
  let indexBuilding = false,
    anyTruncated = false,
    allComplete = true,
    prefixCapped = false,
    droppedNonMd = false;
  const collect = (raw: WorkspaceSearchResult) => {
    indexBuilding ||= raw.indexBuilding;
    anyTruncated ||= raw.truncated;
    allComplete &&= raw.complete;
    for (const [rank, hit] of raw.results.entries()) {
      if (hit.kind !== "page" || typeof hit.path !== "string" || hit.path === "") continue;
      if (!isMarkdownPage(hit.path)) {
        droppedNonMd = true;
        continue;
      }
      const { path, title, snippet } = hit;
      if (!pathShown(path)) continue;
      const next = {
        hit: { path, title, snippet },
        terms: hit.matchedTerms.length,
        rank,
      };
      const prev = byPath.get(hit.path);
      if (
        prev &&
        (next.terms < prev.terms || (next.terms === prev.terms && next.rank >= prev.rank))
      )
        continue;
      byPath.set(path, next);
      if (hit.objectId) input.objectIds?.set(path, hit.objectId);
      else input.objectIds?.delete(path);
    }
  };
  const runScoped = async (allPaths: readonly string[], visible: readonly string[]) => {
    anyTruncated = false;
    allComplete = true;
    const prefixes = visiblePrefixes(allPaths, visible, query);
    let ran = 0;
    for (const prefix of prefixes) {
      if (ran >= MAX_PREFIXES || nowMs() - startedMs >= PREFIX_BUDGET_MS) {
        prefixCapped = true;
        break;
      }
      const raw = await run(prefix);
      // A folder the engine would not search leaves the answer short.
      if (raw) collect(raw);
      else allComplete = false;
      ran += 1;
    }
  };
  let scoped = false;
  const raw = await run();
  if (raw) collect(raw);
  else if (input.refuseTextless) throw new SearchNeedsTextError();
  const crowded =
    raw !== null &&
    (raw.truncated || raw.results.length >= MAX_LIMIT) &&
    byPath.size < limit &&
    droppedNonMd;
  if (crowded) {
    const allPaths = await loadPaths();
    const visible = allPaths.filter(pageShown);
    if (visible.length > 0) {
      scoped = true;
      await runScoped(allPaths, visible);
    }
  }
  const ordered = scoped
    ? [...byPath.values()].sort(
        (a, b) => b.terms - a.terms || a.rank - b.rank || a.hit.path.localeCompare(b.hit.path),
      )
    : [...byPath.values()];
  const truncated = ordered.length > limit || prefixCapped || anyTruncated;
  return {
    ok: true,
    results: ordered.slice(0, limit).map((entry) => entry.hit),
    indexBuilding,
    truncated,
    complete: !indexBuilding && !truncated && allComplete,
  };
}

export async function runPhoneSearch(
  server: { storage: SyncRelayStorage; copies: ServerCopies },
  input: {
    owner: string;
    workspaceId: string;
    args: unknown;
    visitor: Extract<CopyVisitor, { reason: "account" }>;
    authorize(): Promise<void>;
    /** For a browser: which results still open. It runs with nothing awaited after the last `authorize`. */
    opens?(): (path: string, objectId: string | undefined) => boolean;
  },
): Promise<{ result: PhoneSearchResult; cursor: string }> {
  const { query, limit } = parsePhoneSearchArgs(input.args);
  const { signal } = input.visitor;
  const authorize = () => untilAborted(input.authorize(), signal);
  return await server.copies.withServerCopy(
    input.owner,
    input.workspaceId,
    input.visitor,
    async (replica) => {
      await authorize();
      const cursor = currentAccountFeedCursor(server.storage, input.workspaceId);
      await replica.sync(signal);
      await authorize();
      const files = new VersionedLiveAdapter(replica.client, replica.workspace, {
        workspaceId: input.workspaceId,
      });
      const objectIds = new Map<string, string>();
      const found = await untilAborted(
        searchWorkspacePages(files, {
          workspaceId: input.workspaceId,
          query,
          limit,
          signal,
          objectIds,
          refuseTextless: input.opens !== undefined,
        }),
        signal,
      );
      await authorize();
      const opens = input.opens?.();
      const results = opens
        ? found.results.filter(({ path }) => opens(path, objectIds.get(path)))
        : found.results;
      const result =
        results.length === found.results.length ? found : { ...found, results, complete: false };
      server.copies.hold(input.visitor.userId, input.workspaceId);
      return { result, cursor };
    },
  );
}
