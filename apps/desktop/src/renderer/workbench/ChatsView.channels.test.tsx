// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import {
  channel,
  bridgeMock,
  message,
  thread,
  shareListing,
  emitCloudSessionChanged,
  renderView,
  navigatorView,
} from "./ChatsView.testHarness";

describe("ChatsView channels", () => {
  describe("in a joined workspace at Comment", () => {
    function joined(createsGroups: boolean, channels = [channel({ name: "Launch team" })]) {
      bridgeMock.listChatChannels.mockResolvedValue({ channels, fileThreads: [] });
      bridgeMock.listChannelThreads.mockResolvedValue({ threads: [thread()] });
      bridgeMock.listChatMessages.mockResolvedValue({ messages: [message()] });
      renderView(vi.fn(), vi.fn(), { joinedWorkspace: { createsGroups } });
    }

    // A Group's own rule decides its composer: View only reads, and Can post
    // takes posts even from a member at View.
    it.each([
      ["comment", "view", "Only admins and the owner post in Team."],
      ["view", "view", "Only admins and the owner post in Team."],
      ["view", "comment", null],
    ] as const)(
      "at %s with the Group at %s, shows the composer only where the Group takes posts",
      async (member, level, note) => {
        const team = channel({ id: "channel-team", name: "Team", wireId: "wire-team" });
        bridgeMock.listChatChannels.mockResolvedValue({ channels: [team], fileThreads: [] });
        bridgeMock.listChannelThreads.mockResolvedValue({ threads: [thread()] });
        bridgeMock.listChatMessages.mockResolvedValue({ messages: [message()] });
        renderView(vi.fn(), vi.fn(), {
          joinedWorkspace: {
            createsGroups: false,
            groupLevels: {
              groupDefault: member,
              groups: new Map<string, "view" | "comment" | "edit">(
                level === member ? [] : [["wire-team", level]],
              ),
            },
          },
        });
        fireEvent.click(await screen.findByTestId("chats-channel"));
        if (note === null) {
          expect(await screen.findByTestId("chats-new-thread-composer")).toBeTruthy();
          expect(screen.queryByTestId("chats-readonly-note")).toBeNull();
        } else {
          expect((await screen.findByTestId("chats-readonly-note")).textContent).toBe(note);
          expect(screen.queryByTestId("chats-new-thread-composer")).toBeNull();
        }
      },
    );

    it("offers New group to an admin only", async () => {
      joined(true);
      expect(await screen.findByTestId("chats-new-channel")).toBeTruthy();
      cleanup();
      joined(false);
      await screen.findByTestId("chats-channel");
      expect(screen.queryByTestId("chats-new-channel")).toBeNull();
    });
  });

  it("creates the group from Try again after the dialog closed", async () => {
    const user = userEvent.setup();
    const onError = vi.fn();
    bridgeMock.createChatChannel
      .mockRejectedValueOnce(new Error("The workspace engine is not running."))
      .mockResolvedValueOnce({
        channel: channel({ id: "channel-9", name: "launch", slug: "launch", wireId: "channel-9" }),
      });
    renderView(vi.fn(), onError);

    await user.click(await screen.findByTestId("chats-new-channel"));
    await user.type(screen.getByTestId("chats-new-channel-name"), "launch");
    await user.click(screen.getByTestId("chats-new-channel-submit"));
    await screen.findByTestId("chats-new-channel-error");
    await user.click(screen.getByTestId("chats-new-channel-cancel"));

    const retry = onError.mock.calls[0]?.[2] as () => void;
    act(() => retry());
    expect((await screen.findByTestId("chats-channel-title")).textContent).toBe("launch");
    expect(bridgeMock.createChatChannel).toHaveBeenLastCalledWith({
      workspaceId: "workspace-a",
      name: "launch",
      type: "both",
    });
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("shows a joined workspace's Groups at View with no way to post, add people or add a Group", async () => {
    bridgeMock.listChatChannels.mockResolvedValue({
      channels: [channel({ name: "Launch team" })],
      fileThreads: [],
    });
    bridgeMock.listChannelThreads.mockResolvedValue({ threads: [thread()] });
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [message()] });
    const user = userEvent.setup();
    renderView(vi.fn(), vi.fn(), {
      joinedWorkspace: {
        postingClosed: "Only people who can comment post here.",
        createsGroups: false,
      },
    });
    await user.click(await screen.findByTestId("chats-channel"));
    expect((await screen.findByTestId("chats-readonly-note")).textContent).toBe(
      "Only people who can comment post here.",
    );
    expect(screen.queryByTestId("chats-new-thread-composer")).toBeNull();
    expect(screen.queryByTestId("chats-share-channel")).toBeNull();
    await user.click(screen.getByTestId("chats-channel-back"));
    await screen.findByTestId("chats-channels-heading");
    expect(screen.queryByTestId("chats-new-channel")).toBeNull();
  });
});

