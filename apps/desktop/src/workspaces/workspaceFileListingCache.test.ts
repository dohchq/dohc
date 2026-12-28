import { rename } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { WorkspacePathListing } from "../ipc/bridgeContract";
import { createTestScratch, writeTestFile } from "./testTemp";
import { listFiles } from "./workspaceFiles";
import { WorkspaceFileListingCache } from "./workspaceFileListingCache";
import { deferred } from "../testing/deferred";

const ATTACHMENT_A = Symbol("attachment-a");

function listing(path: string): WorkspacePathListing {
  return { files: [{ path, kind: "file" }], folders: [] };
}

function cachedListing(path: string): WorkspacePathListing {
  return { ...listing(path), cached: true };
}

describe("WorkspaceFileListingCache", () => {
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
