// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect, type ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessAnswer } from "@dohc/workspace-contracts/access";
import type { ChatLinksPage } from "@dohc/workspace-contracts/chat-links";
import { deferred } from "../../testing/deferred";
import type { PresencePeer } from "../collab/presenceChannel";
import { DEFAULT_USER_SETTINGS } from "../../settings/userSettings";
import { publishAboutConversation, type AboutConversation } from "../workbench/aboutConversation";
import { setChosenColors } from "../workbench/chosenColors";
import { settingsWithAgent } from "../../testing/agentSettings";
import { ReactionStoreProvider } from "../workbench/reactionStore";
import { PendingSendsProvider } from "../workbench/pendingSends";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import {
  CHATS_TAB_PATH,
  GRAPH_TAB_PATH,
  chatTabPath,
  defaultWorkbenchState,
} from "../workbench/workbenchState";
import { ShellAboutRail, type AboutSearchHit, type SidePaneChat } from "./ShellAboutRail";

const bridgeMock = {
  getObjectAccess: vi.fn<(input: { workspaceId: string; ref: unknown }) => Promise<AccessAnswer>>(),
  requestAccessRefresh: vi.fn(async () => undefined),
  listFileChats: vi.fn(),
  listChatMessages: vi.fn(),
  listChatReactions: vi.fn(),
  markChatThreadRead: vi.fn(),
  listEngineMoments: vi.fn(),
  linksIn: vi.fn(async () => null),
  chatFileMentionsPage: vi.fn(async () => null),
  onWorkspaceActivity: vi.fn(() => () => undefined),
  cloudStatus: vi.fn(async () => ({ connected: false, settled: true })),
  onCloudSessionChanged: vi.fn(() => () => undefined),
  chatLinks:
    vi.fn<
      (input: {
        workspaceId: string;
        channelWireId: string;
        cursor?: string;
      }) => Promise<ChatLinksPage>
    >(),
};
const notices = { report: vi.fn(), clear: vi.fn() };
const accessContext = {
  facts: {
    cloud: { connected: true, workspaceSynced: true, workspaceSyncConnected: true },
    shareView: false,
  },
  openSyncSettings: () => undefined,
  connect: () => undefined,
} as const;

const GENERAL = chatTabPath({ kind: "channel", id: "general" });
const LAUNCH = chatTabPath({ kind: "channel", id: "launch" });
const SAM_DM = chatTabPath({ kind: "dm", id: "dm-sam" });
const AGENT = chatTabPath({ kind: "channel", id: "agent" });

const peer = (faceToken: string, displayName: string): PresencePeer => ({
  faceToken,
  sessionToken: `${faceToken}-session`,
  isSelf: false,
  displayName,
  paletteSlot: 1,
  state: null,
  updatedAtMs: 0,
});
const conversation = (overrides: Partial<AboutConversation>): AboutConversation => ({
  kind: "group",
  name: "general",
  channelWireId: "wire-general",
  received: false,
  present: [],
  ...overrides,
});

function answer(rows: AccessAnswer["rows"] = []): AccessAnswer {
  return {
    ref: { kind: "chat", channelWireId: "wire-general" },
    rows,
    visibility: "visible",
    unknownReason: null,
    coverage: { kind: "granted", complete: true, observation: "interval" },
    checkedAtMs: Date.UTC(2026, 9, 9),
    freshness: "fresh",
    nextCursor: null,
  };
}

type Page = NonNullable<ChatLinksPage>;
type Mention = Page["entries"][number];
const NOVA = {
  kind: "agent",
  displayName: "Nova",
  presentation: { group: "nova", hue: null, self: false },
} as const;
const SAM = {
  kind: "human",
  displayName: "Sam Rivera",
  presentation: { group: "sam", hue: "rust", self: false },
} as const;
function mention(path: string, author: Mention["author"], at: number): Mention {
  return {
    threadId: "thread-1",
    messageId: `message-${at}`,
    mentionedAtMs: at,
    author,
    file: {
      objectId: `object:${path}`,
      path,
      folder: path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "",
    },
  };
}
function linksPage(entries: Mention[], overrides: Partial<Page> = {}): Page {
  return {
    versionId: "main",
    subject: { channelWireId: "wire-general" },
    entries,
    unchecked: [],
    complete: true,
    indexBuilding: false,
    mountsCovered: true,
    sharedChannelRowsUncovered: 0,
    nextCursor: null,
    ...overrides,
  };
}
const linkRows = () =>
  screen
    .queryAllByTestId("about-conversation-link")
    .map((row) => [
      row.dataset.path,
      within(row).getByTestId("about-conversation-link-authors").textContent,
    ]);

const searchHit = (tab: string, id: string, title: string): AboutSearchHit => ({
  thread: { id, title, createdAtMs: 1, updatedAtMs: 1 },
  tab,
  read: false,
});

const withdrawals: Array<() => void> = [];
function publish(workspaceId: string, tabPath: string, entry: AboutConversation | "none") {
  let withdraw = () => {};
  act(() => {
    withdraw = publishAboutConversation(workspaceId, tabPath, entry);
  });
  withdrawals.push(withdraw);
  return withdraw;
}

