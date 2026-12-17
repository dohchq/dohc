// @vitest-environment jsdom
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceSummary } from "../../../../desktop/src/ipc/bridgeContract";
import { bridgeMock, channel, ChatsView } from "./ChatsView.testHarness";
import {
  clearWorkspaceChatsCache,
  getWorkspaceChats,
  isWorkspaceChatsEligible,
} from "./workspaceChatsCache";

const ACCOUNT_U1 = "https://server.example#https://relay.example#u-1";
const ACCOUNT_U2 = "https://server.example#https://relay.example#u-2";
const ACCOUNT_OTHER_RELAY = "https://server.example#https://other-relay.example#u-1";

function workspace(
  id: string,
  name: string,
  extra: Partial<WorkspaceSummary> = {},
): WorkspaceSummary {
  return {
    workspaceId: id,
    rootPath: `/workspaces/${name}`,
    kind: "personal",
    mode: "local-first",
    ...extra,
  };
}

function joinedWorkspace(
  id: string,
  name: string,
  shareOverrides: Partial<NonNullable<WorkspaceSummary["shareView"]>> = {},
): WorkspaceSummary {
  return workspace(id, name, {
    shareView: {
      shareId: `share-${id}`,
      subjectName: name,
      recipientUserId: "u-1",
      relayUrl: "https://relay.example",
      granterEmail: "owner@example.com",
      membership: true,
      role: "member",
      access: "edit",
      groupLevels: {
        groupDefault: "edit",
        groups: [{ channelWireId: "wire-design", level: "edit" }],
      },
      ...shareOverrides,
    },
  });
}

beforeEach(() => {
  clearWorkspaceChatsCache();
});

