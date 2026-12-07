// @vitest-environment jsdom
import "./DesktopWorkspaceShell.testSupport";
import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  parseWorkspaceActivityEventForIpc,
  type ListWorkspaceFilesPayload,
} from "../ipc/bridgeContract";
import { CHANNELS } from "../ipc/channels";
import {
  broadcastWorkspaceActivity,
  coalesceWorkspaceActivity,
  workspaceActivityPayload,
  type WorkspaceActivityScope,
} from "../ipc/workspaceActivityBroadcast";
import { WorkspaceFileListingCache } from "../workspaces/workspaceFileListingCache";
import {
  SYNC_STATUS,
  WORKSPACE,
  makeBridge,
  renderShell,
} from "./DesktopWorkspaceShell.testHarness";
import { WORKSPACE_ACTIVITY_REFRESH_DELAY_MS } from "./workspaceActivityCoalescer";

const MOUNT_STORE = "mount-store-trip";
// What the desktop CLI server reports for a chat-only write and for any other.
const CHAT = { workspaceId: WORKSPACE.workspaceId, chatChanged: true, paths: [] } as const;
const BROAD = { workspaceId: WORKSPACE.workspaceId, chatChanged: true } as const;
// Longer than main's 100 ms coalescing window and the shell's refresh delay.
const SETTLE_MS = 100 + WORKSPACE_ACTIVITY_REFRESH_DELAY_MS + 50;

// Main's half of a workspace activity ping, as sendRendererActivity and the
// listWorkspaceFiles handler run it: the coalescer, mount forwarding, the
// complete-listing cache, the broadcast, and the preload's parse.
function mainProcess(bridge: ReturnType<typeof makeBridge>) {
  const cache = new WorkspaceFileListingCache("linux");
  const attachmentId = Symbol("attachment");
  const counts = { walks: 0, listings: 0 };
  const lister = bridge.listWorkspaceFiles.getMockImplementation()!;
  bridge.listWorkspaceFiles.mockImplementation(async (input: ListWorkspaceFilesPayload) => {
    counts.listings += 1;
    const { visibility } = await lister(input);
    const listing = await cache.list({
      workspaceId: input.workspaceId,
      attachmentId,
      allowCached: input.allowCached === true,
      load: async () => {
        counts.walks += 1;
        const { visibility: _visibility, ...walked } = await lister(input);
        return walked;
      },
    });
    return { ...listing, visibility };
  });
  const window = {
    webContents: {
      id: 1,
      send(channel: string, payload: unknown) {
        expect(channel).toBe(CHANNELS.workspaceActivity);
        bridge.emitWorkspaceActivity(parseWorkspaceActivityEventForIpc(structuredClone(payload)));
      },
    },
  };
  const notify = coalesceWorkspaceActivity((scope?: WorkspaceActivityScope) => {
    // As main forwards a mounted share's activity.
    if (scope?.workspaceId === MOUNT_STORE)
      scope = {
        workspaceId: WORKSPACE.workspaceId,
        ...(scope.summaryChanged ? { summaryChanged: true } : {}),
        ...(scope.chatChanged ? { chatChanged: true } : {}),
        ...(scope.pathSetChanged !== undefined ? { pathSetChanged: scope.pathSetChanged } : {}),
        ...(scope.paths ? { paths: scope.paths.map((path) => `shared-with-me/Trip/${path}`) } : {}),
      };
    cache.invalidate(workspaceActivityPayload(scope));
    broadcastWorkspaceActivity({
      windows: [window],
      activeWorkspaceIdOf: () => WORKSPACE.workspaceId,
      scope,
    });
  });
  return { notify, counts };
}

async function readyShell() {
  const bridge = makeBridge(Promise.resolve(null));
  const main = mainProcess(bridge);
  renderShell(bridge);
  await screen.findAllByTestId("tree-row");
  await waitFor(() => expect(bridge.workspaceActivitySubscriberCount()).toBeGreaterThan(1));
  await waitFor(() => expect(main.counts.walks).toBe(1));
  return { bridge, ...main };
}

