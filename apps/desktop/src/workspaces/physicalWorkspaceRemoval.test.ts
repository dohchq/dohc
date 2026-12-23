import { expect, it, vi } from "vitest";
import { createPhysicalWorkspaceRemoval, createWorkspaceForget } from "./physicalWorkspaceRemoval";
import { createWorkspaceAuthorityOwner } from "./workspaceAuthorityOwner";
import { createJoinedWorkspaceRunner } from "./createJoinedWorkspace";
import type { ShareStanding } from "./endedCopy";
import type { ForgottenShareViews } from "./forgottenShareViews";
import type { RegistryEntry } from "./registryStore";

function harness(
  registeredInitially = true,
  confirmRemoval?: (workspaceId: string) => Promise<boolean>,
) {
  const workspace: RegistryEntry = {
    workspaceId: "workspace",
    rootPath: "root",
    kind: "personal",
    mode: "local-first",
  };
  let registered: RegistryEntry | null = registeredInitially ? workspace : null;
  const canonicalizeRoot = vi.fn((path: string) => path);
  const owner = createWorkspaceAuthorityOwner({
    findWorkspace: () => registered,
    canonicalizeRoot,
    createState: () => ({}),
  });
  const removeWorkspace = vi.fn(() => {
    registered = null;
  });
  const removeDrafts = vi.fn(async (_workspaceId: string) => {});
  const removeSecrets = vi.fn(async (_workspaceId: string) => {});
  const onError = vi.fn();
  const clearNotices = vi.fn();
  const notifyRenderer = vi.fn();
  const remove = createPhysicalWorkspaceRemoval({
    retireBinding: (binding, retirement) => owner.retireBinding(binding, retirement),
    findWorkspace: () => registered,
    removeWorkspace,
    removeDrafts,
    removeSecrets,
    onError,
    confirmRemoval,
  });
  const remember = vi.fn<ForgottenShareViews["remember"]>(async () => {});
  const has = vi.fn(async (_workspaceId: string) => false);
  const shareStanding = vi.fn(async (): Promise<ShareStanding> => "removed");
  const forget = createWorkspaceForget({
    currentBinding: (workspaceId) => owner.currentBinding(workspaceId),
    findWorkspace: () => registered,
    removePhysicalWorkspace: remove,
    forgottenShareViews: { remember, has },
    shareStanding,
    removeSecrets,
    clearNotices,
    notifyRenderer,
  });
  return {
    workspace,
    owner,
    canonicalizeRoot,
    remove,
    forget,
    removeWorkspace,
    removeDrafts,
    removeSecrets,
    onError,
    remember,
    has,
    shareStanding,
    clearNotices,
    notifyRenderer,
    current: () => registered,
    setRegistered: (next: RegistryEntry | null) => {
      registered = next;
    },
  };
}

it("deletes a forgotten workspace's saved secrets only once its row is gone, and reports a failed delete", async () => {
  const h = harness();
  const refused = new Error("registry removal refused");
  h.removeWorkspace.mockImplementationOnce(() => {
    throw refused;
  });
  await expect(h.forget(h.workspace.workspaceId)).rejects.toBe(refused);
  expect(h.removeSecrets).not.toHaveBeenCalled();

  const busy = new Error("vault is busy");
  h.removeSecrets.mockRejectedValueOnce(busy);
  await h.forget(h.workspace.workspaceId);
  expect(h.current()).toBeNull();
  expect(h.removeSecrets).toHaveBeenCalledExactlyOnceWith(h.workspace.workspaceId);
  expect(h.onError).toHaveBeenCalledExactlyOnceWith(h.workspace.workspaceId, busy);
});

it("takes a failed join's entry out of the list without asking, and keeps its typing and secrets", async () => {
  const confirm = vi.fn(async () => false);
  const h = harness(false, confirm);
  const joinError = new Error("join failed");
  const logError = vi.fn();
  const run = createJoinedWorkspaceRunner({
    canonicalizeRoot: (root) => root,
    reserve: (input) => h.owner.reserveBinding(input),
    createFolder: async () => h.workspace,
    register: (reservation, workspace) =>
      h.owner.registerReservedBinding(reservation, workspace, {
        persist: () => h.setRegistered(workspace),
        rollback: () => h.setRegistered(null),
      }),
    remove: async (binding, cleanup) => {
      await h.remove(binding, cleanup, undefined, { keepLocalData: true });
    },
    release: (reservation, finalize) => h.owner.releaseReservation(reservation, finalize),
    closeRelay: vi.fn(async () => {}),
    rollbackComplete: h.notifyRenderer,
    unkeptTyping: async () => [],
    logError,
  });
  await expect(
    run({
      workspaceId: h.workspace.workspaceId,
      rootPath: h.workspace.rootPath,
      populate: async () => {
        throw joinError;
      },
      rollbackLabel: "join",
      cleanupFailureMessage: "rollback failed",
      failure: () => joinError,
    }),
  ).rejects.toBe(joinError);
  expect(h.current()).toBeNull();
  expect(h.owner.workspaceIds()).toEqual([]);
  expect(confirm).not.toHaveBeenCalled();
  expect(h.removeDrafts).not.toHaveBeenCalled();
  expect(h.removeSecrets).not.toHaveBeenCalled();
  expect(h.notifyRenderer).toHaveBeenCalledOnce();
  expect(logError).toHaveBeenCalledOnce();
  expect(logError.mock.calls[0]?.[1]).toBe(joinError);
});

