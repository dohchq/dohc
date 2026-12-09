// @vitest-environment jsdom
import "../../testing/legendListMock";
// Collection dependencies read these observers during module evaluation.
// Preload them before tests so an unfinished import cannot clean up a later test's globals.
vi.hoisted(() => {
  class ObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords(): never[] {
      return [];
    }
  }
  Object.assign(globalThis, { ResizeObserver: ObserverStub, IntersectionObserver: ObserverStub });
});
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { WorkspaceUiState } from "../../ipc/bridgeContract";
import { WORKSPACE, makeBridge, renderShell } from "../DesktopWorkspaceShell.testHarness";
// The shell loads Chats and the open b.md tab's read view and editor lazily.
// Load them here so their first import does not count against a test's wait.
import "../workbench/ChatsView";
import "../markdown/IncrementalMarkdownDocument";
import "../editor/MarkdownEditor";

function channel(id: string, name: string, createdAtMs: number) {
  return {
    id,
    name,
    slug: name.toLowerCase(),
    kind: "channel" as const,
    createdAtMs,
    updatedAtMs: createdAtMs,
    threadCount: 0,
    unreadCount: 0,
  };
}

function bridgeWithChannels(state: WorkspaceUiState | null) {
  const bridge = makeBridge(Promise.resolve(state));
  bridge.listChatChannels.mockResolvedValue({
    channels: [
      channel("channel-1", "General", 1_700_000_000_000),
      channel("channel-2", "random", 1_700_000_000_001),
    ],
    fileThreads: [],
  });
  Object.assign(bridge, {
    listChatChannelShares: vi.fn(async () => ({
      joined: [],
      sessionKey: null,
      relay: { state: "answered", granted: [], received: [], removed: [] },
    })),
  });
  return bridge;
}

describe("Chats in the unified sidebar and Full Chats tab", () => {
  it("opens a clicked channel in a Chats tab and keeps per-channel drafts across switches", async () => {
    const bridge = bridgeWithChannels(null);
    const user = userEvent.setup();
    renderShell(bridge);

    await user.click(await screen.findByTestId("activity-chats"));
    const sidePanel = await screen.findByTestId("side-panel");
    await user.click(await within(sidePanel).findByTestId("chats-open-tab"));
    const directory = await screen.findByTestId("chats-view");
    const channelButtons = await within(directory).findAllByTestId("chats-channel");
    expect(channelButtons).toHaveLength(2);
    await user.click(channelButtons[0]!);

    const tab = await screen.findByTestId(
      `tab-dohc://chats/channel/${encodeURIComponent("channel-1")}`,
    );
    expect(tab.dataset.active).toBe("true");
    expect(tab.textContent).toContain("General");
    const channelView = await screen.findByTestId("chats-channel-view");
    expect(channelView.dataset.variant).toBe("page");
    expect(within(channelView).queryByRole("button", { name: "Back" })).toBeNull();
    fireEvent.keyDown(channelView, { key: "Escape" });
    expect(screen.getByTestId("chats-channel-view")).toBe(channelView);
    expect(bridge.listChannelThreads).toHaveBeenCalledWith({
      workspaceId: WORKSPACE.workspaceId,
      channelId: "channel-1",
    });

    await user.type(screen.getByTestId("chats-new-thread-composer"), "General draft");
    await user.click(screen.getByTestId("tab-dohc://chats"));
    const directoryAgain = await screen.findByTestId("chats-view");
    await user.click(within(directoryAgain).getAllByTestId("chats-channel")[1]!);
    await waitFor(() => {
      expect(screen.getByTestId("chats-channel-title").textContent).toBe("random");
    });
    expect(tab.textContent).toContain("General");
    expect(
      screen.getByTestId(`tab-dohc://chats/channel/${encodeURIComponent("channel-2")}`).textContent,
    ).toContain("random");
    await user.type(screen.getByTestId("chats-new-thread-composer"), "Random draft");
    await user.click(screen.getByTestId("tab-dohc://chats"));
    await screen.findByTestId("chats-personal-feed");
    expect(screen.getByTestId("tab-dohc://chats").textContent).toContain("Chats");
    await user.click(within(screen.getByTestId("chats-view")).getAllByTestId("chats-channel")[0]!);
    await waitFor(() =>
      expect((screen.getByTestId("chats-new-thread-composer") as HTMLTextAreaElement).value).toBe(
        "General draft",
      ),
    );
    await user.click(
      screen.getByTestId(`tab-dohc://chats/channel/${encodeURIComponent("channel-2")}`),
    );
    await waitFor(() =>
      expect((screen.getByTestId("chats-new-thread-composer") as HTMLTextAreaElement).value).toBe(
        "Random draft",
      ),
    );
    expect(screen.getAllByTestId(/^tab-dohc:\/\/chats/)).toHaveLength(3);
  });

  it("keeps a Group's chosen Chat lane when switching to another tab and returning", async () => {
    const bridge = makeBridge(Promise.resolve(null));
    bridge.listChatChannels.mockResolvedValue({
      channels: [
        { ...channel("channel-1", "General", 1_700_000_000_000), type: "both" as const },
        { ...channel("channel-2", "random", 1_700_000_000_001), type: "both" as const },
      ],
      fileThreads: [],
    });
    Object.assign(bridge, {
      listChatChannelShares: vi.fn(async () => ({
        joined: [],
        sessionKey: null,
        relay: { state: "answered", granted: [], received: [], removed: [] },
      })),
    });
    const user = userEvent.setup();
    renderShell(bridge);

    await user.click(await screen.findByTestId("activity-chats"));
    const sidePanel = await screen.findByTestId("side-panel");
    await user.click(await within(sidePanel).findByTestId("chats-open-tab"));
    const directory = await screen.findByTestId("chats-view");
    const channels = await within(directory).findAllByTestId("chats-channel");
    await user.click(channels[0]!);
    expect(
      (await screen.findByTestId("chats-group-lane-posts")).getAttribute("aria-selected"),
    ).toBe("true");

    await user.click(screen.getByTestId("chats-group-lane-chat"));
    expect(screen.getByTestId("chats-group-lane-chat").getAttribute("aria-selected")).toBe("true");
    expect(await screen.findByTestId("chats-lane")).toBeTruthy();

    await user.click(screen.getByTestId("tab-dohc://chats"));
    await user.click(
      (await within(await screen.findByTestId("chats-view")).findAllByTestId("chats-channel"))[1]!,
    );
    await waitFor(() =>
      expect(screen.getByTestId("chats-channel-title").textContent).toBe("random"),
    );
    expect(screen.getByTestId("chats-group-lane-posts").getAttribute("aria-selected")).toBe("true");

    await user.click(
      screen.getByTestId(`tab-dohc://chats/channel/${encodeURIComponent("channel-1")}`),
    );
    await waitFor(() =>
      expect(screen.getByTestId("chats-channel-title").textContent).toBe("General"),
    );
    expect(screen.getByTestId("chats-group-lane-chat").getAttribute("aria-selected")).toBe("true");
    expect(await screen.findByTestId("chats-lane")).toBeTruthy();
  });
});
