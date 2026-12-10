import { describe, expect, it, vi } from "vitest";
import {
  createFolderAppDetection,
  detectFolderApp,
  MAX_REQUESTED_APP_FOLDERS,
} from "./folderAppDetection";
import { FolderAppPayload } from "../ipc/bridgeContract";
const workspace = { workspaceId: "one", attachmentId: Symbol("one") };

describe("folder app recognition", () => {
  it("recognizes the affected folder without recognizing its neighbor or writing a manifest", () => {
    expect(detectFolderApp("one", "app", ["app/index.html", "other/index.html"])).toEqual({
      workspaceId: "one",
      folder: "app",
      isApp: true,
      run: { path: "app", entryPath: "app/index.html", previewMode: null },
    });
    expect(detectFolderApp("one", "notes", ["notes/readme.md", "other/index.html"]).isApp).toBe(
      false,
    );
    expect(detectFolderApp("one", "app", ["app/nested/index.html"]).isApp).toBe(false);
  });
  it("recognizes configured apps and web packages using the existing discovery rules", () => {
    expect(
      detectFolderApp("one", "app", [
        {
          path: "app/dohc.json",
          body: JSON.stringify({ type: "app", preview: { entry: "home.html", mode: "static" } }),
        },
        "app/home.html",
      ]).run,
    ).toEqual({ path: "app", entryPath: "app/home.html", previewMode: "static" });
    expect(
      detectFolderApp("one", "app", [
        {
          path: "app/package.json",
          body: JSON.stringify({ dependencies: { vite: "*" }, scripts: { dev: "vite" } }),
        },
      ]).isApp,
    ).toBe(true);
    expect(detectFolderApp("one", "app", [{ path: "app/package.json", body: "{}" }]).isApp).toBe(
      false,
    );
  });
  it("isolates attachments reusing the workspace id and drains retirement", async () => {
    const sources = vi.fn(async () => ["app/index.html"]);
    const service = createFolderAppDetection({ sources, updated: vi.fn(), failed: vi.fn() });
    await service.read(workspace, "app");
    await service.read({ ...workspace, attachmentId: Symbol("replacement") }, "app");
    expect(sources).toHaveBeenCalledTimes(2);
    await service.retire(workspace.attachmentId);
    await service.read(workspace, "app");
    expect(sources).toHaveBeenCalledTimes(3);
  });
  it("rejects traversal and accepts a root-folder read", () => {
    expect(FolderAppPayload.safeParse({ workspaceId: "one", folder: "../other" }).success).toBe(
      false,
    );
    expect(FolderAppPayload.safeParse({ workspaceId: "one", folder: "." }).success).toBe(true);
  });
});

describe("requested-folder observation", () => {
  it("does no scan for saves in unrequested folders, including another folder beside a requested one", async () => {
    const sources = vi.fn(async () => ["app/index.html"]);
    const updated = vi.fn();
    const service = createFolderAppDetection({ sources, updated, failed: vi.fn() });
    service.settledEvents(workspace, [{ path: "notes/draft.md", operation: "update" }]);
    await Promise.resolve();
    expect(sources).not.toHaveBeenCalled();
    await service.read(workspace, "app");
    updated.mockClear();
    service.settledEvents(workspace, [{ path: "notes/draft.md", operation: "update" }]);
    await Promise.resolve();
    expect(sources).toHaveBeenCalledExactlyOnceWith(workspace, "app");
    expect(updated).not.toHaveBeenCalled();
    await service.retire(workspace.attachmentId);
  });
});

describe("bounded folder tracking and resync", () => {
  it("caps nonexistent folders and evicts the least recently asked, without promoting background scans", async () => {
    const sources = vi.fn(async () => []);
    const service = createFolderAppDetection({ sources, updated: vi.fn(), failed: vi.fn() });
    for (let i = 0; i < MAX_REQUESTED_APP_FOLDERS; i++)
      await service.read(workspace, "missing" + i);
    await service.read(workspace, "missing0");
    service.settledEvents(workspace, [{ path: "missing1/file.md", operation: "update" }]);
    await service.read(workspace, "missing0");
    await service.read(workspace, "extra");
    sources.mockClear();
    service.settledEvents(workspace, [{ path: "missing1/file.md", operation: "update" }]);
    await Promise.resolve();
    expect(sources).not.toHaveBeenCalled();
    service.invalidate(workspace);
    await service.retire(workspace.attachmentId);
    expect(sources).toHaveBeenCalledTimes(MAX_REQUESTED_APP_FOLDERS);
    expect(sources).toHaveBeenCalledWith(workspace, "missing0");
    expect(sources).toHaveBeenCalledWith(workspace, "extra");
    expect(sources).not.toHaveBeenCalledWith(workspace, "missing1");
  });
  it("rescans requested folders after resync, coalescing resyncs with settled events", async () => {
    const sources = vi.fn(async (_workspace: typeof workspace, _folder: string) => [] as string[]);
    const updated = vi.fn();
    const service = createFolderAppDetection({ sources, updated, failed: vi.fn() });
    service.invalidate(workspace);
    expect(sources).not.toHaveBeenCalled();
    await service.read(workspace, "app");
    await service.read(workspace, "notes");
    sources.mockClear();
    updated.mockClear();
    sources.mockImplementation(async (_workspace, folder: string) =>
      folder === "app" ? ["app/index.html"] : [],
    );
    service.invalidate(workspace);
    service.invalidate(workspace);
    service.settledEvents(workspace, [{ path: "app/index.html", operation: "update" }]);
    await service.retire(workspace.attachmentId);
    expect(sources).toHaveBeenCalledTimes(2);
    expect(sources).toHaveBeenCalledWith(workspace, "app");
    expect(sources).toHaveBeenCalledWith(workspace, "notes");
    expect(updated).toHaveBeenCalledExactlyOnceWith(
      workspace,
      expect.objectContaining({ folder: "app", isApp: true }),
    );
  });
});
