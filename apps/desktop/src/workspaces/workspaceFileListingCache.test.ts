import { describe, expect, it, vi } from "vitest";
import type { WorkspacePathListing } from "../ipc/bridgeContract";
import { WorkspaceFileListingCache } from "./workspaceFileListingCache";
import { deferred, type Deferred } from "../testing/deferred";

const ATTACHMENT_A = Symbol("attachment-a");
const ATTACHMENT_B = Symbol("attachment-b");

function listing(path: string): WorkspacePathListing {
  return { files: [{ path, kind: "file" }], folders: [] };
}

function cachedListing(path: string): WorkspacePathListing {
  return { ...listing(path), cached: true };
}

describe("WorkspaceFileListingCache", () => {
  it("patches content identity without walking again, including pathless content wakes", async () => {
    const metadata = vi.fn(async () => [{ path: "note.md", kind: "file" as const, icon: "new" }]);
    const cache = new WorkspaceFileListingCache("win32", metadata);
    const load = vi.fn(async () => ({
      files: [{ path: "note.md", kind: "file" as const, contentIdentity: "old", icon: "old" }],
      folders: [],
    }));
    const read = () =>
      cache.list({ workspaceId: "ws-a", attachmentId: ATTACHMENT_A, allowCached: true, load });
    await read();
    cache.observe("ws-a", ATTACHMENT_B, [{ path: "note.md", kind: "changed" }]);
    expect(Reflect.get((await read()).files[0]!, "contentIdentity")).toBe("old");
    cache.observe("ws-a", ATTACHMENT_A, [{ path: "note.md", kind: "changed" }]);
    cache.invalidate({ workspaceId: "ws-a", pathSetChanged: false });
    expect((await read()).files[0]).toMatchObject({
      icon: "new",
      contentIdentity: expect.stringMatching(/^observation:/),
    });
    expect(load).toHaveBeenCalledOnce();
    cache.observe("ws-a", ATTACHMENT_A, [{ path: "added.md", kind: "appeared" }]);
    await read();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("walks again when a changed file is missing from the listing", async () => {
    const cache = new WorkspaceFileListingCache("win32");
    const load = vi.fn(async () => listing("plan.md"));
    const read = () =>
      cache.list({ workspaceId: "ws-a", attachmentId: ATTACHMENT_A, allowCached: true, load });
    await read();
    cache.observe("ws-a", ATTACHMENT_A, [{ path: "packing.md", kind: "changed" }]);
    cache.invalidate({ workspaceId: "ws-a", paths: ["packing.md"], pathSetChanged: false });
    await read();
    expect(load).toHaveBeenCalledTimes(2);
  });

  const answers = (walk: Deferred<WorkspacePathListing>, both: WorkspacePathListing) =>
    walk.resolve(both);
  const fails = (walk: Deferred<WorkspacePathListing>) => walk.reject(new Error("walk failed"));
  it.each([
    ["before", "answers", answers],
    ["before", "fails", fails],
    ["after", "answers", answers],
    ["after", "fails", fails],
  ] as const)(
    "does not answer with a replaced walk that lacks a file changed during it, %s the newer walk starts, when the newer walk %s",
    async (when, outcome, settle) => {
      const cache = new WorkspaceFileListingCache("win32");
      const replaced = deferred<WorkspacePathListing>();
      const newer = deferred<WorkspacePathListing>();
      const both = {
        files: [
          { path: "plan.md", kind: "file" as const },
          { path: "packing.md", kind: "file" as const },
        ],
        folders: [],
      };
      const load = vi
        .fn()
        .mockReturnValueOnce(replaced.promise)
        .mockReturnValueOnce(newer.promise)
        .mockResolvedValue(both);
      const options = { workspaceId: "ws-a", attachmentId: ATTACHMENT_A, load };
      const putBack = () =>
        cache.observe("ws-a", ATTACHMENT_A, [{ path: "packing.md", kind: "changed" }]);
      const walking = cache.list({ ...options, allowCached: true });
      if (when === "before") putBack();
      const replacing = cache.list({ ...options, allowCached: false });
      if (when === "after") putBack();
      replaced.resolve(listing("plan.md"));
      await expect(walking).resolves.toEqual(both);
      settle(newer, both);
      if (outcome === "answers") await expect(replacing).resolves.toEqual(both);
      else await expect(replacing).rejects.toThrow("walk failed");
      // The retry answers only the replaced walk's callers. After a failed newer walk, nothing is cached.
      await expect(cache.list({ ...options, allowCached: true })).resolves.toEqual(
        outcome === "answers" ? { ...both, cached: true } : both,
      );
      expect(load).toHaveBeenCalledTimes(outcome === "answers" ? 3 : 4);
    },
  );

  it("reuses a complete listing only when the caller permits it", async () => {
    const cache = new WorkspaceFileListingCache();
    const firstLoad = vi.fn(async () => listing("old.md"));
    const forcedLoad = vi.fn(async () => listing("new.md"));

    await expect(
      cache.list({
        workspaceId: "ws-a",
        attachmentId: ATTACHMENT_A,
        allowCached: false,
        load: firstLoad,
      }),
    ).resolves.toEqual(listing("old.md"));
    await expect(
      cache.list({
        workspaceId: "ws-a",
        attachmentId: ATTACHMENT_A,
        allowCached: true,
        load: vi.fn(async () => listing("unused.md")),
      }),
    ).resolves.toEqual(cachedListing("old.md"));
    await expect(
      cache.list({
        workspaceId: "ws-a",
        attachmentId: ATTACHMENT_A,
        allowCached: false,
        load: forcedLoad,
      }),
    ).resolves.toEqual(listing("new.md"));
    await expect(
      cache.list({
        workspaceId: "ws-a",
        attachmentId: ATTACHMENT_A,
        allowCached: true,
        load: vi.fn(async () => listing("unused-again.md")),
      }),
    ).resolves.toEqual(cachedListing("new.md"));

    expect(firstLoad).toHaveBeenCalledOnce();
    expect(forcedLoad).toHaveBeenCalledOnce();
  });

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
});

it("answers whether the listing in hand has a file, once its walk finishes, and nothing without one", async () => {
  const cache = new WorkspaceFileListingCache("win32");
  const named = (path: string) => path === "dataset.json" || path.endsWith("/dataset.json");
  const has = (attachmentId = ATTACHMENT_A) => cache.hasFile("ws-a", attachmentId, named);
  expect(await has()).toBeUndefined();
  const walk = deferred<WorkspacePathListing>();
  const read = cache.list({
    workspaceId: "ws-a",
    attachmentId: ATTACHMENT_A,
    allowCached: true,
    load: () => walk.promise,
  });
  const answer = has();
  walk.resolve({
    files: [
      { path: "notes.md", kind: "file" },
      { path: "tasks/dataset.json", kind: "file" },
    ],
    folders: ["tasks"],
  });
  await read;
  expect(await answer).toBe(true);
  expect(await has(ATTACHMENT_B)).toBeUndefined();
  cache.invalidate({ workspaceId: "ws-a", paths: ["tasks/dataset.json"] });
  expect(await has()).toBeUndefined();
  await cache.list({
    workspaceId: "ws-a",
    attachmentId: ATTACHMENT_A,
    allowCached: true,
    load: async () => listing("notes.md"),
  });
  expect(await has()).toBe(false);
  cache.invalidate({ workspaceId: "ws-a", paths: ["notes.md"] });
  await cache
    .list({
      workspaceId: "ws-a",
      attachmentId: ATTACHMENT_A,
      allowCached: true,
      load: async () => {
        throw new Error("walk failed");
      },
    })
    .catch(() => undefined);
  expect(await has()).toBeUndefined();
});
