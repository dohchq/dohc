import { describe, expect, it, vi } from "vitest";
import { caseFoldDisk } from "../testing/caseFoldDisk";
import { deferred } from "../testing/deferred";
import { createWorkspaceAuthorityOwner } from "./workspaceAuthorityOwner";
import { folderIdentitySync } from "./workspaceRootIdentity";

interface Workspace {
  workspaceId: string;
  rootPath: string;
  label: string;
}

describe("workspace authority owner", () => {
  it("rejects failed work and releases its lease, but throws on acquiring a retired binding", async () => {
    const owner = createWorkspaceAuthorityOwner({
      findWorkspace: () => ({ workspaceId: "workspace", rootPath: "root" }),
      canonicalizeRoot: (path) => path,
      createState: () => ({}),
    });
    const binding = owner.currentBinding("workspace");
    const failure = new Error("work failed");
    await expect(
      owner.withBinding(binding, () => {
        throw failure;
      }),
    ).rejects.toBe(failure);

    await owner.retireBinding(binding, { removeBinding() {} });
    expect(() => owner.withBinding(binding, () => undefined)).toThrow("This workspace was closed.");
  });

  it("keeps the registry and tombstone until every finalizer finishes", async () => {
    let workspace: Workspace | null = {
      workspaceId: "workspace",
      rootPath: "root",
      label: "old",
    };
    const owner = createWorkspaceAuthorityOwner({
      findWorkspace: () => workspace,
      canonicalizeRoot: (rootPath) => rootPath,
      createState: () => ({}),
    });
    const lease = owner.acquire("workspace");
    const steps: string[] = [];
    const finalizerStarted = deferred();
    const relayFinished = deferred();
    const folderResetStarted = deferred();
    const folderResetFinished = deferred();
    const bindingRemoved = deferred();
    const removalFinished = deferred();
    const retiring = owner.retireBinding(lease.binding, {
      finalize: async () => {
        steps.push("relay-close");
        finalizerStarted.resolve();
        await relayFinished.promise;
        steps.push("folder-reset");
        folderResetStarted.resolve();
        await folderResetFinished.promise;
      },
      removeBinding: async () => {
        steps.push("remove-binding");
        workspace = null;
        bindingRemoved.resolve();
        await removalFinished.promise;
      },
    });
    lease.release();
    await finalizerStarted.promise;

    const replacement = {
      workspaceId: "workspace",
      rootPath: "root",
      label: "replacement",
    };
    const persist = vi.fn(() => {
      workspace = replacement;
    });
    const rollback = vi.fn(() => {
      workspace = null;
    });
    expect(() => owner.registerBinding(replacement, { persist, rollback })).toThrow(
      "This workspace was closed. Open it again.",
    );
    expect(persist).not.toHaveBeenCalled();
    expect(rollback).not.toHaveBeenCalled();
    expect(workspace?.label).toBe("old");
    expect(steps).toEqual(["relay-close"]);

    relayFinished.resolve();
    await folderResetStarted.promise;
    expect(workspace?.label).toBe("old");
    expect(() => owner.registerBinding(replacement, { persist, rollback })).toThrow(
      "This workspace was closed. Open it again.",
    );
    expect(steps).toEqual(["relay-close", "folder-reset"]);

    folderResetFinished.resolve();
    await bindingRemoved.promise;
    expect(workspace).toBeNull();
    expect(() => owner.registerBinding(replacement, { persist, rollback })).toThrow(
      "This workspace was closed. Open it again.",
    );
    expect(persist).not.toHaveBeenCalled();
    expect(steps).toEqual(["relay-close", "folder-reset", "remove-binding"]);

    removalFinished.resolve();
    await retiring;
    expect(workspace).toBeNull();
    const next = owner.registerBinding(replacement, { persist, rollback });
    expect(next.attachmentId).not.toBe(lease.binding.attachmentId);
    expect(persist).toHaveBeenCalledOnce();
  });

  it("refuses an existing workspace id before persistence", () => {
    const existing = {
      workspaceId: "workspace",
      rootPath: "existing-root",
      label: "existing",
    };
    const owner = createWorkspaceAuthorityOwner({
      findWorkspace: () => existing,
      canonicalizeRoot: (rootPath) => `real:${rootPath}`,
      createState: () => ({}),
    });
    const persist = vi.fn();
    const rollback = vi.fn();

    expect(() =>
      owner.registerBinding({ ...existing, rootPath: "replacement-root" }, { persist, rollback }),
    ).toThrow("already registered");
    expect(persist).not.toHaveBeenCalled();
    expect(rollback).not.toHaveBeenCalled();
    const lease = owner.acquire("workspace");
    expect(lease.binding.registeredRootPath).toBe("existing-root");
    lease.release();
  });
});

describe("workspace authority owner on a Linux folder that ignores capitals", () => {
  it("gives two spellings of one folder one owner", async () => {
    const disk = caseFoldDisk(
      { "/home/sam/Notes": "folder" },
      { foldsCase: (folder) => folder === "/home" || folder.startsWith("/home/") },
    );
    const registry = new Map<string, Workspace>();
    const owner = createWorkspaceAuthorityOwner({
      findWorkspace: (workspaceId) => registry.get(workspaceId) ?? null,
      canonicalizeRoot: (rootPath) => {
        const real = disk.realPath(rootPath);
        if (real === null) throw new Error(`ENOENT: ${rootPath}`);
        return real;
      },
      rootIdentity: (rootPath) => folderIdentitySync(rootPath, disk.stat),
      createState: () => ({}),
    });
    const add = (workspaceId: string, rootPath: string) => {
      registry.set(workspaceId, { workspaceId, rootPath, label: workspaceId });
    };
    add("first", "/home/sam/Notes");
    const first = owner.acquire("first");
    add("second", "/home/sam/notes");
    expect(() => owner.acquire("second")).toThrow(
      "This folder is already attached as workspace first.",
    );
    expect(() =>
      owner.reserveBinding({ workspaceId: "third", rootPath: "/home/sam/NOTES" }),
    ).toThrow("This folder is already attached as workspace first.");
    first.release();
    await owner.close();
  });
});
