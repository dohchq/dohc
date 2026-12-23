import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WatcherEvent } from "@dohc/workspace-core";
import { deferred } from "../testing/deferred";
import {
  createDesktopWorkspaceCallbacks,
  type DesktopWorkspaceCallbacksDependencies,
} from "./desktopWorkspaceCallbacks";
import type { RegistryEntry } from "./registryStore";
import { createWorkspaceAuthorityOwner } from "./workspaceAuthorityOwner";

interface State {
  readonly attachmentId: symbol;
}
const events: readonly WatcherEvent[] = [
  { path: "notes/first.md", operation: "update" },
  { path: "notes/before.md", operation: "delete" },
  { path: "notes/renamed.md", operation: "update" },
];

afterEach(() => vi.restoreAllMocks());

function fixture() {
  const workspace: RegistryEntry = {
    workspaceId: "workspace-a",
    rootPath: resolve("callback-workspace"),
    kind: "personal",
    mode: "local-first",
  };
  const registry = new Map([[workspace.workspaceId, workspace]]);
  const disposed: symbol[] = [];
  const authorities = createWorkspaceAuthorityOwner({
    findWorkspace: (id) => registry.get(id) ?? null,
    canonicalizeRoot: (path) => path,
    createState: (binding): State => ({ attachmentId: binding.attachmentId }),
    disposeState: (state) => {
      disposed.push(state.attachmentId);
    },
  });
  const notifyRenderer = vi.fn<DesktopWorkspaceCallbacksDependencies<State>["notifyRenderer"]>();
  const handleWatcherEvents = vi.fn<(events: readonly WatcherEvent[]) => void>();
  const scanWorkspace = vi.fn<
    DesktopWorkspaceCallbacksDependencies<State>["chatDispatchService"]["scanWorkspace"]
  >(async () => undefined);
  const live: {
    dispatch: DesktopWorkspaceCallbacksDependencies<State>["chatDispatchService"];
    initialized: boolean;
  } = { dispatch: { scanWorkspace }, initialized: false };
  const lateReads: string[] = [];
  const callbacks = createDesktopWorkspaceCallbacks({
    findWorkspace: (id) => registry.get(id),
    requireWorkspaceAuthority: (id) => authorities.acquire(id),
    notifyRenderer,
    get workspaceAuthorities() {
      if (!live.initialized) throw new Error("Authority owner is not initialized");
      lateReads.push("authorities");
      return authorities;
    },
    get chatDispatchService() {
      if (!live.initialized) throw new Error("Dispatch service is not initialized");
      lateReads.push("dispatch");
      return live.dispatch;
    },
    collectionAutomationsOf: () => ({ handleWatcherEvents }),
  });
  live.initialized = true;
  function attach() {
    const lease = authorities.acquire(workspace.workspaceId);
    const attached = { ...workspace, attachmentId: lease.binding.attachmentId };
    lease.release();
    return attached;
  }
  return {
    workspace,
    registry,
    authorities,
    disposed,
    notifyRenderer,
    handleWatcherEvents,
    scanWorkspace,
    live,
    lateReads,
    callbacks,
    attach,
  };
}

describe("desktop workspace callbacks", () => {
  it("drops both actual callbacks during retirement and after identical reattachment", async () => {
    const test = fixture();
    const original = test.attach();
    const oldRelay = test.callbacks.createRelayOnChange(original);
    const held = test.authorities.acquire(original.workspaceId);
    const retired = test.authorities.invalidate(original.workspaceId);
    try {
      test.callbacks.onWatcherBatch(original, events);
      oldRelay({ files: true });
      expect(test.handleWatcherEvents).not.toHaveBeenCalled();
      expect(test.notifyRenderer).not.toHaveBeenCalled();
      expect(test.scanWorkspace).not.toHaveBeenCalled();
      expect(test.callbacks.withWorkspaceAttachment(original, () => "read")).toBeUndefined();
      expect(test.disposed).toEqual([]);
    } finally {
      held.release();
      await retired;
    }
    const replacement = test.attach();
    expect(replacement.attachmentId).not.toBe(original.attachmentId);
    expect(test.callbacks.withWorkspaceAttachment(original, () => "read")).toBeUndefined();
    expect(test.callbacks.withWorkspaceAttachment(replacement, () => "read")).toBe("read");
    test.callbacks.onWatcherBatch(original, events);
    oldRelay({ files: false });
    test.callbacks.notifyStatusChanged(original);
    expect(test.handleWatcherEvents).not.toHaveBeenCalled();
    expect(test.notifyRenderer).not.toHaveBeenCalled();
    test.callbacks.onWatcherBatch(replacement, events);
    test.callbacks.createRelayOnChange(replacement)({ files: true });
    expect(test.handleWatcherEvents).toHaveBeenCalledOnce();
    expect(test.notifyRenderer).toHaveBeenCalledWith({
      workspaceId: original.workspaceId,
      pathSetChanged: false,
    });
    expect(test.scanWorkspace).toHaveBeenCalledExactlyOnceWith(original.workspaceId);
    await test.authorities.invalidate(replacement.workspaceId);
    expect(test.disposed).toEqual([original.attachmentId, replacement.attachmentId]);
  });

  it("keeps a watcher lease alive during a reentrant retirement and releases it on failure", async () => {
    const test = fixture();
    const workspace = test.attach();
    const failed = new Error("watcher consumer failed");
    let retired!: Promise<void>;
    test.handleWatcherEvents.mockImplementation(() => {
      retired = test.authorities.invalidate(workspace.workspaceId);
      expect(test.disposed).toEqual([]);
      throw failed;
    });
    expect(() => test.callbacks.onWatcherBatch(workspace, events)).toThrow(failed);
    await retired;
    expect(test.disposed).toEqual([workspace.attachmentId]);
  });

  it("holds relay dispatch's admitted lease until its scan settles during retirement", async () => {
    const test = fixture();
    const workspace = test.attach();
    const scan = deferred();
    const started = deferred();
    test.scanWorkspace.mockImplementation(() => {
      started.resolve();
      return scan.promise;
    });
    const callback = test.callbacks.createRelayOnChange(workspace);
    expect(callback({ files: false })).toBeUndefined();
    await started.promise;
    const retired = test.authorities.invalidate(workspace.workspaceId);
    try {
      expect(test.disposed).toEqual([]);
      expect(() => test.attach()).toThrow("This workspace was closed. Open it again.");
      callback({ files: false });
      test.callbacks.onWatcherBatch(workspace, events);
      expect(test.notifyRenderer).toHaveBeenCalledOnce();
      expect(test.scanWorkspace).toHaveBeenCalledExactlyOnceWith(workspace.workspaceId);
      expect(test.handleWatcherEvents).not.toHaveBeenCalled();
      scan.resolve();
      await retired;
      expect(test.disposed).toEqual([workspace.attachmentId]);
      expect(test.notifyRenderer).toHaveBeenCalledOnce();
    } finally {
      scan.resolve();
      await retired;
    }
  });
});
