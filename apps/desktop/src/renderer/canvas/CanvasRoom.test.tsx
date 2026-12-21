// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Profiler, useLayoutEffect } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { settingsWithAgent, testAgent } from "../../testing/agentSettings";
import { DEFAULT_USER_SETTINGS } from "../../settings/userSettings";
import type { CanvasContext } from "./types";
import { deferred } from "../../testing/deferred";
import { bridgeMock, channel } from "../workbench/chatBridgeMock.testHarness";
import { inMemoryChat } from "../workbench/chatThreadView.testHarness";
import { ReactionStoreProvider } from "../workbench/reactionStore";
import { PendingSendsProvider } from "../workbench/pendingSends";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { joinComposerDraft, splitComposerDraft } from "@dohc/workspace-contracts/chat-draft";
import {
  chatMentionTokens,
  extractChatFileReferences,
  extractChatWorkReferenceTokens,
  scanChatLinks,
} from "@dohc/workspace-contracts/chat-mentions";
import {
  appendDrawingDraft,
  appendRoomDraft,
  CanvasRoom,
  EarlierChats,
  initializeRoomAgent,
} from "./CanvasRoom";

const nova = {
  settings: settingsWithAgent({
    name: "Nova",
    launch: { tool: "claude", executable: "/bin/claude" },
  }),
  source: "stored" as const,
};
let chat = inMemoryChat("home");
const started = () => chat.calls("startChannelThread");
const empty = { settings: DEFAULT_USER_SETTINGS, source: "default" as const };
function start(id: string, settings: CanvasContext["settings"]) {
  initializeRoomAgent("home", channel({ id, type: "chat" }), settings, vi.fn());
}

