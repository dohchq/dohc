// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type ComponentProps, Profiler, useLayoutEffect } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import type { DohcDesktopBridge } from "../../ipc/bridgeContract";
import { settingsWithAgent } from "../../testing/agentSettings";
import { DEFAULT_USER_SETTINGS } from "../../settings/userSettings";
import type { CanvasContext } from "./types";
import { deferred } from "../../testing/deferred";
import { bridgeMock, channel } from "../workbench/chatBridgeMock.testHarness";
import { useChatThreadReads } from "../workbench/chatThreadView";
import { inMemoryChat } from "../workbench/chatThreadView.testHarness";
import { ReactionStoreProvider } from "../workbench/reactionStore";
import { PendingSendsProvider } from "../workbench/pendingSends";
import { createTextDraft, type TextDraft } from "../workbench/textDraft";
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
  useRoomQuestion,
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
const emptyRoom = () =>
  waitFor(() => expect(document.querySelector("[data-empty-chat]")).toBeTruthy());
async function askNova() {
  fireEvent.click(screen.getByRole("button", { name: "Add to message" }));
  fireEvent.click(
    within(await screen.findByTestId("canvas-attachment-menu")).getByText("Ask Nova in Room"),
  );
}

// The desk keeps its Rooms' last reads while it switches between them.
function DeskRoom({
  linked,
  ...props
}: Omit<ComponentProps<typeof CanvasRoom>, "reads"> & { linked: boolean }) {
  return <CanvasRoom {...props} reads={useChatThreadReads(linked)} />;
}

