// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { settingsWithAgent, testAgent } from "../../testing/agentSettings";
import { DEFAULT_USER_SETTINGS } from "../../settings/userSettings";
import type { CanvasContext } from "./types";
import { deferred } from "../../testing/deferred";
import { bridgeMock, channel, message, thread } from "../workbench/ChatsView.testHarness";
import { ReactionStoreProvider } from "../workbench/reactionStore";
import { PendingSendsProvider } from "../workbench/pendingSends";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { CanvasRoom, EarlierChats, initializeRoomAgent } from "./CanvasRoom";

const nova = {
  settings: settingsWithAgent({
    name: "Nova",
    launch: { tool: "claude", executable: "/bin/claude" },
  }),
  source: "stored" as const,
};
const empty = { settings: DEFAULT_USER_SETTINGS, source: "default" as const };
function start(id: string, settings: CanvasContext["settings"]) {
  initializeRoomAgent("home", channel({ id, type: "chat" }), settings, vi.fn());
}

function room(id: string, settings: CanvasContext["settings"] = nova, focusComposer?: () => void) {
  return (
    <WorkspaceSessionProvider workspaceId="home">
      <ReactionStoreProvider workspaceId="home">
        <PendingSendsProvider workspaceId="home">
          <CanvasRoom
            focusComposer={focusComposer}
            ctx={{
              workspaceId: "home",
              title: id,
              canvasTitles: new Map([["shop-folder", "Shop"]]),
              folder: id,
              channel: channel({ id, type: "chat" }),
              revision: 0,
              files: [{ kind: "file", path: "Notes.md" }],
              folders: [],
              settings,
              report: vi.fn(),
              notice: vi.fn(),
              openSettings: vi.fn(),
              open: vi.fn(),
              refresh: vi.fn(),
            }}
          />
        </PendingSendsProvider>
      </ReactionStoreProvider>
    </WorkspaceSessionProvider>
  );
}
const input = () => screen.getByTestId<HTMLTextAreaElement>("chats-lane-composer");
const write = (body: string) => fireEvent.change(input(), { target: { value: body } });
const choose = async (trigger: RegExp, menuId: string, label: string) => {
  fireEvent.click(screen.getByRole("button", { name: trigger }));
  const menu = await screen.findByTestId(menuId);
  fireEvent.click(within(menu).getByRole("menuitemradio", { name: label, hidden: true }));
};

beforeEach(() => {
  localStorage.clear();
  bridgeMock.onWorkspaceActivity.mockReturnValue(vi.fn());
  bridgeMock.listChannelThreads.mockResolvedValue({ threads: [] });
  bridgeMock.listChatMessages.mockResolvedValue({ messages: [] });
});

it("starts a new Room with the chosen agent, sends only on Enter, and never follows a replacement", async () => {
  const configured = {
    ...nova,
    settings: {
      ...nova.settings,
      agents: { first: testAgent({ name: "Jules" }), ...nova.settings.agents },
    },
  };
  start("Shop", configured);
  const focus = vi.fn();
  const view = render(room("Shop", configured, focus));
  await screen.findByText(/Ask Jules/);
  expect(document.activeElement).toBe(input());
  expect(focus).toHaveBeenCalledOnce();
  expect(bridgeMock.startChannelThread).not.toHaveBeenCalled();
  bridgeMock.startChannelThread.mockResolvedValueOnce({
    thread: thread(),
    message: message({ body: "Take stock" }),
  });
  write("Take stock");
  fireEvent.keyDown(input(), { key: "Enter" });
  await waitFor(() =>
    expect(bridgeMock.startChannelThread).toHaveBeenCalledWith(
      expect.objectContaining({ targetAgentId: "first", body: "Take stock" }),
    ),
  );
  view.rerender(
    room("Shop", {
      ...nova,
      settings: { ...nova.settings, agents: { first: testAgent({ name: "Someone else" }) } },
    }),
  );
  expect(screen.getByRole("button", { name: "Room agent, No agent" })).toBeTruthy();
});