describe("ChatsView other registered workspaces", () => {
  it("never lets a slow workspace A response contaminate workspace B's cache", async () => {
    const user = userEvent.setup();
    const wsA = workspace("ws-a", "Alpha");
    const wsB = workspace("ws-b", "Beta");
    const wsC = workspace("ws-c", "Gamma");
    const workspaces = [wsA, wsB, wsC];

    let resolveA!: (value: { channels: ReturnType<typeof channel>[]; fileThreads: [] }) => void;
    bridgeMock.listChatChannels.mockImplementation(({ workspaceId }: { workspaceId: string }) => {
      if (workspaceId === "ws-a") {
        return new Promise((resolve) => {
          resolveA = resolve;
        });
      }
      return Promise.resolve({
        channels: [
          channel({ id: `ch-${workspaceId}`, name: `group-${workspaceId}`, slug: workspaceId }),
        ],
        fileThreads: [],
      });
    });

    const { rerender, unmount } = render(
      <ChatsView
        workspaceId="ws-a"
        workspace={wsA}
        workspaces={workspaces}
        accountKey={ACCOUNT_U1}
        onSwitchWorkspace={vi.fn()}
        onOpenFileChat={vi.fn()}
        onError={vi.fn()}
      />,
    );

    rerender(
      <ChatsView
        workspaceId="ws-b"
        workspace={wsB}
        workspaces={workspaces}
        accountKey={ACCOUNT_U1}
        onSwitchWorkspace={vi.fn()}
        onOpenFileChat={vi.fn()}
        onError={vi.fn()}
      />,
    );
    await screen.findByText("group-ws-b");
    await act(async () => {
      resolveA({
        channels: [channel({ id: "ch-stale-a", name: "stale-from-a", slug: "stale-from-a" })],
        fileThreads: [],
      });
    });
    unmount();

    render(
      <ChatsView
        workspaceId="ws-c"
        workspace={wsC}
        workspaces={workspaces}
        accountKey={ACCOUNT_U1}
        onSwitchWorkspace={vi.fn()}
        onOpenFileChat={vi.fn()}
        onError={vi.fn()}
      />,
    );
    await screen.findByText("group-ws-c");
    for (const btn of screen.getAllByTestId("chats-other-workspace-toggle")) {
      await user.click(btn);
    }
    expect(screen.queryByText("stale-from-a")).toBeNull();
    expect(screen.getByText("group-ws-b")).toBeTruthy();
    expect(screen.getByTestId("chats-other-workspace-open").getAttribute("data-workspace-id")).toBe(
      "ws-a",
    );
  });

  it("keeps an expanded other-workspace section open when the active workspace finishes loading", async () => {
    const user = userEvent.setup();
    const wsB = workspace("ws-b", "Beta");
    const wsC = workspace("ws-c", "Gamma");
    const workspaces = [wsB, wsC];

    let resolveC!: (value: { channels: ReturnType<typeof channel>[]; fileThreads: [] }) => void;
    bridgeMock.listChatChannels.mockImplementation(({ workspaceId }: { workspaceId: string }) => {
      if (workspaceId === "ws-c") {
        return new Promise((resolve) => {
          resolveC = resolve;
        });
      }
      return Promise.resolve({
        channels: [
          channel({ id: `ch-${workspaceId}`, name: `group-${workspaceId}`, slug: workspaceId }),
        ],
        fileThreads: [],
      });
    });

    const seed = render(
      <ChatsView
        workspaceId="ws-b"
        workspace={wsB}
        workspaces={workspaces}
        accountKey={ACCOUNT_U1}
        onSwitchWorkspace={vi.fn()}
        onOpenFileChat={vi.fn()}
        onError={vi.fn()}
      />,
    );
    await screen.findByText("group-ws-b");
    seed.unmount();

    render(
      <ChatsView
        workspaceId="ws-c"
        workspace={wsC}
        workspaces={workspaces}
        accountKey={ACCOUNT_U1}
        onSwitchWorkspace={vi.fn()}
        onOpenFileChat={vi.fn()}
        onError={vi.fn()}
      />,
    );
    await user.click(await screen.findByTestId("chats-other-workspace-toggle"));
    expect(screen.getByText("group-ws-b")).toBeTruthy();

    await act(async () => {
      resolveC({
        channels: [channel({ id: "ch-ws-c", name: "group-ws-c", slug: "ws-c" })],
        fileThreads: [],
      });
    });
    await screen.findByText("group-ws-c");
    expect(screen.getByTestId("chats-other-workspace-toggle").getAttribute("aria-expanded")).toBe(
      "true",
    );
    expect(screen.getByText("group-ws-b")).toBeTruthy();
  });

  it("B2: never records or shows a joined workspace belonging to a different user or relay under the current account", async () => {
    const wsActive = workspace("ws-active", "Active");
    const wsOtherUser = joinedWorkspace("ws-other-user", "UserOneTeam", {
      recipientUserId: "u-1",
      relayUrl: "https://relay.example",
    });
    const wsOtherRelay = joinedWorkspace("ws-other-relay", "OtherRelayTeam", {
      recipientUserId: "u-1",
      relayUrl: "https://other-relay.example",
    });
    const wsNoRelay = joinedWorkspace("ws-no-relay", "NoRelayTeam", {
      recipientUserId: "u-1",
      relayUrl: undefined,
    });

    expect(isWorkspaceChatsEligible(wsOtherUser, ACCOUNT_U2)).toBe(false);
    expect(isWorkspaceChatsEligible(wsOtherRelay, ACCOUNT_U1)).toBe(false);
    expect(isWorkspaceChatsEligible(wsOtherRelay, ACCOUNT_OTHER_RELAY)).toBe(true);
    expect(isWorkspaceChatsEligible(wsNoRelay, ACCOUNT_U1)).toBe(false);

    bridgeMock.listChatChannels.mockResolvedValue({
      channels: [channel({ id: "ch-priv", name: "retained-group", slug: "retained-group" })],
      fileThreads: [],
    });

    // Opening a retained joined copy belonging to u-1 while signed in as u-2 must NOT record it.
    const foreignUserView = render(
      <ChatsView
        workspaceId="ws-other-user"
        workspace={wsOtherUser}
        workspaces={[wsActive, wsOtherUser, wsOtherRelay]}
        accountKey={ACCOUNT_U2}
        onSwitchWorkspace={vi.fn()}
        onOpenFileChat={vi.fn()}
        onError={vi.fn()}
      />,
    );
    await screen.findByText("retained-group");
    expect(getWorkspaceChats(wsOtherUser, ACCOUNT_U2)).toBeNull();
    foreignUserView.unmount();

    // Opening a joined copy from another relay while signed into relay.example must NOT record it.
    const foreignRelayView = render(
      <ChatsView
        workspaceId="ws-other-relay"
        workspace={wsOtherRelay}
        workspaces={[wsActive, wsOtherUser, wsOtherRelay]}
        accountKey={ACCOUNT_U1}
        onSwitchWorkspace={vi.fn()}
        onOpenFileChat={vi.fn()}
        onError={vi.fn()}
      />,
    );
    await screen.findByText("retained-group");
    expect(getWorkspaceChats(wsOtherRelay, ACCOUNT_U1)).toBeNull();
    foreignRelayView.unmount();

    // Switching to wsActive as u-2 hides both foreign-user and foreign-relay joined workspaces.
    render(
      <ChatsView
        workspaceId="ws-active"
        workspace={wsActive}
        workspaces={[wsActive, wsOtherUser, wsOtherRelay]}
        accountKey={ACCOUNT_U2}
        onSwitchWorkspace={vi.fn()}
        onOpenFileChat={vi.fn()}
        onError={vi.fn()}
      />,
    );
    await screen.findByText("retained-group");
    expect(screen.queryByTestId("chats-other-workspaces")).toBeNull();
  });
});
