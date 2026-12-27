import { type SearchResult } from "@dohc/workspace-engine-client";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CHANNELS } from "../ipc/channels";
import { WorkspaceSearchOwner } from "./workspaceSearchOwner";
import { deferred } from "../testing/deferred";
import { createTestScratch } from "./testTemp";

async function makeRoot(): Promise<string> {
  const root = await createTestScratch("dohc-search-owner-");
  await mkdir(join(root, ".dohc"));
  return root;
}

function createFakeRegistry() {
  return {
    startSearch: vi.fn(async () => null),
    cancel: vi.fn(async () => undefined),
    disposeOwner: vi.fn(async () => undefined),
    killAll: vi.fn(async () => undefined),
  };
}

function createSender(id: number) {
  return { id, isDestroyed: () => false, send: vi.fn() };
}

function searchPayload(searchId: string) {
  return { workspaceId: "workspace-1", searchId, query: searchId };
}

function authority(rootPath: string, isCurrent = () => true) {
  return {
    workspace: { workspaceId: "workspace-1", rootPath },
    signal: new AbortController().signal,
    isCurrent,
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

describe("WorkspaceSearchOwner", () => {
  it.each([50, 51])(
    "reports truncation only if an extra match exists (%i matches)",
    async (count) => {
      const rootPath = await makeRoot();
      const sender = createSender(1);
      const owner = new WorkspaceSearchOwner({
        searchRegistry: createFakeRegistry(),
        prepareOwnedSearch: async () => ({ allowPath: () => true }),
        engineCaptureFor: () => ({ flush: async () => undefined }),
        queryEngine: async (_, { limit }) =>
          Array.from({ length: Math.min(limit, count) }, (_, index) => engineResult(index + ".md")),
        logError: vi.fn(),
      });
      await owner.start(sender, authority(rootPath), searchPayload("many"));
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
      searchRegistry: registry,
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
      authority(rootPath, () => workspaceIsCurrent),
      searchPayload("workspace-changed"),
    );
    await queryStarted.promise;

    workspaceIsCurrent = false;
    result.resolve([engineResult("late.md")]);
    await expect(pending).rejects.toThrow(
      "Workspace search stopped because it is no longer current.",
    );

    expect(sender.send).not.toHaveBeenCalled();
    expect(registry.startSearch).not.toHaveBeenCalled();
  });

  it("fails closed when a workspace policy file cannot be parsed", async () => {
    const rootPath = await makeRoot();
    await writeFile(join(rootPath, ".dohc", "files.toml"), "[[files]\n");
    const registry = createFakeRegistry();
    const queryEngine = vi.fn(async () => []);
    const owner = new WorkspaceSearchOwner({
      searchRegistry: registry,
      prepareOwnedSearch: async () => ({ allowPath: () => true }),
      engineCaptureFor: () => ({ flush: async () => undefined }),
      queryEngine,
      logError: vi.fn(),
    });
    const sender = createSender(5);

    await owner.start(sender, authority(rootPath), searchPayload("blocked"));

    expect(queryEngine).not.toHaveBeenCalled();
    expect(registry.startSearch).not.toHaveBeenCalled();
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
