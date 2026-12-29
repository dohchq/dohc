// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import type { WorkspaceSummary, DohcDesktopBridge } from "../../ipc/bridgeContract";
import { settingsWithAgent } from "../../testing/agentSettings";
import { deferred } from "../../testing/deferred";
import { ResizeObserverStub } from "../layout.testSupport";
import { bridgeMock, channel } from "../workbench/chatBridgeMock.testHarness";
import { canvasContext } from "./canvasContext.testSupport";
import { CanvasShell } from "./CanvasShell";
import { CanvasRuntimeHost } from "./CanvasRuntimeHost";
import { personalAgentName, settingsAgentHue } from "../workbench/chosenColors";
import { useChatThreadReads } from "../workbench/chatThreadView";
import { inMemoryChat } from "../workbench/chatThreadView.testHarness";
import { ReactionStoreProvider } from "../workbench/reactionStore";
import { PendingSendsProvider } from "../workbench/pendingSends";
import { createTextDraft, type TextDraft } from "../workbench/textDraft";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { splitComposerDraft } from "@dohc/workspace-contracts/chat-draft";
import {
  chatMentionTokens,
  extractChatFileReferences,
  extractChatWorkReferenceTokens,
  scanChatLinks,
} from "@dohc/workspace-contracts/chat-mentions";
import {
  appendDrawingDraft,
  appendWorkToRoom,
  appendRoomDraft,
  CanvasRoom,
  EarlierChats,
  useRoomQuestion,
} from "./CanvasRoom";

vi.mock("./CanvasRuntimeHost", () => ({ CanvasRuntimeHost: vi.fn() }));

const nova = {
  settings: settingsWithAgent({
    name: "Nova",
    launch: { tool: "claude", executable: "/bin/claude" },
  }),
  source: "stored" as const,
};
let chat = inMemoryChat("home");
const started = () => chat.calls("startChannelThread");
const emptyRoom = () =>
  waitFor(() => expect(document.querySelector("[data-empty-chat]")).toBeTruthy());
async function askNova() {
  fireEvent.click(screen.getByRole("button", { name: "Add to message" }));
  fireEvent.click(
    within(await screen.findByTestId("canvas-attachment-menu")).getByText("Ask Nova in Room"),
  );
}

// The desk keeps its Rooms' last reads while it switches between them.
function DeskRoom(props: Omit<ComponentProps<typeof CanvasRoom>, "reads">) {
  return <CanvasRoom {...props} reads={useChatThreadReads(false)} />;
}