describe("ChatsView panel navigator unread badges", () => {
  function navigator(readRevision: number, threadRevision = 0) {
    return navigatorView(readRevision, { onOpenInTab: vi.fn(), threadRevision });
  }

  // The in-flight race the session KEY alone cannot stop: account A's read is
  // still in flight when the user switches to B, B's listing resolves
  // unreachable first (leaving the relay lane unclaimed), and A's answered
  // response lands last. Session keys clear only at commit — the read issued
  // under the old session must be refused outright, or it restores A's rows
  // under B.
  it("refuses an old account's in-flight answer that lands after the session change", async () => {
    bridgeMock.listChatChannels.mockResolvedValue({
      channels: [channel()],
      fileThreads: [],
    });
    const invitation = {
      shareId: "share-received",
      channelWireId: "wire-received",
      granterEmail: "owner@example.com",
      access: "read-write",
      ended: false,
    };
    const answerShares: Array<(value: unknown) => void> = [];
    bridgeMock.listChatChannelShares.mockImplementation(
      () =>
        new Promise((resolve) => {
          answerShares.push(resolve);
        }),
    );
    const view = render(navigator(0));
    await waitFor(() => expect(answerShares).toHaveLength(1));
    await act(async () => {
      answerShares[0](shareListing({ sessionKey: "session-a", received: [invitation] }));
      await Promise.resolve();
    });
    expect(await screen.findByTestId("chats-join-shared")).toBeTruthy();

    view.rerender(navigator(1));
    await waitFor(() => expect(answerShares).toHaveLength(2));

    act(() => emitCloudSessionChanged("session-b"));
    await waitFor(() => expect(answerShares).toHaveLength(3));
    await act(async () => {
      answerShares[2]({
        joined: [],
        sessionKey: "session-b",
        relay: { state: "unreachable" },
      });
      await Promise.resolve();
    });
    expect(screen.queryByTestId("chats-join-shared")).toBeNull();

    await act(async () => {
      answerShares[1](shareListing({ sessionKey: "session-a", received: [invitation] }));
      await Promise.resolve();
    });
    expect(screen.queryByTestId("chats-join-shared")).toBeNull();
  });
});

describe("ChatsView Group access marks", () => {
  const groups = [
    channel({ id: "channel-hidden", name: "Hidden", wireId: "wire-hidden" }),
    channel({ id: "channel-read", name: "Read", wireId: "wire-read" }),
    channel({ id: "channel-open", name: "Open", wireId: "wire-open" }),
  ];
  function membersList(groupRules: Array<{ channelWireId: string; level: string }> | null) {
    return {
      status: "ready",
      view: {
        memberLevel: "comment",
        people: [
          { role: "owner", state: "active" },
          { role: "member", state: "active" },
        ],
        groupRules,
      },
    };
  }
  const rules = [
    { channelWireId: "wire-hidden", level: "none" },
    { channelWireId: "wire-read", level: "view" },
    { channelWireId: "wire-open", level: "comment" },
  ];
  const marks = () =>
    Object.fromEntries(
      screen.getAllByTestId("chats-channel").map((row) => {
        const mark = row.querySelector("[data-testid='chats-group-access-mark']");
        return [
          row.querySelector("[data-testid='chats-channel-name']")?.textContent,
          mark ? `${mark.getAttribute("data-level")}: ${mark.getAttribute("title")}` : null,
        ];
      }),
    );

  it.each([
    ["the owner", {}],
    ["an admin", { joinedWorkspace: { createsGroups: true } }],
  ] as const)("shows %s which Groups a rule hides or makes read-only", async (_who, extra) => {
    bridgeMock.listChatChannels.mockResolvedValue({ channels: groups, fileThreads: [] });
    bridgeMock.workspaceMembers.mockResolvedValue(membersList(rules));
    renderView(vi.fn(), vi.fn(), extra);
    await waitFor(() =>
      expect(marks()).toEqual({
        Hidden: "none: Hidden from members",
        Read: "view: Members can read only",
        Open: null,
      }),
    );
    expect(screen.getByRole("button", { name: /Hidden.*Hidden from members/ })).toBeTruthy();
  });

  it("opens Group settings from a Group's menu, and saves while the owner is alone", async () => {
    const user = userEvent.setup();
    const onShowFolder = vi.fn();
    bridgeMock.listChatChannels.mockResolvedValue({
      channels: [
        ...groups,
        channel({ id: "channel-team", name: "Team", wireId: "wire-team", folderPath: "Team" }),
      ],
      fileThreads: [],
    });
    bridgeMock.workspaceMembers.mockImplementation(async (input: { request: { action: string } }) =>
      input.request.action === "group"
        ? { status: "ready" }
        : {
            status: "ready",
            view: {
              memberLevel: "comment",
              people: [{ role: "owner", state: "active" }],
              groupRules: [],
              inviteLink: null,
            },
          },
    );
    renderView(vi.fn(), vi.fn(), { onShowFolder });
    const row = (name: string) =>
      screen.getAllByTestId("chats-channel").find((entry) => entry.textContent === name)!;
    await screen.findAllByTestId("chats-channel");
    fireEvent.contextMenu(row("Team"), { clientX: 40, clientY: 60 });
    await user.click(await screen.findByTestId("chat-row-menu-show-folder"));
    expect(onShowFolder).toHaveBeenCalledExactlyOnceWith("Team");
    fireEvent.contextMenu(row("Open"), { clientX: 40, clientY: 60 });
    expect(screen.queryByTestId("chat-row-menu-show-folder")).toBeNull();
    await user.click(screen.getByTestId("chat-row-menu-group-settings"));
    const dialog = await screen.findByTestId("chats-group-settings-dialog");
    expect(dialog.textContent).toContain("Open");
    expect(dialog.textContent).toContain("Only you are in this workspace.");
    await user.click(await screen.findByRole("radio", { name: "View only" }));
    await user.click(screen.getByTestId("chats-group-settings-save"));
    await waitFor(() =>
      expect(bridgeMock.workspaceMembers).toHaveBeenCalledWith({
        workspaceId: "workspace-a",
        request: { action: "group", group: "wire-open", level: "view" },
      }),
    );
    await waitFor(() => expect(screen.queryByTestId("chats-group-settings-dialog")).toBeNull());
  });
});