// The workspace shell provides the session and reaction stores in production.
function Rail(props: Partial<ComponentProps<typeof ShellAboutRail>>) {
  const workspaceId = props.workspaceId ?? "workspace-a";
  return (
    <WorkspaceSessionProvider workspaceId={workspaceId}>
      <ReactionStoreProvider workspaceId={workspaceId}>
        <PendingSendsProvider workspaceId={workspaceId}>
          <ShellAboutRail
            wb={defaultWorkbenchState()}
            mutateWb={() => undefined}
            captureAvailable
            captureDecided
            focusedTabPath={GENERAL}
            syncStatus={null}
            workspaceId="workspace-a"
            activeDocumentPath={null}
            aboutTabOpen={false}
            shareView={null}
            searchChatTarget={null}
            onSearchHitRead={() => undefined}
            onSearchHitClosed={() => undefined}
            openPathWithHeading={() => undefined}
            onChatsThreadRead={() => undefined}
            reportFailureMessage={() => undefined}
            historyRevision={0}
            openMoment={() => undefined}
            openHistory={() => undefined}
            linksRevision={0}
            openPathAtLine={() => undefined}
            openChatMention={() => undefined}
            aboutNotices={notices}
            accessContext={accessContext}
            {...props}
          />
        </PendingSendsProvider>
      </ReactionStoreProvider>
    </WorkspaceSessionProvider>
  );
}

beforeEach(() => {
  for (const mock of [...Object.values(bridgeMock), notices.report, notices.clear])
    mock.mockReset();
  bridgeMock.requestAccessRefresh.mockResolvedValue(undefined);
  bridgeMock.cloudStatus.mockResolvedValue({ connected: false, settled: true });
  bridgeMock.onCloudSessionChanged.mockReturnValue(() => undefined);
  bridgeMock.chatLinks.mockResolvedValue(linksPage([]));
  vi.stubGlobal("dohcDesktop", bridgeMock);
});

afterEach(() => {
  act(() => {
    for (const withdraw of withdrawals.splice(0)) withdraw();
    setChosenColors(DEFAULT_USER_SETTINGS);
  });
  cleanup();
  vi.unstubAllGlobals();
});

