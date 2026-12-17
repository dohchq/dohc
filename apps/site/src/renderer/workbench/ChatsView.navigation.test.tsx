// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { formatChatFileReferenceToken } from "@dohc/workspace-contracts/chat-mentions";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { ChatBookmarkRecord } from "../../../../desktop/src/ipc/bridgeContract";
import { chatTabPath } from "../../../../desktop/src/renderer/workbench/workbenchState";
import {
  ChatsView,
  NOW,
  channel,
  thread,
  message,
  shareListing,
  emitCloudSessionChanged,
  bridgeMock,
  renderView,
} from "./ChatsView.testHarness";
import { deferred } from "../../../../desktop/src/testing/deferred";
import { emptyChatViewCache } from "../../../../desktop/src/renderer/workbench/chatViewCache";
import type { ChatsNav } from "../../../../desktop/src/renderer/shell/chatsNav";
import type { ChatsDrafts } from "./ChatsView";

describe("ChatsView side-pane conversation", () => {
  const groupPosts = channel({ type: "posts", name: "Launch" });
  const groupChat = channel({ type: "chat", name: "Launch" });
  const agent = channel({ type: "chat", kind: "agent", name: "Nova" });
  const reference = { path: "docs/launch checklist.md", label: "Launch checklist" };
  const cases: { surface: string; initialNav: ChatsNav; composerId: string }[] = [
    {
      surface: "Group posts",
      initialNav: { level: "channel", channel: groupPosts },
      composerId: "chats-new-thread-composer",
    },
    {
      surface: "Group chat",
      initialNav: { level: "channel", channel: groupChat },
      composerId: "chats-lane-composer",
    },
    {
      surface: "Group thread",
      initialNav: { level: "thread", channel: groupPosts, thread: thread() },
      composerId: "chats-composer",
    },
    {
      surface: "Agent chat",
      initialNav: { level: "channel", channel: agent },
      composerId: "chats-lane-composer",
    },
  ];

  it("reports a rejected paste in a regular Group chat without losing the draft", async () => {
    const group = channel({ type: "chat", folderPath: "Launch" });
    bridgeMock.listChatChannels.mockResolvedValue({ channels: [group], fileThreads: [] });
    bridgeMock.getDroppedFilePaths.mockReturnValue([]);
    const { onError } = renderView(vi.fn(), vi.fn(), {
      variant: "panel",
      sidePane: true,
      initialNav: { level: "channel", channel: group },
    });
    const composer = await screen.findByTestId<HTMLTextAreaElement>("chats-lane-composer");
    fireEvent.change(composer, { target: { value: "See the clip" } });
    fireEvent.paste(composer, {
      clipboardData: {
        files: [new File(["clip"], "launch.mp4", { type: "video/mp4" })],
        getData: () => "",
      },
    });
    await waitFor(() => expect(onError.mock.calls[0]?.[0]).toContain("launch.mp4"));
    expect(composer.value).toBe("See the clip");
  });

  it.each(cases)(
    "opens $surface and inserts the current file reference into an unsent draft",
    async ({ initialNav, composerId }) => {
      if (initialNav.level !== "channel" && initialNav.level !== "thread") throw new Error("seed");
      bridgeMock.listChatChannels.mockResolvedValue({
        channels: [initialNav.channel],
        fileThreads: [],
      });
      const onDraftsChange = vi.fn<(drafts: ChatsDrafts) => void>();
      const pane = renderView(vi.fn(), vi.fn(), {
        variant: "panel",
        sidePane: true,
        initialNav,
        currentTabReference: reference,
        onDraftsChange,
      });
      const composer = (await screen.findByTestId(composerId)) as HTMLTextAreaElement;
      expect(composer.closest("[data-variant='panel']")).toBeTruthy();
      const chip = await screen.findByRole("button", { name: "Reference Launch checklist" });
      expect(chip.textContent).toContain("+");
      fireEvent.change(composer, { target: { value: "Please read" } });
      await userEvent.click(chip);
      const body = `Please read ${formatChatFileReferenceToken(reference)} `;
      expect(composer.value).toBe(body);
      expect(document.activeElement).toBe(composer);
      expect(screen.queryByTestId("chats-view")).toBeNull();
      expect(bridgeMock.sendChatMessage).not.toHaveBeenCalled();
      expect(bridgeMock.startChannelThread).not.toHaveBeenCalled();

      const initialDrafts = onDraftsChange.mock.lastCall?.[0];
      pane.unmount();
      renderView(vi.fn(), vi.fn(), { variant: "page", initialNav, initialDrafts });
      expect(((await screen.findByTestId(composerId)) as HTMLTextAreaElement).value).toBe(body);
      expect(screen.queryByRole("button", { name: "Reference Launch checklist" })).toBeNull();
    },
  );

  const work = {
    label: "Record in Volunteers",
    epoch: 1,
    target: {
      kind: "data" as const,
      datasetPath: "Volunteers/dataset.json",
      expectedDatasetId: "ds",
      tableId: "signups",
      recordId: "7",
    },
  };
  const openGroup = { ...groupChat, fileLinks: { kind: "any" as const } };
  const side = {
    variant: "panel" as const,
    sidePane: true,
    initialNav: { level: "channel" as const, channel: openGroup },
    currentTabReference: work,
  };
  const ref = "R".repeat(43);
  it("adds a removable link to the latest draft and restores that link without sending", async () => {
    bridgeMock.listChatChannels.mockResolvedValue({ channels: [openGroup], fileThreads: [] });
    const answer = deferred<string>();
    bridgeMock.makeWorkReference.mockReturnValueOnce(answer.promise).mockResolvedValue(ref);
    const onDraftsChange = vi.fn<(drafts: ChatsDrafts) => void>();
    const pane = renderView(vi.fn(), vi.fn(), { ...side, onDraftsChange });
    const getBox = () => screen.getByTestId("chats-lane-composer") as HTMLTextAreaElement;
    const add = await screen.findByRole("button", { name: "Reference Record in Volunteers" });
    fireEvent.click(add);
    expect(bridgeMock.makeWorkReference).toHaveBeenCalledWith({
      workspaceId: "workspace-a",
      target: work.target,
    });
    fireEvent.change(getBox(), { target: { value: "Keep this role" } });
    fireEvent.keyDown(getBox(), { key: "Enter" });
    expect(bridgeMock.sendChatMessage).not.toHaveBeenCalled();
    await act(async () => answer.resolve(ref));
    expect(await screen.findByRole("button", { name: "Remove link" })).toBeTruthy();
    expect(getBox().value).toBe("Keep this role");
    await userEvent.click(add);
    expect(screen.getAllByRole("button", { name: "Remove link" })).toHaveLength(1);
    const initialDrafts = onDraftsChange.mock.lastCall?.[0];
    expect(JSON.stringify(initialDrafts)).toContain(`@[work:${ref}]`);
    expect(JSON.stringify(initialDrafts)).not.toContain("Volunteers");
    pane.unmount();
    renderView(vi.fn(), vi.fn(), { variant: "page", initialNav: side.initialNav, initialDrafts });
    await userEvent.click(await screen.findByRole("button", { name: "Remove link" }));
    expect(getBox().value).toBe("Keep this role");
    expect(screen.queryByRole("button", { name: "Remove link" })).toBeNull();
    expect(bridgeMock.sendChatMessage).not.toHaveBeenCalled();
  });
  it("drops a late reference when the open record changes and reports a retry for the current one", async () => {
    bridgeMock.listChatChannels.mockResolvedValue({ channels: [openGroup], fileThreads: [] });
    const answer = deferred<string>();
    bridgeMock.makeWorkReference
      .mockReturnValueOnce(answer.promise)
      .mockRejectedValueOnce(new Error("Stopped"))
      .mockResolvedValue(ref);
    const pane = renderView(vi.fn(), vi.fn(), side);
    const add = () => screen.findByRole("button", { name: "Reference Record in Volunteers" });
    fireEvent.click(await add());
    pane.rerender({
      ...side,
      currentTabReference: { ...work, target: { ...work.target, recordId: "8" } },
    });
    await act(async () => answer.resolve(ref));
    expect(screen.queryByRole("button", { name: "Remove link" })).toBeNull();
    await userEvent.click(await add());
    await waitFor(() => expect(pane.onError).toHaveBeenCalled());
    const retry = pane.onError.mock.lastCall?.[2];
    await act(async () => retry?.());
    expect(await screen.findByRole("button", { name: "Remove link" })).toBeTruthy();
    expect(bridgeMock.sendChatMessage).not.toHaveBeenCalled();
  });
  it.each(["completion", "retry"])("ignores a link %s after an account change", async (mode) => {
    bridgeMock.listChatChannels.mockResolvedValue({ channels: [openGroup], fileThreads: [] });
    const answer = deferred<string>();
    bridgeMock.makeWorkReference.mockReturnValueOnce(answer.promise).mockResolvedValue(ref);
    const pane = renderView(vi.fn(), vi.fn(), side);
    const add = () => screen.findByRole("button", { name: "Reference Record in Volunteers" });
    fireEvent.click(await add());
    if (mode === "retry") {
      await act(async () => answer.reject(new Error("Stopped")));
      await waitFor(() => expect(pane.onError).toHaveBeenCalled());
    }
    const retry = pane.onError.mock.lastCall?.[2];
    bridgeMock.listChatChannelShares.mockResolvedValue(shareListing({ sessionKey: "session-b" }));
    await act(async () => emitCloudSessionChanged("session-b"));
    await act(async () => emitCloudSessionChanged("session-b", "ready"));
    const composer = screen.getByTestId("chats-lane-composer") as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: "New draft" } });
    await act(async () => (mode === "retry" ? retry?.() : answer.resolve(ref)));
    expect(screen.queryByRole("button", { name: "Remove link" })).toBeNull();
    expect(composer.value).toBe("New draft");
    await userEvent.click(await add());
    expect(await screen.findByRole("button", { name: "Remove link" })).toBeTruthy();
  });

  it("withdraws the offer and drops a pending link when a new Group grant arrives", async () => {
    bridgeMock.listChatChannels.mockResolvedValue({ channels: [openGroup], fileThreads: [] });
    const answer = deferred<string>();
    bridgeMock.makeWorkReference.mockReturnValueOnce(answer.promise);
    renderView(vi.fn(), vi.fn(), side);
    const add = { name: "Reference Record in Volunteers" };
    fireEvent.click(await screen.findByRole("button", add));
    const grant = {
      shareId: "share-1",
      channelWireId: openGroup.wireId,
      access: "read-write",
      recipientEmail: "ana@example.com",
      revokedAtMs: null,
    };
    bridgeMock.listChatChannelShares.mockResolvedValue(shareListing({ granted: [grant] }));
    await act(async () => emitCloudSessionChanged("session-a", "ready"));
    await screen.findByRole("button", { name: "1 member" });
    await act(async () => answer.resolve(ref));
    expect(screen.queryByRole("button", { name: "Remove link" })).toBeNull();
    expect(screen.queryByRole("button", add)).toBeNull();
    expect(screen.getByTestId("chats-lane-composer")).toBeTruthy();
    bridgeMock.listChatChannelShares.mockResolvedValue(
      shareListing({ granted: [{ ...grant, revokedAtMs: NOW }] }),
    );
    await act(async () => emitCloudSessionChanged("session-a", "ready"));
    expect(await screen.findByRole("button", add)).toBeTruthy();
  });

  it("ignores a retry from an older workspace version", async () => {
    bridgeMock.listChatChannels.mockResolvedValue({ channels: [openGroup], fileThreads: [] });
    bridgeMock.makeWorkReference.mockRejectedValueOnce(new Error("Stopped")).mockResolvedValue(ref);
    const pane = renderView(vi.fn(), vi.fn(), side);
    const add = () => screen.findByRole("button", { name: "Reference Record in Volunteers" });
    await userEvent.click(await add());
    await waitFor(() => expect(pane.onError).toHaveBeenCalled());
    const retry = pane.onError.mock.lastCall?.[2];
    pane.rerender({ ...side, currentTabReference: { ...work, epoch: 2 } });
    await act(async () => retry?.());
    expect(screen.queryByRole("button", { name: "Remove link" })).toBeNull();
    await userEvent.click(await add());
    expect(await screen.findByRole("button", { name: "Remove link" })).toBeTruthy();
  });

  it("adds the current app to an agent chat and keeps a file when removing it", async () => {
    const lane = { ...agent, fileLinks: { kind: "any" as const } };
    bridgeMock.listChatChannels.mockResolvedValue({ channels: [lane], fileThreads: [] });
    bridgeMock.makeWorkReference.mockResolvedValue(ref);
    const onDraftsChange = vi.fn<(drafts: ChatsDrafts) => void>();
    renderView(vi.fn(), vi.fn(), {
      ...side,
      initialNav: { level: "channel", channel: lane },
      onDraftsChange,
      currentTabReference: {
        target: { kind: "app", path: "Apps/Signup" },
        label: "App · Signup",
        epoch: 1,
      },
    });
    const composer = await screen.findByTestId("chats-lane-composer");
    const file = formatChatFileReferenceToken(reference);
    fireEvent.change(composer, { target: { value: "Use this page\n" + file } });
    await userEvent.click(await screen.findByRole("button", { name: "Reference App · Signup" }));
    const remove = await screen.findByRole("button", { name: "Remove link" });
    expect(JSON.stringify(onDraftsChange.mock.lastCall?.[0])).toContain(
      file + " @[work:" + ref + "]",
    );
    await userEvent.click(remove);
    expect(JSON.stringify(onDraftsChange.mock.lastCall?.[0])).toContain(file);
    expect(JSON.stringify(onDraftsChange.mock.lastCall?.[0])).not.toContain(ref);
    expect(bridgeMock.sendChatMessage).not.toHaveBeenCalled();
  });

  it.each(["dm", "member", "joined"])("keeps the current record out of a %s chat", async (kind) => {
    const lane = kind === "dm" ? { ...openGroup, kind: "dm" as const } : openGroup;
    bridgeMock.listChatChannels.mockResolvedValue({ channels: [lane], fileThreads: [] });
    if (kind === "joined")
      bridgeMock.listChatChannelShares.mockResolvedValue(
        shareListing({
          joined: [
            {
              shareId: "share-1",
              channelWireId: lane.wireId!,
              access: "read-write",
              granterEmail: "owner@example.com",
              ended: false,
            },
          ],
        }),
      );
    renderView(vi.fn(), vi.fn(), {
      ...side,
      initialNav: { level: "channel", channel: lane },
      ...(kind === "member" ? { joinedWorkspace: { createsGroups: true } } : {}),
    });
    await screen.findByTestId("chats-lane-composer");
    expect(screen.queryByRole("button", { name: "Reference Record in Volunteers" })).toBeNull();
  });

  it.each([
    undefined,
    { kind: "none" as const },
    { kind: "shared" as const, shares: [["Volunteers"]] },
  ])(
    "withholds a work link unless the current list grants the Group full file scope (%j)",
    async (fileLinks) => {
      bridgeMock.listChatChannels.mockResolvedValue({
        channels: [{ ...openGroup, fileLinks }],
        fileThreads: [],
      });
      renderView(vi.fn(), vi.fn(), side);
      await screen.findByTestId("chats-lane-composer");
      expect(screen.queryByRole("button", { name: "Reference Record in Volunteers" })).toBeNull();
    },
  );

  it("keeps the reference out of a Group that cannot link that file", async () => {
    const restricted = channel({ type: "posts", fileLinks: { kind: "none" } });
    bridgeMock.listChatChannels.mockResolvedValue({ channels: [restricted], fileThreads: [] });
    renderView(vi.fn(), vi.fn(), {
      variant: "panel",
      sidePane: true,
      initialNav: { level: "channel", channel: restricted },
      currentTabReference: reference,
    });
    expect(await screen.findByTestId("chats-new-thread-composer")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Reference Launch checklist" })).toBeNull();
  });
});

