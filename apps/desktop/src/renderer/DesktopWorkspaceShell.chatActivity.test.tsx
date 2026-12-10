// @vitest-environment jsdom
import "./DesktopWorkspaceShell.testSupport";
import { act, screen, waitFor } from "@testing-library/react";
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
import { WORKSPACE, makeBridge, renderShell } from "./DesktopWorkspaceShell.testHarness";
import { WORKSPACE_ACTIVITY_REFRESH_DELAY_MS } from "./workspaceActivityCoalescer";

const MOUNT_STORE = "mount-store-trip";
// What the desktop CLI server reports for a chat-only write and for any other.
const CHAT = { workspaceId: WORKSPACE.workspaceId, chatChanged: true, paths: [] } as const;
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
