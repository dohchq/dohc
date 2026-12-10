// @vitest-environment jsdom
import "../../testing/legendListMock";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { type ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatThreadRecord } from "../../ipc/bridgeContract";
import { deferred } from "../../testing/deferred";
import { LinkedChatsPanel as ProductionLinkedChatsPanel } from "./LinkedChats";
import { ReactionStoreProvider } from "./reactionStore";
import { PendingSendsProvider } from "./pendingSends";
import type { AboutFile } from "./About";
import type { AccessContext } from "./accessReason";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";

vi.mock("./About", async (importOriginal) => {
  const { createElement } = await import("react");
  return {
    ...(await importOriginal<typeof import("./About")>()),
    AboutHistory: ({ file }: { file: AboutFile }) =>
      createElement(
        "output",
        { "data-testid": "about-history-file" },
        file.status === "ready" ? `ready:${file.objectId}` : file.status,
      ),
    AboutLinks: () => null,
  };
});

const notices = { report: vi.fn(), clear: vi.fn() };
const accessContext: AccessContext = {
  facts: {
    cloud: { connected: true, workspaceSynced: true, workspaceSyncConnected: true },
    shareView: false,
  },
  openSyncSettings: vi.fn(),
  connect: vi.fn(),
};

type PanelProps = ComponentProps<typeof ProductionLinkedChatsPanel>;
const links: PanelProps["links"] = { revision: 0, onOpenLink: vi.fn() };

function LinkedChatsPanel(
  props: Omit<PanelProps, "notices" | "accessContext" | "links"> &
    Partial<Pick<PanelProps, "notices">>,
) {
  return (
    <WorkspaceSessionProvider workspaceId={props.workspaceId}>
      <ReactionStoreProvider workspaceId={props.workspaceId}>
        <PendingSendsProvider workspaceId={props.workspaceId}>
          <ProductionLinkedChatsPanel
            notices={notices}
            accessContext={accessContext}
            links={links}
            {...props}
          />
        </PendingSendsProvider>
      </ReactionStoreProvider>
    </WorkspaceSessionProvider>
  );
}

const searchThread: ChatThreadRecord = {
  id: "thread-1",
  title: "Plan discussion",
  createdAtMs: 1_700_000_000_000,
  updatedAtMs: 1_700_000_000_000,
};

const bridgeMock = {
  listFileChats: vi.fn(),
  createFileChat: vi.fn(),
  listChatMessages: vi.fn(),
  sendChatMessage: vi.fn(),
  listChatReactions: vi.fn(),
  setChatReaction: vi.fn(),
  markChatThreadRead: vi.fn(),
  getObjectAccess: vi.fn(),
  requestAccessRefresh: vi.fn(),
  readAgentThreadLines: vi.fn(),
  onAgentThreadLines: vi.fn(),
  onWorkspaceActivity: vi.fn(),
  cloudStatus: vi.fn(),
  onCloudSessionChanged: vi.fn(),
};
const activity = new Set<(event: { workspaceId?: string }) => void>();

// jsdom doesn't implement scrollIntoView; the thread view nudges the latest
// message into view after load.
Element.prototype.scrollIntoView = vi.fn();

