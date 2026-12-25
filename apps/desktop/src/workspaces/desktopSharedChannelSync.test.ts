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
    currentCredentials: () => credentials,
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
  return {
    workspace,
    state,
    authorities,
    sync,
    rendererPass,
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

  it("drops a renderer pass retired by credentials while a pull waits", async () => {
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
    h.rotateCredentials();
    held.resolve({ fetched: 1, applied: 1, skipped: 0, nextCursor: 1 });
    await expect(result).rejects.toThrow();
    expect(h.state.sharedChannelSyncCursor).toBeNull();
    expect(h.write).not.toHaveBeenCalled();
    expect(h.notify).not.toHaveBeenCalled();
    expect(h.project).not.toHaveBeenCalled();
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
