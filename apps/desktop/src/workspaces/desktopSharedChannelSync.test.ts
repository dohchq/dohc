import { describe, expect, it, vi } from "vitest";
import { createDesktopSharedChannelSync } from "./desktopSharedChannelSync";
import {
  createWorkspaceAuthorityOwner,
  type WorkspaceAuthorityOperation,
} from "./workspaceAuthorityOwner";
import type { CloudCredentials } from "./cloudCredentialStore";
import type { JoinedSharedChannel, RegistryEntry } from "./registryStore";
import { ShareUnavailableError, SharedChannelReadOnlyError } from "@dohc/workspace-contracts/relay";
import { SHARED_CHANNEL_SYNC_PASS_ROWS } from "./sharedChannels";
import { deferred } from "../testing/deferred";

const credentials: CloudCredentials = {
  serverUrl: "https://account.test",
  relayUrl: "https://relay.test",
  token: "token",
  userId: "member",
  email: "member@test.example",
};

function joined(id: string, overrides: Partial<JoinedSharedChannel> = {}): JoinedSharedChannel {
  return {
    shareId: id,
    channelWireId: `wire-${id}`,
    access: "read-only",
    granterEmail: "owner@test.example",
    relayUrl: credentials.relayUrl!,
    recipientUserId: credentials.userId,
    ...overrides,
  };
}

function harness(
  rows: JoinedSharedChannel[],
  recheckRemovedShares?: (workspaceId: string) => Promise<void>,
) {
  const workspace: RegistryEntry = {
    workspaceId: "workspace",
    rootPath: "/workspace",
    kind: "personal",
    mode: "local-first",
    sharedChannels: rows,
  };
  const state = {
    operationLanes: new Map<string, Promise<void>>(),
    sharedChannelSyncCursor: null as string | null,
  };
  const authorities = createWorkspaceAuthorityOwner({
    findWorkspace: () => workspace,
    canonicalizeRoot: (root: string) => root,
    createState: () => state,
  });
  type Operation = WorkspaceAuthorityOperation<RegistryEntry, typeof state>;
  let generation = 1;
  let currentCredentials: CloudCredentials | null = credentials;
  const warm = vi.fn(async () => undefined);
  const pull = vi.fn(
    async (_input: { shareId: string; channelWireId: string; onApplied?: () => void }) => ({
      fetched: 0,
      applied: 0,
      skipped: 0,
      nextCursor: 0,
    }),
  );
  const push = vi.fn(async (_input: { shareId: string; channelWireId: string }) => ({ pushed: 0 }));
  const relayForRegistered = vi.fn(
    (_input: {
      workspaceId: string;
      rootPath: string;
      attachmentId: symbol;
      relay: { baseUrl: string; token: string };
    }) => ({ pullSharedChannel: pull, pushSharedChannel: push }),
  );
  const write = vi.fn(
    async (
      _workspaceId: string,
      update: (channels: readonly JoinedSharedChannel[]) => readonly JoinedSharedChannel[],
    ) => {
      workspace.sharedChannels = [...update(workspace.sharedChannels ?? [])];
    },
  );
  const notify = vi.fn();
  const project = vi.fn(async () => undefined);
  const sync = createDesktopSharedChannelSync<typeof state, Operation>({
    workspaceAuthorities: authorities,
    findWorkspace: () => workspace,
    warmCredentialCache: warm,
    currentCredentialGeneration: () => generation,
    currentCredentials: () => currentCredentials,
    normalizeServerUrl: (url) => url,
    receivedShareEngine: { relayForRegistered },
    updateWorkspaceSharedChannels: write,
    notifyRenderer: notify,
    projectPendingChatBookmarksAfterPull: project,
    linkedChatStoreFor: () => ({
      findThreadChannelId: async () => "channel",
      getChannelWireId: async () => rows[0]?.channelWireId ?? null,
    }),
    ...(recheckRemovedShares ? { recheckRemovedShares } : {}),
  });
  const rendererPass = () =>
    authorities.withOperation("workspace", (operation) =>
      sync.syncRendererWorkspaceSharedChannels(operation),
    );
  const rendererPassForChannel = () =>
    authorities.withOperation("workspace", (operation) =>
      sync.syncRendererSharedChannelsForChatTarget(operation, { channelId: "channel" }),
    );
  return {
    workspace,
    state,
    authorities,
    sync,
    rendererPass,
    rendererPassForChannel,
    warm,
    pull,
    push,
    relayForRegistered,
    write,
    notify,
    project,
    rotateCredentials: () => {
      generation += 1;
    },
    signOut: () => {
      currentCredentials = null;
    },
  };
}

