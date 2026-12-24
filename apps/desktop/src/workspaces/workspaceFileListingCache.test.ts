import { describe, expect, it, vi } from "vitest";
import type { WorkspacePathListing } from "../ipc/bridgeContract";
import { WorkspaceFileListingCache } from "./workspaceFileListingCache";
import { deferred } from "../testing/deferred";

const ATTACHMENT_A = Symbol("attachment-a");
const ATTACHMENT_B = Symbol("attachment-b");

function listing(path: string): WorkspacePathListing {
  return { files: [{ path, kind: "file" }], folders: [] };
}

function cachedListing(path: string): WorkspacePathListing {
  return { ...listing(path), cached: true };
}

describe("WorkspaceFileListingCache", () => {
  it("does not reuse a listing after the workspace id changes physical attachments", async () => {
    const cache = new WorkspaceFileListingCache();

    await expect(
      cache.list({
        workspaceId: "ws-a",
        attachmentId: ATTACHMENT_A,
        allowCached: true,
        load: async () => listing("old-root.md"),
      }),
    ).resolves.toEqual(listing("old-root.md"));
    await expect(
      cache.list({
        workspaceId: "ws-a",
        attachmentId: ATTACHMENT_B,
        allowCached: true,
        load: async () => listing("new-root.md"),
      }),
    ).resolves.toEqual(listing("new-root.md"));
  });

  it("coalesces concurrent permitted reads without sharing across workspaces", async () => {
    const cache = new WorkspaceFileListingCache();
    const pending = deferred<WorkspacePathListing>();
    const loadA = vi.fn(() => pending.promise);
    const loadB = vi.fn(async () => listing("b.md"));

    const firstA = cache.list({
      workspaceId: "ws-a",
      attachmentId: ATTACHMENT_A,
      allowCached: true,
      load: loadA,
    });
    const secondA = cache.list({
      workspaceId: "ws-a",
      attachmentId: ATTACHMENT_A,
      allowCached: true,
      load: loadA,
    });
    const firstB = cache.list({
      workspaceId: "ws-b",
      attachmentId: ATTACHMENT_B,
      allowCached: true,
      load: loadB,
    });
    pending.resolve(listing("a.md"));

    await expect(firstA).resolves.toEqual(listing("a.md"));
    await expect(secondA).resolves.toEqual(listing("a.md"));
    await expect(firstB).resolves.toEqual(listing("b.md"));
    await expect(
      cache.list({
        workspaceId: "ws-a",
        attachmentId: ATTACHMENT_A,
        allowCached: true,
        load: vi.fn(async () => listing("unused.md")),
      }),
    ).resolves.toEqual(cachedListing("a.md"));
    expect(loadA).toHaveBeenCalledOnce();
    expect(loadB).toHaveBeenCalledOnce();
  });

  it("does not let an invalidated in-flight listing repopulate the cache", async () => {
    const cache = new WorkspaceFileListingCache();
    const old = deferred<WorkspacePathListing>();
    const fresh = deferred<WorkspacePathListing>();

    const oldRead = cache.list({
      workspaceId: "ws-a",
      attachmentId: ATTACHMENT_A,
      allowCached: true,
      load: () => old.promise,
    });
    cache.invalidate({ workspaceId: "ws-a", paths: ["visible.md"] });
    const freshRead = cache.list({
      workspaceId: "ws-a",
      attachmentId: ATTACHMENT_A,
      allowCached: true,
      load: () => fresh.promise,
    });
    old.resolve(listing("old.md"));
    fresh.resolve(listing("fresh.md"));

    await expect(oldRead).resolves.toEqual(listing("old.md"));
    await expect(freshRead).resolves.toEqual(listing("fresh.md"));
    await expect(
      cache.list({
        workspaceId: "ws-a",
        attachmentId: ATTACHMENT_A,
        allowCached: true,
        load: vi.fn(async () => listing("stale-fill.md")),
      }),
    ).resolves.toEqual(cachedListing("fresh.md"));
  });

  it("keeps a listing when its files change, and walks again for a file it lacks", async () => {
    const cache = new WorkspaceFileListingCache();
    const load = vi.fn(async () => listing("a.md"));
    const read = () =>
      cache.list({ workspaceId: "ws-a", attachmentId: ATTACHMENT_A, allowCached: true, load });
    await read();
    cache.observe("ws-a", ATTACHMENT_A, [{ kind: "changed", path: "a.md" }]);
    await expect(read()).resolves.toEqual(cachedListing("a.md"));
    expect(load).toHaveBeenCalledOnce();

    cache.observe("ws-a", ATTACHMENT_A, [{ kind: "changed", path: "b.md" }]);
    load.mockResolvedValueOnce(listing("b.md"));
    await expect(read()).resolves.toEqual(listing("b.md"));
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("walks once more when a file it lacks changed while it walked", async () => {
    const cache = new WorkspaceFileListingCache();
    const walking = deferred<WorkspacePathListing>();
    const load = vi.fn(async () => listing("b.md")).mockReturnValueOnce(walking.promise);
    const read = cache.list({
      workspaceId: "ws-a",
      attachmentId: ATTACHMENT_A,
      allowCached: true,
      load,
    });
    cache.observe("ws-a", ATTACHMENT_A, [{ kind: "changed", path: "b.md" }]);
    walking.resolve(listing("a.md"));
    await expect(read).resolves.toEqual(listing("b.md"));
    expect(load).toHaveBeenCalledTimes(2);
  });
});