// `shared`: a share of the Room's own channel, or one that reaches only its canvas.
function room(
  id: string,
  shared: boolean | "canvas" = false,
  paths = ["Notes.md"],
  report = vi.fn(),
  focusComposer?: () => void,
) {
  return (
    <WorkspaceSessionProvider workspaceId="home">
      <ReactionStoreProvider workspaceId="home">
        <PendingSendsProvider workspaceId="home">
          <DeskRoom
            focusComposer={focusComposer}
            ctx={canvasContext({
              canvasTitles: new Map([["shop-folder", "Shop"]]),
              folder: id,
              report,
              channel: channel({
                id,
                type: "chat",
                ...(shared === true && { fileLinks: { kind: "shared", shares: [[id]] } }),
                ...(shared === "canvas" && { roomShared: true }),
              }),
              files: paths.map((path) => ({ kind: "file", path })),
              settings: nova,
            })}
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

// Draw just a Room under the real shell providers.
function shell(sync: WorkspaceSummary["sync"], shared = false) {
  vi.mocked(CanvasRuntimeHost).mockImplementation(() => room("Shop", shared));
  const workspace: WorkspaceSummary = {
    workspaceId: "home",
    rootPath: "/home",
    kind: "personal",
    mode: "local-first",
    sync,
  };
  return (
    <CanvasShell
      workspace={workspace}
      workspaces={[workspace]}
      settings={null}
      onSwitchWorkspace={vi.fn()}
      accountDeletion={{ attach: () => () => undefined, reviewing: () => false } as never}
      refreshWorkspaceRegistry={async () => [workspace]}
    />
  );
}
function setupRoster() {
  const cached = deferred<{ accounts: [] }>();
  let push: ((state: unknown) => void) | undefined;
  const readPersonalAgents = vi.fn(() => cached.promise);
  const subscribe = () => () => undefined;
  Object.assign(window.dohcDesktop!, {
    onCollectionAutomationsChanged: subscribe,
    onCollectionRecordsChanged: subscribe,
    onCollectionRulesChanged: subscribe,
    onCollectionCopyChanged: subscribe,
    onAutomationRunsChanged: subscribe,
    openWorkspace: () => new Promise(() => {}),
    readPersonalAgents,
    onPersonalAgents: (listener: typeof push) => {
      push = listener;
      return () => {
        push = undefined;
      };
    },
  });
  return { cached, readPersonalAgents, update: (state: unknown) => push?.(state) };
}

it("offers owner actions for synced Rooms and links while sync is active", async () => {
  setupRoster();
  chat.addThread("shop-talk", "Shop");
  chat.post("shop-talk", "message-1", "From the owner");
  const view = render(shell(undefined));
  await screen.findByText("From the owner");
  expect(screen.queryByTestId("chats-lane-delete")).toBeNull();
  expect(screen.queryByTestId("chats-lane-copy-link")).toBeNull();
  view.rerender(shell("on"));
  expect(screen.getByTestId("chats-lane-delete")).toBeTruthy();
  expect(screen.getByTestId("chats-lane-copy-link")).toBeTruthy();
  view.rerender(shell("paused"));
  expect(screen.getByTestId("chats-lane-delete")).toBeTruthy();
  expect(screen.queryByTestId("chats-lane-copy-link")).toBeNull();
});

it("uses current personal agents in private Rooms only and retires their names and colors", async () => {
  const { cached, readPersonalAgents, update } = setupRoster();
  const view = render(shell("on"));
  await emptyRoom();
  expect(readPersonalAgents).toHaveBeenCalledWith({ refresh: false });
  const helper = {
    agentId: "p-fixture",
    name: "Helper",
    hue: "blue",
    status: "active",
    reach: [{ workspaceId: "home" }],
  };
  act(() =>
    update({
      accounts: [
        {
          roster: {
            agents: [
              helper,
              { ...helper, agentId: "p-away", name: "Helpaway", reach: [] },
              { ...helper, agentId: "p-off", name: "Helpoff", status: "signed_out" },
            ],
          },
        },
      ],
    }),
  );
  await act(async () => cached.resolve({ accounts: [] }));
  expect(personalAgentName("p-fixture")).toBe("Helper");
  expect(settingsAgentHue("p-fixture")).toBe("blue");
  await userEvent.type(input(), "@Hel");
  const options = await screen.findAllByTestId("chats-lane-mention-option");
  expect(options).toHaveLength(1);
  expect(options[0]?.textContent).toContain("Helper");
  view.rerender(shell("on", true));
  expect(screen.queryByTestId("chats-lane-mention-option")).toBeNull();
  view.unmount();
  expect(personalAgentName("p-fixture")).toBeNull();
});

it("shows record fields for a Room work link to a Markdown file in a Collection", async () => {
  const reference = "T".repeat(43);
  const path = "Guests/sam.md";
  const getCollection = vi.fn(async () => ({
    schema: { name: "Party guests", fields: [{ name: "City", type: "text" }] },
  }));
  Object.assign(window.dohcDesktop!, {
    getCollection,
    readWorkspaceText: async () => ({ text: "---\nCity: Singapore\n---\n# Sam" }),
    describeWorkReferences: async () => ({
      links: [{ reference, kind: "file", label: path, open: { to: "file", path } }],
    }),
  });
  chat.addThread("shop-talk", "Shop");
  chat.post("shop-talk", "message-1", "Guest @[work:" + reference + "]");
  render(room("Shop", false, [path, "Guests/collection.yaml"]));
  fireEvent.focus(await screen.findByRole("button", { name: "Open sam.md" }));
  const card = await screen.findByTestId("work-ref-peek-card");
  await waitFor(() => expect(card.textContent).toContain("Party guests"));
  expect(card.textContent).toContain("Singapore");
  expect(getCollection).toHaveBeenCalledWith({ workspaceId: "home", collectionPath: "Guests" });
});

it("adds only new work chips to the live private draft, including edits that failed to save", async () => {
  const one = "a".repeat(43);
  const two = "b".repeat(43);
  const ctx = canvasContext({
    folder: "Shop",
    channel: channel({ id: "Shop", type: "chat", fileLinks: { kind: "any" } }),
  });
  const key = 'dohc:room:["home","Shop"]';
  localStorage.setItem(key, "Older text\n@[Notes.md]");
  render(room("Shop"));
  await emptyRoom();
  const storage = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
    throw new Error("Full");
  });
  write(`Compare @[work:${one}] with this`);
  storage.mockRestore();
  expect(localStorage.getItem(key)).toContain("Older text");
  act(() => appendWorkToRoom(ctx, [one, two, two]));
  expect(localStorage.getItem(key)).toBe(
    `Compare @[work:${one}] with this\n@[Notes.md] @[work:${two}]`,
  );
  expect(ctx.open).toHaveBeenCalledWith({ kind: "room" });
  expect(started()).toEqual([]);
});

