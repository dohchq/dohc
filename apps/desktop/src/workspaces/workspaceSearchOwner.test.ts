import { DaemonRefusalError, type SearchResult } from "@dohc/workspace-engine-client";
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
  attachmentId: symbol;
  signal: AbortSignal;
  isCurrent(): boolean;
  allowPath?: (path: string) => boolean;
  cancel: ReturnType<typeof vi.fn<() => Promise<void>>>;
}

function createFakeRegistry(onStart?: (start: FakeStart) => Promise<void>) {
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
          attachmentId: symbol;
          signal: AbortSignal;
          isCurrent: () => boolean;
          allowPath?: (path: string) => boolean;
        },
      ) {
        const cancel = vi.fn(async () => undefined);
        const next = {
          ownerId,
          searchId,
          request,
          onBatch,
          ...options,
          cancel,
        };
        starts.push(next);
        await onStart?.(next);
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
  let isDestroyed = false;
  return {
    id,
    isDestroyed: () => isDestroyed,
    send: vi.fn(),
    destroy() {
      isDestroyed = true;
    },
  };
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
    attachmentId: Symbol(workspace.workspaceId),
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

const readablePolicy = {
  filesPolicy: null,
  visibilityPolicy: null,
  errors: [],
  unreadable: [],
};

function expectStopped(search: Promise<unknown>): Promise<void> {
  return expect(search).rejects.toThrow(
    "Workspace search stopped because it is no longer current.",
  );
}

describe("WorkspaceSearchOwner", () => {
  it("waits for the replaced exact child before starting its successor", async () => {
    const rootPath = await makeRoot();
    const firstCancelled = deferred<void>();
    const cancelStarted = deferred<void>();
    const starts: string[] = [];
    const owner = new WorkspaceSearchOwner({
      searchRegistry: {
        async startSearch(_ownerId, _rootPath, searchId) {
          starts.push(searchId);
          return {
            settled: new Promise<void>(() => undefined),
            cancel: async () => {
              if (searchId === "first") {
                cancelStarted.resolve();
                await firstCancelled.promise;
              }
            },
          };
        },
        cancel: vi.fn(async () => undefined),
        disposeOwner: vi.fn(async () => undefined),
        killAll: vi.fn(async () => undefined),
      },
      prepareOwnedSearch: async () => ({ allowPath: () => true }),
      engineCaptureFor: () => null,
      queryEngine: vi.fn(async () => []),
      logError: vi.fn(),
    });
    const sender = createSender(31);
    const workspace = { workspaceId: "workspace-1", rootPath };
    await owner.start(sender, authority(workspace), searchPayload("first"));

    const replacement = owner.start(sender, authority(workspace), searchPayload("second"));
    await cancelStarted.promise;
    expect(starts).toEqual(["first"]);

    firstCancelled.resolve();
    await replacement;
    expect(starts).toEqual(["first", "second"]);
  });

  it("rejects a replaced engine search without emitting or starting its late mount pass", async () => {
    const rootPath = await makeRoot();
    const oldResult = deferred<SearchResult[]>();
    const oldQueryStarted = deferred<void>();
    const registry = createFakeRegistry();
    const owner = new WorkspaceSearchOwner({
      searchRegistry: registry.adapter,
      prepareOwnedSearch: async () => ({ allowPath: () => true }),
      engineCaptureFor: () => ({ flush: async () => undefined }),
      queryEngine: async (_workspace, input) => {
        if (input.query === "old") {
          oldQueryStarted.resolve();
          return await oldResult.promise;
        }
        return [engineResult("new.md")];
      },
      logError: vi.fn(),
    });
    const workspace = {
      workspaceId: "workspace-1",
      rootPath,
      shareMounts: [
        {
          shareId: "11111111-1111-4111-8111-111111111111",
          label: "alex",
        },
      ],
    };
    const sender = createSender(1);

    const oldSearch = owner.start(sender, authority(workspace), searchPayload("old"));
    await oldQueryStarted.promise;
    await owner.start(sender, authority(workspace), searchPayload("new"));
    const oldStopped = expectStopped(oldSearch);
    oldResult.resolve([engineResult("old.md")]);
    await oldStopped;

    expect(registry.adapter.cancel).toHaveBeenCalledWith(1, "old");
    expect(registry.starts.map((start) => start.searchId)).toEqual(["new"]);
    expect(sender.send).toHaveBeenCalledTimes(1);
    expect(sender.send).toHaveBeenCalledWith(
      CHANNELS.searchResults,
      expect.objectContaining({
        searchId: "new",
        entries: [expect.objectContaining({ path: "new.md" })],
        done: false,
      }),
    );
  });

  it("explains a refused pattern in place and skips the shared-folder pass", async () => {
    const rootPath = await makeRoot();
    const registry = createFakeRegistry();
    const owner = new WorkspaceSearchOwner({
      searchRegistry: registry.adapter,
      prepareOwnedSearch: async () => ({ allowPath: () => true }),
      engineCaptureFor: () => ({ flush: async () => undefined }),
      readEnginePolicy: async () => readablePolicy,
      queryEngine: async () => {
        throw new DaemonRefusalError(
          { code: "INVALID_PARAMS", message: "invalid-search-pattern", retry: "no" },
          null,
        );
      },
      logError: vi.fn(),
    });
    const sender = createSender(1);
    const workspace = {
      workspaceId: "workspace-1",
      rootPath,
      shareMounts: [{ shareId: "11111111-1111-4111-8111-111111111111", label: "alex" }],
    };

    await owner.start(sender, authority(workspace), {
      ...searchPayload("bad", "a("),
      regex: true,
    });

    expect(registry.starts).toEqual([]);
    expect(sender.send).toHaveBeenCalledTimes(1);
    expect(sender.send).toHaveBeenCalledWith(CHANNELS.searchResults, {
      searchId: "bad",
      entries: [],
      done: true,
      limitHit: false,
      notice: expect.stringContaining("regular expression or file filter"),
    });
  });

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

  it("cancels only the named sender's current search and drops late batches", async () => {
    const rootPath = await makeRoot();
    const registry = createFakeRegistry();
    const owner = new WorkspaceSearchOwner({
      searchRegistry: registry.adapter,
      prepareOwnedSearch: async () => ({ allowPath: () => true }),
      engineCaptureFor: () => null,
      queryEngine: vi.fn(async () => []),
      logError: vi.fn(),
    });
    const workspace = { workspaceId: "workspace-1", rootPath };
    const first = createSender(1);
    const second = createSender(2);
    await owner.start(first, authority(workspace), searchPayload("shared-id"));
    await owner.start(second, authority(workspace), searchPayload("shared-id"));

    await owner.cancel(first.id, "shared-id");
    const batch: SearchBatch = {
      searchId: "shared-id",
      entries: [],
      done: true,
      limitHit: false,
    };
    registry.starts[0]?.onBatch(batch);
    registry.starts[1]?.onBatch(batch);

    expect(registry.starts[0]?.cancel).toHaveBeenCalledOnce();
    expect(first.send).not.toHaveBeenCalled();
    expect(second.send).toHaveBeenCalledWith(CHANNELS.searchResults, batch);
  });

  it("invalidates pending and active work through central sender disposal", async () => {
    const rootPath = await makeRoot();
    const registry = createFakeRegistry();
    const owner = new WorkspaceSearchOwner({
      searchRegistry: registry.adapter,
      prepareOwnedSearch: async () => ({ allowPath: () => true }),
      engineCaptureFor: () => null,
      queryEngine: vi.fn(async () => []),
      logError: vi.fn(),
    });
    const workspace = { workspaceId: "workspace-1", rootPath };
    const destroyed = createSender(3);
    await owner.start(destroyed, authority(workspace), searchPayload("destroyed"));
    destroyed.destroy();
    await owner.disposeSender(destroyed.id);
    registry.starts[0]?.onBatch({
      searchId: "destroyed",
      entries: [],
      done: true,
      limitHit: false,
    });

    expect(registry.adapter.disposeOwner).toHaveBeenCalledWith(3);
    expect(destroyed.send).not.toHaveBeenCalled();

    const disposed = createSender(4);
    await owner.start(disposed, authority(workspace), searchPayload("disposed"));
    await owner.dispose();
    registry.starts[1]?.onBatch({
      searchId: "disposed",
      entries: [],
      done: true,
      limitHit: false,
    });

    expect(registry.adapter.killAll).toHaveBeenCalledTimes(1);
    expect(disposed.send).not.toHaveBeenCalled();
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

  it("ignores damaged mount records and validates every ripgrep batch", async () => {
    const rootPath = await makeRoot();
    const registry = createFakeRegistry();
    const logError = vi.fn();
    let engineBacked = true;
    const owner = new WorkspaceSearchOwner({
      searchRegistry: registry.adapter,
      prepareOwnedSearch: async () => ({ allowPath: () => true }),
      engineCaptureFor: () => (engineBacked ? { flush: async () => undefined } : null),
      queryEngine: vi.fn(async () => []),
      logError,
    });
    const sender = createSender(6);
    await owner.start(
      sender,
      authority({
        workspaceId: "workspace-1",
        rootPath,
        shareMounts: [
          {
            shareId: "11111111-1111-4111-8111-111111111111",
            label: "duplicate",
          },
          {
            shareId: "22222222-2222-4222-8222-222222222222",
            label: "duplicate",
          },
        ],
      }),
      searchPayload("damaged"),
    );

    expect(registry.starts).toEqual([]);
    expect(sender.send).toHaveBeenCalledWith(
      CHANNELS.searchResults,
      expect.objectContaining({ searchId: "damaged", done: true }),
    );

    engineBacked = false;
    const ripgrepSender = createSender(7);
    await owner.start(
      ripgrepSender,
      authority({ workspaceId: "workspace-1", rootPath }),
      searchPayload("invalid-batch"),
    );
    registry.starts[0]?.onBatch({
      searchId: "invalid-batch",
      entries: [
        {
          path: "notes.md",
          line: 0,
          column: 1,
          preview: "needle",
          matchStart: 0,
          matchEnd: 6,
        },
      ],
      done: true,
      limitHit: false,
    });

    expect(ripgrepSender.send).toHaveBeenCalledWith(CHANNELS.searchResults, {
      searchId: "invalid-batch",
      entries: [],
      done: true,
      limitHit: false,
    });
    expect(logError).toHaveBeenCalledWith(
      "Workspace search dropped an invalid ripgrep batch.",
      expect.anything(),
    );
  });

  it("never lets a ripgrep batch settle a different request identity", async () => {
    const rootPath = await makeRoot();
    const registry = createFakeRegistry();
    const logError = vi.fn();
    const owner = new WorkspaceSearchOwner({
      searchRegistry: registry.adapter,
      prepareOwnedSearch: async () => ({ allowPath: () => true }),
      engineCaptureFor: () => null,
      queryEngine: vi.fn(async () => []),
      logError,
    });
    const sender = createSender(22);

    await owner.start(
      sender,
      authority({ workspaceId: "workspace-1", rootPath }),
      searchPayload("owned-id"),
    );
    registry.starts[0]?.onBatch({
      searchId: "different-id",
      entries: [],
      done: true,
      limitHit: false,
    });

    expect(sender.send).not.toHaveBeenCalled();
    expect(logError).toHaveBeenCalledWith(
      "Workspace search dropped a ripgrep batch with the wrong request identity.",
    );

    registry.starts[0]?.onBatch({
      searchId: "owned-id",
      entries: [],
      done: true,
      limitHit: false,
    });

    expect(sender.send).toHaveBeenCalledExactlyOnceWith(CHANNELS.searchResults, {
      searchId: "owned-id",
      entries: [],
      done: true,
      limitHit: false,
    });
  });
});