function room(
  id: string,
  settings: CanvasContext["settings"] = nova,
  focusComposer?: () => void,
  // A share of the Room's own channel, or one that reaches only its canvas.
  shared: boolean | "canvas" = false,
  open: CanvasContext["open"] = vi.fn(),
  revision = 0,
) {
  return (
    <WorkspaceSessionProvider workspaceId="home">
      <ReactionStoreProvider workspaceId="home">
        <PendingSendsProvider workspaceId="home">
          <CanvasRoom
            onNewList={vi.fn()}
            focusComposer={focusComposer}
            ctx={{
              workspaceId: "home",
              title: id,
              canvasTitles: new Map([["shop-folder", "Shop"]]),
              folder: id,
              channel: channel({
                id,
                type: "chat",
                ...(shared === true && { fileLinks: { kind: "shared", shares: [[id]] } }),
                ...(shared === "canvas" && { roomShared: true }),
              }),
              revision,
              files: [{ kind: "file", path: "Notes.md" }],
              folders: [],
              settings,
              report: vi.fn(),
              notice: vi.fn(),
              openSettings: vi.fn(),
              open,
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
  chat = inMemoryChat("home");
  vi.stubGlobal("dohcDesktop", { ...bridgeMock, ...chat.port });
});

it("keeps the Room draft intact when a drawing would exceed the file limit", () => {
  const ctx = {
    workspaceId: "home",
    channel: channel({ id: "Shop", type: "chat" }),
    report: vi.fn(),
    open: vi.fn(),
  };
  for (let i = 0; i < 10; i++) appendDrawingDraft(ctx, [i + ".png", i + ".json"]);
  const before = JSON.stringify(localStorage);
  appendDrawingDraft(ctx, ["extra.png", "extra.json"]);
  expect(JSON.stringify(localStorage)).toBe(before);
  expect(ctx.open).toHaveBeenCalledTimes(10);
  expect(ctx.report).toHaveBeenCalledWith(expect.stringMatching(/22 files.*20/));
});

it("adds a web excerpt after the Room draft's text, keeping its files and sending nothing", () => {
  const ctx = {
    workspaceId: "home",
    channel: channel({ id: "Shop", type: "chat" }),
    report: vi.fn(),
    open: vi.fn(),
  };
  appendDrawingDraft(ctx, ["sketch.png", "sketch.json"]);
  appendRoomDraft(ctx, {
    url: "https://example.com/docs",
    title: " Docs ",
    selectionText: "Line one\nLine two",
  });
  const [stored] = Object.values(localStorage) as string[];
  const { text, files } = splitComposerDraft(stored!);
  expect(text).toBe("> Line one\n> Line two\n> Docs · https://example.com/docs");
  expect(files).toHaveLength(2);
  expect(stored).toBe(joinComposerDraft(text, files));
  expect(ctx.open).toHaveBeenLastCalledWith({ kind: "room" });
  expect(chat.calls("sendChatMessage")).toEqual([]);
});

it("keeps a web page from naming people, agents, files or work in the Room draft", () => {
  const ctx = {
    workspaceId: "home",
    channel: channel({ id: "Shop", type: "chat" }),
    report: vi.fn(),
    open: vi.fn(),
  };
  appendDrawingDraft(ctx, ["sketch.png", "sketch.json"]);
  const work = "@[work:wwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwwww]";
  appendRoomDraft(ctx, {
    url: "https://example.com/(@bob/@[Notes.md]?q={@carol",
    title: `@alice "quoted" (@[Secret.md] ${work}`,
    selectionText: `@dave\r\n(@[Notes.md#Plan]\r[@erin ${work}\n@[a.md] @[b.md]`,
  });
  const [stored] = Object.values(localStorage) as string[];
  const { text, files } = splitComposerDraft(stored!);
  expect(files.map((file) => file.text)).toEqual(["@[sketch.png]", "@[sketch.json]"]);
  expect(extractChatFileReferences(text)).toEqual([]);
  expect(extractChatWorkReferenceTokens(text)).toEqual([]);
  expect(chatMentionTokens(text)).toEqual([]);
  expect(scanChatLinks(text)).toEqual({ files: [], works: [] });
  // The title and selected text both stay inside the quote.
  expect(text.replace(/\u2060/g, "")).toContain(
    `> @alice "quoted" (@[Secret.md] ${work} · https://example.com/(%40bob/%40[Notes.md]?q={%40carol`,
  );
  expect(text.replace(/\u2060/g, "")).toContain("> @dave\n> (@[Notes.md#Plan]\n> [@erin");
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
  expect(started()).toEqual([]);
  write("Take stock");
  fireEvent.keyDown(input(), { key: "Enter" });
  await waitFor(() =>
    expect(started()).toEqual([
      expect.objectContaining({ targetAgentId: "first", body: "Take stock" }),
    ]),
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
  expect(started()).toEqual([]);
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

it("turns the owner's agent off in a Room while the canvas is shared, and back on after", async () => {
  start("Shop", nova);
  const view = render(room("Shop", nova, undefined, "canvas"));
  expect(
    screen.getByText(
      "Your agent is off in this Room while the canvas is shared, or while dohc can't check its sharing.",
    ),
  ).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^Room agent/ })).toBeNull();
  await screen.findByText(/Send a message/);
  write("Take stock");
  fireEvent.keyDown(input(), { key: "Enter" });
  await waitFor(() => expect(started()).toHaveLength(1));
  expect(started()[0]).not.toHaveProperty("targetAgentId");
  view.rerender(room("Shop"));
  expect(screen.queryByText(/Your agent is off/)).toBeNull();
  expect(screen.getByRole("button", { name: "Room agent, Nova" })).toBeTruthy();
});

it("offers agent settings in the Room agent menu, not a prompt, when the only agent is off", async () => {
  const settings = { ...nova, settings: settingsWithAgent({ enabled: false }) };
  render(room("Shop", settings));
  expect(screen.queryByRole("button", { name: "Agent settings" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /^Room agent/ }));
  expect(within(await screen.findByTestId("room-agents")).getByText("Agent settings")).toBeTruthy();
});

it("keeps direct actions in an empty Room after choosing No agent and clears them on posting", async () => {
  start("Shop", empty);
  render(room("Shop", empty));
  const note = () => screen.queryByRole("button", { name: "New note" });
  await screen.findByRole("button", { name: "New note" });
  await choose(/^Room agent/, "room-agents", "No agent");
  expect(note()).toBeTruthy();
  expect(screen.getByRole("button", { name: "New list" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Import files" })).toBeTruthy();
  write("One idea");
  fireEvent.keyDown(input(), { key: "Enter" });
  await waitFor(() => expect(started()).toHaveLength(1));
  await waitFor(() => expect(note()).toBeNull());
});

it("stops prompting for setup once the person picks No agent or posts, keeping the Room agent menu", async () => {
  const prompt = () => screen.queryByRole("button", { name: "Set up an agent" });
  start("Shop", empty);
  const view = render(room("Shop", empty));
  expect(prompt()).toBeTruthy();
  await choose(/^Room agent/, "room-agents", "No agent");
  expect(prompt()).toBeNull();
  start("Fair", empty);
  view.rerender(room("Fair", empty));
  await screen.findByText(/Send a message/);
  expect(prompt()).toBeTruthy();
  write("One idea");
  fireEvent.keyDown(input(), { key: "Enter" });
  await waitFor(() => expect(started()).toHaveLength(1));
  await waitFor(() => expect(prompt()).toBeNull());
  fireEvent.click(screen.getByRole("button", { name: "Room agent, No agent" }));
  expect(
    within(await screen.findByTestId("room-agents")).getByText("Set up an agent…"),
  ).toBeTruthy();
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
  write("One idea");
  fireEvent.keyDown(input(), { key: "Enter" });
  await waitFor(() => expect(started()).toHaveLength(1));
  expect(started()[0]).not.toHaveProperty("targetAgentId");
  view.rerender(room("Shop"));
  expect(screen.getByRole("button", { name: "Room agent, No agent" })).toBeTruthy();
});

it("falls back to the first runnable agent when an earlier entry is disabled, external, or broken", () => {
  const settings = {
    ...nova,
    settings: {
      ...nova.settings,
      agents: { first: testAgent({ enabled: false }), ...nova.settings.agents },
    },
  };
  start("Shop", settings);
  const view = render(room("Shop", settings));
  expect(screen.getByRole("button", { name: "Room agent, Nova" })).toBeTruthy();
  const remote = testAgent({ launch: undefined, thread: { tool: "t3-code", id: "other" } });
  const linked = {
    ...nova,
    settings: { ...nova.settings, agents: { first: remote, ...nova.settings.agents } },
  };
  start("Fair", linked);
  view.rerender(room("Fair", linked));
  expect(screen.getByRole("button", { name: "Room agent, Nova" })).toBeTruthy();
  const broken = { ...nova, agentProblems: [{ id: "first", position: 0, problem: "Invalid" }] };
  start("Plans", broken);
  view.rerender(room("Plans", broken));
  expect(screen.getByRole("button", { name: "Room agent, Nova" })).toBeTruthy();
  const noneRunnable = {
    ...nova,
    settings: { ...nova.settings, agents: { first: testAgent({ enabled: false }) } },
  };
  start("Empty", noneRunnable);
  view.rerender(room("Empty", noneRunnable));
  expect(screen.getByRole("button", { name: "Room agent, No agent" })).toBeTruthy();
});

it("preserves an existing Room's initial No agent, unsent text, agent and model", async () => {
  const view = render(room("Shop"));
  await screen.findByText("Send a message to the Room");
  await choose(/^Room agent/, "room-agents", "Nova");
  await choose(/^Model for Nova/, "model-picker", "Opus");
  write("Check stock");
  view.rerender(room("Fair"));
  await screen.findByText("Send a message to the Room");
  expect(input().value).toBe("");
  expect(screen.getByRole("button", { name: "Room agent, No agent" })).toBeTruthy();
  await choose(/^Room agent/, "room-agents", "Nova");
  expect(screen.getByRole("button", { name: /^Model for Nova/ }).textContent).toBe("Default");
  write("New opening time");
  view.rerender(room("Shop"));
  await screen.findByText(/Ask Nova/);
  expect(input().value).toBe("Check stock");
  const answer = chat.hold("startChannelThread");
  fireEvent.keyDown(input(), { key: "Enter" });
  await waitFor(() =>
    expect(started()).toEqual([
      expect.objectContaining({
        channelId: "Shop",
        body: "Check stock",
        lane: "chat",
        targetAgentId: "default",
        agentModel: { tool: "claude", id: "opus" },
      }),
    ]),
  );
  view.rerender(room("Fair"));
  await act(async () => answer());
  expect(input().value).toBe("New opening time");
  expect(screen.queryByText("Check stock")).toBeNull();
});

it("offers one Add menu for copies, workspace files, polls and keyboard mentions", async () => {
  const importing = vi.fn(async () => ({ imported: ["Shop/picture.jpg"], skipped: 0 }));
  vi.stubGlobal("dohcDesktop", { ...bridgeMock, ...chat.port, importWorkspaceFiles: importing });
  render(room("Shop"));
  await screen.findByText("Send a message to the Room");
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
  expect(started()).toEqual([]);
});

it("attaches a file to the draft where it was dropped even if the copy finishes later", async () => {
  const added = deferred<unknown>();
  const importing = vi.fn(() => added.promise);
  vi.stubGlobal("dohcDesktop", {
    ...bridgeMock,
    ...chat.port,
    importWorkspaceFiles: importing,
    getDroppedFilePaths: () => ["/desk/clip.mp4"],
  });
  const view = render(room("Shop"));
  await screen.findByText("Send a message to the Room");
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

it("reads an arriving message once, though the Room and the desk both hear of it", async () => {
  chat.addThread("Shop-thread", "Shop");
  chat.post("Shop-thread", "message-1", "Opening");
  const view = render(room("Shop"));
  await screen.findByText("Opening");
  const asks = () => chat.calls("listChannelThreads").length;
  // Wait out the read that follows the Room marking the conversation read.
  await waitFor(() => expect(chat.calls("markChatThreadRead")).toHaveLength(1));
  await act(async () => {});
  const before = { asks: asks(), reads: chat.calls("listChatMessages").length };
  chat.post("Shop-thread", "message-2", "Arrived");
  act(() => {
    chat.emit({ workspaceId: "home", chatChanged: true, paths: [] });
    // The desk hears the same activity and renders the Room with a new revision.
    view.rerender(room("Shop", nova, undefined, false, vi.fn(), 1));
  });
  await screen.findByText("Arrived");
  await waitFor(() => expect(chat.calls("markChatThreadRead")).toHaveLength(2));
  await act(async () => {});
  expect(asks()).toBe(before.asks + 1);
  expect(chat.calls("listChatMessages")).toHaveLength(before.reads + 1);
});

it("shows a message that arrives while the Room is still opening", async () => {
  // Mounted after the Room: its layout effect runs once the Room has begun
  // its first read, and before any effect that waits for the paint.
  function ArrivesAsItOpens() {
    useLayoutEffect(() => {
      chat.addThread("Shop-thread", "Shop");
      chat.post("Shop-thread", "message-1", "Just arrived");
      chat.emit({ workspaceId: "home", chatChanged: true, paths: [] });
    }, []);
    return null;
  }
  render(
    <>
      {room("Shop")}
      <ArrivesAsItOpens />
    </>,
  );
  await screen.findByText("Just arrived");
});

it("keeps what it shows through activity that changed nothing in the chat", async () => {
  chat.addThread("Shop-thread", "Shop");
  chat.post("Shop-thread", "message-1", "Opening");
  let commits = 0;
  render(
    <Profiler id="room" onRender={() => (commits += 1)}>
      {room("Shop")}
    </Profiler>,
  );
  await screen.findByText("Opening");
  const probes = () => chat.calls("chatDispatchStateForThread").length;
  await waitFor(() => expect(chat.calls("markChatThreadRead")).toHaveLength(1));
  await act(async () => {});
  const before = probes();
  commits = 0;
  // A file saved elsewhere in the workspace still asks the chat what changed.
  act(() => chat.emit({ workspaceId: "home", paths: ["Notes.md"] }));
  await waitFor(() => expect(probes()).toBe(before + 1));
  await act(async () => {});
  expect(commits).toBe(0);
  // A run that started shows, with no new message.
  chat.setDispatch({ liveRunId: "run-1", liveTriggerMessageId: "message-1" });
  act(() => chat.emit({ workspaceId: "home", chatChanged: true, paths: [] }));
  await screen.findByRole("button", { name: "Stop agent run" });
});

it("keeps replies and the chosen agent with the room when switching", async () => {
  for (const id of ["Shop", "Fair"]) {
    chat.addThread(`${id}-thread`, id);
    chat.post(`${id}-thread`, "message-1", "Opening");
  }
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
    expect(chat.calls("sendChatMessage")).toEqual([
      expect.objectContaining({
        targetAgentId: "default",
        parentMessageId: "message-1",
        body: "Agreed",
      }),
    ]),
  );
});

it("uses an accessible canvas title for the busy agent and keeps Stop in the active room", async () => {
  for (const id of ["Fair", "Weekend"]) {
    chat.addThread(`${id}-thread`, id);
    chat.post(`${id}-thread`, "question", "Question");
  }
  const waiting = (roomFolder: string) => ({
    liveRunId: null,
    liveTriggerMessageId: null,
    pendingCount: 1,
    paused: false,
    waiting: { name: "Nova", agentId: "default", triggerMessageIds: ["question"], roomFolder },
  });
  chat.setDispatch(waiting("shop-folder"));
  const view = render(room("Fair"));
  await screen.findByText("Waiting for Nova to finish in Shop.");
  expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  chat.setDispatch(waiting("unavailable"));
  view.rerender(room("Weekend"));
  await screen.findByText("Waiting for Nova to finish its current run.");
  expect(screen.queryByText(/unavailable/)).toBeNull();
});

it("reads a previous conversation without posting or marking it read", async () => {
  chat.addChannel("channel-1", { name: "general", threadCount: 1 });
  chat.addThread("thread-1", "channel-1");
  chat.post("thread-1", "message-1", "Last year's plan");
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
  expect(chat.calls("markChatThreadRead")).toEqual([]);
});

it("asks only on Send, keeps the answer private and appends an inert quote to the shared Room draft", async () => {
  const preparePrivateAsk = vi.fn().mockResolvedValue({
    preview: "Stock?",
    evidence: "> Casey: Stock?",
    work: [
      { kind: "list", name: "Stock", canEdit: true },
      { kind: "page", name: "Brief.md", canEdit: false },
    ],
    canEdit: true,
    revision: "v1",
    agents: [{ id: "nova", name: "Nova" }],
  });
  const askPrivately = vi.fn().mockResolvedValue({ answer: "18 copies\n@Nova @[Prices.md]" });
  vi.stubGlobal("dohcDesktop", { ...bridgeMock, ...chat.port, preparePrivateAsk, askPrivately });
  chat.addThread("shop-thread", "Shop");
  chat.post("shop-thread", "request", "Stock?");
  render(room("Shop", nova, undefined, true));
  await screen.findByText("Stock?");
  write("I'll check.");
  fireEvent.click(screen.getByRole("button", { name: "Ask my agent" }));
  const question = await screen.findByRole("textbox", { name: "Question" });
  const source = {
    workspaceId: "home",
    canvasFolder: "Shop",
    origin: { kind: "message", messageId: "request", threadId: "shop-thread" },
  };
  expect(preparePrivateAsk).toHaveBeenCalledWith(source);
  fireEvent.click(screen.getByText(/What your agent can read/));
  expect(screen.getAllByText("Read only")).toHaveLength(2);
  fireEvent.click(screen.getByRole("checkbox"));
  expect(screen.getByText("List · Stock").parentElement?.textContent).toContain("Can edit");
  expect(screen.getByText("Page · Brief.md").parentElement?.textContent).toContain("Read only");
  fireEvent.click(screen.getByRole("checkbox"));
  expect(askPrivately).not.toHaveBeenCalled();
  fireEvent.change(question, { target: { value: "How many?" } });
  fireEvent.click(screen.getByRole("button", { name: "Ask Nova" }));
  const add = await screen.findByRole("button", { name: "Add to Room draft" });
  expect(askPrivately).toHaveBeenCalledWith({
    ...source,
    revision: "v1",
    requestId: expect.any(String),
    question: "How many?",
    allowEdits: false,
    agentId: "nova",
  });
  expect(screen.queryByTestId("chats-lane-composer")).toBeNull();
  fireEvent.click(add);
  expect(input().value).toBe("I'll check.\n\n> 18 copies\n> @\u2060Nova @\u2060[Prices.md]");
  expect(screen.queryByRole("region", { name: "Ask my agent" })).toBeNull();
  expect(started()).toEqual([]);
  expect(chat.calls("sendChatMessage")).toEqual([]);
});

it("shows only the private editor while asking from a thread and restores the pending reply", async () => {
  vi.stubGlobal("dohcDesktop", {
    ...bridgeMock,
    ...chat.port,
    preparePrivateAsk: vi.fn().mockResolvedValue({
      preview: "Stock?",
      evidence: "> Stock?",
      canEdit: false,
      revision: "v1",
      agents: [{ id: "nova", name: "Nova" }],
    }),
  });
  chat.addThread("shop-thread", "Shop");
  chat.post("shop-thread", "request", "Stock?");
  render(room("Shop", nova, undefined, true));
  fireEvent.click(await screen.findByTestId("chats-lane-reply-in-thread"));
  const reply = await screen.findByTestId<HTMLTextAreaElement>("chats-lane-thread-composer");
  fireEvent.change(reply, { target: { value: "I need to check." } });
  fireEvent.click(screen.getAllByRole("button", { name: "Ask my agent" }).at(-1)!);
  await screen.findByRole("textbox", { name: "Question" });
  expect(screen.queryByTestId("chats-lane-thread-composer")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Close private question" }));
  expect((await screen.findByTestId<HTMLTextAreaElement>("chats-lane-thread-composer")).value).toBe(
    "I need to check.",
  );
  expect(chat.calls("sendChatMessage")).toEqual([]);
});

it("opens a section a Room message links to at that section", async () => {
  chat.addThread("Shop-thread", "Shop");
  chat.post("Shop-thread", "message-1", "See @[Notes.md#Plan] first");
  const open = vi.fn();
  render(room("Shop", nova, undefined, false, open));
  fireEvent.click(await screen.findByTestId("chats-lane-message-body-file-mention"));
  expect(open).toHaveBeenCalledWith(
    { kind: "file", path: "Notes.md" },
    undefined,
    undefined,
    undefined,
    { anchor: "Plan", nonce: expect.any(Number) },
  );
});
