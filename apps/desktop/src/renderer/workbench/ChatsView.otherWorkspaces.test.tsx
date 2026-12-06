// @vitest-environment jsdom
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceSummary } from "../../ipc/bridgeContract";
import {
  bridgeMock,
  channel,
  ChatsView,
  emitCloudSessionChanged,
  emitWorkspaceActivity,
} from "./ChatsView.testHarness";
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
  it("renders session-cached Groups and Agents collapsed/expanded, strips unread counts, and switches with NoticeTarget", async () => {
    const user = userEvent.setup();
    const wsA = workspace("ws-a", "Alpha");
    const wsB = workspace("ws-b", "Beta");
    const wsC = workspace("ws-c", "Gamma");
    const workspaces = [wsA, wsB, wsC];
    const onSwitchWorkspace = vi.fn();

    bridgeMock.listChatChannels.mockImplementation(
      async ({ workspaceId }: { workspaceId: string }) => {
        if (workspaceId === "ws-a") {
          return {
            channels: [
              channel({ id: "ch-design", name: "design", slug: "design", unreadCount: 7 }),
              channel({
                id: "ch-agent",
                name: "Researcher",
                slug: "researcher",
                kind: "agent",
                agentId: "agent-researcher",
                unreadCount: 4,
              }),
            ],
            fileThreads: [],
          };
        }
        return {
          channels: [channel({ id: "ch-beta", name: "general", slug: "general" })],
          fileThreads: [],
        };
      },
    );

    const first = render(
      <ChatsView
        workspaceId="ws-a"
        workspace={wsA}
        workspaces={workspaces}
        accountKey={ACCOUNT_U1}
        onSwitchWorkspace={onSwitchWorkspace}
        onOpenFileChat={vi.fn()}
        onError={vi.fn()}
      />,
    );
    await screen.findByText("design");
    first.unmount();

    render(
      <ChatsView
        workspaceId="ws-b"
        workspace={wsB}
        workspaces={workspaces}
        accountKey={ACCOUNT_U1}
        onSwitchWorkspace={onSwitchWorkspace}
        onOpenFileChat={vi.fn()}
        onError={vi.fn()}
      />,
    );
    await screen.findByTestId("chats-other-workspaces");

    const toggles = screen.getAllByTestId("chats-other-workspace-toggle");
    expect(toggles.map((btn) => btn.getAttribute("data-workspace-id"))).toEqual(["ws-a", "ws-c"]);
    expect(toggles[0]?.getAttribute("aria-expanded")).toBe("false");
    expect(toggles[1]?.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("chats-other-workspace-list")).toBeNull();

    await user.click(toggles[0]!);
    expect(toggles[0]?.getAttribute("aria-expanded")).toBe("true");
    const list = screen.getByTestId("chats-other-workspace-list");
    const rows = within(list).getAllByTestId("chats-other-workspace-row");
    expect(rows.map((row) => row.textContent)).toEqual(["design", "Researcher"]);
    expect(list.textContent).not.toContain("7");
    expect(list.textContent).not.toContain("4");
    expect(list.textContent).not.toContain("unread");

    await user.click(rows[0]!);
    expect(onSwitchWorkspace).toHaveBeenCalledWith(wsA, {
      to: "chat-channel",
      channel: "ch-design",
    });

    await user.click(rows[1]!);
    expect(onSwitchWorkspace).toHaveBeenCalledWith(wsA, {
      to: "chat-channel",
      channel: "ch-agent",
    });

    await user.click(toggles[1]!);
    const openBtn = screen.getByTestId("chats-other-workspace-open");
    expect(openBtn.textContent).toBe("Open to load chats");
    expect(screen.queryByTestId("chats-other-workspace-empty")).toBeNull();

    await user.click(openBtn);
    expect(onSwitchWorkspace).toHaveBeenCalledWith(wsC);
  });

  it("invalidates on sign-out and account switch, preserves cache on same-account rotation, and hides joined workspaces before cloudStatus settles", async () => {
    const user = userEvent.setup();
    const wsA = workspace("ws-a", "Alpha");
    const wsB = workspace("ws-b", "Beta");
    const wsJoined = joinedWorkspace("ws-j", "SharedTeam");
    const workspaces = [wsA, wsB, wsJoined];

    // B1: joined workspace is NOT eligible while accountKey is undefined (cold start).
    expect(isWorkspaceChatsEligible(wsJoined, undefined)).toBe(false);
    expect(isWorkspaceChatsEligible(wsJoined, null)).toBe(false);
    expect(isWorkspaceChatsEligible(wsJoined, ACCOUNT_U1)).toBe(true);

    bridgeMock.listChatChannels.mockResolvedValue({
      channels: [channel({ id: "ch-secret", name: "roadmap", slug: "roadmap" })],
      fileThreads: [],
    });

    for (const ws of [wsA, wsJoined]) {
      const view = render(
        <ChatsView
          workspaceId={ws.workspaceId}
          workspace={ws}
          workspaces={workspaces}
          accountKey={ACCOUNT_U1}
          onSwitchWorkspace={vi.fn()}
          onOpenFileChat={vi.fn()}
          onError={vi.fn()}
        />,
      );
      await screen.findByText("roadmap");
      view.unmount();
    }

    const { rerender } = render(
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
    await screen.findByTestId("chats-other-workspaces");

    const alphaToggle = screen
      .getAllByTestId("chats-other-workspace-toggle")
      .find((el) => el.getAttribute("data-workspace-id") === "ws-a")!;
    await user.click(alphaToggle);
    expect(
      within(screen.getByTestId("chats-other-workspace-list")).getByText("roadmap"),
    ).toBeTruthy();

    // Same-account token rotation keeps cached chats intact.
    act(() => {
      emitCloudSessionChanged(ACCOUNT_U1, "ready");
    });
    expect(
      within(screen.getByTestId("chats-other-workspace-list")).getByText("roadmap"),
    ).toBeTruthy();

    // Sign out clears cached chats and hides joined workspace.
    act(() => {
      emitCloudSessionChanged(null, "changing");
      emitCloudSessionChanged(null, "ready");
    });
    rerender(
      <ChatsView
        workspaceId="ws-b"
        workspace={wsB}
        workspaces={workspaces}
        accountKey={null}
        onSwitchWorkspace={vi.fn()}
        onOpenFileChat={vi.fn()}
        onError={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(screen.queryByTestId("chats-other-workspace-list")).toBeNull();
    });
    expect(screen.getByTestId("chats-other-workspace-open").textContent).toBe("Open to load chats");
    expect(
      screen
        .getAllByTestId("chats-other-workspace-toggle")
        .map((el) => el.getAttribute("data-workspace-id")),
    ).toEqual(["ws-a"]);

    // Account switch u-1 -> u-2 invalidates u-1's cache.
    const seed = render(
      <ChatsView
        workspaceId="ws-a"
        workspace={wsA}
        workspaces={[wsA, wsB]}
        accountKey={ACCOUNT_U1}
        onSwitchWorkspace={vi.fn()}
        onOpenFileChat={vi.fn()}
        onError={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getAllByText("roadmap").length).toBeGreaterThan(0));
    seed.unmount();

    act(() => {
      emitCloudSessionChanged(ACCOUNT_U2, "changing");
      emitCloudSessionChanged(ACCOUNT_U2, "ready");
    });
    rerender(
      <ChatsView
        workspaceId="ws-b"
        workspace={wsB}
        workspaces={[wsA, wsB]}
        accountKey={ACCOUNT_U2}
        onSwitchWorkspace={vi.fn()}
        onOpenFileChat={vi.fn()}
        onError={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(screen.queryByTestId("chats-other-workspace-list")).toBeNull();
    });
    expect(screen.getByTestId("chats-other-workspace-open").textContent).toBe("Open to load chats");
  });

  it("B2: never relabels a previous account's or previous access-fingerprint's overview under a new scope while Chats stays open", async () => {
    const wsTeam = joinedWorkspace("ws-team", "Team");
    const wsTeamNarrowed = joinedWorkspace("ws-team", "Team", {
      groupLevels: { groupDefault: "view", groups: [] },
    });
    const wsOther = workspace("ws-other", "Other");

    let call = 0;
    bridgeMock.listChatChannels.mockImplementation(() => {
      call += 1;
      if (call === 1) {
        return Promise.resolve({
          channels: [channel({ id: "ch-acct1", name: "acct1-group", slug: "acct1-group" })],
          fileThreads: [],
        });
      }
      // Subsequent reads under new account / new access fingerprint stay pending.
      return new Promise(() => {});
    });

    const { rerender } = render(
      <ChatsView
        workspaceId="ws-team"
        workspace={wsTeam}
        workspaces={[wsTeam, wsOther]}
        accountKey={ACCOUNT_U1}
        onSwitchWorkspace={vi.fn()}
        onOpenFileChat={vi.fn()}
        onError={vi.fn()}
      />,
    );
    await screen.findByText("acct1-group");
    expect(getWorkspaceChats(wsTeam, ACCOUNT_U1)?.map((c) => c.id)).toEqual(["ch-acct1"]);

    // 1. Access fingerprint narrows while Chats stays open and refresh hasn't resolved yet.
    rerender(
      <ChatsView
        workspaceId="ws-team"
        workspace={wsTeamNarrowed}
        workspaces={[wsTeamNarrowed, wsOther]}
        accountKey={ACCOUNT_U1}
        onSwitchWorkspace={vi.fn()}
        onOpenFileChat={vi.fn()}
        onError={vi.fn()}
      />,
    );
    // Must NOT relabel the old overview under the narrowed fingerprint.
    expect(getWorkspaceChats(wsTeamNarrowed, ACCOUNT_U1)).toBeNull();

    // 2. Account switches to u-2 while Chats stays open and refresh hasn't resolved yet.
    rerender(
      <ChatsView
        workspaceId="ws-team"
        workspace={wsTeam}
        workspaces={[wsTeam, wsOther]}
        accountKey={ACCOUNT_U2}
        onSwitchWorkspace={vi.fn()}
        onOpenFileChat={vi.fn()}
        onError={vi.fn()}
      />,
    );
    // Must NOT relabel u-1's overview under u-2.
    expect(getWorkspaceChats(wsTeam, ACCOUNT_U2)).toBeNull();
  });

  it("invalidates on workspace removal, access narrowing, revocation, and excludes non-membership share views", async () => {
    const user = userEvent.setup();
    const wsActive = workspace("ws-active", "Active");
    const wsRemovable = workspace("ws-rem", "Removable");
    const wsJoined = joinedWorkspace("ws-team", "Team");
    const wsFileShare = workspace("ws-file-share", "SingleFile", {
      shareView: {
        shareId: "share-file",
        subjectName: "SingleFile",
        granterEmail: "owner@example.com",
        access: "view",
      },
    });
    const initialList = [wsActive, wsRemovable, wsJoined, wsFileShare];

    bridgeMock.listChatChannels.mockResolvedValue({
      channels: [channel({ id: "ch-priv", name: "private-group", slug: "private-group" })],
      fileThreads: [],
    });

    for (const ws of [wsRemovable, wsJoined]) {
      const view = render(
        <ChatsView
          workspaceId={ws.workspaceId}
          workspace={ws}
          workspaces={initialList}
          accountKey={ACCOUNT_U1}
          onSwitchWorkspace={vi.fn()}
          onOpenFileChat={vi.fn()}
          onError={vi.fn()}
        />,
      );
      await screen.findByText("private-group");
      view.unmount();
    }

    const { rerender } = render(
      <ChatsView
        workspaceId="ws-active"
        workspace={wsActive}
        workspaces={initialList}
        accountKey={ACCOUNT_U1}
        onSwitchWorkspace={vi.fn()}
        onOpenFileChat={vi.fn()}
        onError={vi.fn()}
      />,
    );
    await screen.findByTestId("chats-other-workspaces");

    const ids = () =>
      screen
        .queryAllByTestId("chats-other-workspace-toggle")
        .map((el) => el.getAttribute("data-workspace-id"));
    expect(ids()).toEqual(["ws-rem", "ws-team"]);

    for (const btn of screen.getAllByTestId("chats-other-workspace-toggle")) {
      await user.click(btn);
    }
    expect(screen.getAllByTestId("chats-other-workspace-row")).toHaveLength(2);

    const wsTeamNarrowed = joinedWorkspace("ws-team", "Team", {
      groupLevels: { groupDefault: "view", groups: [] },
    });
    rerender(
      <ChatsView
        workspaceId="ws-active"
        workspace={wsActive}
        workspaces={[wsActive, wsRemovable, wsTeamNarrowed]}
        accountKey={ACCOUNT_U1}
        onSwitchWorkspace={vi.fn()}
        onOpenFileChat={vi.fn()}
        onError={vi.fn()}
      />,
    );
    await waitFor(() => {
      const openButtons = screen.getAllByTestId("chats-other-workspace-open");
      expect(openButtons.map((b) => b.getAttribute("data-workspace-id"))).toEqual(["ws-team"]);
    });

    const wsTeamEnded = joinedWorkspace("ws-team", "Team", { ended: true });
    rerender(
      <ChatsView
        workspaceId="ws-active"
        workspace={wsActive}
        workspaces={[wsActive, wsTeamEnded]}
        accountKey={ACCOUNT_U1}
        onSwitchWorkspace={vi.fn()}
        onOpenFileChat={vi.fn()}
        onError={vi.fn()}
      />,
    );
    expect(screen.queryByTestId("chats-other-workspaces")).toBeNull();

    // Re-adding ws-rem after removal must NOT resurrect its evicted cached chats.
    rerender(
      <ChatsView
        workspaceId="ws-active"
        workspace={wsActive}
        workspaces={[wsActive, wsRemovable]}
        accountKey={ACCOUNT_U1}
        onSwitchWorkspace={vi.fn()}
        onOpenFileChat={vi.fn()}
        onError={vi.fn()}
      />,
    );
    await user.click(screen.getByTestId("chats-other-workspace-toggle"));
    expect(screen.getByTestId("chats-other-workspace-open").textContent).toBe("Open to load chats");
  });

  it("B5: still renders Other workspaces while the active workspace overview is loading or unavailable", async () => {
    const user = userEvent.setup();
    const wsA = workspace("ws-a", "Alpha");
    const wsB = workspace("ws-b", "Beta");
    const onSwitchWorkspace = vi.fn();

    // Seed wsA first.
    bridgeMock.listChatChannels.mockResolvedValueOnce({
      channels: [channel({ id: "ch-a", name: "alpha-group", slug: "alpha-group" })],
      fileThreads: [],
    });
    const seed = render(
      <ChatsView
        workspaceId="ws-a"
        workspace={wsA}
        workspaces={[wsA, wsB]}
        accountKey={ACCOUNT_U1}
        onSwitchWorkspace={onSwitchWorkspace}
        onOpenFileChat={vi.fn()}
        onError={vi.fn()}
      />,
    );
    await screen.findByText("alpha-group");
    seed.unmount();

    // 1. Loading state on wsB still shows Other workspaces (wsA).
    let rejectB!: (err: Error) => void;
    bridgeMock.listChatChannels.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectB = reject;
        }),
    );
    render(
      <ChatsView
        workspaceId="ws-b"
        workspace={wsB}
        workspaces={[wsA, wsB]}
        accountKey={ACCOUNT_U1}
        onSwitchWorkspace={onSwitchWorkspace}
        onOpenFileChat={vi.fn()}
        onError={vi.fn()}
      />,
    );
    expect(screen.getByTestId("chats-other-workspaces")).toBeTruthy();

    // 2. Error/unavailable state on wsB keeps Try again AND Other workspaces visible.
    await act(async () => {
      rejectB(new Error("engine offline"));
    });
    await screen.findByRole("button", { name: "Try again" });
    expect(screen.getByTestId("chats-other-workspaces")).toBeTruthy();
    await user.click(screen.getByTestId("chats-other-workspace-toggle"));
    await user.click(screen.getByTestId("chats-other-workspace-row"));
    expect(onSwitchWorkspace).toHaveBeenCalledWith(wsA, {
      to: "chat-channel",
      channel: "ch-a",
    });
  });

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
    await screen.findByTestId("chats-other-workspaces");
    for (const btn of screen.getAllByTestId("chats-other-workspace-toggle")) {
      await user.click(btn);
    }
    expect(screen.queryByText("stale-from-a")).toBeNull();
    expect(screen.getByText("group-ws-b")).toBeTruthy();
    expect(screen.getByTestId("chats-other-workspace-open").getAttribute("data-workspace-id")).toBe(
      "ws-a",
    );
  });

  it("B1: ignores foreign-workspace summaryChanged events without refreshing active listChatChannels", async () => {
    const wsA = workspace("ws-a", "Alpha");
    const wsOther = workspace("other-ws", "Other");
    bridgeMock.listChatChannels.mockResolvedValue({
      channels: [channel({ id: "ch-a", name: "general", slug: "general" })],
      fileThreads: [],
    });

    render(
      <ChatsView
        workspaceId="ws-a"
        workspace={wsA}
        workspaces={[wsA, wsOther]}
        accountKey={ACCOUNT_U1}
        onSwitchWorkspace={vi.fn()}
        onOpenFileChat={vi.fn()}
        onError={vi.fn()}
      />,
    );
    await screen.findByText("general");
    const callsAfterMount = bridgeMock.listChatChannels.mock.calls.length;

    act(() => {
      emitWorkspaceActivity("other-ws", { summaryChanged: true });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(bridgeMock.listChatChannels.mock.calls.length).toBe(callsAfterMount);

    // Matching workspace activity still triggers a refresh.
    act(() => {
      emitWorkspaceActivity("ws-a");
    });
    await waitFor(() => {
      expect(bridgeMock.listChatChannels.mock.calls.length).toBeGreaterThan(callsAfterMount);
    });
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