describe("About for an open conversation", () => {
  it("switches the side pane, unmounts the conversation for About and reopens it on request", () => {
    const onUnmount = vi.fn();
    function Conversation() {
      useEffect(() => () => onUnmount(), []);
      return <div>Live conversation</div>;
    }
    const chat: SidePaneChat = {
      path: LAUNCH,
      title: "Launch",
      openNonce: 1,
      onOpenInTab: vi.fn(),
      onClose: vi.fn(),
      renderContent: vi.fn(() => <Conversation />),
    };
    const mutateWb = vi.fn();
    const { rerender } = render(<Rail sidePaneChat={chat} mutateWb={mutateWb} />);
    const pane = screen.getByRole("complementary", { name: "Side pane" });
    expect(within(pane).getByRole("radio", { name: "Conversation", checked: true })).toBeTruthy();
    expect(screen.getByText("Live conversation")).toBeTruthy();
    const resize = within(pane).getByRole("separator", { name: "Resize Side pane" });
    fireEvent.keyDown(resize, { key: "ArrowLeft" });
    expect(mutateWb).toHaveBeenCalledTimes(1);
    fireEvent.click(within(pane).getByRole("button", { name: "Open in tab" }));
    fireEvent.click(within(pane).getByRole("button", { name: "Close conversation" }));
    expect(chat.onOpenInTab).toHaveBeenCalledTimes(1);
    expect(chat.onClose).toHaveBeenCalledTimes(1);

    vi.mocked(chat.renderContent).mockClear();
    fireEvent.click(within(pane).getByRole("radio", { name: "About" }));
    expect(screen.queryByText("Live conversation")).toBeNull();
    expect(onUnmount).toHaveBeenCalledTimes(1);
    rerender(<Rail sidePaneChat={{ ...chat }} mutateWb={mutateWb} />);
    expect(chat.renderContent).not.toHaveBeenCalled();
    fireEvent.keyDown(resize, { key: "ArrowRight" });
    expect(mutateWb).toHaveBeenCalledTimes(2);

    rerender(<Rail sidePaneChat={{ ...chat, openNonce: 2 }} />);
    expect(within(pane).getByRole("radio", { name: "Conversation", checked: true })).toBeTruthy();
    expect(screen.getByText("Live conversation")).toBeTruthy();
    rerender(<Rail sidePaneChat={null} />);
    expect(screen.getByRole("complementary", { name: "About" })).toBeTruthy();
    rerender(<Rail sidePaneChat={{ ...chat, openNonce: 2 }} />);
    expect(screen.getByRole("radio", { name: "Conversation", checked: true })).toBeTruthy();
  });

  it("shows About when the focused file requests a section or receives a chat search hit", () => {
    const chat: SidePaneChat = {
      path: LAUNCH,
      title: "Launch",
      openNonce: 1,
      onOpenInTab: vi.fn(),
      onClose: vi.fn(),
      renderContent: () => <div>Live conversation</div>,
    };
    const file = { focusedTabPath: "plan.md", activeDocumentPath: "plan.md" };
    const { rerender } = render(<Rail {...file} sidePaneChat={chat} />);
    const hit = searchHit("plan.md", "thread-1", "Plan");
    rerender(<Rail {...file} sidePaneChat={chat} searchChatTarget={{ ...hit, tab: "other.md" }} />);
    expect(screen.getByRole("radio", { name: "Conversation", checked: true })).toBeTruthy();
    rerender(<Rail {...file} sidePaneChat={chat} searchChatTarget={hit} />);
    expect(screen.getByRole("radio", { name: "About", checked: true })).toBeTruthy();
    expect(screen.queryByText("Live conversation")).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "Conversation" }));
    rerender(
      <Rail
        {...file}
        sidePaneChat={chat}
        searchChatTarget={{ ...hit, read: true }}
        focusSection={{ id: "access", nonce: 1, path: "plan.md", workspaceId: "workspace-a" }}
      />,
    );
    expect(screen.getByRole("radio", { name: "About", checked: true })).toBeTruthy();
    expect(screen.queryByText("Live conversation")).toBeNull();
  });

  it("keeps reading Markdown inline comments while Conversation is shown and switches to About on a comment request", async () => {
    const chat: SidePaneChat = {
      path: LAUNCH,
      title: "Launch",
      openNonce: 1,
      onOpenInTab: vi.fn(),
      onClose: vi.fn(),
      renderContent: () => <div>Live conversation</div>,
    };
    const { rerender } = render(
      <Rail focusedTabPath="plan.md" activeDocumentPath="plan.md" sidePaneChat={chat} />,
    );
    expect(screen.getByRole("radio", { name: "Conversation", checked: true })).toBeTruthy();
    await waitFor(() =>
      expect(bridgeMock.listFileChats).toHaveBeenCalledWith(
        expect.objectContaining({ workspaceId: "workspace-a", path: "plan.md" }),
      ),
    );
    rerender(<Rail focusedTabPath="notes.md" activeDocumentPath="notes.md" sidePaneChat={chat} />);
    await waitFor(() =>
      expect(bridgeMock.listFileChats).toHaveBeenCalledWith(
        expect.objectContaining({ workspaceId: "workspace-a", path: "notes.md" }),
      ),
    );
    rerender(
      <Rail
        focusedTabPath="notes.md"
        activeDocumentPath="notes.md"
        sidePaneChat={chat}
        fileCommentRequestNonce={1}
      />,
    );
    expect(screen.getByRole("radio", { name: "About", checked: true })).toBeTruthy();
    expect(screen.queryByText("Live conversation")).toBeNull();
  });

  it("clears a rail error when a different side-pane conversation opens", () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const chat: SidePaneChat = {
        path: LAUNCH,
        title: "Launch",
        openNonce: 1,
        onOpenInTab: vi.fn(),
        onClose: vi.fn(),
        renderContent: () => {
          throw new Error("Conversation failed");
        },
      };
      const { rerender } = render(<Rail sidePaneChat={chat} />);
      expect(screen.getByTestId("error-boundary-rail")).toBeTruthy();
      rerender(
        <Rail
          sidePaneChat={{
            ...chat,
            path: SAM_DM,
            title: "Sam",
            openNonce: 2,
            renderContent: () => <div>Sam's conversation</div>,
          }}
        />,
      );
      expect(screen.getByText("Sam's conversation")).toBeTruthy();
      expect(screen.queryByTestId("error-boundary-rail")).toBeNull();
    } finally {
      consoleError.mockRestore();
    }
  });

  it("loads until the conversation's page says what it shows", async () => {
    render(<Rail />);
    expect(screen.getByText("Loading About…")).toBeTruthy();
    expect(screen.queryByTestId("about-header")).toBeNull();
    publish("workspace-a", GENERAL, conversation({}));
    expect((await screen.findByTestId("about-header")).textContent).toBe("general");
  });

  it.each([
    [
      "group",
      GENERAL,
      conversation({ present: [peer("sam", "Sam Rivera"), peer("nova", "Nova")] }),
      "2 people here",
    ],
    [
      "person",
      SAM_DM,
      conversation({
        kind: "person",
        name: "Sam Rivera",
        channelWireId: "wire-dm",
        present: [peer("sam", "Sam Rivera")],
      }),
      "Sam Rivera is here",
    ],
    [
      "agent",
      AGENT,
      conversation({ kind: "agent", name: "Nova", channelWireId: "wire-agent" }),
      null,
    ],
  ] as const)(
    "shows a %s's name, its mark, and who is here",
    async (kind, tabPath, entry, here) => {
      setChosenColors(settingsWithAgent({ hue: "teal" }));
      publish("workspace-a", tabPath, entry);
      render(<Rail focusedTabPath={tabPath} />);
      const panel = await screen.findByTestId("about-panel");
      expect(panel.dataset.conversationKind).toBe(kind);
      const header = screen.getByTestId("about-header");
      const name = within(header).getByText(entry.name);
      expect(name.getAttribute("title")).toBe(entry.name);
      const avatar = header.querySelector(`span[aria-hidden][title="${entry.name}"]`);
      if (kind === "group") {
        expect(header.querySelector(".lucide-hash")).toBeTruthy();
        expect(avatar).toBeNull();
      } else if (kind === "person") {
        expect(header.querySelector(".lucide-hash")).toBeNull();
        expect(avatar?.textContent).toBe("S");
      } else {
        expect(avatar?.querySelector(".lucide-bot")).toBeTruthy();
        expect(avatar?.className).toContain("text-hue-teal");
      }
      if (here) expect(within(header).getByRole("img", { name: here })).toBeTruthy();
      else expect(within(header).queryByRole("img")).toBeNull();
      expect(within(header).queryByRole("status")).toBeNull();
      // Access reads only when opened, like a file's.
      expect(screen.getByTestId("about-access-toggle").getAttribute("aria-expanded")).toBe("false");
      expect(bridgeMock.getObjectAccess).not.toHaveBeenCalled();
      expect(screen.queryByTestId("about-chats")).toBeNull();
      expect(screen.queryByTestId("about-history")).toBeNull();
    },
  );

  it("reads the conversation's access when opened, and its empty answer names the chat", async () => {
    bridgeMock.getObjectAccess.mockResolvedValue(answer());
    publish("workspace-a", GENERAL, conversation({}));
    render(<Rail />);
    await userEvent.setup().click(await screen.findByTestId("about-access-toggle"));
    expect((await screen.findByTestId("about-access-empty")).textContent).toBe("Only you");
    expect(bridgeMock.getObjectAccess).toHaveBeenCalledWith({
      workspaceId: "workspace-a",
      ref: { kind: "chat", channelWireId: "wire-general" },
    });
  });

  it("never shows another workspace's conversation under the same tab", async () => {
    const forA = publish("workspace-a", GENERAL, conversation({ name: "a-general" }));
    publish("workspace-b", GENERAL, conversation({ name: "b-general" }));
    const { rerender } = render(<Rail />);
    // The panel has loaded, so what follows cannot pass on its fallback.
    expect((await screen.findByTestId("about-header")).textContent).toBe("a-general");
    rerender(<Rail workspaceId="workspace-b" />);
    expect(screen.getByTestId("about-header").textContent).toBe("b-general");

    act(() => forA());
    rerender(<Rail workspaceId="workspace-a" />);
    expect(screen.getByText("Loading About…")).toBeTruthy();
    expect(screen.queryByTestId("about-header")).toBeNull();
    expect(screen.queryByText("b-general")).toBeNull();
  });

  it("keeps a search hit's chat on the tab it arrived on, and not on the next tab focused before it is read", async () => {
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [] });
    bridgeMock.listChatReactions.mockResolvedValue({ reactions: [], viewerAuthorId: "you" });
    bridgeMock.markChatThreadRead.mockResolvedValue({ lastReadSequence: 0, revision: 1 });
    bridgeMock.listFileChats.mockResolvedValue({ fileObjectId: "object-b", threads: [] });
    publish("workspace-a", GENERAL, conversation({}));
    publish("workspace-a", LAUNCH, conversation({ name: "launch", channelWireId: "wire-launch" }));
    const hit = searchHit("b.md", "thread-pricing", "Pricing questions");
    const onSearchHitRead = vi.fn();
    const { rerender } = render(
      <Rail
        focusedTabPath="b.md"
        activeDocumentPath="b.md"
        searchChatTarget={hit}
        onSearchHitRead={onSearchHitRead}
      />,
    );
    expect((await screen.findByTestId("linked-chat-title")).textContent).toBe("Pricing questions");
    expect(onSearchHitRead).toHaveBeenCalledTimes(1);
    const read = { ...hit, read: true };

    rerender(<Rail focusedTabPath={GENERAL} searchChatTarget={read} />);
    expect((await screen.findByTestId("about-header")).textContent).toBe("general");
    expect(screen.queryByTestId("linked-chat-thread")).toBeNull();
    rerender(<Rail focusedTabPath={LAUNCH} searchChatTarget={read} />);
    expect(screen.getByTestId("about-header").textContent).toBe("launch");

    const next = searchHit(LAUNCH, "thread-launch", "Launch date");
    rerender(<Rail focusedTabPath={LAUNCH} searchChatTarget={next} />);
    expect((await screen.findByTestId("linked-chat-title")).textContent).toBe("Launch date");
    rerender(<Rail focusedTabPath={LAUNCH} searchChatTarget={{ ...next, read: true }} />);
    expect(screen.getByTestId("linked-chat-title").textContent).toBe("Launch date");
    rerender(<Rail focusedTabPath={GENERAL} searchChatTarget={null} />);
    expect((await screen.findByTestId("about-header")).textContent).toBe("general");
    rerender(<Rail focusedTabPath={LAUNCH} searchChatTarget={null} />);
    expect((await screen.findByTestId("about-header")).textContent).toBe("launch");
    expect(screen.queryByTestId("linked-chat-thread")).toBeNull();
  });

  it("never opens a hit under any tab but its own, even on a rail that mounts after it", async () => {
    bridgeMock.listFileChats.mockResolvedValue({ fileObjectId: "object-b", threads: [] });
    bridgeMock.listEngineMoments.mockResolvedValue({
      moments: [],
      nextBeforeMomentOrder: null,
      latestMomentOrder: 0,
      activeVersionId: "main",
      protectedTruncated: false,
    });
    const onSearchHitRead = vi.fn();
    render(
      <Rail
        focusedTabPath="b.md"
        activeDocumentPath="b.md"
        searchChatTarget={searchHit("a.md", "thread-pricing", "Pricing questions")}
        onSearchHitRead={onSearchHitRead}
      />,
    );
    expect((await screen.findByTestId("about-header")).textContent).toBe("b");
    await act(async () => undefined);
    expect(screen.queryByTestId("linked-chat-thread")).toBeNull();
    expect(onSearchHitRead).not.toHaveBeenCalled();
  });

  it("drops a read hit's chat when focus moves between two tabs that are not files", async () => {
    bridgeMock.listChatMessages.mockResolvedValue({ messages: [] });
    bridgeMock.listChatReactions.mockResolvedValue({ reactions: [], viewerAuthorId: "you" });
    bridgeMock.markChatThreadRead.mockResolvedValue({ lastReadSequence: 0, revision: 1 });
    publish("workspace-a", GENERAL, conversation({}));
    const hit = searchHit(GENERAL, "thread-pricing", "Pricing questions");
    const { rerender } = render(<Rail focusedTabPath={GENERAL} searchChatTarget={hit} />);
    expect((await screen.findByTestId("linked-chat-title")).textContent).toBe("Pricing questions");

    rerender(<Rail focusedTabPath={CHATS_TAB_PATH} searchChatTarget={null} />);
    expect((await screen.findByTestId("linked-chats-empty")).textContent).toBe(
      "Open a file or a conversation to see its links, comments, history, and access.",
    );
    expect(screen.queryByTestId("linked-chat-thread")).toBeNull();
    rerender(<Rail focusedTabPath={GRAPH_TAB_PATH} searchChatTarget={null} />);
    expect(screen.getByTestId("linked-chats-empty")).toBeTruthy();
  });

  it("never shows the last conversation's name or access after a fast tab switch", async () => {
    const forGeneral = deferred<AccessAnswer>();
    bridgeMock.getObjectAccess.mockImplementation(({ ref }) =>
      (ref as { channelWireId: string }).channelWireId === "wire-general"
        ? forGeneral.promise
        : Promise.resolve(
            answer([
              {
                kind: "share",
                shareId: "share-launch",
                grantId: "grant-kim",
                via: "named",
                granterUserId: "me",
                granterEmail: "me@example.com",
                recipientUserId: "kim",
                recipientEmail: "kim@example.com",
                subjectName: null,
                sharerName: null,
                selector: { kind: "chat", channelWireId: "wire-launch" },
                access: "read-write",
                status: "active",
                generation: 1,
              },
            ]),
          ),
    );
    publish("workspace-a", GENERAL, conversation({}));
    publish("workspace-a", LAUNCH, conversation({ name: "launch", channelWireId: "wire-launch" }));
    const { rerender } = render(<Rail />);
    await userEvent.setup().click(await screen.findByTestId("about-access-toggle"));
    await waitFor(() => expect(bridgeMock.getObjectAccess).toHaveBeenCalledTimes(1));

    rerender(<Rail focusedTabPath={LAUNCH} />);
    expect(screen.getByTestId("about-header").textContent).toBe("launch");
    expect((await screen.findByTestId("about-access-row")).textContent).toContain(
      "kim@example.com",
    );

    await act(async () => forGeneral.resolve(answer([])));
    expect(screen.getByTestId("about-header").textContent).toBe("launch");
    expect(screen.queryByTestId("about-access-empty")).toBeNull();
    expect(screen.getAllByTestId("about-access-row")).toHaveLength(1);
  });

  it("keeps Access open across conversations, though the next one loads first", async () => {
    bridgeMock.getObjectAccess.mockResolvedValue({ ...answer(), freshness: "stale" });
    publish("workspace-a", GENERAL, conversation({}));
    const { rerender } = render(<Rail />);
    await userEvent.setup().click(await screen.findByTestId("about-access-toggle"));
    await screen.findByTestId("about-access-empty");

    rerender(<Rail focusedTabPath={LAUNCH} />);
    expect(screen.getByText("Loading About…")).toBeTruthy();
    publish("workspace-a", LAUNCH, conversation({ name: "launch", channelWireId: "wire-launch" }));
    expect((await screen.findByTestId("about-header")).textContent).toBe("launch");
    expect(screen.getByTestId("about-access-toggle").getAttribute("aria-expanded")).toBe("true");
    await waitFor(() =>
      expect(bridgeMock.getObjectAccess).toHaveBeenLastCalledWith({
        workspaceId: "workspace-a",
        ref: { kind: "chat", channelWireId: "wire-launch" },
      }),
    );
  });

  it("follows the conversation's presence as its page republishes", async () => {
    const entry = conversation({});
    const withdraw = publish("workspace-a", GENERAL, entry);
    render(<Rail />);
    const header = await screen.findByTestId("about-header");
    expect(within(header).queryByRole("img")).toBeNull();
    publish("workspace-a", GENERAL, { ...entry, present: [peer("sam", "Sam Rivera")] });
    expect(within(header).getByRole("img", { name: "Sam Rivera is here" })).toBeTruthy();
    act(() => withdraw());
    expect(screen.getByTestId("about-header").textContent).toContain("general");
  });

  it("falls back to the files empty state when the tab shows no conversation", async () => {
    publish("workspace-a", GENERAL, "none");
    render(<Rail />);
    expect((await screen.findByTestId("linked-chats-empty")).textContent).toBe(
      "Open a file or a conversation to see its links, comments, history, and access.",
    );
  });

  it("keeps a shared view's About on files", async () => {
    publish("workspace-a", GENERAL, conversation({}));
    render(
      <Rail shareView={{} as NonNullable<ComponentProps<typeof ShellAboutRail>["shareView"]>} />,
    );
    expect(await screen.findByTestId("linked-chats-empty")).toBeTruthy();
    expect(screen.queryByTestId("about-header")).toBeNull();
    expect(bridgeMock.chatLinks).not.toHaveBeenCalled();
  });
});

