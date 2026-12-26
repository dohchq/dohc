import { type SearchResult } from "@dohc/workspace-engine-client";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CHANNELS } from "../ipc/channels";
import type { SearchBatch, WorkspaceSearchRequest } from "./workspaceSearch";
import { WorkspaceSearchOwner, type WorkspaceSearchEngineInput } from "./workspaceSearchOwner";
import { deferred } from "../testing/deferred";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true })));
});

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "dohc-search-owner-"));
  roots.push(root);
  await mkdir(join(root, ".dohc"));
  return root;
}

interface FakeStart {
  ownerId: number;
  searchId: string;
  request: WorkspaceSearchRequest;
  onBatch(batch: SearchBatch): void;
  signal: AbortSignal;
  isCurrent(): boolean;
  allowPath?: (path: string) => boolean;
  cancel: ReturnType<typeof vi.fn<() => Promise<void>>>;
}

function createFakeRegistry() {
  const starts: FakeStart[] = [];
  return {
    starts,
    adapter: {
      async startSearch(
        ownerId: number,
        _rootPath: string,
        searchId: string,
        request: WorkspaceSearchRequest,
        onBatch: (batch: SearchBatch) => void,
        options: {
          signal: AbortSignal;
          isCurrent: () => boolean;
          allowPath?: (path: string) => boolean;
        },
      ) {
        const cancel = vi.fn(async () => undefined);
        starts.push({
          ownerId,
          searchId,
          request,
          onBatch,
          ...options,
          cancel,
        });
        return {
          settled: new Promise<void>(() => undefined),
          cancel,
        };
      },
      cancel: vi.fn(async () => undefined),
      disposeOwner: vi.fn(async () => undefined),
      killAll: vi.fn(async () => undefined),
    },
  };
}

function createSender(id: number) {
  return { id, isDestroyed: () => false, send: vi.fn() };
}

function searchPayload(searchId: string, query = searchId) {
  return {
    workspaceId: "workspace-1",
    searchId,
    query,
  };
}

function authority<
  Workspace extends {
    workspaceId: string;
    rootPath: string;
    shareMounts?: unknown;
  },
>(workspace: Workspace, isCurrent: () => boolean = () => true) {
  const controller = new AbortController();
  return {
    workspace,
    signal: controller.signal,
    isCurrent: () => !controller.signal.aborted && isCurrent(),
  };
}

function engineResult(path: string): SearchResult {
  return {
    surface: "file",
    path,
    title: path,
    line: 1,
    preview: "needle",
    matchStart: 0,
    matchEnd: 6,
    threadId: null,
    objectId: path,
  };
}

function expectStopped(search: Promise<unknown>): Promise<void> {
  return expect(search).rejects.toThrow(
    "Workspace search stopped because it is no longer current.",
  );
}

describe("WorkspaceSearchOwner", () => {
  it.each([50, 51])(
    "reports truncation only if an extra match exists (%i matches)",
    async (count) => {
      const rootPath = await makeRoot();
      const sender = createSender(1);
      const owner = new WorkspaceSearchOwner({
        searchRegistry: createFakeRegistry().adapter,
        prepareOwnedSearch: async () => ({ allowPath: () => true }),
        engineCaptureFor: () => ({ flush: async () => undefined }),
        queryEngine: async (_, { limit }) =>
          Array.from({ length: Math.min(limit, count) }, (_, index) => engineResult(index + ".md")),
        logError: vi.fn(),
      });
      await owner.start(
        sender,
        authority({ workspaceId: "workspace-1", rootPath }),
        searchPayload("many"),
      );
      expect(sender.send.mock.calls[0]![1].entries).toHaveLength(50);
      expect(sender.send.mock.calls[0]![1].limitHit).toBe(count > 50);
    },
  );

  it("rejects when workspace authority changes during the daemon query", async () => {
    const rootPath = await makeRoot();
    const result = deferred<SearchResult[]>();
    const queryStarted = deferred<void>();
    const registry = createFakeRegistry();
    let workspaceIsCurrent = true;
    const owner = new WorkspaceSearchOwner({
      searchRegistry: registry.adapter,
      prepareOwnedSearch: async () => ({ allowPath: () => true }),
      engineCaptureFor: () => ({ flush: async () => undefined }),
      queryEngine: async () => {
        queryStarted.resolve();
        return await result.promise;
      },
      logError: vi.fn(),
    });
    const sender = createSender(10);
    const pending = owner.start(
      sender,
      authority({ workspaceId: "workspace-1", rootPath }, () => workspaceIsCurrent),
      searchPayload("workspace-changed"),
    );
    await queryStarted.promise;

    workspaceIsCurrent = false;
    result.resolve([engineResult("late.md")]);
    await expectStopped(pending);

    expect(sender.send).not.toHaveBeenCalled();
    expect(registry.starts).toEqual([]);
  });

  it("fails closed when a workspace policy file cannot be parsed", async () => {
    const rootPath = await makeRoot();
    await writeFile(join(rootPath, ".dohc", "files.toml"), "[[files]\n");
    const registry = createFakeRegistry();
    const queryEngine = vi.fn(
      async (_workspace: unknown, _input: WorkspaceSearchEngineInput) => [],
    );
    const owner = new WorkspaceSearchOwner({
      searchRegistry: registry.adapter,
      prepareOwnedSearch: async () => ({ allowPath: () => true }),
      engineCaptureFor: () => ({ flush: async () => undefined }),
      queryEngine,
      logError: vi.fn(),
    });
    const sender = createSender(5);

    await owner.start(
      sender,
      authority({ workspaceId: "workspace-1", rootPath }),
      searchPayload("blocked"),
    );

    expect(queryEngine).not.toHaveBeenCalled();
    expect(registry.starts).toEqual([]);
    expect(sender.send).toHaveBeenCalledWith(
      CHANNELS.searchResults,
      expect.objectContaining({
        searchId: "blocked",
        entries: [],
        done: true,
        notice: expect.stringContaining("Fix the policy file"),
      }),
    );
  });
});