describe("desktop shared-channel pass composition", () => {
  it("passes only this account's live rows through the bounded rotation and preserves its priority", async () => {
    const live = Array.from({ length: SHARED_CHANNEL_SYNC_PASS_ROWS + 2 }, (_, index) =>
      joined(`share-${index}`),
    );
    const h = harness([
      joined("foreign", { recipientUserId: "other-account" }),
      joined("ended", { ended: true }),
      ...live,
    ]);
    const priority = live.at(-1)!;
    const uncovered = await h.sync.syncWorkspaceSharedChannels("workspace", priority.channelWireId);
    expect(h.pull.mock.calls[0]?.[0].shareId).toBe(priority.shareId);
    expect(h.pull.mock.calls.map(([input]) => input.shareId)).not.toContain("foreign");
    expect(h.pull.mock.calls.map(([input]) => input.shareId)).not.toContain("ended");
    expect(h.pull).toHaveBeenCalledTimes(SHARED_CHANNEL_SYNC_PASS_ROWS + 1);
    expect(uncovered).toBe(1);
    expect(h.state.sharedChannelSyncCursor).toBe(
      live[SHARED_CHANNEL_SYNC_PASS_ROWS - 1]!.channelWireId,
    );
    expect(h.relayForRegistered).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "workspace",
        rootPath: "/workspace",
        attachmentId: expect.any(Symbol),
        relay: expect.objectContaining({ token: "token", baseUrl: "https://relay.test" }),
      }),
    );
  });

  describe("a chat target's pass", () => {
    const idle = { fetched: 0, applied: 0, skipped: 0, nextCursor: 0 };
    const target = { channelId: "channel" } as const;
    const pulled = (h: ReturnType<typeof harness>) =>
      h.pull.mock.calls.map(([input]) => input.shareId);
    // The lane empties once no pass waits or runs.
    const settled = (h: ReturnType<typeof harness>) =>
      vi.waitFor(() => expect(h.state.operationLanes.size).toBe(0));

    it("resolves once its own channel has synced, then covers the rotation's rows in their order", async () => {
      const live = Array.from({ length: SHARED_CHANNEL_SYNC_PASS_ROWS + 3 }, (_, index) =>
        joined(`share-${index}`, { access: "read-write" }),
      );
      // The harness resolves every target to the first row.
      const h = harness([live[2]!, ...live.filter((_, index) => index !== 2)]);
      h.state.sharedChannelSyncCursor = live[0]!.channelWireId;
      const held = deferred<typeof idle>();
      const answered: string[] = [];
      h.pull.mockImplementation(async (input) => {
        if (input.shareId !== live[2]!.shareId) await held.promise;
        answered.push(input.shareId);
        return idle;
      });
      const info = vi.spyOn(console, "info").mockImplementation(() => {});

      // Every other row waits on the relay, and the target's pass does not wait on them.
      await expect(h.sync.syncSharedChannelsForChatTarget("workspace", target)).resolves.toBe(
        live.length - 1,
      );
      expect(answered).toEqual([live[2]!.shareId]);
      expect(h.push.mock.calls[0]?.[0].shareId).toBe(live[2]!.shareId);
      expect(h.state.sharedChannelSyncCursor).toBe(live[0]!.channelWireId);
      expect(info).not.toHaveBeenCalled();

      held.resolve(idle);
      await settled(h);
      // After the cursor, without the target's channel, wrapping, and no further than the pass's rows.
      const rotation = [...live.slice(1, 2), ...live.slice(3), live[0]!].slice(
        0,
        SHARED_CHANNEL_SYNC_PASS_ROWS,
      );
      expect(pulled(h)).toEqual([live[2]!.shareId, ...rotation.map((row) => row.shareId)]);
      expect(h.state.sharedChannelSyncCursor).toBe(rotation.at(-1)!.channelWireId);
      expect(info).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining(
          `covered ${live.length - 2} of ${live.length} joined channels this pass`,
        ),
      );
      info.mockRestore();
    });

    it("starts one rotation however many targets are named while it waits or runs", async () => {
      const h = harness([joined("one"), joined("two"), joined("three")]);
      const held = deferred<typeof idle>();
      h.pull.mockImplementation(async (input) =>
        input.shareId === "one" ? idle : await held.promise,
      );
      await h.sync.syncSharedChannelsForChatTarget("workspace", target);
      const second = h.sync.syncSharedChannelsForChatTarget("workspace", target);
      const third = h.rendererPassForChannel();
      held.resolve(idle);
      await Promise.all([second, third]);
      await settled(h);
      expect(pulled(h)).toEqual(["one", "two", "three", "one", "one"]);

      // A target named once that rotation is done starts the next.
      await h.sync.syncSharedChannelsForChatTarget("workspace", target);
      await settled(h);
      expect(pulled(h).slice(5)).toEqual(["one", "two", "three"]);
    });

    it("ends and downgrades the rotation's rows and tells the renderer after it has resolved", async () => {
      const h = harness([joined("one"), joined("gone"), joined("stale", { access: "read-write" })]);
      const held = deferred<typeof idle>();
      h.pull.mockImplementation(async (input) => {
        if (input.shareId === "one") return idle;
        await held.promise;
        if (input.shareId === "gone") throw new ShareUnavailableError();
        input.onApplied?.();
        return { ...idle, fetched: 1, applied: 1 };
      });
      h.push.mockRejectedValueOnce(new SharedChannelReadOnlyError());
      await expect(h.sync.syncSharedChannelsForChatTarget("workspace", target)).resolves.toBe(2);
      expect(h.notify).not.toHaveBeenCalled();
      held.resolve(idle);
      await settled(h);
      expect(h.workspace.sharedChannels).toEqual([
        joined("one"),
        { ...joined("gone"), ended: true },
        joined("stale", { access: "read-only" }),
      ]);
      expect(h.notify).toHaveBeenCalledExactlyOnceWith({
        workspaceId: "workspace",
        chatChanged: true,
      });
      expect(h.project).toHaveBeenCalledOnce();
    });

    it("counts the target's own failed row in what the rotation reports it left behind", async () => {
      const live = Array.from({ length: SHARED_CHANNEL_SYNC_PASS_ROWS + 2 }, (_, index) =>
        joined(`share-${index}`),
      );
      const h = harness(live);
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      h.pull.mockRejectedValueOnce(new Error("ECONNRESET"));
      await expect(h.sync.syncSharedChannelsForChatTarget("workspace", target)).resolves.toBe(
        live.length,
      );
      await settled(h);
      // Sixteen rotation rows synced. The target's row and one the rotation never reached did not.
      expect(info).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining(
          `covered ${SHARED_CHANNEL_SYNC_PASS_ROWS} of ${live.length} joined channels this pass`,
        ),
      );
      info.mockRestore();

      // The only row reports for itself: no rotation follows it.
      const alone = harness([joined("one")]);
      const aloneInfo = vi.spyOn(console, "info").mockImplementation(() => {});
      alone.pull.mockRejectedValueOnce(new Error("ECONNRESET"));
      await expect(alone.sync.syncSharedChannelsForChatTarget("workspace", target)).resolves.toBe(
        1,
      );
      expect(alone.state.operationLanes.size).toBe(0);
      expect(aloneInfo).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("covered 0 of 1 joined channels this pass"),
      );
      aloneInfo.mockRestore();
      errorSpy.mockRestore();
    });

    it("reports a target's failed row when the rotation it would have followed has finished", async () => {
      const h = harness([joined("one"), joined("two"), joined("three")]);
      const held = deferred<typeof idle>();
      let fail = false;
      h.pull.mockImplementation(async (input) => {
        if (input.shareId !== "one") return await held.promise;
        if (fail) throw new Error("ECONNRESET");
        return idle;
      });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      await h.sync.syncSharedChannelsForChatTarget("workspace", target);
      // Named again while the first one's rotation runs, so it starts none of its own.
      const again = h.sync.syncSharedChannelsForChatTarget("workspace", target);
      fail = true;
      held.resolve(idle);
      await expect(again).resolves.toBe(3);
      await settled(h);
      expect(pulled(h)).toEqual(["one", "two", "three", "one"]);
      expect(info).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("covered 2 of 3 joined channels this pass"),
      );
      info.mockRestore();
      errorSpy.mockRestore();
    });

    it("reports a target's failed row when an earlier target's rotation started first", async () => {
      const h = harness([joined("one"), joined("two"), joined("three")]);
      const started = deferred();
      const held = deferred<typeof idle>();
      h.pull
        .mockImplementationOnce(async () => {
          started.resolve();
          return await held.promise;
        })
        .mockRejectedValueOnce(new Error("ECONNRESET"));
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      // Both are named before any rotation exists. The first one's rotation starts, the second one's does not.
      const first = h.sync.syncSharedChannelsForChatTarget("workspace", target);
      await started.promise;
      const second = h.sync.syncSharedChannelsForChatTarget("workspace", target);
      held.resolve(idle);
      await expect(first).resolves.toBe(2);
      await expect(second).resolves.toBe(3);
      await settled(h);
      expect(pulled(h)).toEqual(["one", "one", "two", "three"]);
      expect(info).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("covered 2 of 3 joined channels this pass"),
      );
      info.mockRestore();
      errorSpy.mockRestore();
    });

    it("runs one pass and keeps one waiting for a channel, however many targets name it meanwhile", async () => {
      const h = harness([joined("one")]);
      const started = deferred();
      const held = deferred<typeof idle>();
      h.pull.mockImplementationOnce(async () => {
        started.resolve();
        return await held.promise;
      });
      const running = h.sync.syncSharedChannelsForChatTarget("workspace", target);
      await started.promise;
      // The relay stalls. Every target named now waits on the one pass behind the running one.
      const waiting = Array.from({ length: 20 }, () =>
        h.sync.syncSharedChannelsForChatTarget("workspace", target),
      );
      held.resolve(idle);
      await expect(Promise.all([running, ...waiting])).resolves.toEqual(Array(21).fill(0));
      expect(pulled(h)).toEqual(["one", "one"]);

      // Nothing waits any more, so the next target starts its own.
      await h.sync.syncSharedChannelsForChatTarget("workspace", target);
      expect(pulled(h)).toEqual(["one", "one", "one"]);
      await settled(h);
    });

    it("reports once for a pass several targets joined", async () => {
      const live = Array.from({ length: SHARED_CHANNEL_SYNC_PASS_ROWS + 2 }, (_, index) =>
        joined(`share-${index}`),
      );
      const h = harness(live);
      const started = deferred();
      const held = deferred<typeof idle>();
      let targetPulls = 0;
      h.pull.mockImplementation(async (input) => {
        if (input.shareId !== live[0]!.shareId) return idle;
        targetPulls += 1;
        // The plain pass's pull waits, and the joined target pass's pull fails.
        if (targetPulls === 1) {
          started.resolve();
          return await held.promise;
        }
        if (targetPulls === 2) throw new Error("ECONNRESET");
        return idle;
      });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      // A plain pass holds the lane, so the target's pass waits and both targets share it.
      const plain = h.sync.syncWorkspaceSharedChannels("workspace");
      await started.promise;
      const joiners = [
        h.sync.syncSharedChannelsForChatTarget("workspace", target),
        h.sync.syncSharedChannelsForChatTarget("workspace", target),
      ];
      held.resolve(idle);
      await expect(plain).resolves.toBe(2);
      await expect(Promise.all(joiners)).resolves.toEqual([live.length, live.length]);
      await settled(h);
      expect(targetPulls).toBe(2);
      // The plain pass left two rows. The joined pass and its rotation left two as well: the
      // target's failed row and one the rotation never reached. One report, never the failed row alone.
      expect(
        info.mock.calls.map(([line]) => /covered \d+ of \d+/u.exec(String(line))?.[0]),
      ).toEqual([`covered ${live.length - 2} of ${live.length}`]);
      info.mockRestore();
      errorSpy.mockRestore();
    });

    it("starts no rotation for the only row, when signed out, or after a pass that stopped before its rows", async () => {
      const alone = harness([joined("one")]);
      await expect(alone.sync.syncSharedChannelsForChatTarget("workspace", target)).resolves.toBe(
        0,
      );
      expect(alone.state.operationLanes.size).toBe(0);
      expect(alone.warm).toHaveBeenCalledOnce();

      const signedOut = harness([joined("one"), joined("two")]);
      signedOut.signOut();
      await expect(
        signedOut.sync.syncSharedChannelsForChatTarget("workspace", target),
      ).resolves.toBe(2);
      expect(signedOut.state.operationLanes.size).toBe(0);
      expect(signedOut.warm).toHaveBeenCalledOnce();

      const h = harness([joined("one"), joined("two")]);
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      h.warm.mockRejectedValueOnce(new Error("keychain locked"));
      await expect(h.sync.syncSharedChannelsForChatTarget("workspace", target)).resolves.toBe(2);
      expect(h.state.operationLanes.size).toBe(0);
      expect(h.pull).not.toHaveBeenCalled();
      errorSpy.mockRestore();
    });

    it("stops the rotation when the workspace closes, and the close waits for it", async () => {
      const h = harness([joined("one"), joined("two"), joined("three")]);
      const started = deferred();
      const held = deferred<typeof idle>();
      h.pull.mockImplementation(async (input) => {
        if (input.shareId === "one") return idle;
        started.resolve();
        return await held.promise;
      });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      await h.sync.syncSharedChannelsForChatTarget("workspace", target);
      await started.promise;
      let closed = false;
      const closing = h.authorities.invalidate("workspace").then(() => {
        closed = true;
      });
      await Promise.resolve();
      expect(closed).toBe(false);
      held.resolve({ ...idle, fetched: 1, applied: 1 });
      await closing;
      expect(pulled(h)).toEqual(["one", "two"]);
      expect(h.state.sharedChannelSyncCursor).toBeNull();
      expect(h.notify).not.toHaveBeenCalled();
      errorSpy.mockRestore();
    });
  });

  it("rechecks a relay-ended row before the pass and syncs it once it resumes", async () => {
    let workspaceRows: JoinedSharedChannel[] = [];
    const recheck = vi.fn(async () => {
      workspaceRows = workspaceRows.map((row) =>
        row.shareId === "gone" ? { ...row, ended: false } : row,
      );
      h.workspace.sharedChannels = workspaceRows;
    });
    const h = harness(
      [joined("gone", { ended: true }), joined("left", { ended: true, left: true })],
      recheck,
    );
    workspaceRows = h.workspace.sharedChannels!;
    await h.sync.syncWorkspaceSharedChannels("workspace");
    expect(recheck).toHaveBeenCalledWith("workspace");
    expect(h.pull.mock.calls.map(([input]) => input.shareId)).toEqual(["gone"]);

    const left = harness([joined("left", { ended: true, left: true })], recheck);
    recheck.mockClear();
    await left.sync.syncWorkspaceSharedChannels("workspace");
    expect(recheck).not.toHaveBeenCalled();
  });

  it("reports signed-out rows without opening a relay", async () => {
    const h = harness([joined("one"), joined("two")]);
    h.signOut();
    await expect(h.sync.syncWorkspaceSharedChannels("workspace")).resolves.toBe(2);
    expect(h.relayForRegistered).not.toHaveBeenCalled();
  });

  it.each(["credentials", "authority"] as const)(
    "drops a renderer pass retired by %s while a pull waits",
    async (reason) => {
      const h = harness([joined("one")]);
      const started = deferred();
      const held = deferred<{
        fetched: number;
        applied: number;
        skipped: number;
        nextCursor: number;
      }>();
      h.pull.mockImplementation(() => {
        started.resolve();
        return held.promise;
      });
      const result = h.rendererPass();
      await started.promise;
      let drained: Promise<void> | undefined;
      if (reason === "credentials") h.rotateCredentials();
      else drained = h.authorities.invalidate("workspace");
      held.resolve({ fetched: 1, applied: 1, skipped: 0, nextCursor: 1 });
      await expect(result).rejects.toThrow();
      await drained;
      expect(h.state.sharedChannelSyncCursor).toBeNull();
      expect(h.write).not.toHaveBeenCalled();
      expect(h.notify).not.toHaveBeenCalled();
      expect(h.project).not.toHaveBeenCalled();
    },
  );

  it("keeps applied pages when a later page or the work after the rows fails, and reports neither as a failed pass", async () => {
    const h = harness([joined("one")]);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    h.pull.mockImplementationOnce(async (input) => {
      input.onApplied?.();
      throw new Error("ECONNRESET");
    });
    await expect(h.rendererPassForChannel()).resolves.toEqual({
      unrefreshed: 1,
      changed: true,
      failed: false,
    });
    h.pull.mockResolvedValueOnce({ fetched: 1, applied: 1, skipped: 0, nextCursor: 1 });
    h.project.mockRejectedValueOnce(new Error("projection failed"));
    await expect(h.rendererPassForChannel()).resolves.toEqual({
      unrefreshed: 1,
      changed: true,
      failed: false,
    });
    expect(h.notify).toHaveBeenCalledTimes(2);
    await expect(h.rendererPassForChannel()).resolves.toEqual({
      unrefreshed: 0,
      changed: false,
      failed: false,
    });
    errorSpy.mockRestore();
  });

  it("ends a revoked row without undoing a row joined while the end waits on the folder record", async () => {
    const h = harness([joined("one")]);
    h.pull.mockRejectedValueOnce(new ShareUnavailableError());
    const waiting = deferred();
    const recorded = deferred();
    const store = h.write.getMockImplementation()!;
    h.write.mockImplementationOnce(async (id, update) => {
      waiting.resolve();
      await recorded.promise;
      await store(id, update);
    });
    const pass = h.sync.syncWorkspaceSharedChannels("workspace");
    await waiting.promise;
    h.workspace.sharedChannels = [...h.workspace.sharedChannels!, joined("two")];
    recorded.resolve();
    await pass;
    expect(h.workspace.sharedChannels).toEqual([{ ...joined("one"), ended: true }, joined("two")]);
  });
});