it("keeps typing through setup, including a delayed settings read, without changing an explicit choice", async () => {
  start("Shop", null);
  const view = render(room("Shop", null));
  write("Design my flyer");
  fireEvent.keyDown(input(), { key: "Enter" });
  expect(bridgeMock.startChannelThread).not.toHaveBeenCalled();
  view.rerender(room("Shop", empty));
  expect(screen.getByRole("button", { name: "Set up an agent" })).toBeTruthy();
  view.rerender(room("Shop"));
  await screen.findByText(/Ask Nova/);
  expect(input().value).toBe("Design my flyer");
  start("Fair", empty);
  view.rerender(room("Fair", empty));
  await choose(/^Room agent/, "room-agents", "No agent");
  view.rerender(room("Shop"));
  view.rerender(room("Fair"));
  expect(screen.getByRole("button", { name: "Room agent, No agent" })).toBeTruthy();
});

it("offers agent settings in both Room controls when the only agent is off", async () => {
  const settings = { ...nova, settings: settingsWithAgent({ enabled: false }) };
  render(room("Shop", settings));
  expect(screen.getByRole("button", { name: "Agent settings" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /^Room agent/ }));
  expect(within(await screen.findByTestId("room-agents")).getByText("Agent settings")).toBeTruthy();
});

it("remembers first setup in hidden Rooms through reordering and a change of tool", () => {
  const memory = crypto.randomUUID();
  const first = { ...nova, settings: settingsWithAgent({ name: "Nova", memory }) };
  const reordered = {
    ...nova,
    settings: {
      ...nova.settings,
      agents: {
        jules: testAgent({ name: "Jules" }),
        default: testAgent({
          name: "Nova",
          memory,
          launch: { tool: "codex", executable: "/bin/codex" },
        }),
      },
    },
  };
  start("Shop", empty);
  const view = render(room("Shop", empty));
  write("Draft for Nova");
  view.rerender(room("Fair", empty));
  for (const settings of [first, reordered])
    initializeRoomAgent(
      "home",
      channel({ id: "Shop", type: "chat" }),
      settings,
      vi.fn(),
      "awaiting setup",
    );
  view.rerender(room("Shop", reordered));
  expect(input().value).toBe("Draft for Nova");
  expect(screen.getByRole("button", { name: "Room agent, Nova" })).toBeTruthy();
  start("New", reordered);
  view.rerender(room("New", reordered));
  expect(screen.getByRole("button", { name: "Room agent, Jules" })).toBeTruthy();
});

it("keeps local conversations local after the first local message", async () => {
  start("Shop", empty);
  const view = render(room("Shop", empty));
  await screen.findByText(/Send a message/);
  bridgeMock.startChannelThread.mockResolvedValueOnce({
    thread: thread(),
    message: message({ body: "One idea" }),
  });
  write("One idea");
  fireEvent.keyDown(input(), { key: "Enter" });
  await waitFor(() => expect(bridgeMock.startChannelThread).toHaveBeenCalledOnce());
  expect(bridgeMock.startChannelThread.mock.calls[0]?.[0]).not.toHaveProperty("targetAgentId");
  view.rerender(room("Shop"));
  expect(screen.getByRole("button", { name: "Room agent, No agent" })).toBeTruthy();
});

it("does not substitute another agent for a disabled, unavailable or broken first choice", () => {
  const settings = {
    ...nova,
    settings: {
      ...nova.settings,
      agents: { first: testAgent({ enabled: false }), ...nova.settings.agents },
    },
  };
  start("Shop", settings);
  const view = render(room("Shop", settings));
  expect(screen.getByRole("button", { name: "Room agent, No agent" })).toBeTruthy();
  const remote = testAgent({ launch: undefined, thread: { tool: "t3-code", id: "other" } });
  const linked = {
    ...nova,
    settings: { ...nova.settings, agents: { first: remote, ...nova.settings.agents } },
  };
  start("Fair", linked);
  view.rerender(room("Fair", linked));
  expect(screen.getByRole("button", { name: "Room agent, No agent" })).toBeTruthy();
  const broken = { ...nova, agentProblems: [{ id: "first", position: 0, problem: "Invalid" }] };
  start("Plans", broken);
  view.rerender(room("Plans", broken));
  expect(screen.getByRole("button", { name: "Room agent, No agent" })).toBeTruthy();
});

