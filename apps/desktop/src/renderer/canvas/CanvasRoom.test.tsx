// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { settingsWithAgent } from "../../testing/agentSettings";
import { deferred } from "../../testing/deferred";
import { bridgeMock, channel, message, thread } from "../workbench/ChatsView.testHarness";
import { ReactionStoreProvider } from "../workbench/reactionStore";
import { PendingSendsProvider } from "../workbench/pendingSends";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { CanvasRoom, EarlierChats } from "./CanvasRoom";

function room(id: string) {
  return (
    <WorkspaceSessionProvider workspaceId="home">
      <ReactionStoreProvider workspaceId="home">
        <PendingSendsProvider workspaceId="home">
          <CanvasRoom
            ctx={{
              workspaceId: "home",
              title: id,
              canvasTitles: new Map([["shop-folder", "Shop"]]),
              folder: id,
              channel: channel({ id, type: "chat" }),
              revision: 0,
              files: [{ kind: "file", path: "Notes.md" }],
              folders: [],
              settings: {
                settings: settingsWithAgent({
                  name: "Nova",
                  launch: { tool: "claude", executable: "/bin/claude" },
                }),
                source: "stored",
              },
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

it("keeps unsent text, agent and model in their room and takes no agent by default", async () => {
  const view = render(room("Shop"));
  await screen.findByText(/Write a note/);
  await choose(/^Room agent/, "room-agents", "Nova");
  await choose(/^Model for Nova/, "model-picker", "Opus");
  write("Check stock");
  view.rerender(room("Fair"));
  await screen.findByText(/Write a note/);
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
  await screen.findByText(/Write a note/);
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
  await screen.findByText(/Write a note/);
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