async function advance(ms = SETTLE_MS) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe("an agent posting through the CLI", () => {
  it("lists no files and reads no Collections or History, while the unread badge still updates", async () => {
    const { bridge, notify, counts } = await readyShell();
    const listings = counts.listings;
    const collections = bridge.listCollections.mock.calls.length;
    const history = bridge.listHistory.mock.calls.length;
    const unread = bridge.listChatUnread.mock.calls.length;
    vi.useFakeTimers();

    for (let post = 0; post < 30; post += 1) {
      notify(CHAT);
      await advance(150);
    }
    await advance();

    expect(counts.listings - listings).toBe(0);
    expect(counts.walks).toBe(1);
    expect(bridge.listCollections.mock.calls.length - collections).toBe(0);
    expect(bridge.listHistory.mock.calls.length - history).toBe(0);
    expect(bridge.listChatUnread.mock.calls.length - unread).toBe(30);
  });

  it("lists no files while the first listing is still out", async () => {
    const bridge = makeBridge(Promise.resolve(null));
    bridge.listWorkspaceFiles.mockReturnValue(new Promise(() => {}));
    const { notify } = mainProcess(bridge);
    renderShell(bridge);
    await waitFor(() => expect(bridge.workspaceActivitySubscriberCount()).toBeGreaterThan(1));
    const listings = bridge.listWorkspaceFiles.mock.calls.length;
    vi.useFakeTimers();

    notify(CHAT);
    await advance();

    expect(bridge.listWorkspaceFiles.mock.calls.length - listings).toBe(0);
  });

  it("still lists files after a CLI file write, rename, or General provisioning", async () => {
    const { bridge, notify, counts } = await readyShell();
    const collections = bridge.listCollections.mock.calls.length;
    vi.useFakeTimers();

    // Provisioning reports broadly, then the post reports chat only.
    notify(BROAD);
    notify(CHAT);
    await advance();

    expect(counts.walks).toBe(2);
    expect(bridge.listCollections.mock.calls.length - collections).toBe(1);
  });

  it.each([true, false])(
    "keeps a content-only edit's cached listing when chat merges with it (chat first: %s)",
    async (chatFirst) => {
      const { notify, counts } = await readyShell();
      const listings = counts.listings;
      vi.useFakeTimers();
      const chat = CHAT;
      const edit = { workspaceId: WORKSPACE.workspaceId, paths: ["a.md"], pathSetChanged: false };

      notify(chatFirst ? chat : edit);
      notify(chatFirst ? edit : chat);
      await advance();

      expect(counts.listings - listings).toBe(1);
      expect(counts.walks).toBe(1);
    },
  );

  it.each([true, false])(
    "walks again when chat merges with a file event (chat first: %s)",
    async (chatFirst) => {
      const { notify, counts } = await readyShell();
      vi.useFakeTimers();
      const chat = CHAT;
      const created = { workspaceId: WORKSPACE.workspaceId, paths: ["c.md"] };

      notify(chatFirst ? chat : created);
      notify(chatFirst ? created : chat);
      await advance();

      expect(counts.walks).toBe(2);
    },
  );

  it("lists no files for chat in a mounted share, and refreshes for its files", async () => {
    const { bridge, notify, counts } = await readyShell();
    const unread = bridge.listChatUnread.mock.calls.length;
    vi.useFakeTimers();

    notify({ workspaceId: MOUNT_STORE, chatChanged: true, paths: [] });
    await advance();
    expect(counts.walks).toBe(1);
    expect(bridge.listChatUnread.mock.calls.length - unread).toBe(1);

    notify({ workspaceId: MOUNT_STORE, paths: ["plan.md"] });
    await advance();
    expect(counts.walks).toBe(2);
  });

  it("lets the sync indicator settle on the sync engine's own reports", async () => {
    const { bridge, notify } = await readyShell();
    let status = SYNC_STATUS;
    bridge.getSyncStatus.mockImplementation(async () => status);
    vi.useFakeTimers();

    notify(CHAT);
    await advance();
    // The queued cloud sync reports each state change itself.
    status = { ...SYNC_STATUS, state: "syncing" };
    notify({ workspaceId: WORKSPACE.workspaceId, pathSetChanged: false });
    await advance();
    expect(screen.getByTestId("sync-status").dataset.state).toBe("syncing");
    status = SYNC_STATUS;
    notify({ workspaceId: WORKSPACE.workspaceId, pathSetChanged: false });
    await advance();
    expect(screen.getByTestId("sync-status").dataset.state).toBe("synced");
  });

  it("keeps Search's file-name matches through a post", async () => {
    const { bridge, notify } = await readyShell();
    const user = userEvent.setup();
    await user.click(screen.getByTestId("sidebar-search-toggle"));
    await user.type(screen.getByTestId("search-input"), "b.md");
    await waitFor(() => expect(bridge.searchWorkspace).toHaveBeenCalled());
    const { searchId } = bridge.searchWorkspace.mock.calls.at(-1)![0];
    act(() => {
      bridge.emitSearchResults({ searchId, entries: [], done: true, limitHit: false });
    });
    await screen.findByTestId("search-name-suggestion");
    vi.useFakeTimers();

    notify(CHAT);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(screen.getAllByTestId("search-name-suggestion").map((row) => row.textContent)).toEqual([
      "b",
    ]);
  });

  it("ignores foreign-workspace summaryChanged events without refreshing files, history, collections, datasets, or unread", async () => {
    const { bridge, notify, counts } = await readyShell();
    const listings = counts.listings;
    const collections = bridge.listCollections.mock.calls.length;
    const datasets = bridge.dataset.mock.calls.length;
    const history = bridge.listHistory.mock.calls.length;
    const unread = bridge.listChatUnread.mock.calls.length;
    vi.useFakeTimers();

    notify({
      workspaceId: "other-ws",
      summaryChanged: true,
      paths: ["secret.md"],
      chatChanged: true,
    });
    await advance();

    expect(counts.listings - listings).toBe(0);
    expect(counts.walks).toBe(1);
    expect(bridge.listCollections.mock.calls.length - collections).toBe(0);
    expect(bridge.dataset.mock.calls.length - datasets).toBe(0);
    expect(bridge.listHistory.mock.calls.length - history).toBe(0);
    expect(bridge.listChatUnread.mock.calls.length - unread).toBe(0);
  });
});
