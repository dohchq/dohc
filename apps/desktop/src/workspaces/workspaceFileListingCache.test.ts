import { rename } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { WorkspacePathListing } from "../ipc/bridgeContract";
import { createTestScratch, writeTestFile } from "./testTemp";
import { listFiles } from "./workspaceFiles";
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

  it("gives joined callers the revision of the repeated walk after a missing path changed", async () => {
    const cache = new WorkspaceFileListingCache();
    const walking = deferred<WorkspacePathListing>();
    const load = vi.fn(async () => listing("b.md")).mockReturnValueOnce(walking.promise);
    const options = {
      workspaceId: "ws-a",
      attachmentId: ATTACHMENT_A,
      allowCached: true,
      load,
    };
    const read = cache.listWithRevision(options);
    const joined = cache.listWithRevision(options);
    cache.observe("ws-a", ATTACHMENT_A, [{ kind: "changed", path: "b.md" }]);
    walking.resolve(listing("a.md"));
    const snapshot = await read;
    expect(snapshot.listing).toEqual(listing("b.md"));
    await expect(joined).resolves.toEqual(snapshot);
    await expect(cache.listWithRevision(options)).resolves.toEqual({
      listing: cachedListing("b.md"),
      revision: snapshot.revision,
    });
    expect(cache.isCurrent("ws-a", ATTACHMENT_A, snapshot.revision)).toBe(true);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("retires a retry when a second replacement happens behind it", async () => {
    const root = await createTestScratch("listing-retry-");
    await writeTestFile(root, "note.md", "first");
    const cache = new WorkspaceFileListingCache();
    const replaced = deferred();
    const duringSave = async () => {
      await rename(join(root, "note.md"), join(root, "saving"));
      const partial = await listFiles(root);
      await rename(join(root, "saving"), join(root, "note.md"));
      cache.observe("ws-a", ATTACHMENT_A, [{ kind: "changed", path: "note.md" }]);
      return partial;
    };
    const load = vi
      .fn(() => listFiles(root))
      .mockImplementationOnce(duringSave)
      .mockImplementationOnce(async () => {
        const partial = await duringSave();
        replaced.resolve();
        return partial;
      });
    const options = { workspaceId: "ws-a", attachmentId: ATTACHMENT_A, allowCached: true, load };
    const first = cache.listWithRevision(options);
    await replaced.promise;
    const afterChange = cache.listWithRevision(options);

    const late = await first;
    expect(late.listing).toEqual(listing("saving"));
    expect(cache.isCurrent("ws-a", ATTACHMENT_A, late.revision)).toBe(false);
    const fresh = await afterChange;
    expect(fresh.listing).toEqual(listing("note.md"));
    await expect(cache.listWithRevision(options)).resolves.toEqual({
      listing: cachedListing("note.md"),
      revision: fresh.revision,
    });
    expect(load).toHaveBeenCalledTimes(3);
  });

  it("never assigns a newer walk's revision to a late repeated walk", async () => {
    const cache = new WorkspaceFileListingCache();
    const walking = deferred<WorkspacePathListing>();
    const options = { workspaceId: "ws-a", attachmentId: ATTACHMENT_A, allowCached: false };
    const old = cache.listWithRevision({
      ...options,
      load: vi.fn(async () => listing("b.md")).mockReturnValueOnce(walking.promise),
    });
    cache.observe("ws-a", ATTACHMENT_A, [{ kind: "changed", path: "b.md" }]);
    const newer = await cache.listWithRevision({ ...options, load: async () => listing("c.md") });
    walking.resolve(listing("a.md"));
    const late = await old;
    expect(late.listing).toEqual(listing("b.md"));
    expect(cache.isCurrent("ws-a", ATTACHMENT_A, late.revision)).toBe(false);
    expect(cache.isCurrent("ws-a", ATTACHMENT_A, newer.revision)).toBe(true);
  });
});