describe("Links for an open conversation", () => {
  const count = () => screen.queryByTestId("about-links-count")?.textContent;

  it.each([
    ["group", GENERAL, conversation({})],
    [
      "person",
      SAM_DM,
      conversation({ kind: "person", name: "Sam Rivera", channelWireId: "wire-dm" }),
    ],
    ["agent", AGENT, conversation({ kind: "agent", name: "Nova", channelWireId: "wire-agent" })],
  ] as const)(
    "lists each file a %s mentions once, last mentioned first, with who mentioned it",
    async (_kind, tabPath, entry) => {
      bridgeMock.chatLinks.mockResolvedValue(
        linksPage([
          mention("data/funnel.csv", NOVA, 3),
          mention("notes/plan.md", SAM, 2),
          mention("data/funnel.csv", SAM, 1),
        ]),
      );
      const openPath = vi.fn();
      publish("workspace-a", tabPath, entry);
      render(<Rail focusedTabPath={tabPath} openPathWithHeading={openPath} />);
      await waitFor(() =>
        expect(linkRows()).toEqual([
          ["data/funnel.csv", "Mentioned by agent Nova, Sam Rivera"],
          ["notes/plan.md", "Mentioned by Sam Rivera"],
        ]),
      );
      expect(bridgeMock.chatLinks).toHaveBeenCalledExactlyOnceWith({
        workspaceId: "workspace-a",
        channelWireId: entry.channelWireId,
      });
      expect(count()).toBe("2");
      const [funnel, plan] = screen.getAllByTestId("about-conversation-link");
      expect(funnel!.textContent).toContain("funnel.csvdata");
      const faces = [...funnel!.querySelectorAll<HTMLElement>("span[aria-hidden][title]")];
      expect(faces.map((face) => [face.title, face.className.includes("rounded-full")])).toEqual([
        ["Nova", false],
        ["Sam Rivera", true],
      ]);
      await userEvent.setup().click(plan!);
      expect(openPath).toHaveBeenCalledWith("notes/plan.md");
    },
  );

  it("keeps a file split across pages on one row, adds who mentioned it there, and hands focus to the first row added", async () => {
    bridgeMock.chatLinks
      .mockResolvedValueOnce(
        linksPage([mention("data/funnel.csv", NOVA, 3)], { nextCursor: "next" }),
      )
      .mockResolvedValueOnce(
        linksPage([mention("data/funnel.csv", SAM, 2), mention("notes/plan.md", SAM, 1)]),
      );
    publish("workspace-a", GENERAL, conversation({}));
    render(<Rail />);
    await waitFor(() =>
      expect(linkRows()).toEqual([["data/funnel.csv", "Mentioned by agent Nova"]]),
    );
    expect(count()).toBe("1+");
    screen.getByTestId("about-conversation-links-more").focus();
    await userEvent.setup().keyboard("{Enter}");
    await waitFor(() =>
      expect(linkRows()).toEqual([
        ["data/funnel.csv", "Mentioned by agent Nova, Sam Rivera"],
        ["notes/plan.md", "Mentioned by Sam Rivera"],
      ]),
    );
    expect(bridgeMock.chatLinks).toHaveBeenLastCalledWith({
      workspaceId: "workspace-a",
      channelWireId: "wire-general",
      cursor: "next",
    });
    expect(count()).toBe("2");
    expect(screen.queryByTestId("about-conversation-links-more")).toBeNull();
    await waitFor(() =>
      expect(document.activeElement?.getAttribute("data-path")).toBe("notes/plan.md"),
    );
  });

  it("offers only Show more for a page with no files it may show, and draws only the head once the pages end", async () => {
    bridgeMock.chatLinks
      .mockResolvedValueOnce(linksPage([], { nextCursor: "next" }))
      .mockResolvedValueOnce(linksPage([]));
    publish("workspace-a", GENERAL, conversation({}));
    render(<Rail />);
    const more = await screen.findByTestId("about-conversation-links-more");
    expect(count()).toBe("0+");
    await userEvent.setup().click(more);
    await waitFor(() => expect(screen.queryByTestId("about-conversation-links-more")).toBeNull());
    expect(count()).toBe("0");
    expect(screen.queryByTestId("about-links-toggle")).toBeNull();
  });

  it("names an agent, an automation or a link holder as one to a screen reader, as the avatar shows it", async () => {
    const automation = {
      kind: "automation",
      displayName: "Stamp the date",
      presentation: { group: "stamp", hue: null, self: false },
    } as const;
    const linkAgent = {
      kind: "link",
      linkAgent: true,
      displayName: "Claude Code",
      presentation: { group: "7", hue: null, self: false },
    } as const;
    const linkHolder = {
      kind: "link",
      displayName: "Wren",
      presentation: { group: "8", hue: null, self: false },
    } as const;
    bridgeMock.chatLinks.mockResolvedValue(
      linksPage([
        mention("data/funnel.csv", NOVA, 5),
        mention("notes/plan.md", automation, 4),
        mention("notes/brief.md", SAM, 3),
        mention("trip/cabin.md", linkAgent, 2),
        mention("trip/cabin.md", linkHolder, 1),
      ]),
    );
    publish("workspace-a", GENERAL, conversation({}));
    render(<Rail />);
    const rows = await screen.findAllByRole("button", { name: /Mentioned by/ });
    expect(
      rows.map((row) => row.textContent?.slice(row.textContent.indexOf("Mentioned by"))),
    ).toEqual([
      "Mentioned by agent Nova",
      "Mentioned by automation Stamp the date",
      "Mentioned by Sam Rivera",
      "Mentioned by agent link holder Claude Code, link holder Wren",
    ]);
    const words = screen.getAllByText(/^(agent|automation)$/);
    expect(words.map((word) => [word.textContent, word.className])).toEqual([
      ["agent ", "sr-only"],
      ["automation ", "sr-only"],
    ]);
  });

  it("draws only the head when the conversation mentions no file, and never names a file it did not list", async () => {
    bridgeMock.chatLinks.mockResolvedValue(linksPage([], { unchecked: ["private/salaries.md"] }));
    publish("workspace-a", GENERAL, conversation({}));
    render(<Rail />);
    await waitFor(() => expect(bridgeMock.chatLinks).toHaveBeenCalled());
    await waitFor(() => expect(count()).toBe("0"));
    expect(screen.queryByTestId("about-links-toggle")).toBeNull();
    expect(screen.queryByText(/salaries/)).toBeNull();
  });

  it("says it is gathering while the index builds, and reads again until it finishes", async () => {
    bridgeMock.chatLinks
      .mockResolvedValueOnce(
        linksPage([mention("data/funnel.csv", NOVA, 2)], { indexBuilding: true, complete: false }),
      )
      .mockResolvedValueOnce(
        linksPage([mention("data/funnel.csv", NOVA, 2), mention("notes/plan.md", SAM, 1)]),
      );
    publish("workspace-a", GENERAL, conversation({}));
    render(<Rail />);
    expect((await screen.findByTestId("about-conversation-links-gathering")).textContent).toBe(
      "Gathering links",
    );
    expect(count()).toBe("1+");
    expect(screen.queryByTestId("about-conversation-links-partial")).toBeNull();
    // The first read again waits a quarter second; this allows twenty times that.
    await waitFor(() => expect(linkRows()).toHaveLength(2), { timeout: 5_000 });
    expect(screen.queryByTestId("about-conversation-links-gathering")).toBeNull();
    expect(count()).toBe("2");
    expect(bridgeMock.chatLinks).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["the index does not cover every message", { complete: false }],
    ["mounted shares are not covered", { mountsCovered: false }],
  ] as const)(
    "says the list may be missing files when %s, and claims no empty list",
    async (_why, facts) => {
      bridgeMock.chatLinks.mockResolvedValue(linksPage([], facts));
      publish("workspace-a", GENERAL, conversation({}));
      render(<Rail />);
      expect((await screen.findByTestId("about-conversation-links-partial")).textContent).toBe(
        "This list may not include every file mentioned here.",
      );
    },
  );

  it.each([
    [
      "a known reason",
      new Error("Error [EBUSY]: EBUSY: resource busy or locked"),
      "dohc could not load the links. Another program is using this file or folder. Close it there, then try again.",
    ],
    [
      "its own words",
      new Error("The disk is busy."),
      "dohc could not load the links. The disk is busy.",
    ],
    ["no words", new Error(""), "dohc could not load the links."],
  ])(
    "files a failed read with %s in Notices with Try again, and a read that lands clears it",
    async (_why, error, message) => {
      bridgeMock.chatLinks
        .mockRejectedValueOnce(error)
        .mockResolvedValueOnce(linksPage([mention("data/funnel.csv", NOVA, 1)]));
      publish("workspace-a", GENERAL, conversation({}));
      render(<Rail />);
      const failed = await screen.findByTestId("about-conversation-links-failed");
      expect(failed.textContent).toBe("dohc could not load the links.Try again");
      expect(notices.report).toHaveBeenCalledExactlyOnceWith({
        identity: "about-conversation-links:wire-general",
        message,
        cause: error,
        retry: expect.any(Function),
      });
      expect(count()).toBeUndefined();
      notices.clear.mockClear();
      await userEvent.setup().click(within(failed).getByRole("button", { name: "Try again" }));
      await waitFor(() => expect(linkRows()).toHaveLength(1));
      expect(notices.clear).toHaveBeenCalledWith("about-conversation-links:wire-general");
    },
  );

  it("reads again when the window comes back, and keeps its rows when that read fails", async () => {
    bridgeMock.chatLinks
      .mockResolvedValueOnce(linksPage([mention("data/funnel.csv", NOVA, 1)]))
      .mockRejectedValueOnce(new Error("offline"));
    publish("workspace-a", GENERAL, conversation({}));
    render(<Rail />);
    await waitFor(() => expect(linkRows()).toHaveLength(1));
    act(() => void window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(notices.report).toHaveBeenCalledTimes(1));
    expect(bridgeMock.chatLinks).toHaveBeenCalledTimes(2);
    expect(linkRows()).toEqual([["data/funnel.csv", "Mentioned by agent Nova"]]);
    expect(screen.queryByTestId("about-conversation-links-failed")).toBeNull();
    bridgeMock.chatLinks.mockResolvedValueOnce(linksPage([]));
    act(() => (notices.report.mock.calls[0]![0] as { retry: () => void }).retry());
    await waitFor(() => expect(linkRows()).toHaveLength(0));
  });

  it("says dohc does not list a conversation main has no Links for, and files no row", async () => {
    bridgeMock.chatLinks.mockResolvedValue(null);
    publish("workspace-a", GENERAL, conversation({}));
    render(<Rail />);
    expect((await screen.findByTestId("about-conversation-links-unlisted")).textContent).toBe(
      "dohc does not list links in this conversation yet.",
    );
    expect(notices.report).not.toHaveBeenCalled();
    expect(count()).toBeUndefined();
  });

  it("never shows another workspace's Links under the same tab", async () => {
    const forA = deferred<ChatLinksPage>();
    bridgeMock.chatLinks.mockImplementation(({ workspaceId }) =>
      workspaceId === "workspace-a"
        ? forA.promise
        : Promise.resolve(linksPage([mention("b/only.md", SAM, 1)])),
    );
    publish("workspace-a", GENERAL, conversation({}));
    publish("workspace-b", GENERAL, conversation({}));
    const { rerender } = render(<Rail />);
    await waitFor(() => expect(bridgeMock.chatLinks).toHaveBeenCalledTimes(1));
    rerender(<Rail workspaceId="workspace-b" />);
    await waitFor(() => expect(linkRows()).toEqual([["b/only.md", "Mentioned by Sam Rivera"]]));
    await act(async () => forA.resolve(linksPage([mention("a/secret.md", NOVA, 1)])));
    expect(linkRows()).toEqual([["b/only.md", "Mentioned by Sam Rivera"]]);
  });

  it.each(["answers", "fails"] as const)(
    "never shows the last conversation's Links after a fast tab switch, when its read %s late",
    async (outcome) => {
      const forGeneral = deferred<ChatLinksPage>();
      bridgeMock.chatLinks.mockImplementation(({ channelWireId }) =>
        channelWireId === "wire-general"
          ? forGeneral.promise
          : Promise.resolve(linksPage([mention("launch/plan.md", SAM, 1)])),
      );
      publish("workspace-a", GENERAL, conversation({}));
      publish(
        "workspace-a",
        LAUNCH,
        conversation({ name: "launch", channelWireId: "wire-launch" }),
      );
      const { rerender } = render(<Rail />);
      await waitFor(() => expect(bridgeMock.chatLinks).toHaveBeenCalledTimes(1));
      rerender(<Rail focusedTabPath={LAUNCH} />);
      await waitFor(() =>
        expect(linkRows()).toEqual([["launch/plan.md", "Mentioned by Sam Rivera"]]),
      );
      await act(async () => {
        if (outcome === "answers")
          forGeneral.resolve(linksPage([mention("general/old.md", NOVA, 1)]));
        else forGeneral.reject(new Error("late"));
      });
      expect(screen.getByTestId("about-header").textContent).toBe("launch");
      expect(linkRows()).toEqual([["launch/plan.md", "Mentioned by Sam Rivera"]]);
      expect(notices.report).not.toHaveBeenCalled();
    },
  );

  it("reads nothing before the page says what it shows, or while Links is closed, which it stays", async () => {
    bridgeMock.chatLinks.mockResolvedValue(linksPage([mention("notes/plan.md", SAM, 1)]));
    const { rerender } = render(<Rail />);
    expect(screen.getByText("Loading About…")).toBeTruthy();
    expect(bridgeMock.chatLinks).not.toHaveBeenCalled();
    publish("workspace-a", GENERAL, conversation({}));
    publish("workspace-a", LAUNCH, conversation({ name: "launch", channelWireId: "wire-launch" }));
    await waitFor(() => expect(bridgeMock.chatLinks).toHaveBeenCalledTimes(1));
    await userEvent.setup().click(await screen.findByTestId("about-links-toggle"));
    rerender(<Rail focusedTabPath={LAUNCH} />);
    expect((await screen.findByTestId("about-header")).textContent).toBe("launch");
    expect(screen.getByTestId("about-links-toggle").getAttribute("aria-expanded")).toBe("false");
    expect(bridgeMock.chatLinks).toHaveBeenCalledTimes(1);
  });
});