describe("ChatsView expand-to-tab", () => {
  // Such as a Group the owner set to No access: the copy rebuilds, the shell
  // mounts again, and the restored tab names a Group Chats no longer lists.
  it("closes a restored Group's tab once Chats lists without that Group", async () => {
    const list = deferred<{ channels: ReturnType<typeof channel>[]; fileThreads: [] }>();
    bridgeMock.listChatChannels.mockReturnValue(list.promise);
    const onCloseTab = vi.fn();
    const onNavChange = vi.fn();
    renderView(vi.fn(), vi.fn(), {
      variant: "page",
      editorTabPath: chatTabPath({ kind: "channel", id: "garden" }),
      onOpenInTab: vi.fn(),
      onCloseTab,
      onNavChange,
    });
    // Not while the list loads.
    await act(async () => {});
    expect(onCloseTab).not.toHaveBeenCalled();

    await act(async () => list.resolve({ channels: [channel()], fileThreads: [] }));

    await waitFor(() => expect(onCloseTab).toHaveBeenCalledOnce());
    expect(onNavChange).not.toHaveBeenCalledWith({ level: "channels" });
  });

  it("restores unsent drafts alongside the seeded conversation", async () => {
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [message()] });
    renderView(vi.fn(), vi.fn(), {
      variant: "page",
      initialNav: { level: "thread", channel: channel(), thread: thread() },
      initialDrafts: {
        composer: "half-typed reply",
        newThreadBody: "",
        replyTarget: null,
        resolveTargetMessageId: null,
        poll: { threadId: "thread-1", choices: ["Thursday", "Friday"], open: true },
        newThreadPoll: null,
      },
    });

    await screen.findByTestId("chats-thread-view");
    await waitFor(() =>
      expect((screen.getByTestId("chats-composer") as HTMLTextAreaElement).value).toBe(
        "half-typed reply",
      ),
    );
    expect(
      screen.getAllByTestId("chats-poll-choice").map((input) => (input as HTMLInputElement).value),
    ).toEqual(["Thursday", "Friday"]);
  });

  it("drops a bookmark mutation result and busy cleanup from an old workspace", async () => {
    let resolveSave!: (value: { bookmark: ChatBookmarkRecord }) => void;
    const delayedSave = new Promise<{ bookmark: ChatBookmarkRecord }>((resolve) => {
      resolveSave = resolve;
    });
    bridgeMock.saveChatBookmark.mockImplementationOnce(() => delayedSave);
    bridgeMock.listPersonalChatFeed.mockResolvedValue({
      items: [
        {
          message: message(),
          thread: thread(),
          channel: { id: "channel-1", name: "general", slug: "general", kind: "channel" },
          reactions: [],
          matchedBy: ["channel"],
        },
      ],
    });

    const { rerender } = render(
      <ChatsView workspaceId="workspace-old" onOpenFileChat={vi.fn()} onError={vi.fn()} />,
    );
    await userEvent.click(await screen.findByTestId("chats-feed-link"));
    const oldButton = await screen.findByTestId("chats-feed-bookmark");
    await userEvent.click(oldButton);
    expect((oldButton as HTMLButtonElement).disabled).toBe(true);

    rerender(<ChatsView workspaceId="workspace-new" onOpenFileChat={vi.fn()} onError={vi.fn()} />);
    await userEvent.click(await screen.findByTestId("chats-feed-link"));
    const newButton = await screen.findByTestId("chats-feed-bookmark");
    expect((newButton as HTMLButtonElement).disabled).toBe(false);
    expect(newButton.getAttribute("aria-pressed")).toBe("false");

    await act(async () => {
      resolveSave({
        bookmark: {
          bookmarkId: "bookmark-old-workspace",
          targetKind: "message",
          targetId: "message-1",
          threadId: "thread-1",
          messageId: "message-1",
          mode: "live",
          destinationPath: "Bookmarks/Chats/old.md",
          state: "active",
          projectionState: "ready",
          generation: 1,
          createdAtMs: NOW,
          updatedAtMs: NOW,
        },
      });
      await delayedSave;
    });
    expect(newButton.getAttribute("aria-pressed")).toBe("false");
    expect((newButton as HTMLButtonElement).disabled).toBe(false);
  });

  it("keeps lanes separate per Group and never leaks chosen lanes across workspaces", async () => {
    const user = userEvent.setup();
    const groupA = channel({ id: "channel-1", name: "alpha", type: "both" });
    const groupB = channel({ id: "channel-2", name: "beta", type: "both" });
    bridgeMock.listChatChannels.mockResolvedValue({
      channels: [groupA, groupB],
      fileThreads: [],
    });
    const viewCacheA = emptyChatViewCache("workspace-a");

    const first = render(
      <ChatsView
        workspaceId="workspace-a"
        variant="page"
        initialNav={{ level: "channel", channel: groupA }}
        editorTabPath={chatTabPath({ kind: "channel", id: groupA.id })}
        viewCache={viewCacheA}
        onOpenFileChat={vi.fn()}
        onError={vi.fn()}
      />,
    );
    await user.click(await screen.findByTestId("chats-group-lane-chat"));
    expect(screen.getByTestId("chats-group-lane-chat").getAttribute("aria-selected")).toBe("true");
    first.unmount();

    const otherGroup = render(
      <ChatsView
        workspaceId="workspace-a"
        variant="page"
        initialNav={{ level: "channel", channel: groupB }}
        editorTabPath={chatTabPath({ kind: "channel", id: groupB.id })}
        viewCache={viewCacheA}
        onOpenFileChat={vi.fn()}
        onError={vi.fn()}
      />,
    );
    expect(
      (await screen.findByTestId("chats-group-lane-posts")).getAttribute("aria-selected"),
    ).toBe("true");
    otherGroup.unmount();

    const otherWorkspace = render(
      <ChatsView
        workspaceId="workspace-b"
        variant="page"
        initialNav={{ level: "channel", channel: groupA }}
        editorTabPath={chatTabPath({ kind: "channel", id: groupA.id })}
        viewCache={viewCacheA}
        onOpenFileChat={vi.fn()}
        onError={vi.fn()}
      />,
    );
    expect(
      (await screen.findByTestId("chats-group-lane-posts")).getAttribute("aria-selected"),
    ).toBe("true");
    otherWorkspace.unmount();

    const inPlace = render(
      <ChatsView workspaceId="workspace-a" onOpenFileChat={vi.fn()} onError={vi.fn()} />,
    );
    await user.click((await screen.findAllByTestId("chats-channel"))[0]!);
    await user.click(await screen.findByTestId("chats-group-lane-chat"));
    expect(screen.getByTestId("chats-group-lane-chat").getAttribute("aria-selected")).toBe("true");
    await user.click(screen.getByTestId("chats-channel-back"));
    await user.click((await screen.findAllByTestId("chats-channel"))[1]!);
    expect(
      (await screen.findByTestId("chats-group-lane-posts")).getAttribute("aria-selected"),
    ).toBe("true");
    await user.click(screen.getByTestId("chats-channel-back"));
    await user.click((await screen.findAllByTestId("chats-channel"))[0]!);
    expect((await screen.findByTestId("chats-group-lane-chat")).getAttribute("aria-selected")).toBe(
      "true",
    );

    inPlace.rerender(
      <ChatsView workspaceId="workspace-b" onOpenFileChat={vi.fn()} onError={vi.fn()} />,
    );
    await user.click((await screen.findAllByTestId("chats-channel"))[0]!);
    expect(
      (await screen.findByTestId("chats-group-lane-posts")).getAttribute("aria-selected"),
    ).toBe("true");
  });
});