beforeEach(() => {
  for (const mock of Object.values(bridgeMock)) mock.mockReset();
  bridgeMock.listFileChats.mockResolvedValue({
    fileObjectId: "object-1",
    threads: [searchThread],
  });
  bridgeMock.listChatMessages.mockResolvedValue({ messages: [] });
  activity.clear();
  bridgeMock.onWorkspaceActivity.mockImplementation(
    (callback: (event: { workspaceId?: string }) => void) => {
      activity.add(callback);
      return () => activity.delete(callback);
    },
  );
  bridgeMock.markChatThreadRead.mockResolvedValue(undefined);
  bridgeMock.cloudStatus.mockResolvedValue({ connected: false, settled: true });
  bridgeMock.onCloudSessionChanged.mockReturnValue(() => undefined);
  bridgeMock.getObjectAccess.mockImplementation(async (input: { ref: unknown }) => ({
    ref: input.ref,
    rows: [],
    visibility: "visible",
    unknownReason: null,
    coverage: { kind: "granted", complete: true, observation: "interval" },
    checkedAtMs: 0,
    freshness: "fresh",
    nextCursor: null,
  }));
  bridgeMock.requestAccessRefresh.mockResolvedValue(undefined);
  bridgeMock.listChatReactions.mockResolvedValue({
    reactions: [],
    viewerAuthorId: "you@example.com",
  });
  bridgeMock.setChatReaction.mockResolvedValue({
    reaction: {
      reactionId: "r1",
      messageId: "message-1",
      threadId: "thread-1",
      emoji: "👍",
      authorId: "you@example.com",
      authorKind: "human",
      authorDisplayName: "you@example.com",
      state: "added",
    },
    viewerAuthorId: "you@example.com",
  });
  vi.stubGlobal("dohcDesktop", bridgeMock);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("LinkedChatsPanel startup", () => {
  it("keeps manual recovery for an ordinary load failure", async () => {
    bridgeMock.listFileChats
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue({ fileObjectId: "object-1", threads: [] });

    render(
      <LinkedChatsPanel
        workspaceId="workspace-1"
        filePath="docs/plan.md"
        onError={() => undefined}
      />,
    );

    const retry = await screen.findByText("Try again");
    await act(async () => retry.click());
    expect(await screen.findByTestId("about-chats-count")).toBeTruthy();
    expect(bridgeMock.listFileChats).toHaveBeenCalledTimes(2);
  });

  it("neither reports nor clears when an old file's read fails after the switch", async () => {
    const forOld = deferred<never>();
    bridgeMock.listFileChats.mockImplementation(({ path }: { path: string }) =>
      path === "docs/old.md"
        ? forOld.promise
        : Promise.resolve({ fileObjectId: "object-2", threads: [] }),
    );
    const view = render(
      <LinkedChatsPanel
        workspaceId="workspace-1"
        filePath="docs/old.md"
        onError={() => undefined}
      />,
    );
    view.rerender(
      <LinkedChatsPanel
        workspaceId="workspace-1"
        filePath="docs/new.md"
        onError={() => undefined}
      />,
    );
    await screen.findByTestId("about-chats-count");
    const clears = notices.clear.mock.calls.length;
    await act(async () => {
      forOld.reject(new Error("offline"));
      await forOld.promise.catch(() => undefined);
    });
    expect(notices.report).not.toHaveBeenCalled();
    expect(notices.clear.mock.calls.length).toBe(clears);
  });
});

describe("LinkedChatsPanel share level", () => {
  const READ_ONLY = "Chats are read-only in this shared view.";
  function panel(extra: Partial<Parameters<typeof LinkedChatsPanel>[0]> = {}) {
    return (
      <LinkedChatsPanel
        workspaceId="workspace-1"
        filePath="docs/plan.md"
        onError={() => undefined}
        {...extra}
      />
    );
  }

  it("offers no comment when the share refuses writes, and never asks main to create one", async () => {
    render(panel({ shared: true, readOnly: READ_ONLY }));

    await waitFor(() => expect(screen.getByTestId("linked-chats-panel")).toBeTruthy());
    expect(screen.queryByTestId("linked-chat-new")).toBeNull();
    expect(screen.getByTestId("linked-chat-readonly-note").textContent).toBe(
      "Chats are read-only in this shared view.",
    );
    expect(bridgeMock.createFileChat).not.toHaveBeenCalled();
  });
});

describe("LinkedChatsPanel comment on the file", () => {
  const created: ChatThreadRecord = {
    id: "thread-new",
    title: "Tighten the intro",
    createdAtMs: 1,
    updatedAtMs: 1,
  };

  function renderPanel(onError = vi.fn()) {
    bridgeMock.listFileChats.mockResolvedValue({ fileObjectId: "object-1", threads: [] });
    render(
      <LinkedChatsPanel workspaceId="workspace-1" filePath="docs/plan.md" onError={onError} />,
    );
    return onError;
  }

  async function writeComment(body: string) {
    fireEvent.click(await screen.findByTestId("linked-chat-new"));
    const composer = screen.getByTestId("linked-chat-new-composer");
    expect(document.activeElement).toBe(composer);
    fireEvent.change(composer, { target: { value: body } });
    fireEvent.keyDown(composer, { key: "Enter" });
  }

  it("starts the file's chat untitled, posts the comment, then heads it with the comment's first line", async () => {
    // An untitled chat reads "New chat" until its first message lands.
    bridgeMock.createFileChat.mockResolvedValue({ thread: { ...created, title: "New chat" } });
    bridgeMock.sendChatMessage.mockResolvedValue({ message: { id: "m1" } });
    renderPanel();
    await screen.findByTestId("linked-chat-new");
    bridgeMock.listFileChats.mockResolvedValue({
      fileObjectId: "object-1",
      threads: [{ ...created, path: "docs/plan.md" }],
    });
    bridgeMock.listChatMessages.mockResolvedValue({
      messages: [
        {
          presentation: { group: "fixture", hue: null, self: true },
          id: "m1",
          threadId: "thread-new",
          authorKind: "human",
          authorDisplayName: "You",
          body: "Tighten the intro\nIt runs long.",
          createdAtMs: 2,
        },
      ],
    });
    await writeComment("Tighten the intro\nIt runs long.");
    await waitFor(() =>
      expect(screen.getByTestId("linked-chat-title").textContent).toBe("Tighten the intro"),
    );
    expect(bridgeMock.createFileChat).toHaveBeenCalledWith({
      workspaceId: "workspace-1",
      path: "docs/plan.md",
    });
    expect(bridgeMock.sendChatMessage).toHaveBeenCalledWith({
      workspaceId: "workspace-1",
      threadId: "thread-new",
      body: "Tighten the intro\nIt runs long.",
      sessionKey: null,
    });
  });
});

// A shared view always states the answer, so an absent prop can only mean
// a workspace this machine owns. The shell is what guarantees that, and it
// is why this prop carries the decision rather than the level: a damaged
// grant has no level to read, and reading one would answer "writable".