it("preserves an existing Room's initial No agent, unsent text, agent and model", async () => {
  const view = render(room("Shop"));
  await screen.findByText(/Send a message or choose/);
  await choose(/^Room agent/, "room-agents", "Nova");
  await choose(/^Model for Nova/, "model-picker", "Opus");
  write("Check stock");
  view.rerender(room("Fair"));
  await screen.findByText(/Send a message or choose/);
  expect(input().value).toBe("");
  expect(screen.getByRole("button", { name: "Room agent, No agent" })).toBeTruthy();
  await choose(/^Room agent/, "room-agents", "Nova");
  expect(screen.getByRole("button", { name: /^Model for Nova/ }).textContent).toBe("Default");
  write("New opening time");
  view.rerender(room("Shop"));
  await screen.findByText(/Ask Nova/);
  expect(input().value).toBe("Check stock");
  const asked = deferred<unknown>();
  bridgeMock.startChannelThread.mockReturnValueOnce(asked.promise);
  fireEvent.keyDown(input(), { key: "Enter" });
  await waitFor(() =>
    expect(bridgeMock.startChannelThread).toHaveBeenCalledWith(
      expect.objectContaining({
        channelId: "Shop",
        body: "Check stock",
        lane: "chat",
        targetAgentId: "default",
        agentModel: { tool: "claude", id: "opus" },
      }),
    ),
  );
  view.rerender(room("Fair"));
  await act(async () =>
    asked.resolve({ thread: thread(), message: message({ body: "Check stock" }) }),
  );
  expect(input().value).toBe("New opening time");
  expect(screen.queryByText("Check stock")).toBeNull();
});

it("offers one Add menu for copies, workspace files, polls and keyboard mentions", async () => {
  const importing = vi.fn(async () => ({ imported: ["Shop/picture.jpg"], skipped: 0 }));
  vi.stubGlobal("dohcDesktop", { ...bridgeMock, importWorkspaceFiles: importing });
  render(room("Shop"));
  await screen.findByText(/Send a message or choose/);
  const add = async () => {
    fireEvent.click(screen.getByRole("button", { name: "Add to message" }));
    return within(await screen.findByTestId("canvas-attachment-menu"));
  };
  const menu = await add();
  expect(menu.getByText(/Saves a copy in the “Shop” folder/)).toBeTruthy();
  fireEvent.click(menu.getByText("Attach files…"));
  await screen.findByAltText("picture.jpg");
  expect(importing).toHaveBeenCalledWith({ workspaceId: "home", targetDir: "Shop" });
  fireEvent.click((await add()).getByText("Link a file"));
  await screen.findByTestId("chats-lane-file-mention-option");
  fireEvent.keyDown(input(), { key: "Enter" });
  expect(input().value).toContain("@[Notes.md]");
  fireEvent.click((await add()).getByText("Mention an agent"));
  await screen.findByTestId("chats-lane-mention-option");
  expect(document.activeElement).toBe(input());
  fireEvent.keyDown(input(), { key: "Enter" });
  expect(input().value).toMatch(/@Nova/i);
  fireEvent.click((await add()).getByText("Start a poll"));
  expect(screen.getByLabelText("Choice 1")).toBeTruthy();
  fireEvent.click((await add()).getByText("Remove poll"));
  expect(screen.queryByLabelText("Choice 1")).toBeNull();
  expect(bridgeMock.startChannelThread).not.toHaveBeenCalled();
});

