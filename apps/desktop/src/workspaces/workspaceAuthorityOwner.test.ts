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

  it("keeps retired state alive until the exact async lease releases", async () => {
    const test = testOwner({
      workspaceId: "workspace",
      rootPath: "root-a",
      label: "A",
    });
    let resume!: () => void;
    const held = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const running = test.owner.withAuthority("workspace", async (lease) => {
      const identity = lease.binding.attachmentId;
      await held;
      expect(test.disposed).not.toContain(identity);
      expect(() => lease.assertCurrent()).toThrow(
        "This workspace changed while this ran. Try again.",
      );
      return identity;
    });

    test.replace({ workspaceId: "workspace", rootPath: "root-b", label: "B" });
    const drained = test.owner.invalidate("workspace");
    expect(test.disposed).toEqual([]);
    resume();
    const retiredIdentity = await running;
    await drained;
    expect(test.disposed).toEqual([retiredIdentity]);
  });

  it.each(["invalidate", "retireBinding"] as const)(
    "refuses unfinished work that checks its attachment after %s",
    async (retirement) => {
      const test = testOwner({ workspaceId: "workspace", rootPath: "root", label: "A" });
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const commit = vi.fn();
      const running = test.owner.withOperation("workspace", async (operation) => {
        entered.resolve();
        await resume.promise;
        operation.assertCurrent();
        commit();
      });
      await entered.promise;
      const binding = test.owner.currentBinding("workspace");
      const retiring =
        retirement === "invalidate"
          ? test.owner.invalidate("workspace")
          : test.owner.retireBinding(binding, { removeBinding: () => test.replace(null) });
      resume.resolve();
      await expect(running).rejects.toThrow("This workspace was closed. Open it again.");
      await retiring;
      expect(commit).not.toHaveBeenCalled();
    },
  );

  it("aborts a held physical operation so retirement can kill and drain its exact work", async () => {
    const test = testOwner({
      workspaceId: "workspace",
      rootPath: "alias",
      label: "A",
    });
    const entered = Promise.withResolvers<void>();
    const childClosed = Promise.withResolvers<void>();
    const killed: symbol[] = [];
    let attachmentId!: symbol;
    const running = test.owner.withOperation("workspace", async (operation) => {
      attachmentId = operation.workspace.attachmentId;
      operation.signal.addEventListener(
        "abort",
        () => {
          killed.push(attachmentId);
          childClosed.resolve();
        },
        { once: true },
      );
      entered.resolve();
      await childClosed.promise;
      operation.assertCurrent();
    });

    await entered.promise;
    test.replace(null);
    const retiring = test.owner.invalidate("workspace");

    expect(killed).toEqual([attachmentId]);
    await expect(running).rejects.toThrow("This workspace was closed. Open it again.");
    await retiring;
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

  it("holds an exact id and canonical root reservation through async cleanup", async () => {
    const registry = new Map<string, Workspace>();
    const canonicalizeRoot = vi.fn((rootPath: string) =>
      rootPath.startsWith("alias-") ? "real:shared" : `real:${rootPath}`,
    );
    const owner = createWorkspaceAuthorityOwner({
      findWorkspace: (workspaceId) => registry.get(workspaceId) ?? null,
      canonicalizeRoot,
      createState: () => ({}),
    });
    const reservation = owner.reserveBinding({
      workspaceId: "workspace",
      rootPath: "alias-a",
    });
    const persist = vi.fn();
    const rollback = vi.fn();

    expect(() =>
      owner.registerBinding(
        { workspaceId: "workspace", rootPath: "other", label: "duplicate" },
        { persist, rollback },
      ),
    ).toThrow("This workspace was closed. Open it again.");
    expect(() =>
      owner.registerBinding(
        { workspaceId: "other", rootPath: "alias-b", label: "alias" },
        { persist, rollback },
      ),
    ).toThrow("blocked by failed cleanup");
    expect(persist).not.toHaveBeenCalled();
    expect(rollback).not.toHaveBeenCalled();

    let cleanupStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      cleanupStarted = resolve;
    });
    let finishCleanup!: () => void;
    const finish = new Promise<void>((resolve) => {
      finishCleanup = resolve;
    });
    const releasing = owner.releaseReservation(reservation, async () => {
      cleanupStarted();
      await finish;
    });
    await started;

    registry.set("workspace", {
      workspaceId: "workspace",
      rootPath: "alias-a",
      label: "same-id successor",
    });
    expect(() => owner.acquire("workspace")).toThrow("This workspace was closed. Open it again.");
    registry.delete("workspace");
    registry.set("other", {
      workspaceId: "other",
      rootPath: "alias-b",
      label: "canonical alias successor",
    });
    expect(() => owner.acquire("other")).toThrow("blocked by failed cleanup");
    registry.delete("other");

    finishCleanup();
    await releasing;
    registry.set("other", {
      workspaceId: "other",
      rootPath: "alias-b",
      label: "admitted after cleanup",
    });
    const lease = owner.acquire("other");
    expect(lease.binding.canonicalRootPath).toBe("real:shared");
    lease.release();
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

  it("rolls back the just-persisted row when state admission fails", () => {
    let workspace: Workspace | null = null;
    let failStateCreation = true;
    const owner = createWorkspaceAuthorityOwner({
      findWorkspace: () => workspace,
      canonicalizeRoot: (rootPath) => rootPath,
      createState: () => {
        if (failStateCreation) throw new Error("state admission failed");
        return {};
      },
    });
    const registered = {
      workspaceId: "workspace",
      rootPath: "root",
      label: "registered",
    };
    const persist = vi.fn(() => {
      workspace = registered;
    });
    const rollback = vi.fn(() => {
      if (workspace?.rootPath !== registered.rootPath) {
        throw new Error("registration changed");
      }
      workspace = null;
    });

    expect(() => owner.registerBinding(registered, { persist, rollback })).toThrow(
      "state admission failed",
    );
    expect(workspace).toBeNull();
    expect(persist).toHaveBeenCalledOnce();
    expect(rollback).toHaveBeenCalledOnce();

    failStateCreation = false;
    expect(owner.registerBinding(registered, { persist, rollback }).workspaceId).toBe("workspace");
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

  it.each([true, false])(
    "removes a workspace whose other removal failed only if it wasn't opened again (opened again: %s)",
    async (openedAgain) => {
      const test = testOwner({ workspaceId: "workspace", rootPath: "root", label: "A" });
      const binding = test.owner.currentBinding("workspace");
      const finalizers: { resolve: () => void; reject: (error: unknown) => void }[] = [];
      let bothStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        bothStarted = resolve;
      });
      const finalize = () =>
        new Promise<void>((resolve, reject) => {
          if (finalizers.push({ resolve, reject }) === 2) bothStarted();
        });
      const removeBinding = vi.fn(() => test.replace(null));
      const first = test.owner.retireBinding(binding, { finalize, removeBinding });
      const second = test.owner.retireBinding(binding, { finalize, removeBinding });
      await started;
      const error = new Error("trust file is busy");
      finalizers[0]!.reject(error);
      await expect(first).rejects.toBe(error);
      const reopened = openedAgain ? test.owner.acquire("workspace") : null;
      finalizers[1]!.resolve();

      if (reopened) {
        await expect(second).rejects.toThrow("This workspace changed while this ran. Try again.");
        expect(removeBinding).not.toHaveBeenCalled();
        expect(() => reopened.assertCurrent()).not.toThrow();
        reopened.release();
      } else {
        await second;
        expect(removeBinding).toHaveBeenCalledOnce();
        expect(() => test.owner.currentBinding("workspace")).toThrow(
          "This workspace is not open. Open it again.",
        );
      }
    },
  );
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

  it("refuses another workspace on a folder replaced at the same path while the old owner drains", async () => {
    const { owner, registry, add, probe } = linuxOwner();
    add("first", "/srv/Notes");
    const lease = owner.acquire("first");
    const invalidating = owner.invalidate("first");
    registry.delete("first");
    probe.replacedBy = { dev: 1n, ino: 999n };
    add("second", "/srv/Notes");
    expect(() => owner.acquire("second")).toThrow(
      "This folder is already attached as workspace first.",
    );
    lease.release();
    await invalidating;
    owner.acquire("second").release();
    await owner.close();
  });
});
