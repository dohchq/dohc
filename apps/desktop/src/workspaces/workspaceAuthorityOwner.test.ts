import { describe, expect, it, vi } from "vitest";
import { caseFoldDisk } from "../testing/caseFoldDisk";
import { createWorkspaceAuthorityOwner } from "./workspaceAuthorityOwner";
import { folderIdentitySync, type FolderIdentity } from "./workspaceRootIdentity";

interface Workspace {
  workspaceId: string;
  rootPath: string;
  label: string;
}

function testOwner(initial: Workspace | null) {
  let workspace = initial;
  const canonicalizeRoot = vi.fn((rootPath: string) => `real:${rootPath}`);
  const disposed: symbol[] = [];
  const owner = createWorkspaceAuthorityOwner({
    findWorkspace: () => workspace,
    canonicalizeRoot,
    createState: (binding) => ({
      binding: binding.attachmentId,
      values: [] as string[],
    }),
    disposeState: (state) => {
      disposed.push(state.binding);
    },
  });
  return {
    owner,
    canonicalizeRoot,
    disposed,
    replace(next: Workspace | null): void {
      workspace = next;
    },
  };
}

describe("workspace authority owner", () => {
  it("canonicalizes one registry binding once and owns its state", async () => {
    const test = testOwner({
      workspaceId: "workspace",
      rootPath: "alias",
      label: "A",
    });

    await test.owner.withAuthority("workspace", async (first) => {
      first.state.values.push("kept");
      expect(first.binding).toMatchObject({
        workspaceId: "workspace",
        registeredRootPath: "alias",
        canonicalRootPath: "real:alias",
      });
      expect(first.binding).not.toHaveProperty("workspace");
      await test.owner.withAuthority("workspace", async (second) => {
        expect(second.binding).toBe(first.binding);
        expect(second.state).toBe(first.state);
        expect(second.state.values).toEqual(["kept"]);
      });
    });

    expect(test.canonicalizeRoot).toHaveBeenCalledOnce();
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
    let finalizerStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      finalizerStarted = resolve;
    });
    let finishRelay!: () => void;
    const relay = new Promise<void>((resolve) => {
      finishRelay = resolve;
    });
    let folderResetStarted!: () => void;
    const folderStarted = new Promise<void>((resolve) => {
      folderResetStarted = resolve;
    });
    let finishFolderReset!: () => void;
    const folderReset = new Promise<void>((resolve) => {
      finishFolderReset = resolve;
    });
    let bindingRemoved!: () => void;
    const removed = new Promise<void>((resolve) => {
      bindingRemoved = resolve;
    });
    let finishRemoval!: () => void;
    const removalFinished = new Promise<void>((resolve) => {
      finishRemoval = resolve;
    });
    const retiring = owner.retireBinding(lease.binding, {
      finalize: async () => {
        steps.push("relay-close");
        finalizerStarted();
        await relay;
        steps.push("folder-reset");
        folderResetStarted();
        await folderReset;
      },
      removeBinding: async () => {
        steps.push("remove-binding");
        workspace = null;
        bindingRemoved();
        await removalFinished;
      },
    });
    lease.release();
    await started;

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

    finishRelay();
    await folderStarted;
    expect(workspace?.label).toBe("old");
    expect(() => owner.registerBinding(replacement, { persist, rollback })).toThrow(
      "This workspace was closed. Open it again.",
    );
    expect(steps).toEqual(["relay-close", "folder-reset"]);

    finishFolderReset();
    await removed;
    expect(workspace).toBeNull();
    expect(() => owner.registerBinding(replacement, { persist, rollback })).toThrow(
      "This workspace was closed. Open it again.",
    );
    expect(persist).not.toHaveBeenCalled();
    expect(steps).toEqual(["relay-close", "folder-reset", "remove-binding"]);

    finishRemoval();
    await retiring;
    expect(workspace).toBeNull();
    const next = owner.registerBinding(replacement, { persist, rollback });
    expect(next.attachmentId).not.toBe(lease.binding.attachmentId);
    expect(persist).toHaveBeenCalledOnce();
  });

  it("does not create authority after closing begins", async () => {
    const workspace = {
      workspaceId: "workspace",
      rootPath: "root",
      label: "registered but unopened",
    };
    const createState = vi.fn(() => ({}));
    const owner = createWorkspaceAuthorityOwner({
      findWorkspace: (workspaceId) => (workspaceId === workspace.workspaceId ? workspace : null),
      canonicalizeRoot: (rootPath) => `real:${rootPath}`,
      createState,
    });

    const closing = owner.close();
    expect(() => owner.acquire(workspace.workspaceId)).toThrow("closing");
    await closing;
    expect(createState).not.toHaveBeenCalled();
  });

  it("refuses an existing workspace id before persistence", () => {
    const existing = {
      workspaceId: "workspace",
      rootPath: "existing-root",
      label: "existing",
    };
    const test = testOwner(existing);
    const persist = vi.fn();
    const rollback = vi.fn();

    expect(() =>
      test.owner.registerBinding(
        { ...existing, rootPath: "replacement-root" },
        { persist, rollback },
      ),
    ).toThrow("already registered");
    expect(persist).not.toHaveBeenCalled();
    expect(rollback).not.toHaveBeenCalled();
    const lease = test.owner.acquire("workspace");
    expect(lease.binding.registeredRootPath).toBe("existing-root");
    lease.release();
  });
});

describe("workspace authority owner on a Linux folder that ignores capitals", () => {
  // /home ignores capitals and /srv tells them apart. canonicalizeRoot keeps
  // the capitals it gets, as Linux realpath does.
  const disk = caseFoldDisk(
    {
      "/home/sam/Notes/a.md": "file",
      "/srv/Notes/a.md": "file",
      "/srv/notes/a.md": "file",
    },
    { foldsCase: (folder) => folder === "/home" || folder.startsWith("/home/") },
  );

  function linuxOwner(knowsInodes = true) {
    const probe = { knows: knowsInodes, replacedBy: null as FolderIdentity | null };
    const registry = new Map<string, Workspace>();
    const owner = createWorkspaceAuthorityOwner({
      findWorkspace: (workspaceId) => registry.get(workspaceId) ?? null,
      canonicalizeRoot: (rootPath) => {
        const real = disk.realPath(rootPath);
        if (real === null) throw new Error(`ENOENT: ${rootPath}`);
        return real;
      },
      rootIdentity: (rootPath) =>
        probe.replacedBy ?? (probe.knows ? folderIdentitySync(rootPath, disk.stat) : null),
      createState: () => ({}),
    });
    const add = (workspaceId: string, rootPath: string) => {
      registry.set(workspaceId, { workspaceId, rootPath, label: workspaceId });
    };
    return { owner, registry, add, probe };
  }

  it("gives two spellings of one folder one owner", async () => {
    const { owner, add } = linuxOwner();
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

  it("lists a folder that is still being set up for nobody else, and lets it go after", async () => {
    const { owner, registry, add } = linuxOwner();
    const folder = { workspaceId: "copy", rootPath: "/home/sam/Notes", label: "copy" };
    const register = () =>
      owner.registerBinding(folder, {
        persist: () => add(folder.workspaceId, folder.rootPath),
        rollback: () => void registry.delete(folder.workspaceId),
      });
    const reservation = owner.reserveBinding(folder);
    expect(register).toThrow("dohc is still setting up this workspace.");
    expect(registry.size).toBe(0);
    await owner.releaseReservation(reservation, () => undefined);
    expect(register()).toMatchObject({ workspaceId: "copy" });
    await owner.close();
  });
});