const shareView = {
  shareId: "share-1",
  granterEmail: "alex@example.com",
  genericChatWritable: false,
  grantedSelector: { paths: ["itinerary.md"], versionId: null, access: "view" as const },
  relayUrl: "https://relay.example.test",
  recipientUserId: "user-sam",
};

it("saves a share view's record after it closes and before its row goes, and saves none for a workspace", async () => {
  const h = harness(
    true,
    vi.fn(async () => true),
  );
  h.setRegistered({ ...h.workspace, shareView });
  await h.forget("workspace");
  expect(h.remember).toHaveBeenCalledExactlyOnceWith(
    { workspaceId: "workspace", rootPath: "root" },
    shareView,
  );
  expect(h.remember.mock.invocationCallOrder[0]).toBeLessThan(
    h.removeWorkspace.mock.invocationCallOrder[0]!,
  );

  const plain = harness(
    true,
    vi.fn(async () => true),
  );
  await plain.forget("workspace");
  expect(plain.remember).not.toHaveBeenCalled();
  expect(plain.current()).toBeNull();
});

it("removes a listed workspace whose folder is gone, and leaves one whose folder came back meanwhile", async () => {
  const confirm = vi.fn(async (_workspaceId: string) => true);
  const h = harness(true, confirm);
  const missing = Object.assign(new Error("no such folder"), { code: "ENOENT" });
  h.canonicalizeRoot.mockImplementation(() => {
    throw missing;
  });
  confirm.mockImplementationOnce(async () => {
    h.canonicalizeRoot.mockImplementation((path) => path);
    return true;
  });
  await expect(h.forget("workspace")).rejects.toThrow("This workspace changed while this ran.");
  expect(h.current()).toBe(h.workspace);

  await h.owner.invalidate("workspace");
  h.canonicalizeRoot.mockImplementation(() => {
    throw missing;
  });
  // A drive that comes back must still open as the share.
  h.setRegistered({ ...h.workspace, shareView });
  await expect(h.forget("workspace")).rejects.toThrow("can't find this copy's folder");
  // The row can still say it ended after its owner shared it again.
  h.setRegistered({ ...h.workspace, shareView: { ...shareView, ended: true } });
  h.shareStanding.mockResolvedValueOnce("open");
  await expect(h.forget("workspace")).rejects.toThrow("Put it back or connect its drive");
  h.shareStanding.mockResolvedValueOnce("unknown");
  await expect(h.forget("workspace")).rejects.toThrow("confirm that its share ended");
  // It is shared again while the person reads the warning.
  confirm.mockImplementationOnce(async () => {
    h.shareStanding.mockResolvedValueOnce("open");
    return true;
  });
  await expect(h.forget("workspace")).rejects.toThrow("Put it back or connect its drive");
  expect(h.current()).not.toBeNull();
  await h.forget("workspace");
  expect(h.current()).toBeNull();
  expect(h.removeDrafts).toHaveBeenCalledExactlyOnceWith("workspace");
  expect(h.clearNotices).toHaveBeenCalledExactlyOnceWith("workspace");
});

it("keeps the record an interrupted move chose when another folder, or the kept files, are there now", async () => {
  const h = harness();
  h.setRegistered({ ...h.workspace, shareView: { ...shareView, ended: true, detached: "moving" } });
  await h.forget("workspace");
  expect(h.current()).toBeNull();
  expect(h.remember).not.toHaveBeenCalled();
});

it("removes a missing copy dohc stopped while moving without asking the server only once its record is saved", async () => {
  const h = harness();
  h.canonicalizeRoot.mockImplementation(() => {
    throw Object.assign(new Error("no such folder"), { code: "ENOENT" });
  });
  h.shareStanding.mockResolvedValue("open");
  h.setRegistered({ ...h.workspace, shareView: { ...shareView, ended: true, detached: "moving" } });
  // It may be whole on a drive that comes back, and would open as a workspace.
  await expect(h.forget("workspace")).rejects.toThrow("Put it back or connect its drive");
  expect(h.current()).not.toBeNull();

  h.has.mockResolvedValue(true);
  await h.forget("workspace");
  expect(h.current()).toBeNull();
});

it("finishes a copy that already left: its secrets go before its row, and it saves no record", async () => {
  const h = harness();
  h.setRegistered({ ...h.workspace, shareView: { ...shareView, ended: true, detached: "moved" } });
  const busy = new Error("vault is busy");
  h.removeSecrets.mockRejectedValueOnce(busy);
  await expect(h.forget("workspace")).rejects.toBe(busy);
  expect(h.current()).not.toBeNull();

  await h.forget("workspace");
  expect(h.current()).toBeNull();
  expect(h.remember).not.toHaveBeenCalled();
  expect(h.shareStanding).not.toHaveBeenCalled();
});
