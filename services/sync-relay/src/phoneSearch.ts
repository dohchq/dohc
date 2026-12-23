import { posix } from "node:path";
import { liveDocumentKindForPath } from "@dohc/workspace-contracts/live-documents";
import type { WorkspaceSearchResult } from "@dohc/workspace-contracts/retrieval";
import { asRecord } from "@dohc/workspace-core";
import { DaemonRefusalError, VersionedLiveAdapter } from "@dohc/workspace-engine-client";
import { EngineRequestError } from "@dohc/workspace-engine-client/daemon";
import { currentAccountFeedCursor } from "./accountFeed";
import { badRequest } from "./errors";
import { untilAborted } from "./namedLiveFrameHost";
import { pathCollisionKey } from "./pathCollisionKey";
import { pathShown, type PhoneMember } from "./phoneMember";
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

const isInvalidQuery = (e: unknown) =>
  (e instanceof DaemonRefusalError && e.wireCode === "INVALID_PARAMS") ||
  (e instanceof EngineRequestError && e.wireError?.code === "INVALID_PARAMS");

const hasFolderRules = (m: PhoneMember) =>
  m.selector.reach.folderLevel("") === null || m.selector.reach.evaluated.rules.length > 0;

const isMarkdownPage = (path: string) => liveDocumentKindForPath(path) === "richdoc";
const pageShown = (member: PhoneMember | null, path: string) =>
  isMarkdownPage(path) && pathShown(member, path);

function visiblePrefixes(
  allPaths: readonly string[],
  visiblePages: readonly string[],
  member: PhoneMember | null,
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
  if (member) {
    for (const [folder] of member.selector.reach.evaluated.rules) {
      const folded = pathCollisionKey(folder);
      if (folded) blockAncestors(folded);
    }
  }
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
      if (
        (member === null || member.selector.reach.folderLevel(dir) !== null) &&
        !blocked.has(folded)
      ) {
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

type LayoutHistory = Pick<
  SyncRelayStorage,
  "wasLayout" | "isLayoutRevision" | "objectMoment" | "objectIdAtPathInVersion"
>;

/**
 * A page as a Member's search shows it. A canvas layout is not a page, wherever it has moved. A
 * file that has been one shows only its name, since the index can still hold its earlier text.
 */
function memberHit(
  storage: LayoutHistory,
  workspaceId: string,
  versionId: string,
  hit: { path: string; objectId?: string; title: string; snippet: string },
): PhoneSearchHit | null {
  const { path, title, snippet } = hit;
  const objectId =
    hit.objectId ?? storage.objectIdAtPathInVersion({ workspaceId, versionId, path });
  if (objectId === undefined || !storage.wasLayout(workspaceId, objectId))
    return { path, title, snippet };
  const sha256 = storage.objectMoment({ workspaceId, objectId, versionId })?.blobSha256;
  if (!sha256 || storage.isLayoutRevision(workspaceId, objectId, sha256)) return null;
  return { path, title: posix.basename(path, posix.extname(path)), snippet: "" };
}

export async function searchWorkspacePages(
  files: PhoneSearchFiles,
  input: {
    workspaceId: string;
    query: string;
    limit: number;
    member: PhoneMember | null;
    storage: LayoutHistory;
    signal: AbortSignal;
    nowMs?: () => number;
  },
): Promise<PhoneSearchResult> {
  const { workspaceId, query, limit, member, signal } = input;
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
    dropped = false,
    droppedNonMd = false;
  const collect = (raw: WorkspaceSearchResult | null) => {
    if (!raw) return;
    indexBuilding ||= raw.indexBuilding;
    anyTruncated ||= raw.truncated;
    allComplete &&= raw.complete;
    for (const [rank, hit] of raw.results.entries()) {
      if (hit.kind !== "page" || typeof hit.path !== "string" || hit.path === "") {
        dropped = true;
        continue;
      }
      if (!isMarkdownPage(hit.path)) {
        dropped = true;
        droppedNonMd = true;
        continue;
      }
      const { path, title, snippet, objectId } = hit;
      const shown = !pathShown(member, path)
        ? null
        : member === null
          ? { path, title, snippet }
          : memberHit(input.storage, workspaceId, raw.versionId, {
              path,
              title,
              snippet,
              ...(objectId ? { objectId } : {}),
            });
      if (!shown) {
        dropped = true;
        continue;
      }
      const next = {
        hit: shown,
        terms: hit.matchedTerms.length,
        rank,
      };
      const prev = byPath.get(hit.path);
      if (!prev || next.terms > prev.terms || (next.terms === prev.terms && next.rank < prev.rank))
        byPath.set(hit.path, next);
    }
  };
  const runScoped = async (allPaths: readonly string[], visible: readonly string[]) => {
    anyTruncated = false;
    allComplete = true;
    dropped = false;
    const prefixes = visiblePrefixes(allPaths, visible, member, query);
    let ran = 0;
    for (const prefix of prefixes) {
      if (ran >= MAX_PREFIXES || nowMs() - startedMs >= PREFIX_BUDGET_MS) {
        prefixCapped = true;
        break;
      }
      collect(await run(prefix));
      ran += 1;
    }
  };
  const restricted = member !== null && hasFolderRules(member);
  let scoped = restricted;
  if (restricted) {
    const allPaths = await loadPaths();
    const visible = allPaths.filter((p) => pageShown(member, p));
    if (visible.length === 0)
      return { ok: true, results: [], indexBuilding: false, truncated: false, complete: true };
    await runScoped(allPaths, visible);
  } else {
    const raw = await run();
    collect(raw);
    const crowded =
      raw !== null &&
      (raw.truncated || raw.results.length >= MAX_LIMIT) &&
      byPath.size < limit &&
      (droppedNonMd || (member !== null && dropped));
    if (crowded) {
      const allPaths = await loadPaths();
      const visible = allPaths.filter((p) => pageShown(member, p));
      if (visible.length > 0) {
        scoped = true;
        await runScoped(allPaths, visible);
      }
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
    member: PhoneMember | null;
    workspaceId: string;
    args: unknown;
    visitor: Extract<CopyVisitor, { reason: "account" }>;
    authorize(): Promise<void>;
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
      const cursor = currentAccountFeedCursor(server.storage, input.workspaceId, input.member);
      await replica.sync(signal);
      await authorize();
      const files = new VersionedLiveAdapter(replica.client, replica.workspace, {
        workspaceId: input.workspaceId,
      });
      const result = await untilAborted(
        searchWorkspacePages(files, {
          workspaceId: input.workspaceId,
          query,
          limit,
          member: input.member,
          storage: server.storage,
          signal,
        }),
        signal,
      );
      await authorize();
      server.copies.hold(input.visitor.userId, input.workspaceId);
      return { result, cursor };
    },
  );
}
