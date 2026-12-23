import {
  decodeWorkspaceResult,
  WORKSPACE_METHOD,
  WorkspaceDaemonRequester,
  type JsonValue,
  type SearchQueryPageParams,
  type SearchResult,
} from "@dohc/workspace-engine-client";
import type {
  EngineWorkspace,
  EngineWorkspaceSessions,
} from "@dohc/workspace-engine-client/daemon";
import type { WorkspaceSearchEngineInput } from "./workspaceSearchOwner";

export interface WorkspaceSearchDaemonReader {
  queryPage(params: SearchQueryPageParams): Promise<JsonValue>;
}

export interface QueryWorkspaceSearchDaemonInput extends Omit<
  WorkspaceSearchEngineInput,
  "isCurrent" | "signal"
> {
  daemon: WorkspaceSearchDaemonReader;
  isCurrent: () => boolean;
}

function utf8ByteOffsetToUtf16(bytes: Buffer, byteOffset: number): number {
  return bytes.subarray(0, Math.min(Math.max(byteOffset, 0), bytes.length)).toString("utf8").length;
}

function rendererSearchResult(result: SearchResult): SearchResult {
  const previewBytes = Buffer.from(result.preview, "utf8");
  return {
    ...result,
    // The Rust search runtime returns UTF-8 byte offsets. The renderer
    // indexes JavaScript strings in UTF-16 code units.
    matchStart: utf8ByteOffsetToUtf16(previewBytes, result.matchStart),
    matchEnd: utf8ByteOffsetToUtf16(previewBytes, result.matchEnd),
  };
}

export async function queryWorkspaceSearchDaemon(
  input: QueryWorkspaceSearchDaemonInput,
): Promise<SearchResult[] | null> {
  const { daemon, isCurrent, ...search } = input;
  const results: SearchResult[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let versionId: string | undefined;
  let restartCount = 0;

  for (;;) {
    if (!isCurrent()) return null;
    const page = decodeWorkspaceResult(
      WORKSPACE_METHOD.searchQueryPage,
      await daemon.queryPage({ ...search, ...(cursor ? { cursor } : {}) }),
    );
    if (!isCurrent()) return null;
    if (page.restartRequired) {
      if (cursor === undefined || page.results.length !== 0 || page.nextCursor !== null) {
        throw new Error("Daemon workspace search returned an invalid restart disposition.");
      }
      restartCount += 1;
      if (restartCount > 3) {
        throw new Error("Daemon workspace search index kept changing between pages.");
      }
      results.length = 0;
      seenCursors.clear();
      cursor = undefined;
      versionId = undefined;
      continue;
    }
    if (versionId !== undefined && page.versionId !== versionId) {
      throw new Error("Daemon workspace search changed active version between pages.");
    }
    versionId = page.versionId;
    results.push(...page.results.map(rendererSearchResult));
    if (results.length > input.limit) {
      throw new Error("Daemon workspace search exceeded its requested result limit.");
    }
    if (page.nextCursor === null) return results;
    if (seenCursors.has(page.nextCursor)) {
      throw new Error("Daemon workspace search pagination did not advance.");
    }
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}

export function createWorkspaceSearchDaemonQuery<Workspace extends EngineWorkspace>(
  sessions: () => EngineWorkspaceSessions | null,
): (workspace: Workspace, input: WorkspaceSearchEngineInput) => Promise<SearchResult[] | null> {
  return async (workspace, { isCurrent, signal, ...search }) => {
    const current = sessions();
    if (!current) {
      throw new Error("Rust engine workspace sessions are unavailable.");
    }
    return await current.run(
      workspace,
      async (binding) => {
        const requester = new WorkspaceDaemonRequester(binding.client);
        return await queryWorkspaceSearchDaemon({
          daemon: {
            queryPage: async (params) =>
              await requester.request(WORKSPACE_METHOD.searchQueryPage, params, {
                workspace: binding.workspace,
                // Frees the daemon's request slot for saves straight away.
                cancelSignal: signal,
              }),
          },
          ...search,
          isCurrent,
        });
      },
      { retryTransportErrors: true },
    );
  };
}