function room(
  id: string,
  settings: CanvasContext["settings"] = nova,
  focusComposer?: () => void,
  // A share of the Room's own channel, or one that reaches only its canvas.
  shared: boolean | "canvas" = false,
  open: CanvasContext["open"] = vi.fn(),
  revision = 0,
  linked = false,
) {
  return (
    <WorkspaceSessionProvider workspaceId="home">
      <ReactionStoreProvider workspaceId="home">
        <PendingSendsProvider workspaceId="home">
          <DeskRoom
            linked={linked}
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

it("never routes a normal post through an automatically selected or legacy agent", async () => {
  localStorage.setItem('dohc:room:["home","Shop"]:agent', "default");
  render(room("Shop"));
  await waitFor(() => expect(input().disabled).toBe(false));
  expect(screen.queryByRole("button", { name: /^Room agent/ })).toBeNull();
  write("Taking stock");
  fireEvent.keyDown(input(), { key: "Enter" });
  await waitFor(() => expect(started()).toHaveLength(1));
  expect(started()[0]).not.toHaveProperty("targetAgentId");
});

it("leaves the app agent alone after choosing, cancelling or sending a one-message request", async () => {
  const key = 'dohc:room:["home","Shop"]:agent';
  localStorage.setItem(key, "another-agent");
  render(room("Shop"));
  await askNova();
  fireEvent.click(screen.getByRole("button", { name: "Remove Nova from this message" }));
  expect(localStorage.getItem(key)).toBe("another-agent");
  await askNova();
  write("Take stock");
  fireEvent.keyDown(input(), { key: "Enter" });
  await waitFor(() => expect(started()).toHaveLength(1));
  expect(localStorage.getItem(key)).toBe("another-agent");
});
it("names a mentioned agent before sending only where agents can reply", async () => {
  const view = render(room("Shop"));
  await emptyRoom();
  write("@Nova take stock");
  expect(screen.getByText("Asking Nova in Room")).toBeTruthy();
  view.rerender(room("Shop", nova, undefined, "canvas"));
  expect(screen.queryByText("Asking Nova in Room")).toBeNull();
});
it("offers an agent that connects by itself in the @ menu, but never to start for one post", async () => {
  render(
    room("Shop", {
      settings: settingsWithAgent({ name: "Scout", launch: undefined }),
      source: "stored",
    }),
  );
  await emptyRoom();
  write("@Sc");
  await screen.findByTestId("chats-lane-mention-option");
  fireEvent.keyDown(input(), { key: "Enter" });
  expect(input().value).toMatch(/^@Scout /i);
  expect(started()).toEqual([]);
  fireEvent.click(screen.getByRole("button", { name: "Add to message" }));
  const menu = within(await screen.findByTestId("canvas-attachment-menu"));
  expect(menu.queryByText("Ask Scout in Room")).toBeNull();
});
it("lets people post without setup before and after settings arrive", async () => {
  localStorage.setItem('dohc:room:["home","Shop"]:agent', ":setup");
  const view = render(room("Shop", null));
  await emptyRoom();
  write("Take stock");
  view.rerender(room("Shop", empty));
  expect(screen.queryByText("Set up an agent")).toBeNull();
  expect(screen.queryByText("New note")).toBeNull();
  view.rerender(room("Shop"));
  expect(input().value).toBe("Take stock");
  fireEvent.keyDown(input(), { key: "Enter" });
  await waitFor(() => expect(started()).toHaveLength(1));
  expect(started()[0]).not.toHaveProperty("targetAgentId");
});

it("drops an explicit request when sharing changes and never restores it", async () => {
  const view = render(room("Shop"));
  await askNova();
  expect(screen.getByText("Nova will reply")).toBeTruthy();
  view.rerender(room("Shop", nova, undefined, "canvas"));
  expect(screen.getByText(/Your agent is off/)).toBeTruthy();
  expect(screen.queryByText("Nova will reply")).toBeNull();
  view.rerender(room("Shop"));
  expect(screen.queryByText("Nova will reply")).toBeNull();
  write("Take stock");
  fireEvent.keyDown(input(), { key: "Enter" });
  await waitFor(() => expect(started()).toHaveLength(1));
  expect(started()[0]).not.toHaveProperty("targetAgentId");
});

it("says who can read a Room only while its canvas may be shared", async () => {
  const audience = () =>
    screen.queryByText("Everyone invited to this canvas can read its history.");
  const view = render(room("Shop"));
  expect(audience()).toBeNull();
  for (const shared of [true, "canvas"] as const) {
    view.rerender(room("Shop", nova, undefined, shared));
    expect(audience()).toBeTruthy();
  }
  view.rerender(room("Shop"));
  expect(audience()).toBeNull();
});

it("chooses a local agent for just one post and keeps the model per Room", async () => {
  const view = render(room("Shop"));
  await emptyRoom();
  await askNova();
  await choose(/^Model for Nova/, "model-picker", "Opus");
  write("Check stock");
  view.rerender(room("Fair"));
  await askNova();
  expect(screen.getByRole("button", { name: /^Model for Nova/ }).textContent).toBe("Default");
  view.rerender(room("Shop"));
  expect(input().value).toBe("Check stock");
  expect(screen.queryByText("Nova will reply")).toBeNull();
  await askNova();
  fireEvent.keyDown(input(), { key: "Enter" });
  await waitFor(() =>
    expect(started()).toEqual([
      expect.objectContaining({
        channelId: "Shop",
        body: "Check stock",
        targetAgentId: "default",
        agentModel: { tool: "claude", id: "opus" },
      }),
    ]),
  );
  expect(screen.queryByText("Nova will reply")).toBeNull();
  expect(screen.queryByRole("button", { name: /^Model for/ })).toBeNull();
});

it("offers one Add menu for copies, workspace files, polls and keyboard mentions", async () => {
  const importing = vi.fn(async () => ({ imported: ["Shop/picture.jpg"], skipped: 0 }));
  vi.stubGlobal("dohcDesktop", { ...bridgeMock, ...chat.port, importWorkspaceFiles: importing });
  render(room("Shop"));
  await emptyRoom();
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
  await emptyRoom();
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

it("keeps reply drafts separate and does not route them to a top-level agent", async () => {
  for (const id of ["Shop", "Fair"]) {
    chat.addThread(`${id}-thread`, id);
    chat.post(`${id}-thread`, "message-1", "Opening");
  }
  const view = render(room("Shop"));
  await screen.findByText("Opening");
  await askNova();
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
        parentMessageId: "message-1",
        body: "Agreed",
      }),
    ]),
  );
  expect(chat.calls("sendChatMessage")[0]).not.toHaveProperty("targetAgentId");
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

it.each([true, false])(
  "keeps private answers inert when added to a Room draft (shared %s)",
  async (shared) => {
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
    render(room("Shop", nova, undefined, shared));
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
  },
);

async function askInReceivedRoom(writableRoomShareId: string | undefined) {
  const reveal = vi.fn();
  const prepared = {
    preview: "How many?",
    evidence: "> How many?",
    work: [],
    canEdit: false,
    draftKey: "q",
    revision: "v1",
    writableRoomShareId,
    agents: [{ id: "nova", name: "Nova" }],
  };
  const prepare = vi.fn().mockResolvedValue(prepared);
  vi.stubGlobal("dohcDesktop", {
    ...bridgeMock,
    preparePrivateAsk: prepare,
    askPrivately: vi.fn().mockResolvedValue({ answer: "Eighteen." }),
  });
  function Received({ draft, roomShareId }: { draft: TextDraft | null; roomShareId: string }) {
    const { onAskAgent, panel } = useRoomQuestion({
      workspaceId: "view",
      folder: "Shop",
      draft,
      roomShareId,
    });
    return (
      panel || <button onClick={() => onAskAgent({ id: "m", threadId: "t" }, reveal)}>Ask</button>
    );
  }
  const show = (draft: TextDraft | null, roomShareId = "chat-grant") => (
    <WorkspaceSessionProvider workspaceId="view">
      <Received draft={draft} roomShareId={roomShareId} />
    </WorkspaceSessionProvider>
  );
  const draft = createTextDraft("Give me a moment.");
  const view = render(show(draft));
  fireEvent.click(screen.getByText("Ask"));
  fireEvent.change(await screen.findByRole("textbox", { name: "Question" }), {
    target: { value: "Check the order." },
  });
  fireEvent.click(screen.getByText("Ask Nova"));
  await screen.findByText("Eighteen.");
  return { show, view, draft, prepare, prepared, reveal };
}

it("checks the original Room again before inserting an answer and ignores a late check after downgrade", async () => {
  const { show, view, draft, prepare, prepared, reveal } = await askInReceivedRoom("chat-grant");
  const verify = deferred<typeof prepared>();
  prepare
    .mockResolvedValueOnce({ ...prepared, revision: "v2" })
    .mockReturnValueOnce(verify.promise);
  const add = screen.getByText("Add to Room draft");
  fireEvent.click(add);
  expect((await screen.findByRole("alert")).textContent).toContain("Room");
  expect(draft.get()).toBe("Give me a moment.");
  fireEvent.click(add);
  expect(prepare).toHaveBeenCalledTimes(3);
  view.rerender(show(null));
  await act(async () => verify.resolve(prepared));
  expect(screen.getByText("Eighteen.")).toBeTruthy();
  expect(screen.queryByText("Add to Room draft")).toBeNull();
  expect(draft.get()).toBe("Give me a moment.");
  expect(reveal).not.toHaveBeenCalled();
});

it.each(["other", undefined])(
  "keeps the answer private when the writable destination is %s",
  async (destination) => {
    const { draft, show, view } = await askInReceivedRoom(destination);
    expect(screen.queryByText("Add to Room draft")).toBeNull();
    expect(screen.getByRole("button", { name: "Copy answer" })).toBeTruthy();
    view.rerender(show(draft, "next-room"));
    expect(screen.queryByText("Eighteen.")).toBeNull();
    expect(draft.get()).toBe("Give me a moment.");
  },
);

it("drops a pending insertion and the private answer when the account changes", async () => {
  const { draft, prepare, prepared, reveal } = await askInReceivedRoom("chat-grant");
  const verify = deferred<typeof prepared>();
  prepare.mockReturnValueOnce(verify.promise);
  fireEvent.click(screen.getByText("Add to Room draft"));
  const changing = bridgeMock.onCloudSessionChanged.mock.lastCall![0];
  act(() => changing({ phase: "changing", sessionKey: null }));
  await act(async () => verify.resolve(prepared));
  expect(screen.queryByText("Eighteen.")).toBeNull();
  expect(draft.get()).toBe("Give me a moment.");
  expect(reveal).not.toHaveBeenCalled();
});

it("appends only to the verified Room and preserves the waiting draft", async () => {
  const { draft, prepare, reveal } = await askInReceivedRoom("chat-grant");
  const files = [{ path: "proof.png", text: "@[proof.png]" }];
  draft.set(joinComposerDraft("Updated while asking.", files));
  fireEvent.click(screen.getByText("Add to Room draft"));
  await waitFor(() => expect(reveal).toHaveBeenCalledTimes(1));
  expect(prepare).toHaveBeenCalledTimes(2);
  expect(prepare.mock.calls[1]).toEqual(prepare.mock.calls[0]);
  expect(splitComposerDraft(draft.get())).toEqual({
    text: "Updated while asking.\n\n> Eighteen.",
    files,
  });
});

it("shows only the private editor while asking from a thread and restores the pending reply", async () => {
  const preparePrivateAsk = vi.fn().mockResolvedValue({
    preview: "No backorders.",
    evidence: "> No backorders.",
    canEdit: false,
    revision: "v1",
    agents: [{ id: "nova", name: "Nova" }],
  });
  vi.stubGlobal("dohcDesktop", {
    ...bridgeMock,
    ...chat.port,
    preparePrivateAsk,
  });
  chat.addThread("shop-thread", "Shop");
  chat.post("shop-thread", "request", "Stock?");
  chat.post("shop-thread", "decision", "No backorders.").parentMessageId = "request";
  render(room("Shop", nova, undefined, true));
  fireEvent.click(await screen.findByTestId("chats-lane-reply-in-thread"));
  const reply = await screen.findByTestId<HTMLTextAreaElement>("chats-lane-thread-composer");
  fireEvent.change(reply, { target: { value: "I need to check." } });
  const decision = document.querySelector<HTMLElement>('[data-message-id="decision"]')!;
  fireEvent.click(within(decision).getByRole("button", { name: "Ask my agent" }));
  await screen.findByRole("textbox", { name: "Question" });
  expect(preparePrivateAsk).toHaveBeenCalledWith(
    expect.objectContaining({
      origin: { kind: "message", threadId: "shop-thread", messageId: "decision" },
    }),
  );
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

// Two Rooms with something in each. The first is read, then hidden by the second.
async function leaveShop() {
  chat.addThread("shop-talk", "Shop");
  chat.post("shop-talk", "m1", "Stock is low");
  chat.post("shop-talk", "m2", "Order more");
  chat.addThread("fair-talk", "Fair");
  chat.post("fair-talk", "f1", "Book a stall");
  const view = render(room("Shop"));
  await screen.findByText("Order more");
  await waitFor(() => expect(shopMarks()).toHaveLength(1));
  view.rerender(room("Fair"));
  await screen.findByText("Book a stall");
  expect(screen.queryByText("Order more")).toBeNull();
  return view;
}
const shopMarks = () =>
  chat
    .calls("markChatThreadRead")
    .filter((call) => (call as { threadId: string }).threadId === "shop-talk");
const shopReads = () =>
  chat
    .calls("listChatMessages")
    .filter((call) => (call as { threadId: string }).threadId === "shop-talk");

it("opens an unchanged Room again without reading its messages, and goes on from there", async () => {
  const view = await leaveShop();
  view.rerender(room("Shop"));
  expect(await screen.findByText("Stock is low")).toBeTruthy();
  expect(screen.getByText("Order more")).toBeTruthy();
  expect(screen.queryByText("Book a stall")).toBeNull();
  expect(shopReads()).toHaveLength(1);

  write("Ordering now");
  fireEvent.keyDown(input(), { key: "Enter" });
  await waitFor(() => expect(shopReads()).toHaveLength(2));
  await waitFor(() => expect(screen.getAllByText("Ordering now")).toHaveLength(1));
  await waitFor(() =>
    expect(shopMarks().at(-1)).toEqual({
      workspaceId: "home",
      threadId: "shop-talk",
      upToSequence: 3,
    }),
  );
  chat.post("shop-talk", "m4", "On its way");
  await act(async () => chat.emit());
  expect(await screen.findByText("On its way")).toBeTruthy();
});

it("reads a Room again when a message came while it was hidden, and marks where it starts", async () => {
  const view = await leaveShop();
  chat.post("shop-talk", "m3", "Order arrived");
  view.rerender(room("Shop"));
  expect(await screen.findByText("Order arrived")).toBeTruthy();
  const divider = await screen.findByTestId("chats-lane-new-divider");
  expect(divider.closest("[data-message-id]")?.getAttribute("data-message-id")).toBe("m3");
  await waitFor(() =>
    expect(shopMarks().at(-1)).toEqual({
      workspaceId: "home",
      threadId: "shop-talk",
      upToSequence: 3,
    }),
  );
});

it("never shows a message deleted while its Room was hidden, even when the read fails", async () => {
  const view = await leaveShop();
  chat.remove("shop-talk", "m2");
  chat.fail("listChatMessages");
  view.rerender(room("Shop"));
  const retry = await screen.findByTestId("chats-lane-retry");
  expect(screen.queryByText("Order more")).toBeNull();
  fireEvent.click(within(retry).getByRole("button", { name: "Try again" }));
  expect(await screen.findByText("Stock is low")).toBeTruthy();
  expect(screen.queryByText("Order more")).toBeNull();
  expect(screen.getByTestId("chats-lane-message-deleted")).toBeTruthy();
});

it("shows a question answered while its Room was hidden as answered", async () => {
  chat.addThread("shop-talk", "Shop");
  chat.post("shop-talk", "m1", "Which stall?");
  chat.ask("shop-talk", "m1", ["Corner", "Middle"]);
  const view = render(room("Shop"));
  await screen.findByTestId("chats-lane-poll-send");
  await waitFor(() => expect(shopMarks()).toHaveLength(1));
  view.rerender(room("Fair"));
  await emptyRoom();
  chat.settle("shop-talk", "m1", "elsewhere", "Middle");
  const release = chat.hold("listChatMessages");
  view.rerender(room("Shop"));
  await waitFor(() => expect(shopReads()).toHaveLength(2));
  expect(screen.queryByText("Which stall?")).toBeNull();
  await act(async () => release());
  expect(await screen.findByTestId("chats-lane-decision-resolved")).toBeTruthy();
  expect(screen.queryByTestId("chats-lane-poll-send")).toBeNull();
});

it("shows run details linked to a reply while its Room was hidden", async () => {
  const view = await leaveShop();
  chat.linkRun("shop-talk", "m2");
  view.rerender(room("Shop"));
  await screen.findByText("Order more");
  expect(shopReads()).toHaveLength(1);
  fireEvent.click(screen.getByTestId("chats-lane-more"));
  expect(await screen.findByTestId("chats-lane-more-run-details")).toBeTruthy();
});

it("opens an automation in the folder its Collection moved to while its Room was hidden", async () => {
  const open = vi.fn();
  chat.addThread("shop-talk", "Shop");
  chat.post("shop-talk", "m1", "Stock is low");
  chat.automate("shop-talk", "m1", "Stock");
  const view = render(room("Shop"));
  await screen.findByRole("button", { name: "Open automation" });
  await waitFor(() => expect(shopMarks()).toHaveLength(1));
  view.rerender(room("Fair"));
  await emptyRoom();
  chat.automate("shop-talk", "m1", "Shelf");
  view.rerender(room("Shop", nova, undefined, false, open));
  fireEvent.click(await screen.findByRole("button", { name: "Open automation" }));
  expect(open.mock.lastCall?.[0]).toEqual({ kind: "file", path: "Shelf/automations.yaml" });
});

it("reads a Room again after its home connects to a server", async () => {
  const view = await leaveShop();
  const linked = (id: string) => room(id, nova, undefined, false, undefined, 0, true);
  view.rerender(linked("Fair"));
  view.rerender(linked("Shop"));
  await screen.findByText("Order more");
  expect(shopReads()).toHaveLength(2);
});

it("shows a message sent in a Room opened again before it is read", async () => {
  chat.addThread("shop-talk", "Shop");
  chat.post("shop-talk", "m1", "Stock is low");
  const view = render(room("Shop"));
  await screen.findByText("Stock is low");
  write("Ordering now");
  fireEvent.keyDown(input(), { key: "Enter" });
  await waitFor(() => expect(shopReads()).toHaveLength(2));
  await waitFor(() => expect(shopMarks()).toHaveLength(2));
  view.rerender(room("Fair"));
  await emptyRoom();
  view.rerender(room("Shop"));
  await screen.findByText("Ordering now");
  expect(shopReads()).toHaveLength(2);

  const release = chat.hold("listChatMessages");
  write("Ordered");
  fireEvent.keyDown(input(), { key: "Enter" });
  await waitFor(() => expect(shopReads()).toHaveLength(3));
  expect(screen.getByText("Ordered").closest("[data-message-id]")).toBeTruthy();
  await act(async () => release());
  expect(screen.getAllByText("Ordered")).toHaveLength(1);
});

it.each(["while it was hidden", "while it was open"])(
  "reads a Room again after the account changes %s",
  async (when) => {
    type Listener = Parameters<DohcDesktopBridge["onCloudSessionChanged"]>[0];
    const listeners = new Set<Listener>();
    vi.stubGlobal("dohcDesktop", {
      ...bridgeMock,
      ...chat.port,
      onCloudSessionChanged: (listener: Listener) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
    });
    const changed = () => {
      for (const listener of listeners)
        listener({ sessionKey: null, phase: "ready", settled: true });
    };
    const view = await leaveShop();
    if (when === "while it was open") {
      view.rerender(room("Shop"));
      await screen.findByText("Order more");
      act(() => changed());
      // The open Room lands a new state without reading its messages.
      chat.setDispatch({ paused: true });
      await act(async () => chat.emit());
      expect(await screen.findByTestId("chats-lane-dispatch-status")).toBeTruthy();
      expect(shopReads()).toHaveLength(1);
      view.rerender(room("Fair"));
      await screen.findByText("Book a stall");
    } else act(() => changed());
    view.rerender(room("Shop"));
    await screen.findByText("Order more");
    expect(shopReads()).toHaveLength(2);
  },
);
