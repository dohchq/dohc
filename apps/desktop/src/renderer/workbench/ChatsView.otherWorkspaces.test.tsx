// @vitest-environment jsdom
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { WorkspaceSummary } from "../../ipc/bridgeContract";
import { bridgeMock, channel, ChatsView, emitCloudSessionChanged } from "./ChatsView.testHarness";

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

    // Visit ws-a first so its active Groups and Agents enter the session cache.
    const first = render(
      <ChatsView
        workspaceId="ws-a"
        workspaces={workspaces}
        accountKey="https://relay.example|u-1"
        onSwitchWorkspace={onSwitchWorkspace}
        onOpenFileChat={vi.fn()}
        onError={vi.fn()}
      />,
    );
    await screen.findByText("design");
    first.unmount();

    // Switch to ws-b: ws-a is cached, ws-c was never opened this session.
    render(
      <ChatsView
        workspaceId="ws-b"
        workspaces={workspaces}
        accountKey="https://relay.example|u-1"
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

    // Expand ws-a: shows cached Group and Agent with NO unread badges or counts.
    await user.click(toggles[0]!);
    expect(toggles[0]?.getAttribute("aria-expanded")).toBe("true");
    const list = screen.getByTestId("chats-other-workspace-list");
    const rows = within(list).getAllByTestId("chats-other-workspace-row");
    expect(rows.map((row) => row.textContent)).toEqual(["design", "Researcher"]);
    expect(list.textContent).not.toContain("7");
    expect(list.textContent).not.toContain("4");
    expect(list.textContent).not.toContain("unread");

    // Clicking a Group row switches workspace with NoticeTarget { to: "chat-channel", channel }.
    await user.click(rows[0]!);
    expect(onSwitchWorkspace).toHaveBeenCalledWith(wsA, {
      to: "chat-channel",
      channel: "ch-design",
    });

    // Clicking an Agent row switches workspace with its exact channel target.
    await user.click(rows[1]!);
    expect(onSwitchWorkspace).toHaveBeenCalledWith(wsA, {
      to: "chat-channel",
      channel: "ch-agent",
    });

    // Expand uncached ws-c: shows "Open to load chats" (never bluffs "No chats").
    await user.click(toggles[1]!);
    const openBtn = screen.getByTestId("chats-other-workspace-open");
    expect(openBtn.textContent).toBe("Open to load chats");
    expect(screen.queryByTestId("chats-other-workspace-empty")).toBeNull();

    await user.click(openBtn);
    expect(onSwitchWorkspace).toHaveBeenCalledWith(wsC);
  });

  it("invalidates cached chats on sign-out and account switch", async () => {
    const user = userEvent.setup();
    const wsA = workspace("ws-a", "Alpha");
    const wsB = workspace("ws-b", "Beta");
    const wsJoined = joinedWorkspace("ws-j", "SharedTeam");
    const workspaces = [wsA, wsB, wsJoined];

    bridgeMock.listChatChannels.mockResolvedValue({
      channels: [channel({ id: "ch-secret", name: "roadmap", slug: "roadmap" })],
      fileThreads: [],
    });

    // Seed ws-a and ws-j under account 1.
    for (const id of ["ws-a", "ws-j"]) {
      const view = render(
        <ChatsView
          workspaceId={id}
          workspaces={workspaces}
          accountKey="https://relay.example|u-1"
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
        workspaces={workspaces}
        accountKey="https://relay.example|u-1"
        onSwitchWorkspace={vi.fn()}
        onOpenFileChat={vi.fn()}
        onError={vi.fn()}
      />,
    );
    await screen.findByTestId("chats-other-workspaces");

    // Expand ws-a and verify cached chat is visible before sign-out.
    const alphaToggle = screen
      .getAllByTestId("chats-other-workspace-toggle")
      .find((el) => el.getAttribute("data-workspace-id") === "ws-a")!;
    await user.click(alphaToggle);
    expect(
      within(screen.getByTestId("chats-other-workspace-list")).getByText("roadmap"),
    ).toBeTruthy();

    // Sign out via cloud session change event: cached chats vanish immediately, joined workspace hidden.
    act(() => {
      emitCloudSessionChanged(null, "changing");
      emitCloudSessionChanged(null, "ready");
    });
    rerender(
      <ChatsView
        workspaceId="ws-b"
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
    // Joined workspace is excluded while signed out.
    expect(
      screen
        .getAllByTestId("chats-other-workspace-toggle")
        .map((el) => el.getAttribute("data-workspace-id")),
    ).toEqual(["ws-a"]);

    // Sign in as account 1 again, seed ws-a, then switch to account 2: account 1 chats must not survive.
    const seed = render(
      <ChatsView
        workspaceId="ws-a"
        workspaces={[wsA, wsB]}
        accountKey="https://relay.example|u-1"
        onSwitchWorkspace={vi.fn()}
        onOpenFileChat={vi.fn()}
        onError={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getAllByText("roadmap").length).toBeGreaterThan(0));
    seed.unmount();

    act(() => {
      emitCloudSessionChanged("https://relay.example|u-2", "changing");
      emitCloudSessionChanged("https://relay.example|u-2", "ready");
    });
    rerender(
      <ChatsView
        workspaceId="ws-b"
        workspaces={[wsA, wsB]}
        accountKey="https://relay.example|u-2"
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

    // Seed wsRemovable and wsJoined.
    for (const id of ["ws-rem", "ws-team"]) {
      const view = render(
        <ChatsView
          workspaceId={id}
          workspaces={initialList}
          accountKey="https://relay.example|u-1"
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
        workspaces={initialList}
        accountKey="https://relay.example|u-1"
        onSwitchWorkspace={vi.fn()}
        onOpenFileChat={vi.fn()}
        onError={vi.fn()}
      />,
    );
    await screen.findByTestId("chats-other-workspaces");

    // Single-file share view is excluded.
    const ids = () =>
      screen
        .queryAllByTestId("chats-other-workspace-toggle")
        .map((el) => el.getAttribute("data-workspace-id"));
    expect(ids()).toEqual(["ws-rem", "ws-team"]);

    // Expand both ws-rem and ws-team.
    for (const btn of screen.getAllByTestId("chats-other-workspace-toggle")) {
      await user.click(btn);
    }
    expect(screen.getAllByTestId("chats-other-workspace-row")).toHaveLength(2);

    // 1. Access narrowing on ws-team invalidates its cached chats immediately.
    const wsTeamNarrowed = joinedWorkspace("ws-team", "Team", {
      groupLevels: { groupDefault: "view", groups: [] },
    });
    rerender(
      <ChatsView
        workspaceId="ws-active"
        workspaces={[wsActive, wsRemovable, wsTeamNarrowed]}
        accountKey="https://relay.example|u-1"
        onSwitchWorkspace={vi.fn()}
        onOpenFileChat={vi.fn()}
        onError={vi.fn()}
      />,
    );
    await waitFor(() => {
      const openButtons = screen.getAllByTestId("chats-other-workspace-open");
      expect(openButtons.map((b) => b.getAttribute("data-workspace-id"))).toEqual(["ws-team"]);
    });

    // 2. Revoking ws-team (ended: true) and removing ws-rem hides both and evicts ws-rem's cache.
    const wsTeamEnded = joinedWorkspace("ws-team", "Team", { ended: true });
    rerender(
      <ChatsView
        workspaceId="ws-active"
        workspaces={[wsActive, wsTeamEnded]}
        accountKey="https://relay.example|u-1"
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
        workspaces={[wsActive, wsRemovable]}
        accountKey="https://relay.example|u-1"
        onSwitchWorkspace={vi.fn()}
        onOpenFileChat={vi.fn()}
        onError={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("chats-other-workspace-open").textContent).toBe(
        "Open to load chats",
      );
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
        workspaces={workspaces}
        accountKey="https://relay.example|u-1"
        onSwitchWorkspace={vi.fn()}
        onOpenFileChat={vi.fn()}
        onError={vi.fn()}
      />,
    );

    // Switch to ws-b before ws-a resolves, then resolve ws-a late.
    rerender(
      <ChatsView
        workspaceId="ws-b"
        workspaces={workspaces}
        accountKey="https://relay.example|u-1"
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

    // Open ws-c and check ws-b (cached cleanly with group-ws-b) and ws-a (still uncached).
    render(
      <ChatsView
        workspaceId="ws-c"
        workspaces={workspaces}
        accountKey="https://relay.example|u-1"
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
});