it("attaches a file to the draft where it was dropped even if the copy finishes later", async () => {
  const added = deferred<unknown>();
  const importing = vi.fn(() => added.promise);
  vi.stubGlobal("dohcDesktop", {
    ...bridgeMock,
    importWorkspaceFiles: importing,
    getDroppedFilePaths: () => ["/desk/clip.mp4"],
  });
  const view = render(room("Shop"));
  await screen.findByText(/Send a message or choose/);
  fireEvent.drop(input(), { dataTransfer: { files: [new File(["clip"], "clip.mp4")] } });
  expect(importing).toHaveBeenCalledWith({
    workspaceId: "home",
    targetDir: "Shop",
    droppedPaths: ["/desk/clip.mp4"],
  });
  view.rerender(room("Fair"));
  await act(async () => added.resolve({ imported: ["Shop/clip.mp4"], skipped: 0 }));
  expect(screen.queryByText("clip.mp4")).toBeNull();
  view.rerender(room("Shop"));
  await screen.findByText("clip.mp4");
  expect(screen.getByText(/A video attaches/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Remove clip.mp4" }));
  expect(screen.queryByText("clip.mp4")).toBeNull();
});

it("keeps replies and the chosen agent with the room when switching", async () => {
  bridgeMock.listChannelThreads.mockResolvedValue({ threads: [thread()] });
  bridgeMock.listChatMessages.mockResolvedValue({ messages: [message({ body: "Opening" })] });
  bridgeMock.sendChatMessage.mockResolvedValue({
    message: message({ id: "second", body: "Agreed" }),
  });
  const view = render(room("Shop"));
  await screen.findByText("Opening");
  await choose(/^Room agent/, "room-agents", "Nova");
  const openReply = async () => {
    fireEvent.click(await screen.findByTestId("chats-lane-reply-in-thread"));
    return screen.findByTestId<HTMLTextAreaElement>("chats-lane-thread-composer");
  };
  const input = await openReply();
  fireEvent.change(input, { target: { value: "Agreed" } });
  view.rerender(room("Fair"));
  expect((await openReply()).value).toBe("");
  view.rerender(room("Shop"));
  const again = await openReply();
  expect(again.value).toBe("Agreed");
  fireEvent.keyDown(again, { key: "Enter" });
  await waitFor(() =>
    expect(bridgeMock.sendChatMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        targetAgentId: "default",
        parentMessageId: "message-1",
        body: "Agreed",
      }),
    ),
  );
});

it("uses an accessible canvas title for the busy agent and keeps Stop in the active room", async () => {
  bridgeMock.listChannelThreads.mockResolvedValue({ threads: [thread()] });
  bridgeMock.listChatMessages.mockResolvedValue({ messages: [message({ body: "Question" })] });
  const waiting = (roomFolder: string) => ({
    liveRunId: null,
    liveTriggerMessageId: null,
    pendingCount: 1,
    paused: false,
    waiting: { name: "Nova", agentId: "default", triggerMessageIds: ["message-1"], roomFolder },
  });
  bridgeMock.chatDispatchStateForThread.mockResolvedValue(waiting("shop-folder"));
  const view = render(room("Fair"));
  await screen.findByText("Waiting for Nova to finish in Shop.");
  expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  bridgeMock.chatDispatchStateForThread.mockResolvedValue(waiting("unavailable"));
  view.rerender(room("Weekend"));
  await screen.findByText("Waiting for Nova to finish its current run.");
  expect(screen.queryByText(/unavailable/)).toBeNull();
});

it("reads a previous conversation without posting or marking it read", async () => {
  bridgeMock.listChatChannels.mockResolvedValue({
    channels: [channel({ threadCount: 1 })],
    fileThreads: [],
  });
  bridgeMock.listChannelThreads.mockImplementation(async ({ lane }) => ({
    threads: lane === "chat" ? [thread()] : [],
  }));
  bridgeMock.listChatMessages.mockResolvedValue({
    messages: [message({ body: "Last year's plan" })],
  });
  render(
    <WorkspaceSessionProvider workspaceId="home">
      <EarlierChats workspaceId="home" report={vi.fn()} />
    </WorkspaceSessionProvider>,
  );
  await screen.findByText("general");
  fireEvent.change(screen.getByLabelText("Earlier conversations"), {
    target: { value: "chat:channel-1" },
  });
  fireEvent.change(await screen.findByLabelText("Conversation"), { target: { value: "thread-1" } });
  await screen.findByText(/Last year's plan/);
  expect(screen.getByRole("button", { name: "Copy transcript" })).toBeTruthy();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(bridgeMock.markChatThreadRead).not.toHaveBeenCalled();
});