it("quotes just the selected passage and leaves room to ask without invoking mentions", () => {
  const ctx = canvasContext({
    folder: "Shop",
    channel: channel({ id: "draft", type: "chat", fileLinks: { kind: "any" } }),
  });
  const key = 'dohc:room:["home","draft"]';
  const ref = "a".repeat(43);
  localStorage.setItem(key, "Already writing");
  appendWorkToRoom(ctx, [ref], "Two lines\n@[Other.md]");
  expect(localStorage.getItem(key)).toBe(
    "Already writing\n\n> Two lines\n> @\u2060[Other.md]\n\n\n@[work:" + ref + "]",
  );
  expect(ctx.open).toHaveBeenCalledWith({ kind: "room" });
});

it("never inserts work in a shared Room or before access is known", () => {
  for (const destination of [
    channel({ roomShared: true, fileLinks: { kind: "any" } }),
    channel({ fileLinks: { kind: "shared", shares: [["Shop"]] } }),
    channel(),
  ]) {
    const ctx = canvasContext({ folder: "Shop", channel: destination });
    appendWorkToRoom(ctx, ["a".repeat(43)]);
    expect(localStorage.length).toBe(0);
    expect(ctx.open).not.toHaveBeenCalled();
  }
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

it("drops an explicit request when sharing changes and never restores it", async () => {
  const view = render(room("Shop"));
  await askNova();
  expect(screen.getByText("Nova will reply")).toBeTruthy();
  view.rerender(room("Shop", "canvas"));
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
    view.rerender(room("Shop", shared));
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

it.each(["drop", "retry"])(
  "waits for a file before sending a reopened Room draft on %s",
  async (attempt) => {
    const added = deferred<unknown>();
    const report = vi.fn();
    const importing = vi.fn(() => added.promise);
    if (attempt === "retry") importing.mockRejectedValueOnce(new Error("Offline"));
    vi.stubGlobal("dohcDesktop", {
      ...bridgeMock,
      ...chat.port,
      importWorkspaceFiles: importing,
      getDroppedFilePaths: () => ["/desk/clip.mp4"],
    });
    const view = render(room("Shop", false, [], report));
    await emptyRoom();
    write("Taking stock");
    fireEvent.drop(input(), { dataTransfer: { files: [new File(["clip"], "clip.mp4")] } });
    if (attempt === "retry") {
      await waitFor(() => expect(report).toHaveBeenCalledOnce());
      expect(screen.queryByTestId("chats-lane-adding-files")).toBeNull();
      act(() => report.mock.calls[0]![2]());
    }
    view.rerender(room("Fair"));
    await emptyRoom();
    expect(screen.queryByTestId("chats-lane-adding-files")).toBeNull();
    view.rerender(room("Shop"));
    await emptyRoom();
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(started()).toEqual([]);
    expect(input().value).toBe("Taking stock");
    await act(async () => added.resolve({ imported: ["Shop/clip.mp4"], skipped: 0 }));
    await screen.findByText("clip.mp4");
    fireEvent.keyDown(input(), { key: "Enter" });
    await waitFor(() => expect(started()).toHaveLength(1));
    expect(started()[0]).toMatchObject({
      channelId: "Shop",
      body: "Taking stock\n@[Shop/clip.mp4]",
      fileReferences: [{ path: "Shop/clip.mp4" }],
    });
  },
);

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

function narrowRoom() {
  vi.stubGlobal(
    "ResizeObserver",
    class extends ResizeObserverStub {
      constructor(private notify: ResizeObserverCallback) {
        super();
      }
      override observe(node?: Element) {
        if (node?.getAttribute("data-testid") === "chats-lane")
          this.notify([{ contentRect: new DOMRect(0, 0, 420, 400) } as ResizeObserverEntry], this);
      }
    },
  );
}

const stopped = {
  runId: "stopped",
  triggerMessageId: "ask",
  words: "Nova did not reply. Its run ended with an error.",
  retryable: true,
};

it("opens a stopped run at its last reply and prepares the Room draft without sending", async () => {
  narrowRoom();
  chat.addThread("talk", "Shop");
  chat.post("talk", "ask", "Check the plan");
  for (const id of ["first", "last", "later"]) {
    chat.post("talk", id);
    chat.change("talk", id, { authorKind: "agent", parentMessageId: "ask" });
  }
  const run = {
    runId: stopped.runId,
    threadId: "talk",
    triggerMessageId: "ask",
    command: "agent",
    startedAtMs: 1,
    endedAtMs: 5,
  };
  Object.assign(window.dohcDesktop!, {
    chatRunRecordsForThread: async () => ({
      runs: { first: run, last: run, later: { ...run, runId: "other" } },
    }),
  });
  chat.setDispatch({
    failedRun: {
      ...stopped,
      words: "Nova stopped before finishing. Its run ended with an error.",
      retryable: false,
      nextStep: { kind: "message", agentId: "default", name: "Nova", handle: "Nova" },
    },
  });
  render(room("Shop"));
  await screen.findByText("Check the plan");
  write("Keep this");
  fireEvent.click(screen.getByRole("button", { name: /Show failure/ }));
  const line = await screen.findByTestId("chats-lane-run-failed");
  const row = line.closest("[data-message-id]");
  expect(row?.getAttribute("data-message-id")).toBe("last");
  await waitFor(() => expect(document.activeElement).toBe(row));
  expect(screen.queryByRole("button", { name: /Show failure/ })).toBeNull();
  expect(within(line).queryByText("Try again")).toBeNull();
  fireEvent.change(screen.getByTestId("chats-lane-thread-composer"), {
    target: { value: "Keep reply" },
  });
  fireEvent.click(within(line).getByRole("button", { name: "Mention @Nova to ask again." }));
  expect(input().value).toBe("Keep this @Nova ");
  expect(document.activeElement).toBe(input());
  fireEvent.click(screen.getByTestId("chats-lane-thread-summary"));
  expect(screen.getByTestId<HTMLTextAreaElement>("chats-lane-thread-composer").value).toBe(
    "Keep reply",
  );
  expect(chat.calls("sendChatMessage")).toEqual([]);
  expect(chat.calls("retryStoppedRun")).toEqual([]);
});

it.each(["absent", "deleted"])("keeps a safe retry when the request is %s", async (state) => {
  chat.addThread("talk", "Shop");
  if (state === "deleted") {
    chat.post("talk", "ask");
    chat.remove("talk", "ask");
  }
  chat.post("talk", "later", "Another message");
  chat.setDispatch({ failedRun: stopped });
  render(room("Shop"));
  await screen.findByText("Another message");
  expect(screen.getByText(stopped.words)).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Show failure/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(chat.calls("retryStoppedRun")).toEqual([
    { workspaceId: "home", threadId: "talk", runId: "stopped" },
  ]);
  await waitFor(() => expect(screen.queryByText(stopped.words)).toBeNull());
});

it("keeps a single failure under the request when its thread opens beside it", async () => {
  chat.addThread("talk", "Shop");
  chat.post("talk", "ask");
  chat.setDispatch({ failedRun: stopped });
  const view = render(room("Shop"));
  fireEvent.click(await screen.findByTestId("chats-lane-reply-in-thread"));
  expect(screen.getAllByText(stopped.words)).toHaveLength(1);
  expect(screen.queryByRole("button", { name: /Show failure/ })).toBeNull();
  view.rerender(room("Shop", "canvas"));
  expect(screen.queryByText(stopped.words)).toBeNull();
});

it("offers a jump only while the failure is outside the list and still unresolved", async () => {
  let observed: HTMLElement | undefined;
  let visible: (ratio: number) => void;
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(
        private notify: (entries: { isIntersecting: boolean; intersectionRatio: number }[]) => void,
      ) {}
      observe(node: HTMLElement) {
        if (node.dataset.testid !== "chats-lane-run-actions") return;
        observed = node;
        visible = (intersectionRatio) =>
          act(() => this.notify([{ isIntersecting: intersectionRatio > 0, intersectionRatio }]));
      }
      unobserve() {}
      disconnect() {}
    },
  );
  chat.addThread("talk", "Shop");
  chat.post("talk", "ask");
  chat.post("talk", "later");
  chat.setDispatch({ failedRun: stopped });
  render(room("Shop"));
  const line = await screen.findByTestId("chats-lane-run-failed");
  visible!(1);
  expect(screen.queryByRole("button", { name: /Show failure/ })).toBeNull();
  // A stopped run can temporarily lose its only available action.
  chat.setDispatch({ failedRun: { ...stopped, retryable: false } });
  await act(async () => chat.emit());
  await waitFor(() => expect(screen.queryByTestId("chats-lane-run-actions")).toBeNull());
  chat.setDispatch({ failedRun: stopped });
  await act(async () => chat.emit());
  const restored = await screen.findByTestId("chats-lane-run-actions");
  expect(observed === restored).toBe(true);
  visible!(0.1);
  const jump = screen.getByRole("button", { name: /Show failure/ });
  jump.focus();
  await userEvent.keyboard("{Enter}");
  await waitFor(() => expect(document.activeElement).toBe(line.closest("[data-message-id]")));
  visible!(1);
  expect(screen.queryByRole("button", { name: /Show failure/ })).toBeNull();
  visible!(0);
  chat.setDispatch({});
  await act(async () => chat.emit());
  expect(screen.queryByTestId("chats-lane-run-failed")).toBeNull();
  expect(screen.queryByRole("button", { name: /Show failure/ })).toBeNull();
  expect(chat.calls("retryStoppedRun")).toEqual([]);
});

it("returns from a narrow thread to the Room composer without losing the reply", async () => {
  narrowRoom();
  chat.addThread("Shop-thread", "Shop");
  chat.post("Shop-thread", "message-1", "Opening");
  const view = render(room("Shop"));
  const openReply = async () => {
    fireEvent.click(await screen.findByTestId("chats-lane-reply-in-thread"));
    return screen.findByTestId<HTMLTextAreaElement>("chats-lane-thread-composer");
  };
  fireEvent.change(await openReply(), { target: { value: "My reply" } });
  expect(screen.queryByTestId("chats-lane-composer")).toBeNull();
  view.rerender(room("Shop", false, [], vi.fn(), vi.fn()));
  expect(document.activeElement).toBe(input());
  view.rerender(room("Shop"));
  expect((await openReply()).value).toBe("My reply");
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

it("shows the attached files next to a private Room question", async () => {
  chat.addThread("shop-talk", "Shop");
  chat.post("shop-talk", "size", "Which size?");
  chat.change("shop-talk", "size", {
    attachments: [
      {
        attachmentId: "one",
        threadId: "shop-talk",
        messageId: "size",
        targetKind: "file",
        objectId: "photo",
        pathHint: "Small.png",
        createdAtMs: 1,
      },
    ],
  });
  chat.ask("shop-talk", "size", ["Small box", "Large box"]);
  render(room("Shop"));
  await screen.findByRole("button", { name: "Small box" });
  expect(screen.getByRole("button", { name: "Preview Small.png" })).toBeTruthy();
});

it("keeps an unsent answer to a poll across Rooms, and only the person's part of it", async () => {
  for (const id of ["Shop", "Fair"]) {
    chat.addThread(`${id}-talk`, id);
    chat.post(`${id}-talk`, `${id}-size`, "Which size?");
    chat.ask(`${id}-talk`, `${id}-size`, ["Small box", "Large box"]);
  }
  const other = () => screen.queryByTestId<HTMLTextAreaElement>("chats-lane-poll-other-input");
  const saved = () => JSON.stringify({ ...localStorage });
  const view = render(room("Shop"));
  fireEvent.click(await screen.findByTestId("chats-lane-poll-other"));
  fireEvent.change(other()!, { target: { value: "One of ea" } });
  view.rerender(room("Fair"));
  fireEvent.click(await screen.findByRole("button", { name: /Large box/ }));
  expect(other()).toBeNull();

  view.rerender(room("Shop"));
  await waitFor(() => expect(other()?.value).toBe("One of ea"));
  // Keys typed on the way back go where they were going.
  expect(document.activeElement).not.toBe(other());
  view.rerender(room("Fair"));
  const send = await screen.findByTestId("chats-lane-poll-send");
  expect(screen.getByRole("button", { name: /Large box/ }).dataset.chosen).toBe("true");
  expect(saved()).not.toMatch(/box|size\?/);

  // The send ends after its Room closed.
  const release = chat.hold("sendChatMessage");
  fireEvent.click(send);
  view.rerender(room("Shop"));
  await waitFor(() => expect(other()?.value).toBe("One of ea"));
  await act(async () => release());
  expect(chat.calls("sendChatMessage")).toEqual([
    expect.objectContaining({
      body: "Large box",
      resolves: [{ messageId: "Fair-size", chosenOption: "Large box" }],
    }),
  ]);
  await waitFor(() => expect(saved()).not.toContain("Fair-size"));
  expect(saved()).toContain("One of ea");

  // Someone else answers the other one.
  view.rerender(room("Fair"));
  chat.settle("Shop-talk", "Shop-size", "elsewhere", "Small box");
  chat.post("Shop-talk", "elsewhere", "Small box");
  view.rerender(room("Shop"));
  await screen.findByTestId("chats-lane-decision-resolved");
  expect(screen.getByText("One of ea")).toBeTruthy();
  expect(saved()).toContain("One of ea");
  fireEvent.click(screen.getByRole("button", { name: "Dismiss draft" }));
  expect(chat.calls("sendChatMessage")).toHaveLength(1);
  await waitFor(() => expect(saved()).not.toContain("One of ea"));
});

it("keeps a single choice's note inline across Rooms and sends it with the original label", async () => {
  chat.addThread("shop-talk", "Shop");
  chat.post("shop-talk", "size", "Which size?");
  chat.automate("shop-talk", "size", null);
  chat.ask("shop-talk", "size", ["Small box", "Large box"]);
  const view = render(room("Shop"));
  fireEvent.click(await screen.findByRole("button", { name: "Large box" }));
  fireEvent.click(screen.getByRole("button", { name: "Add a note" }));
  const note = screen.getByLabelText("Note for this choice");
  fireEvent.change(note, { target: { value: "Use newer photos\nKeep the margins" } });
  expect(document.activeElement).toBe(note);
  expect(JSON.stringify({ ...localStorage })).not.toContain("Large box");
  view.rerender(room("Fair"));
  await emptyRoom();
  view.rerender(room("Shop"));
  const restored = await screen.findByLabelText<HTMLTextAreaElement>("Note for this choice");
  expect(restored.value).toBe("Use newer photos\nKeep the margins");
  expect(document.activeElement).not.toBe(restored);
  expect(screen.queryByTestId("chats-lane-multi-poll")).toBeNull();
  fireEvent.keyDown(restored, { key: "Enter", ctrlKey: true });
  await screen.findByTestId("chats-lane-decision-resolved");
  expect(chat.calls("sendChatMessage")).toEqual([
    expect.objectContaining({
      body: "Large box\n\nUse newer photos\nKeep the margins",
      resolves: [{ messageId: "size", chosenOption: "Large box" }],
    }),
  ]);
  expect(JSON.stringify({ ...localStorage })).not.toContain("Use newer photos");
});

it("keeps each choice's note and the custom answer separate through toggles, Escape and reopening", async () => {
  chat.addThread("shop-talk", "Shop");
  chat.post("shop-talk", "size", "Which size?");
  chat.ask("shop-talk", "size", ["Small box", "Large box"]);
  const view = render(room("Shop"));
  const pick = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  const note = () => screen.queryByLabelText<HTMLTextAreaElement>("Note for this choice");
  const custom = () => screen.getByTestId<HTMLTextAreaElement>("chats-lane-poll-other-input");
  const saved = () => JSON.stringify({ ...localStorage });

  fireEvent.click(await screen.findByRole("button", { name: "Small box" }));
  pick("Add a note");
  fireEvent.change(note()!, { target: { value: "One per item" } });
  pick("Large box");
  expect(note()).toBeNull();
  pick("Add a note");
  fireEvent.change(note()!, { target: { value: "Pack together" } });
  pick("Small box");
  expect(note()?.value).toBe("One per item");
  pick("Small box");
  expect(note()).toBeNull();
  pick("Small box");
  expect(note()?.value).toBe("One per item");
  fireEvent.keyDown(note()!, { key: "Escape" });
  fireEvent.keyDown(screen.getByTestId("chats-lane-poll-send"), { key: "Escape" });
  expect(note()).toBeNull();
  pick("Your own answer");
  expect(custom().value).toBe("");
  fireEvent.change(custom(), { target: { value: "Use envelopes" } });
  pick("Large box");
  expect(note()?.value).toBe("Pack together");
  expect(saved()).not.toMatch(/Small box|Large box|Which size/);
  view.rerender(room("Fair"));
  await emptyRoom();
  view.rerender(room("Shop"));
  await screen.findByDisplayValue("Pack together");
  pick("Your own answer");
  expect(custom().value).toBe("Use envelopes");
  fireEvent.keyDown(custom(), { key: "Escape" });
  pick("Small box");
  expect(note()?.value).toBe("One per item");
  fireEvent.click(screen.getByTestId("chats-lane-poll-send"));
  await screen.findByTestId("chats-lane-decision-resolved");
  expect(chat.calls("sendChatMessage")).toEqual([
    expect.objectContaining({
      body: "Small box\n\nOne per item",
      resolves: [{ messageId: "size", chosenOption: "Small box" }],
    }),
  ]);
  expect(saved()).not.toMatch(/One per item|Pack together|Use envelopes/);
});

it.each(["", "Cotton"])(
  "restores older drafts and sends only the current custom text %j for an unavailable choice",
  async (custom) => {
    chat.addThread("shop-talk", "Shop");
    for (const id of ["size", "colour", "material"]) {
      chat.post("shop-talk", id, `Which ${id}?`);
      chat.automate("shop-talk", id, null);
      chat.ask("shop-talk", id, ["First", "Second"]);
    }
    localStorage.setItem(
      'dohc:room:["home","Shop"]:answers',
      JSON.stringify({
        size: { text: "For prints", choice: 0 },
        colour: { text: "Blue" },
        material: { text: "For a missing option", choice: 2 },
      }),
    );
    render(room("Shop"));
    const dock = within(await screen.findByTestId("chats-lane-multi-poll"));
    expect(dock.getByDisplayValue("For prints")).toBeTruthy();
    fireEvent.click(dock.getByRole("button", { name: "Next question" }));
    expect(dock.getByDisplayValue("Blue")).toBeTruthy();
    fireEvent.click(dock.getByRole("button", { name: "Next question" }));
    const material = dock.getByTestId<HTMLTextAreaElement>("chats-lane-multi-poll-note");
    expect(material.value).toBe("");
    if (custom) fireEvent.change(material, { target: { value: custom } });
    expect(material.value).toBe(custom);
    fireEvent.click(dock.getByTestId("chats-lane-multi-poll-submit"));
    await waitFor(() =>
      expect(chat.calls("sendChatMessage")).toEqual([
        expect.objectContaining({
          body: "1. First\n   For prints\n\n2. Blue" + (custom ? "\n\n3. Cotton" : ""),
          resolves: [
            { messageId: "size", chosenOption: "First" },
            { messageId: "colour" },
            ...(custom ? [{ messageId: "material" }] : []),
          ],
        }),
      ]),
    );
  },
);

it("keeps answers to several polls when their Room closes, and clears them once sent", async () => {
  chat.addThread("shop-talk", "Shop");
  for (const id of ["size", "colour"]) {
    chat.post("shop-talk", id, `Which ${id}?`);
    chat.automate("shop-talk", id, null);
    chat.ask("shop-talk", id, ["First", "Second"]);
  }
  const view = render(room("Shop"));
  const dock = () => screen.findByTestId("chats-lane-multi-poll");
  fireEvent.click(within(await dock()).getByRole("button", { name: /Second/ }));
  fireEvent.click(within(await dock()).getByTestId("chats-lane-multi-poll-other"));
  fireEvent.change(within(await dock()).getByTestId("chats-lane-multi-poll-note"), {
    target: { value: "Dark blue" },
  });
  view.rerender(room("Fair"));
  await emptyRoom();
  view.rerender(room("Shop"));
  fireEvent.click(within(await dock()).getByTestId("chats-lane-multi-poll-submit"));
  view.rerender(room("Fair"));
  await waitFor(() =>
    expect(chat.calls("sendChatMessage")).toEqual([
      expect.objectContaining({
        body: "1. Second\n2. Dark blue",
        resolves: [{ messageId: "size", chosenOption: "Second" }, { messageId: "colour" }],
      }),
    ]),
  );
  await waitFor(() => expect(JSON.stringify({ ...localStorage })).not.toContain("Dark blue"));
});

it("keeps a note beside a choice when only its question is still open", async () => {
  chat.addThread("shop-talk", "Shop");
  for (const id of ["size", "colour"]) {
    chat.post("shop-talk", id, `Which ${id}?`);
    chat.automate("shop-talk", id, null);
    chat.ask("shop-talk", id, ["First", "Second"]);
  }
  const view = render(room("Shop"));
  const dock = async () => within(await screen.findByTestId("chats-lane-multi-poll"));
  fireEvent.click((await dock()).getByRole("button", { name: /Second/ }));
  fireEvent.click((await dock()).getByRole("button", { name: /Previous/ }));
  fireEvent.change((await dock()).getByTestId("chats-lane-multi-poll-note"), {
    target: { value: "Only for prints" },
  });
  view.rerender(room("Fair"));
  await emptyRoom();
  chat.post("shop-talk", "elsewhere", "First");
  chat.settle("shop-talk", "colour", "elsewhere", "First");
  view.rerender(room("Shop"));
  await screen.findByDisplayValue("Only for prints");
  fireEvent.click(screen.getByTestId("chats-lane-poll-send"));
  await waitFor(() =>
    expect(chat.calls("sendChatMessage")).toEqual([
      expect.objectContaining({ body: "Second\n\nOnly for prints" }),
    ]),
  );

  // A question deleted with a note on it opens nothing.
  localStorage.setItem(
    'dohc:room:["home","Shop"]:answers',
    JSON.stringify({ gone: { text: "Only for prints", choice: 0 } }),
  );
  chat.post("shop-talk", "gone", "Which day?");
  chat.ask("shop-talk", "gone", ["First", "Second"]);
  chat.remove("shop-talk", "gone");
  view.rerender(room("Fair"));
  await emptyRoom();
  view.rerender(room("Shop"));
  expect(await screen.findByText("Which size?")).toBeTruthy();
  expect(screen.queryByTestId("chats-lane-multi-poll")).toBeNull();
});

it("keeps an answer changed after a send that could not mark the question answered", async () => {
  chat.addThread("shop-talk", "Shop");
  chat.post("shop-talk", "size", "Which size?");
  chat.ask("shop-talk", "size", ["Small", "Large"]);
  const view = render(room("Shop"));
  const other = () => screen.findByTestId<HTMLTextAreaElement>("chats-lane-poll-other-input");
  fireEvent.click(await screen.findByTestId("chats-lane-poll-other"));
  fireEvent.change(await other(), { target: { value: "One" } });
  chat.nextSend({ stillOpen: ["size"] });
  const release = chat.hold("sendChatMessage");
  fireEvent.click(screen.getByTestId("chats-lane-poll-send"));
  view.rerender(room("Fair"));
  await emptyRoom();
  view.rerender(room("Shop"));
  fireEvent.change(await other(), { target: { value: "One of each" } });
  await act(async () => release());
  expect((await other()).value).toBe("One of each");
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

it("keeps the private question while bringing a new Room draft into focus", async () => {
  vi.stubGlobal("dohcDesktop", {
    ...bridgeMock,
    ...chat.port,
    preparePrivateAsk: vi.fn().mockResolvedValue({
      preview: "Stock?",
      work: [],
      revision: "v1",
      draftKey: "stock",
      agents: [{ id: "nova", name: "Nova" }],
    }),
  });
  chat.addThread("shop-thread", "Shop");
  chat.post("shop-thread", "request", "Stock?");
  const view = render(room("Shop"));
  await screen.findByText("Stock?");
  write("Keep this draft");
  fireEvent.click(screen.getByRole("button", { name: "Ask my agent" }));
  fireEvent.change(await screen.findByRole("textbox", { name: "Question" }), {
    target: { value: "How many?" },
  });
  view.rerender(room("Shop", false, ["Notes.md"], vi.fn(), vi.fn()));
  expect(input().value).toBe("Keep this draft");
  expect(document.activeElement).toBe(input());
  view.rerender(room("Shop"));
  fireEvent.click(screen.getByRole("button", { name: "Resume private question" }));
  expect(
    ((await screen.findByRole("textbox", { name: "Question" })) as HTMLTextAreaElement).value,
  ).toBe("How many?");
  expect(started()).toEqual([]);
});

it("keeps private answers inert when added to a shared Room's draft", async () => {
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
  render(room("Shop", true));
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

it("keeps the answer private when the writable destination is another Room", async () => {
  const { draft, show, view } = await askInReceivedRoom("other");
  expect(screen.queryByText("Add to Room draft")).toBeNull();
  expect(screen.getByRole("button", { name: "Copy answer" })).toBeTruthy();
  view.rerender(show(draft, "next-room"));
  expect(screen.queryByText("Eighteen.")).toBeNull();
  expect(draft.get()).toBe("Give me a moment.");
});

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

it("reads a Room again after the account changes while it was hidden", async () => {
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
  const view = await leaveShop();
  act(() => {
    for (const listener of listeners) listener({ sessionKey: null, phase: "ready", settled: true });
  });
  view.rerender(room("Shop"));
  await screen.findByText("Order more");
  expect(shopReads()).toHaveLength(2);
});
