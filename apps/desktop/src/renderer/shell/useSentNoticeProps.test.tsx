// @vitest-environment jsdom
import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ChatDispatchStateForThreadPayload,
  ChatDispatchStateForThreadResult,
  NoticeRow,
  RetryCollectionAutomationResult,
  RetryStoppedRunResult,
  WorkspaceSummary,
} from "../../ipc/bridgeContract";
import { deferred } from "../../testing/deferred";
import {
  NO_OWN_WORKSPACE_NOTE,
  NOT_HERE_NOTE,
  SHARE_LOOKUP_FAILED_NOTE,
  useSentNoticeProps,
} from "./useSentNoticeProps";
import {
  ACCESS_ENDED_NOTE,
  AUTOMATION_LOOKUP_FAILED_NOTE,
  AUTOMATION_NOT_HERE_NOTE,
  CHAT_LOOKUP_FAILED_NOTE,
  CHAT_NOT_FOUND_NOTE,
  RUN_THREAD_LOOKUP_FAILED_NOTE,
  type NoticeTarget,
} from "../../notices/noticeTarget";
import { findNoticeChat } from "./findNoticeChat";
import { useSentNotices, type SentNotices } from "./useSentNotices";
import type { ChatsNav } from "../workbench/ChatsView";
import { inputCount } from "../ui/inputCount";
import { agentLinesScreenKey, showChat, showMessage } from "../workbench/chatsOnScreen";
import { tellWindowFocused } from "../../testing/windowFocus";

function notice(overrides: Partial<NoticeRow> = {}): NoticeRow {
  return {
    store: "account",
    noticeId: "n1",
    kind: "automation-notify",
    workspaceId: null,
    recipientShareId: "share-1",
    senderKind: "automation",
    senderLabel: "Owner",
    title: "Weekday report is ready",
    body: "",
    target: { path: "Trips/Japan/report.md" },
    createdAtMs: 1_000,
    readAtMs: null,
    postedHere: false,
    ...overrides,
  };
}

function workspace(workspaceId: string, extra: Partial<WorkspaceSummary> = {}): WorkspaceSummary {
  return {
    workspaceId,
    rootPath: `/home/ana/${workspaceId}`,
    kind: "personal",
    mode: "local-first",
    ...extra,
  };
}

const RECEIVED = {
  found: true as const,
  share: {
    shareId: "share-1",
    granterEmail: "owner@example.com",
    genericChatWritable: false,
    grantId: "g1",
    generation: 1,
    createdAtMs: 1,
    shareCode: "code-1",
    selector: { paths: ["Trips"], versionId: null },
    access: "edit" as const,
  },
};

const getRelayReceivedShare = vi.fn();
const retryAutomationNotice = vi.fn();
const retryShareMove = vi.fn(async () => {});
const listChatChannels = vi.fn();
const listChannelThreads = vi.fn();
const retryCollectionAutomation = vi.fn(async (): Promise<RetryCollectionAutomationResult> => ({
  status: "queued",
  press: false,
}));
const IDLE: ChatDispatchStateForThreadResult = {
  liveRunId: null,
  liveTriggerMessageId: null,
  pendingCount: 0,
  paused: false,
};
const chatDispatchStateForThread = vi.fn(
  async (_payload: ChatDispatchStateForThreadPayload) => IDLE,
);
const retryStoppedRun = vi.fn(async (): Promise<RetryStoppedRunResult> => ({ queued: true }));
const chatRunRecordsForThread = vi.fn(async () => ({ runs: {} }));
const listChatMessages = vi.fn(async () => ({ messages: [] }));
beforeEach(() =>
  vi.stubGlobal("dohcDesktop", {
    getRelayReceivedShare,
    retryAutomationNotice,
    retryShareMove,
    retryCollectionAutomation,
    listChatChannels,
    listChannelThreads,
    chatDispatchStateForThread,
    retryStoppedRun,
    chatRunRecordsForThread,
    listChatMessages,
  }),
);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const live = () => new AbortController().signal;

it("retries a share move in the workspace that posted the notice", () => {
  const failedMove = notice({
    store: "local",
    kind: "share-move-failed",
    workspaceId: "notes",
    recipientShareId: null,
    target: {},
    postedHere: true,
  });
  const { result } = setup([failedMove], [workspace("notes")], "notes", { toast: failedMove });
  expect(result.current.sentNotices[0]?.retryable).toBe(true);
  expect(result.current.sentNoticeToast?.retryable).toBe(true);
  act(() => result.current.onRetrySentNotice(failedMove));
  expect(retryShareMove).toHaveBeenCalledExactlyOnceWith({ workspaceId: "notes" });
  expect(retryAutomationNotice).not.toHaveBeenCalled();
});
const keptTypingAnswered = () => ({ settled: true, failure: null, retry: vi.fn() });
let keptTyping: { settled: boolean; failure: { error: unknown } | null; retry: () => void } =
  keptTypingAnswered();
beforeEach(() => {
  keptTyping = keptTypingAnswered();
});
const OPEN_ERROR = "sent-notice-open:account:n1";

function sentNoticesOf(notices: NoticeRow[], extra: Partial<SentNotices> = {}): SentNotices {
  return {
    account: null,
    notices,
    settled: true,
    listFailure: null,
    relist: vi.fn(),
    toast: null,
    hideToast: vi.fn(),
    read: vi.fn(async () => undefined),
    dismiss: vi.fn(async () => undefined),
    ...extra,
  };
}

function setup(
  notices: NoticeRow[],
  workspaces: WorkspaceSummary[],
  workspaceId = "notes",
  extra: Partial<SentNotices> = {},
) {
  const sentNotices = sentNoticesOf(notices, extra);
  const opens = {
    openFile: vi.fn(),
    openFolder: vi.fn(),
    openAutomation: vi.fn(
      async (
        _automationId: string,
        _run: string | null,
        _signal: AbortSignal,
      ): Promise<string | null> => null,
    ),
    openAutomationControls: vi.fn(
      async (
        _automationId: string,
        _options: { sharedFile?: string; signal: AbortSignal },
      ): Promise<string | null> => null,
    ),
    openChat: vi.fn((_nav: ChatsNav) => undefined),
    openChatsInvitation: vi.fn(),
    openAgentsSettings: vi.fn(),
  };
  const openTarget = async (target: NoticeTarget, signal: AbortSignal): Promise<string | null> => {
    switch (target.to) {
      case "file":
        opens.openFile(target.path);
        return null;
      case "folder":
        opens.openFolder(target.path);
        return null;
      case "chat": {
        const place = await findNoticeChat(workspaceId, target);
        if (signal.aborted) return null;
        if (place === null) return CHAT_NOT_FOUND_NOTE;
        if (place.open !== "chats") throw new Error(`Unexpected chat place ${place.open}`);
        opens.openChat(place.nav);
        return null;
      }
      case "chats-invitation":
        opens.openChatsInvitation({ shareId: target.shareId, inputs: target.inputs });
        return null;
      case "agents-settings":
        opens.openAgentsSettings(target.agent ?? null);
        return null;
      case "automation":
        return opens.openAutomation(target.automation, target.run ?? null, signal);
      case "automation-controls":
        return opens.openAutomationControls(target.automation, {
          ...(target.sharedFile === undefined ? {} : { sharedFile: target.sharedFile }),
          signal,
        });
      default:
        throw new Error(`Unexpected target ${target.to}`);
    }
  };
  const input = {
    sentNotices,
    workspaceId,
    workspaces,
    openTarget,
    onSwitchWorkspace: vi.fn(),
    onOpenShare: vi.fn(),
    reportShellError: vi.fn(),
    clearShellError: vi.fn(),
    reportShellFailure: vi.fn(),
    keptTyping,
  };
  const { result, unmount } = renderHook(() => useSentNoticeProps(input));
  return { ...input, ...opens, sentNotices, result, unmount };
}

describe("opening a sent notice", () => {
  it.each(["sync-refusal", "markdown-write-held"])(
    "leaves this workspace's %s row and toast to the shell",
    (kind) => {
      const held = notice({ kind, store: "local", workspaceId: "notes", recipientShareId: null });
      const { result } = setup([held], [workspace("notes")], "notes", { toast: held });
      expect(result.current.sentNotices).toEqual([]);
      expect(result.current.sentNoticeToast).toBeNull();
    },
  );

  it.each(["sync-refusal", "markdown-write-held"])(
    "keeps another workspace's %s row and toast",
    (kind) => {
      const held = notice({ kind, store: "local", workspaceId: "other", recipientShareId: null });
      const { result } = setup([held], [workspace("notes"), workspace("other")], "notes", {
        toast: held,
      });
      expect(result.current.sentNotices.map((row) => row.notice)).toEqual([held]);
      expect(result.current.sentNoticeToast?.notice).toEqual(held);
    },
  );

  it("keeps other and removed workspace refusals reachable while this shell shows its own", () => {
    const notices = ["notes", "other", "removed"].map((workspaceId) =>
      notice({
        kind: "sync-refusal",
        store: "local",
        workspaceId,
        recipientShareId: null,
        noticeId: workspaceId,
      }),
    );
    const { result } = setup(notices, [workspace("notes"), workspace("other")]);
    expect(result.current.sentNotices.map((row) => row.notice.workspaceId)).toEqual([
      "other",
      "removed",
    ]);
  });
  it("opens the page of a personal agent that signed in through another workspace's link", async () => {
    const grok = `p-${"g".repeat(26)}`;
    const signedIn = notice({
      kind: "personal-agent-signed-in",
      workspaceId: "other",
      recipientShareId: null,
      senderKind: "agent",
      senderLabel: "Grok Bot",
      title: "Grok Bot signed in as your agent",
      target: { settings: "agents", agent: grok },
    });
    const { result, sentNotices, openAgentsSettings, onSwitchWorkspace, onOpenShare } = setup(
      [signedIn],
      [workspace("notes"), workspace("other")],
    );
    expect(result.current.sentNotices).toEqual([
      { notice: signedIn, folder: null, openable: true, retryable: false },
    ]);
    await expect(result.current.onOpenSentNotice(signedIn, live())).resolves.toBeNull();
    expect(sentNotices.read).toHaveBeenCalledWith([{ store: "account", noticeId: "n1" }]);
    expect(openAgentsSettings).toHaveBeenCalledTimes(1);
    expect(openAgentsSettings).toHaveBeenCalledWith(grok);
    expect(onSwitchWorkspace).not.toHaveBeenCalled();
    expect(onOpenShare).not.toHaveBeenCalled();
  });

  it("opens the list in Settings › Agents when the notice names no agent", async () => {
    const unnamed = notice({
      kind: "personal-agent-signed-in",
      workspaceId: "other",
      recipientShareId: null,
      senderKind: "agent",
      senderLabel: "Grok Bot",
      title: "Grok Bot signed in as your agent",
      target: { settings: "agents" },
    });
    const { result, openAgentsSettings } = setup(
      [unnamed],
      [workspace("notes"), workspace("other")],
    );
    await expect(result.current.onOpenSentNotice(unnamed, live())).resolves.toBeNull();
    expect(openAgentsSettings).toHaveBeenCalledWith(null);
  });

  it("marks it read and opens its file in this workspace's shared-with-me, naming its folder", async () => {
    const here = workspace("notes", {
      shareMounts: [{ shareId: "share-1", label: "owner", granterEmail: null }],
    });
    const { result, sentNotices, openFile, onSwitchWorkspace } = setup([notice()], [here]);
    expect(result.current.sentNotices).toEqual([
      { notice: notice(), folder: "Japan", openable: true, retryable: false },
    ]);
    await expect(result.current.onOpenSentNotice(notice(), live())).resolves.toBeNull();
    expect(sentNotices.read).toHaveBeenCalledWith([{ store: "account", noticeId: "n1" }]);
    expect(openFile).toHaveBeenCalledWith("shared-with-me/owner/Trips/Japan/report.md");
    expect(onSwitchWorkspace).not.toHaveBeenCalled();
  });

  it("opens a share already mounted here at its folder in Files when the notice names no file", async () => {
    const here = workspace("notes", {
      shareMounts: [{ shareId: "share-1", label: "owner", granterEmail: null }],
    });
    const shared = notice({ target: {} });
    const { result, openFolder, openFile } = setup([shared], [here]);
    expect(result.current.sentNotices[0]?.openable).toBe(true);
    await expect(result.current.onOpenSentNotice(shared, live())).resolves.toBeNull();
    expect(openFolder).toHaveBeenCalledExactlyOnceWith("shared-with-me/owner");
    expect(openFile).not.toHaveBeenCalled();
  });

  it("names the shared-with-me folder when the file has no Collection folder", () => {
    const here = workspace("notes", {
      shareMounts: [{ shareId: "share-1", label: "owner", granterEmail: null }],
    });
    const { result } = setup([notice({ target: { path: "report.md" } })], [here]);
    expect(result.current.sentNotices[0]?.folder).toBe("owner");
  });

  it("names no folder for a notice about this workspace's own file", () => {
    const own = notice({ workspaceId: "notes", recipientShareId: null });
    const { result } = setup([own], [workspace("notes")]);
    expect(result.current.sentNotices[0]?.folder).toBeNull();
  });

  it("switches to the workspace that holds the notice, with its file", async () => {
    const view = workspace("trip-view", { shareView: { shareId: "share-1", granterEmail: null } });
    const { result, onSwitchWorkspace } = setup([notice()], [workspace("notes"), view]);
    expect(result.current.sentNotices[0]?.folder).toBe("Japan");
    await expect(result.current.onOpenSentNotice(notice(), live())).resolves.toBeNull();
    expect(onSwitchWorkspace).toHaveBeenCalledWith(view, {
      to: "file",
      path: "Trips/Japan/report.md",
    });
  });

  it("offers to add a share this computer does not hold, with the notice's file", async () => {
    getRelayReceivedShare.mockResolvedValueOnce(RECEIVED);
    const { result, onOpenShare } = setup([notice()], [workspace("notes")]);
    await expect(result.current.onOpenSentNotice(notice(), live())).resolves.toBeNull();
    expect(getRelayReceivedShare).toHaveBeenCalledWith({ shareId: "share-1" });
    expect(onOpenShare).toHaveBeenCalledWith({
      resolvedShare: { shareId: "share-1", shareCode: "code-1", share: RECEIVED.share },
      level: "edit",
      path: "Trips/Japan/report.md",
    });
  });

  it("opens nothing when the lookup answers after Open was cancelled", async () => {
    const lookup = deferred<typeof RECEIVED>();
    getRelayReceivedShare.mockReturnValueOnce(lookup.promise);
    const { result, onOpenShare } = setup([notice()], [workspace("notes")]);
    const controller = new AbortController();
    const opened = result.current.onOpenSentNotice(notice(), controller.signal);
    controller.abort();
    lookup.resolve(RECEIVED);
    await opened;
    expect(onOpenShare).not.toHaveBeenCalled();
  });

  it("reports a failed share lookup with its cause, and Try again opens the share", async () => {
    const cause = new Error("relay unreachable");
    getRelayReceivedShare.mockRejectedValueOnce(cause);
    const { result, onOpenShare, reportShellError, clearShellError } = setup(
      [notice()],
      [workspace("notes")],
    );
    await expect(result.current.onOpenSentNotice(notice(), live())).resolves.toBeNull();
    expect(onOpenShare).not.toHaveBeenCalled();
    expect(reportShellError).toHaveBeenCalledWith(
      SHARE_LOOKUP_FAILED_NOTE,
      cause,
      expect.any(Function),
      undefined,
      OPEN_ERROR,
    );
    expect(clearShellError).not.toHaveBeenCalledWith(OPEN_ERROR);
    getRelayReceivedShare.mockResolvedValueOnce(RECEIVED);
    await act(async () => vi.mocked(reportShellError).mock.calls[0]?.[2]?.());
    await waitFor(() => expect(onOpenShare).toHaveBeenCalledTimes(1));
    expect(clearShellError).toHaveBeenCalledWith(OPEN_ERROR);
    getRelayReceivedShare.mockRejectedValueOnce(cause);
    await result.current.onOpenSentNotice(notice(), live());
    getRelayReceivedShare.mockResolvedValueOnce({ found: false });
    await act(async () => vi.mocked(reportShellError).mock.calls[1]?.[2]?.());
    await waitFor(() =>
      expect(reportShellError).toHaveBeenLastCalledWith(
        ACCESS_ENDED_NOTE,
        expect.any(Error),
        null,
        undefined,
        OPEN_ERROR,
      ),
    );
  });

  it("takes back a failed Open's error when the notice's Open later succeeds", async () => {
    getRelayReceivedShare.mockRejectedValueOnce(new Error("relay unreachable"));
    const { result, onOpenShare, reportShellError, clearShellError } = setup(
      [notice()],
      [workspace("notes")],
    );
    await result.current.onOpenSentNotice(notice(), live());
    expect(reportShellError).toHaveBeenCalledTimes(1);
    getRelayReceivedShare.mockResolvedValueOnce(RECEIVED);
    await expect(result.current.onOpenSentNotice(notice(), live())).resolves.toBeNull();
    expect(onOpenShare).toHaveBeenCalledTimes(1);
    expect(clearShellError).toHaveBeenCalledWith(OPEN_ERROR);
  });

  it("lets only the notice's latest Open act, so an older Try again can't take back a newer error", async () => {
    getRelayReceivedShare.mockRejectedValueOnce(new Error("relay unreachable"));
    const { result, onOpenShare, reportShellError, clearShellError } = setup(
      [notice()],
      [workspace("notes")],
    );
    await result.current.onOpenSentNotice(notice(), live());
    const slow = deferred<typeof RECEIVED>();
    getRelayReceivedShare.mockReturnValueOnce(slow.promise);
    vi.mocked(reportShellError).mock.calls[0]?.[2]?.();
    getRelayReceivedShare.mockRejectedValueOnce(new Error("relay unreachable"));
    await result.current.onOpenSentNotice(notice(), live());
    expect(reportShellError).toHaveBeenCalledTimes(2);
    slow.resolve(RECEIVED);
    // A macrotask runs after every queued continuation of the lookup.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onOpenShare).not.toHaveBeenCalled();
    expect(clearShellError).not.toHaveBeenCalledWith(OPEN_ERROR);
  });

  it("reports nothing when the share lookup fails after Open was cancelled", async () => {
    const lookup = deferred<typeof RECEIVED>();
    getRelayReceivedShare.mockReturnValueOnce(lookup.promise);
    const { result, reportShellError } = setup([notice()], [workspace("notes")]);
    const controller = new AbortController();
    const opened = result.current.onOpenSentNotice(notice(), controller.signal);
    controller.abort();
    lookup.reject(new Error("relay unreachable"));
    await expect(opened).resolves.toBeNull();
    expect(reportShellError).not.toHaveBeenCalled();
  });

  describe("a Group invitation or message request", () => {
    const INVITATION = { found: true as const, chats: true as const };
    const view = workspace("trip-view", {
      shareView: { shareId: "trip-share", granterEmail: null },
      lastOpenedAt: 9,
    });

    it("opens Chats in this workspace at the invitation, where it waits with Join", async () => {
      getRelayReceivedShare.mockResolvedValueOnce(INVITATION);
      const { result, openChatsInvitation, onOpenShare, onSwitchWorkspace } = setup(
        [notice()],
        [workspace("notes")],
      );
      await expect(result.current.onOpenSentNotice(notice(), live())).resolves.toBeNull();
      expect(openChatsInvitation).toHaveBeenCalledExactlyOnceWith({
        shareId: "share-1",
        inputs: inputCount(),
      });
      expect(onOpenShare).not.toHaveBeenCalled();
      expect(onSwitchWorkspace).not.toHaveBeenCalled();
    });

    it("switches from a shared view to Chats in the workspace of their own opened last", async () => {
      getRelayReceivedShare.mockResolvedValueOnce(INVITATION);
      const older = workspace("notes", { lastOpenedAt: 1 });
      const latest = workspace("trip", { lastOpenedAt: 5 });
      const { result, openChatsInvitation, onSwitchWorkspace } = setup(
        [notice()],
        [older, latest, view],
        "trip-view",
      );
      await expect(result.current.onOpenSentNotice(notice(), live())).resolves.toBeNull();
      expect(onSwitchWorkspace).toHaveBeenCalledWith(latest, {
        to: "chats-invitation",
        shareId: "share-1",
        inputs: inputCount(),
      });
      expect(openChatsInvitation).not.toHaveBeenCalled();
    });

    it("sends the input count from when Open was pressed, so input while the lookup is out still counts", async () => {
      const lookup = deferred<typeof INVITATION>();
      getRelayReceivedShare.mockReturnValueOnce(lookup.promise);
      const { result, openChatsInvitation } = setup([notice()], [workspace("notes")]);
      const pressed = inputCount();
      const opened = result.current.onOpenSentNotice(notice(), live());
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
      lookup.resolve(INVITATION);
      await expect(opened).resolves.toBeNull();
      expect(inputCount()).toBe(pressed + 1);
      expect(openChatsInvitation).toHaveBeenCalledExactlyOnceWith({
        shareId: "share-1",
        inputs: pressed,
      });
    });

    it("switches nowhere when the person left the workspace before the lookup answered, from Open or Try again", async () => {
      const own = workspace("notes", { lastOpenedAt: 5 });
      const first = deferred<typeof INVITATION>();
      getRelayReceivedShare.mockReturnValueOnce(first.promise);
      const opening = setup([notice()], [own, view], "trip-view");
      const opened = opening.result.current.onOpenSentNotice(notice(), live());
      opening.unmount();
      first.resolve(INVITATION);
      await expect(opened).resolves.toBeNull();
      expect(opening.onSwitchWorkspace).not.toHaveBeenCalled();
      getRelayReceivedShare.mockRejectedValueOnce(new Error("relay unreachable"));
      const retrying = setup([notice()], [own, view], "trip-view");
      await retrying.result.current.onOpenSentNotice(notice(), live());
      const second = deferred<typeof INVITATION>();
      getRelayReceivedShare.mockReturnValueOnce(second.promise);
      vi.mocked(retrying.reportShellError).mock.calls[0]?.[2]?.();
      retrying.unmount();
      second.resolve(INVITATION);
      // A macrotask runs after every queued continuation of the lookup.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(getRelayReceivedShare).toHaveBeenCalledTimes(3);
      expect(retrying.onSwitchWorkspace).not.toHaveBeenCalled();
      expect(retrying.reportShellError).toHaveBeenCalledTimes(1);
    });

    it("says on the row to create a workspace when they have none of their own", async () => {
      getRelayReceivedShare.mockResolvedValueOnce(INVITATION);
      const { result, openChatsInvitation, onSwitchWorkspace } = setup(
        [notice()],
        [view],
        "trip-view",
      );
      await expect(result.current.onOpenSentNotice(notice(), live())).resolves.toBe(
        NO_OWN_WORKSPACE_NOTE,
      );
      expect(onSwitchWorkspace).not.toHaveBeenCalled();
      expect(openChatsInvitation).not.toHaveBeenCalled();
    });
  });

  it("says access ended when the target was cleared or the share is gone", async () => {
    const ended = notice({ target: null });
    const { result, sentNotices, openFile } = setup([ended], [workspace("notes")]);
    expect(result.current.sentNotices[0]).toEqual({
      notice: ended,
      folder: null,
      openable: true,
      retryable: false,
    });
    await expect(result.current.onOpenSentNotice(ended, live())).resolves.toBe(ACCESS_ENDED_NOTE);
    expect(sentNotices.read).toHaveBeenCalledTimes(1);
    expect(openFile).not.toHaveBeenCalled();

    getRelayReceivedShare.mockResolvedValueOnce({ found: false });
    await expect(result.current.onOpenSentNotice(notice(), live())).resolves.toBe(
      ACCESS_ENDED_NOTE,
    );
  });

  it("says when the workspace is not on this computer", async () => {
    const mine = notice({ workspaceId: "trip", recipientShareId: null });
    const { result } = setup([mine], [workspace("notes")]);
    await expect(result.current.onOpenSentNotice(mine, live())).resolves.toBe(NOT_HERE_NOTE);
  });

  it("has no Open for a notice about no workspace", () => {
    const server = notice({
      store: "local",
      workspaceId: null,
      recipientShareId: null,
      senderKind: null,
      target: {},
    });
    const { result } = setup([server], [workspace("notes")]);
    expect(result.current.sentNotices[0]?.openable).toBe(false);
  });

  it("marks only unread notices on Mark all read, and reports a failure with Try again", async () => {
    const { result, sentNotices, reportShellError } = setup(
      [notice({ noticeId: "a" }), notice({ noticeId: "b", readAtMs: 5 })],
      [workspace("notes")],
    );
    vi.mocked(sentNotices.read).mockRejectedValueOnce(new Error("disk full"));
    await act(async () => result.current.onReadAllSentNotices());
    expect(sentNotices.read).toHaveBeenCalledWith([{ store: "account", noticeId: "a" }]);
    expect(reportShellError).toHaveBeenCalledWith(
      "dohc could not mark Notices as read.",
      expect.any(Error),
      expect.any(Function),
    );
    const retry = vi.mocked(reportShellError).mock.calls[0]?.[2];
    await act(async () => retry?.());
    expect(sentNotices.read).toHaveBeenCalledTimes(2);
  });

  it("dismisses on every computer through the list", async () => {
    const { result, sentNotices } = setup([notice()], [workspace("notes")]);
    await act(async () => result.current.onDismissSentNotices([notice()]));
    expect(sentNotices.dismiss).toHaveBeenCalledWith([{ store: "account", noticeId: "n1" }]);
  });
});

describe("a failed run's notice", () => {
  it("opens a run in the DM of whichever agent ran it", async () => {
    const chat = (id: string, agentId: string) => ({
      id,
      name: agentId,
      slug: id,
      kind: "agent" as const,
      agentId,
      createdAtMs: 0,
      updatedAtMs: 0,
      threadCount: 1,
      unreadCount: 0,
    });
    const thread = (id: string, channelId: string) => ({
      id,
      channelId,
      title: id,
      createdAtMs: 0,
      updatedAtMs: 0,
      messageCount: 1,
      lastReadSequence: 0,
      unreadCount: 0,
    });
    listChatChannels.mockResolvedValue({
      channels: [chat("chat-default", "default"), chat("chat-scout", "scout")],
      fileThreads: [],
    });
    listChannelThreads.mockImplementation(async ({ channelId }: { channelId: string }) => ({
      threads: [thread(channelId === "chat-scout" ? "thread-scout" : "thread-default", channelId)],
    }));
    const run = notice({
      store: "local",
      kind: "agent-run",
      workspaceId: "notes",
      recipientShareId: null,
      postedHere: true,
      title: "Your agent finished",
      target: { thread: "thread-scout", run: "run-1" },
    });
    const { result, openChat, openFile, reportShellError } = setup([run], [workspace("notes")]);
    expect(result.current.sentNotices[0]?.openable).toBe(true);
    await expect(result.current.onOpenSentNotice(run, live())).resolves.toBeNull();
    expect(openChat).toHaveBeenCalledWith({
      level: "channel",
      channel: chat("chat-scout", "scout"),
      lane: "chat",
    });
    expect(openFile).not.toHaveBeenCalled();

    openChat.mockClear();
    const gone = { ...run, target: { thread: "thread-gone", run: "run-2" } };
    await expect(result.current.onOpenSentNotice(gone, live())).resolves.toBe(CHAT_NOT_FOUND_NOTE);
    const cause = new Error("The workspace engine is not running.");
    listChatChannels.mockRejectedValueOnce(cause);
    await expect(result.current.onOpenSentNotice(run, live())).resolves.toBeNull();
    expect(reportShellError).toHaveBeenCalledWith(
      RUN_THREAD_LOOKUP_FAILED_NOTE,
      cause,
      expect.any(Function),
      undefined,
      "sent-notice-open:local:n1",
    );
    expect(openChat).not.toHaveBeenCalled();
    await act(async () => vi.mocked(reportShellError).mock.calls[0]?.[2]?.());
    await waitFor(() => expect(openChat).toHaveBeenCalledTimes(1));
    openChat.mockClear();
    const cancelled = new AbortController();
    const opening = result.current.onOpenSentNotice(run, cancelled.signal);
    cancelled.abort();
    await expect(opening).resolves.toBeNull();
    expect(openChat).not.toHaveBeenCalled();
  });

  it("lands on the reply it names, or on the stopped run's last message, or at the end when the run left none", async () => {
    const dm = {
      id: "chat-default",
      name: "default",
      slug: "chat-default",
      kind: "agent" as const,
      agentId: "default",
      createdAtMs: 0,
      updatedAtMs: 0,
      threadCount: 1,
      unreadCount: 0,
    };
    listChatChannels.mockResolvedValue({ channels: [dm], fileThreads: [] });
    listChannelThreads.mockResolvedValue({
      threads: [
        {
          id: "thread-1",
          channelId: dm.id,
          title: "t",
          createdAtMs: 0,
          updatedAtMs: 0,
          messageCount: 3,
          lastReadSequence: 0,
          unreadCount: 0,
        },
      ],
    });
    chatRunRecordsForThread.mockResolvedValue({
      runs: { "m-1": { runId: "run-1" }, "m-2": { runId: "run-1" }, "m-3": { runId: "run-2" } },
    } as never);
    listChatMessages.mockResolvedValue({
      messages: [{ id: "m-1" }, { id: "m-2" }, { id: "m-3" }],
    } as never);
    const reply = notice({
      store: "local",
      kind: "agent-run",
      workspaceId: "notes",
      recipientShareId: null,
      postedHere: true,
      target: { thread: "thread-1", message: "m-3", run: "run-2" },
    });
    const { result, openChat } = setup([reply], [workspace("notes")]);
    await result.current.onOpenSentNotice(reply, live());
    expect(openChat).toHaveBeenLastCalledWith({
      level: "channel",
      channel: dm,
      lane: "chat",
      focusMessageId: "m-3",
    });

    const stopped = { ...reply, target: { thread: "thread-1", run: "run-1" } };
    await result.current.onOpenSentNotice(stopped, live());
    expect(openChat).toHaveBeenLastCalledWith({
      level: "channel",
      channel: dm,
      lane: "chat",
      focusMessageId: "m-2",
    });

    const silent = { ...reply, target: { thread: "thread-1", run: "run-9" } };
    await result.current.onOpenSentNotice(silent, live());
    expect(openChat).toHaveBeenLastCalledWith({ level: "channel", channel: dm, lane: "chat" });
    chatRunRecordsForThread.mockResolvedValue({ runs: {} });
    listChatMessages.mockResolvedValue({ messages: [] });
  });

  it("finds a conversation in a chat lane and opens it there, and a post as its thread", async () => {
    const group = {
      id: "group-1",
      name: "trip",
      slug: "trip",
      kind: "channel" as const,
      type: "both" as const,
      createdAtMs: 0,
      updatedAtMs: 0,
      threadCount: 2,
      unreadCount: 0,
    };
    const record = (id: string) => ({
      id,
      channelId: group.id,
      title: id,
      createdAtMs: 0,
      updatedAtMs: 0,
      messageCount: 1,
      lastReadSequence: 0,
      unreadCount: 0,
    });
    listChatChannels.mockResolvedValue({ channels: [group], fileThreads: [] });
    listChannelThreads.mockImplementation(async ({ lane }: { lane?: "posts" | "chat" }) => ({
      threads: [record(lane === "chat" ? "lane-thread" : "post-thread")],
    }));
    const reply = (thread: string) =>
      notice({
        store: "local",
        kind: "agent-run",
        workspaceId: "notes",
        recipientShareId: null,
        postedHere: true,
        target: { thread, message: "m-1" },
      });
    const { result, openChat } = setup([reply("lane-thread")], [workspace("notes")]);
    await expect(result.current.onOpenSentNotice(reply("lane-thread"), live())).resolves.toBeNull();
    expect(openChat).toHaveBeenLastCalledWith({
      level: "channel",
      channel: group,
      lane: "chat",
      focusMessageId: "m-1",
    });
    await expect(result.current.onOpenSentNotice(reply("post-thread"), live())).resolves.toBeNull();
    expect(openChat).toHaveBeenLastCalledWith({
      level: "thread",
      channel: group,
      thread: record("post-thread"),
      focusMessageId: "m-1",
    });
    const paused = notice({
      store: "local",
      kind: "agent-run",
      workspaceId: "notes",
      recipientShareId: null,
      postedHere: true,
      target: { thread: "lane-thread" },
    });
    await expect(result.current.onOpenSentNotice(paused, live())).resolves.toBeNull();
    expect(openChat).toHaveBeenLastCalledWith({ level: "channel", channel: group, lane: "chat" });
    listChannelThreads.mockReset();
  });

  it("opens a mention in a conversation at its message, and a mention in a file at the file", async () => {
    const dm = {
      id: "chat-default",
      name: "default",
      slug: "chat-default",
      kind: "agent" as const,
      agentId: "default",
      createdAtMs: 0,
      updatedAtMs: 0,
      threadCount: 1,
      unreadCount: 0,
    };
    listChatChannels.mockResolvedValue({ channels: [dm], fileThreads: [] });
    listChannelThreads.mockResolvedValue({
      threads: [
        {
          id: "thread-1",
          channelId: dm.id,
          title: "t",
          createdAtMs: 0,
          updatedAtMs: 0,
          messageCount: 1,
          lastReadSequence: 0,
          unreadCount: 0,
        },
      ],
    });
    const inChat = notice({
      kind: "mention",
      workspaceId: "notes",
      recipientShareId: null,
      target: { thread: "thread-1", message: "m-1" },
    });
    const inFile = notice({
      kind: "mention",
      workspaceId: "notes",
      recipientShareId: null,
      target: { path: "Trip/plan.md" },
    });
    const { result, openChat, openFile } = setup([inChat, inFile], [workspace("notes")]);
    expect(result.current.sentNotices.map((row) => row.openable)).toEqual([true, true]);
    await result.current.onOpenSentNotice(inChat, live());
    expect(openChat).toHaveBeenCalledExactlyOnceWith({
      level: "channel",
      channel: dm,
      lane: "chat",
      focusMessageId: "m-1",
    });
    await result.current.onOpenSentNotice(inFile, live());
    expect(openFile).toHaveBeenCalledExactlyOnceWith("Trip/plan.md");
    listChannelThreads.mockReset();
  });

  const failed = notice({
    kind: "automation-failed",
    workspaceId: "notes",
    recipientShareId: null,
    postedHere: true,
    target: { automation: "collection:Tasks#stamp", path: "Tasks/automations.yaml", run: "atc_1" },
  });

  it("opens its automation in the panel, here or once it switched there", async () => {
    const { result, openAutomation, openFile, onSwitchWorkspace } = setup(
      [failed],
      [workspace("notes")],
    );
    const open = new AbortController();
    await expect(result.current.onOpenSentNotice(failed, open.signal)).resolves.toBeNull();
    expect(openAutomation).toHaveBeenCalledWith("collection:Tasks#stamp", "atc_1", open.signal);
    openAutomation.mockClear();
    await result.current.onOpenSentNotice({ ...failed, postedHere: false }, live());
    expect(openAutomation).toHaveBeenCalledWith(
      "collection:Tasks#stamp",
      null,
      expect.any(AbortSignal),
    );
    expect(openFile).not.toHaveBeenCalled();
    openAutomation.mockClear();
    // Only the owner's server posts these ids, and it holds the run.
    await result.current.onOpenSentNotice(
      { ...failed, postedHere: false, noticeId: "server-update-refused:a:b" },
      live(),
    );
    expect(openAutomation).toHaveBeenCalledWith(
      "collection:Tasks#stamp",
      "atc_1",
      expect.any(AbortSignal),
    );
    cleanup();
    const trip = workspace("trip");
    const elsewhere = setup([failed], [workspace("notes"), trip], "trip");
    await elsewhere.result.current.onOpenSentNotice(failed, live());
    expect(elsewhere.onSwitchWorkspace).toHaveBeenCalledWith(workspace("notes"), {
      to: "automation",
      automation: "collection:Tasks#stamp",
      run: "atc_1",
    });
    expect(onSwitchWorkspace).not.toHaveBeenCalled();
  });

  it("says so on its row when this computer no longer has the automation's Collection", async () => {
    const { result, openAutomation, openFile, reportShellError } = setup(
      [failed],
      [workspace("notes")],
    );
    openAutomation.mockResolvedValueOnce(AUTOMATION_NOT_HERE_NOTE);
    await expect(result.current.onOpenSentNotice(failed, live())).resolves.toBe(
      AUTOMATION_NOT_HERE_NOTE,
    );
    const cause = new Error("The workspace engine is not running.");
    openAutomation.mockRejectedValueOnce(cause);
    await expect(result.current.onOpenSentNotice(failed, live())).resolves.toBeNull();
    expect(reportShellError).toHaveBeenCalledWith(
      AUTOMATION_LOOKUP_FAILED_NOTE,
      cause,
      expect.any(Function),
      undefined,
      OPEN_ERROR,
    );
    openAutomation.mockClear();
    await act(async () => vi.mocked(reportShellError).mock.calls[0]?.[2]?.());
    await waitFor(() =>
      expect(openAutomation).toHaveBeenCalledWith(
        "collection:Tasks#stamp",
        "atc_1",
        expect.any(AbortSignal),
      ),
    );
    expect(openFile).not.toHaveBeenCalled();
  });

  it("asks main to run it again for the list's account, and confirms first when it would start over", async () => {
    retryAutomationNotice.mockImplementation(async ({ startOver }: { startOver: boolean }) =>
      startOver
        ? { status: "queued", press: false }
        : { status: "definition-changed", repeatsMessages: false },
    );
    const { result, reportShellError } = setup([failed], [workspace("notes")], "notes", {
      account: "account-1",
    });
    function Dialog() {
      return <>{result.current.retryDialog}</>;
    }
    await act(async () => result.current.onRetrySentNotice(failed));
    expect(retryAutomationNotice).toHaveBeenCalledWith({
      account: "account-1",
      notice: { store: "account", noticeId: "n1" },
      startOver: false,
    });
    render(<Dialog />);
    await act(async () => screen.getByTestId("automation-start-over-confirm").click());
    expect(retryAutomationNotice).toHaveBeenLastCalledWith({
      account: "account-1",
      notice: { store: "account", noticeId: "n1" },
      startOver: true,
    });
    expect(reportShellError).not.toHaveBeenCalled();
  });

  const controls = {
    recovery: "automation-controls" as const,
    automation: "collection:Tasks#stamp",
    path: "Tasks/automations.yaml",
  };

  it("opens a switched-off automation on its switch, not at its run", async () => {
    const switchedOff = { ...failed, target: { ...controls, run: "atc_1" } };
    const { result, openAutomation, openAutomationControls } = setup(
      [switchedOff],
      [workspace("notes")],
    );
    await expect(result.current.onOpenSentNotice(switchedOff, live())).resolves.toBeNull();
    expect(openAutomationControls).toHaveBeenCalledWith("collection:Tasks#stamp", {
      signal: expect.any(AbortSignal),
    });
    expect(openAutomation).not.toHaveBeenCalled();
  });

  it("takes Try again to the switch when main finds the automation switched off, and says so when it cannot open", async () => {
    retryAutomationNotice.mockResolvedValue({ status: "switched-off", target: controls });
    const { result, openAutomation, openAutomationControls, reportShellError, sentNotices } = setup(
      [failed],
      [workspace("notes")],
    );
    await act(async () => result.current.onRetrySentNotice(failed));
    await waitFor(() =>
      expect(openAutomationControls).toHaveBeenCalledWith("collection:Tasks#stamp", {
        signal: expect.any(AbortSignal),
      }),
    );
    expect(openAutomation).not.toHaveBeenCalled();
    expect(reportShellError).not.toHaveBeenCalled();
    expect(sentNotices.dismiss).not.toHaveBeenCalled();

    openAutomationControls.mockResolvedValueOnce(AUTOMATION_NOT_HERE_NOTE);
    await act(async () => result.current.onRetrySentNotice(failed));
    await waitFor(() =>
      expect(reportShellError).toHaveBeenCalledWith(
        AUTOMATION_NOT_HERE_NOTE,
        expect.any(Error),
        null,
        undefined,
        OPEN_ERROR,
      ),
    );
  });

  it("carries the switch through a switch to the workspace that holds it, for Open and Try again", async () => {
    const switchedOff = { ...failed, target: { ...controls, run: "atc_1" } };
    retryAutomationNotice.mockResolvedValue({ status: "switched-off", target: controls });
    const { result, onSwitchWorkspace, openAutomationControls, openFile } = setup(
      [switchedOff],
      [workspace("notes"), workspace("trip")],
      "trip",
    );
    await result.current.onOpenSentNotice(switchedOff, live());
    expect(onSwitchWorkspace).toHaveBeenCalledWith(workspace("notes"), {
      to: "automation-controls",
      automation: "collection:Tasks#stamp",
    });
    onSwitchWorkspace.mockClear();
    await act(async () => result.current.onRetrySentNotice(failed));
    await waitFor(() =>
      expect(onSwitchWorkspace).toHaveBeenCalledWith(workspace("notes"), {
        to: "automation-controls",
        automation: "collection:Tasks#stamp",
      }),
    );
    expect(openAutomationControls).not.toHaveBeenCalled();
    expect(openFile).not.toHaveBeenCalled();
  });

  it("gives a collaborator's copy, which names no run, the switch on Open but no Try again", async () => {
    const copy = { ...failed, postedHere: false, target: controls };
    const { result, openAutomationControls } = setup([copy], [workspace("notes")]);
    expect(result.current.sentNotices[0]?.retryable).toBe(false);
    await result.current.onOpenSentNotice(copy, live());
    expect(openAutomationControls).toHaveBeenCalledWith("collection:Tasks#stamp", {
      signal: expect.any(AbortSignal),
    });
  });

  it("opens a share's switched-off automation on its switch through that share's automations.yaml", async () => {
    const copy = notice({
      kind: "automation-failed",
      workspaceId: null,
      recipientShareId: "share-1",
      target: controls,
    });
    const mounted = workspace("notes", {
      shareMounts: [{ shareId: "share-1", label: "owner", granterEmail: null }],
    });
    const inMount = setup([copy], [mounted]);
    const open = new AbortController();
    await expect(inMount.result.current.onOpenSentNotice(copy, open.signal)).resolves.toBeNull();
    expect(inMount.openAutomationControls).toHaveBeenCalledWith("collection:Tasks#stamp", {
      sharedFile: "shared-with-me/owner/Tasks/automations.yaml",
      signal: open.signal,
    });
    cleanup();

    const view = workspace("trip-view", {
      shareView: { shareId: "share-1", granterEmail: null, access: "edit" },
    });
    const inView = setup([copy], [workspace("notes"), view], "trip-view");
    await inView.result.current.onOpenSentNotice(copy, live());
    expect(inView.openAutomationControls).toHaveBeenCalledWith("collection:Tasks#stamp", {
      sharedFile: "Tasks/automations.yaml",
      signal: expect.any(AbortSignal),
    });
    cleanup();

    const toView = setup([copy], [mounted, view]);
    await toView.result.current.onOpenSentNotice(copy, live());
    expect(toView.onSwitchWorkspace).toHaveBeenCalledWith(view, {
      to: "automation-controls",
      automation: "collection:Tasks#stamp",
      sharedFile: "Tasks/automations.yaml",
    });
    cleanup();

    getRelayReceivedShare.mockResolvedValueOnce(RECEIVED);
    const notAdded = setup([copy], [workspace("notes")]);
    await notAdded.result.current.onOpenSentNotice(copy, live());
    expect(notAdded.onOpenShare).toHaveBeenCalledWith({
      resolvedShare: { shareId: "share-1", shareCode: "code-1", share: RECEIVED.share },
      level: "edit",
      path: "Tasks/automations.yaml",
      controls: {
        to: "automation-controls",
        automation: "collection:Tasks#stamp",
        sharedFile: "Tasks/automations.yaml",
      },
    });
    expect(notAdded.openAutomationControls).not.toHaveBeenCalled();
    for (const shown of [inMount, inView, toView, notAdded]) {
      expect(shown.openFile).not.toHaveBeenCalled();
      expect(shown.openAutomation).not.toHaveBeenCalled();
    }
  });

  it("opens a target cut to fit, with no path, as a failed run's, and still reaches the switch from Try again", async () => {
    const cut = { ...failed, target: { automation: "collection:Tasks#stamp", run: "atc_1" } };
    retryAutomationNotice.mockResolvedValue({ status: "switched-off", target: controls });
    const { result, openAutomation, openAutomationControls } = setup([cut], [workspace("notes")]);
    await expect(result.current.onOpenSentNotice(cut, live())).resolves.toBeNull();
    expect(openAutomation).toHaveBeenCalledWith(
      "collection:Tasks#stamp",
      "atc_1",
      expect.any(AbortSignal),
    );
    expect(openAutomationControls).not.toHaveBeenCalled();
    await act(async () => result.current.onRetrySentNotice(cut));
    await waitFor(() =>
      expect(openAutomationControls).toHaveBeenCalledWith("collection:Tasks#stamp", {
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it("reports why main did not run it, as on another computer", async () => {
    retryAutomationNotice.mockResolvedValue({
      status: "refused",
      reason: "Only the computer this run failed on can try it again.",
    });
    const { result, reportShellError } = setup([failed], [workspace("notes")]);
    await act(async () => result.current.onRetrySentNotice(failed));
    expect(reportShellError).toHaveBeenCalledWith(
      "Only the computer this run failed on can try it again.",
      expect.any(Error),
    );
  });
});

describe("the list itself", () => {
  it("holds back All clear until the first list answers", () => {
    expect(
      setup([], [workspace("notes")], "notes", { settled: false }).result.current.listsLoading,
    ).toBe(true);
    cleanup();
    expect(setup([], [workspace("notes")]).result.current.listsLoading).toBe(false);
  });

  it("holds back All clear until Kept typing answers too", () => {
    keptTyping = { ...keptTyping, settled: false };
    expect(setup([], [workspace("notes")]).result.current.listsLoading).toBe(true);
  });

  it("reports a list main could not read in place, with Try again that lists again", () => {
    const error = new Error("notices file unreadable");
    const { reportShellFailure, clearShellError, result, sentNotices } = setup(
      [],
      [workspace("notes")],
      "notes",
      { listFailure: { error } },
    );
    expect(reportShellFailure).toHaveBeenCalledWith({
      message: "dohc could not read Notices sent to you. notices file unreadable",
      cause: error,
      retry: sentNotices.relist,
      retryStays: true,
      repeat: true,
      identity: "sent-notices-list",
    });
    expect(clearShellError).not.toHaveBeenCalledWith("sent-notices-list");
    result.current.onRetryLists?.();
    expect(sentNotices.relist).toHaveBeenCalledTimes(1);
    expect(keptTyping.retry).not.toHaveBeenCalled();
  });

  it("clears the list's row once a list answers, and offers no retry line", () => {
    const { clearShellError, result } = setup([], [workspace("notes")]);
    expect(clearShellError).toHaveBeenCalledWith("sent-notices-list");
    expect(result.current.onRetryLists).toBeUndefined();
  });

  it("reads a failed Kept typing list again from the retry line", () => {
    keptTyping = { ...keptTyping, failure: { error: new Error("denied") } };
    const { result, sentNotices } = setup([], [workspace("notes")]);
    result.current.onRetryLists?.();
    expect(keptTyping.retry).toHaveBeenCalledTimes(1);
    expect(sentNotices.relist).not.toHaveBeenCalled();
  });
});

describe("Try again on a failed run of the owner's server", () => {
  const failed = (overrides: Partial<NoticeRow> = {}) =>
    notice({
      noticeId: "server-automation-failed:abc",
      kind: "automation-failed",
      workspaceId: "notes",
      recipientShareId: null,
      target: { path: "Tasks", automation: "collection:Tasks#stamp", run: "claim-1" },
      ...overrides,
    });

  it("runs it again on the server from this workspace", async () => {
    const { result } = setup([failed()], [workspace("notes")]);
    expect(result.current.sentNotices[0]?.retryable).toBe(true);
    await act(async () => result.current.onRetrySentNotice(failed()));
    expect(retryCollectionAutomation).toHaveBeenCalledWith({
      workspaceId: "notes",
      startOver: false,
      automationId: "collection:Tasks#stamp",
      claimId: "claim-1",
      onServer: true,
    });
  });

  it("goes to the switch when the server finds the automation switched off", async () => {
    retryCollectionAutomation.mockResolvedValueOnce({
      status: "switched-off",
      target: {
        recovery: "automation-controls",
        automation: "collection:Tasks#stamp",
        path: "Tasks/automations.yaml",
      },
    });
    const { result, openAutomationControls, reportShellError } = setup(
      [failed()],
      [workspace("notes")],
    );
    await act(async () => result.current.onRetrySentNotice(failed()));
    await waitFor(() =>
      expect(openAutomationControls).toHaveBeenCalledWith("collection:Tasks#stamp", {
        signal: expect.any(AbortSignal),
      }),
    );
    expect(reportShellError).not.toHaveBeenCalled();
  });

  it("offers it only for the server's own notice, in the workspace it names", async () => {
    const others = [
      failed({ workspaceId: "home" }),
      failed({ noticeId: "automation-failed:local-computer" }),
      failed({ noticeId: "from:owner:automation-failed:abc" }),
      failed({ store: "local" }),
      failed({ kind: "automation-notify" }),
      failed({ target: { path: "Tasks", automation: "collection:Tasks#stamp" } }),
    ];
    const { result } = setup(others, [workspace("notes"), workspace("home")]);
    expect(result.current.sentNotices.map((row) => row.retryable)).toEqual([
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
    retryAutomationNotice.mockResolvedValue({
      status: "refused",
      reason: "Another computer holds this run.",
    });
    await act(async () => {
      for (const other of others) result.current.onRetrySentNotice(other);
    });
    expect(retryCollectionAutomation).not.toHaveBeenCalled();
  });
});

describe("Try again on a failed agent run", () => {
  const stoppedRun = (threadId: string, runId: string, overrides: Partial<NoticeRow> = {}) =>
    notice({
      store: "local",
      noticeId: `agent-run:notes:${runId}`,
      kind: "agent-run",
      workspaceId: "notes",
      recipientShareId: null,
      senderKind: "agent",
      postedHere: true,
      target: { thread: threadId, run: runId },
      ...overrides,
    });
  let states: Record<string, ChatDispatchStateForThreadResult>;
  const stopped = (runId: string, retryable = true): ChatDispatchStateForThreadResult => ({
    ...IDLE,
    failedRun: {
      runId,
      triggerMessageId: `ask-${runId}`,
      words: "Nova didn't reply. dohc quit during its run.",
      retryable,
    },
  });
  beforeEach(() => {
    states = {};
    chatDispatchStateForThread.mockImplementation(async ({ threadId }) =>
      threadId === null ? IDLE : (states[threadId] ?? IDLE),
    );
    retryStoppedRun.mockResolvedValue({ queued: true });
  });

  it("offers it while the run is the conversation's stopped run, then puts its request back in line", async () => {
    states["thread-1"] = stopped("run-1");
    const run = stoppedRun("thread-1", "run-1");
    const { result, reportShellError } = setup([run], [workspace("notes")]);
    await waitFor(() => expect(result.current.sentNotices[0]?.retryable).toBe(true));
    expect(chatDispatchStateForThread).toHaveBeenCalledWith({
      workspaceId: "notes",
      threadId: "thread-1",
    });

    states["thread-1"] = { ...IDLE, pendingCount: 1 };
    await act(async () => result.current.onRetrySentNotice(run));
    expect(retryStoppedRun).toHaveBeenCalledWith({
      workspaceId: "notes",
      threadId: "thread-1",
      runId: "run-1",
    });
    await waitFor(() => expect(result.current.sentNotices[0]?.retryable).toBe(false));
    expect(retryAutomationNotice).not.toHaveBeenCalled();
    expect(reportShellError).not.toHaveBeenCalled();
  });

  it("offers none for an older run, a run out of attempts, another computer's run or another workspace's", async () => {
    states["thread-1"] = stopped("run-2");
    states["thread-2"] = stopped("run-3", false);
    states["thread-3"] = stopped("run-4");
    const notices = [
      stoppedRun("thread-1", "run-1"),
      stoppedRun("thread-2", "run-3"),
      stoppedRun("thread-3", "run-4", { postedHere: false }),
      stoppedRun("thread-3", "run-4", { noticeId: "elsewhere", workspaceId: "home" }),
    ];
    const { result } = setup(notices, [workspace("notes"), workspace("home")]);
    await waitFor(() => expect(chatDispatchStateForThread).toHaveBeenCalledTimes(2));
    expect(
      chatDispatchStateForThread.mock.calls.map(([payload]) => payload.threadId).sort(),
    ).toEqual(["thread-1", "thread-2"]);
    expect(result.current.sentNotices.map((row) => row.retryable)).toEqual([
      false,
      false,
      false,
      false,
    ]);
  });

  it("offers none when main can't read the conversation, and says nothing about it", async () => {
    chatDispatchStateForThread.mockRejectedValue(new Error("The workspace engine is not running."));
    const { result, reportShellError } = setup(
      [stoppedRun("thread-1", "run-1")],
      [workspace("notes")],
    );
    await waitFor(() => expect(chatDispatchStateForThread).toHaveBeenCalled());
    expect(result.current.sentNotices[0]?.retryable).toBe(false);
    expect(reportShellError).not.toHaveBeenCalled();
  });

  it("takes Try again away, saying nothing, when the conversation already put the request back in line", async () => {
    states["thread-1"] = stopped("run-1");
    const run = stoppedRun("thread-1", "run-1");
    const { result, reportShellError } = setup([run], [workspace("notes")]);
    await waitFor(() => expect(result.current.sentNotices[0]?.retryable).toBe(true));
    states["thread-1"] = { ...IDLE, pendingCount: 1 };
    retryStoppedRun.mockResolvedValue({ queued: false });
    await act(async () => result.current.onRetrySentNotice(run));
    await waitFor(() => expect(result.current.sentNotices[0]?.retryable).toBe(false));
    expect(reportShellError).not.toHaveBeenCalled();
  });

  it("says nothing about a second press while the first is still on its way", async () => {
    states["thread-1"] = stopped("run-1");
    const run = stoppedRun("thread-1", "run-1");
    const { result, reportShellError } = setup([run], [workspace("notes")]);
    await waitFor(() => expect(result.current.sentNotices[0]?.retryable).toBe(true));
    states["thread-1"] = { ...IDLE, pendingCount: 1 };
    retryStoppedRun
      .mockResolvedValueOnce({ queued: true })
      .mockResolvedValueOnce({ queued: false });
    await act(async () => {
      result.current.onRetrySentNotice(run);
      result.current.onRetrySentNotice(run);
    });
    expect(retryStoppedRun).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(result.current.sentNotices[0]?.retryable).toBe(false));
    expect(reportShellError).not.toHaveBeenCalled();
  });

  it("reports a Try again that fails, with a Try again that asks again", async () => {
    states["thread-1"] = stopped("run-1");
    const error = new Error("This workspace is not open. Open it again.");
    retryStoppedRun.mockRejectedValueOnce(error);
    const run = stoppedRun("thread-1", "run-1");
    const { result, reportShellError } = setup([run], [workspace("notes")]);
    await waitFor(() => expect(result.current.sentNotices[0]?.retryable).toBe(true));
    await act(async () => result.current.onRetrySentNotice(run));
    await waitFor(() =>
      expect(reportShellError).toHaveBeenCalledWith(
        "dohc could not start your agent's run again.",
        error,
        expect.any(Function),
      ),
    );
    const again = vi.mocked(reportShellError).mock.calls[0]?.[2];
    await act(async () => again?.());
    expect(retryStoppedRun).toHaveBeenCalledTimes(2);
    expect(retryStoppedRun).toHaveBeenLastCalledWith({
      workspaceId: "notes",
      threadId: "thread-1",
      runId: "run-1",
    });
  });
});

describe("an agent run's notice while its chat is on screen", () => {
  const ran = (target: NoticeRow["target"], overrides: Partial<NoticeRow> = {}) =>
    notice({
      store: "local",
      noticeId: "n1",
      kind: "agent-run",
      workspaceId: "notes",
      recipientShareId: null,
      postedHere: true,
      title: "Nova replied",
      target,
      ...overrides,
    });
  const failed = () =>
    ran(
      { thread: "thread-1", run: "run-1" },
      {
        noticeId: "agent-run:notes:run-1",
        title: "Nova didn't reply",
        body: "Its run ended with an error.",
      },
    );
  let shown: HTMLElement;
  let hide: () => void;
  beforeEach(() => {
    tellWindowFocused(true);
    shown = document.createElement("div");
    document.body.append(shown);
    hide = showChat("thread-1", shown);
  });
  afterEach(() => {
    hide();
    shown.remove();
    tellWindowFocused(false);
  });

  it("skips the toast and the row of a reply the person can see", async () => {
    const reply = ran({ thread: "thread-1", run: "run-1", message: "m-reply" });
    const { result, sentNotices } = setup([reply], [workspace("notes")], "notes", { toast: reply });
    expect(result.current.sentNoticeToast).toBeNull();
    await waitFor(() =>
      expect(sentNotices.dismiss).toHaveBeenCalledWith([{ store: "local", noticeId: "n1" }]),
    );
    expect(sentNotices.hideToast).toHaveBeenCalledOnce();
    expect(sentNotices.read).not.toHaveBeenCalled();
  });

  it("skips a failed run's toast and keeps its row, read", async () => {
    const failure = failed();
    const { result, sentNotices } = setup([failure], [workspace("notes")], "notes", {
      toast: failure,
    });
    expect(result.current.sentNoticeToast).toBeNull();
    await waitFor(() =>
      expect(sentNotices.read).toHaveBeenCalledWith([
        { store: "local", noticeId: "agent-run:notes:run-1" },
      ]),
    );
    expect(sentNotices.hideToast).toHaveBeenCalledOnce();
    expect(sentNotices.dismiss).not.toHaveBeenCalled();
    expect(result.current.sentNotices.map((row) => row.notice)).toEqual([failure]);
  });

  it("keeps Try again on the row of a run dohc's quit stopped", async () => {
    chatDispatchStateForThread.mockResolvedValueOnce({
      ...IDLE,
      failedRun: {
        runId: "run-1",
        triggerMessageId: "ask-run-1",
        words: "Nova didn't reply. dohc quit during its run.",
        retryable: true,
      },
    });
    const failure = { ...failed(), body: "dohc quit during its run." };
    const { result, sentNotices } = setup([failure], [workspace("notes")], "notes", {
      toast: failure,
    });
    expect(result.current.sentNoticeToast).toBeNull();
    await waitFor(() => expect(result.current.sentNotices[0]?.retryable).toBe(true));
    expect(sentNotices.read).toHaveBeenCalledOnce();
  });

  it.each([
    ["the window isn't focused", () => tellWindowFocused(false)],
    [
      "the chat's view is hidden",
      () => {
        shown.checkVisibility = () => false;
      },
    ],
    ["the chat's view is gone", () => hide()],
    [
      "another chat is on screen",
      () => {
        hide();
        hide = showChat("thread-2", shown);
      },
    ],
  ])("toasts a failed run while %s", (_case, leave) => {
    leave();
    const failure = failed();
    const { result, sentNotices } = setup([failure], [workspace("notes")], "notes", {
      toast: failure,
    });
    expect(result.current.sentNoticeToast?.notice).toBe(failure);
    expect(sentNotices.hideToast).not.toHaveBeenCalled();
    expect(sentNotices.read).not.toHaveBeenCalled();
    expect(sentNotices.dismiss).not.toHaveBeenCalled();
  });

  it("toasts a run that ended without a reply or a reason", () => {
    const stopped = ran({ thread: "thread-1", run: "run-1" }, { title: "Stopped Nova's run" });
    const { result, sentNotices } = setup([stopped], [workspace("notes")], "notes", {
      toast: stopped,
    });
    expect(result.current.sentNoticeToast?.notice).toBe(stopped);
    expect(sentNotices.read).not.toHaveBeenCalled();
    expect(sentNotices.dismiss).not.toHaveBeenCalled();
  });

  it("toasts a reply in a chat that isn't on screen", () => {
    const reply = ran({ thread: "thread-2", run: "run-1", message: "m-reply" });
    const { result, sentNotices } = setup([reply], [workspace("notes")], "notes", { toast: reply });
    expect(result.current.sentNoticeToast?.notice).toBe(reply);
    expect(sentNotices.dismiss).not.toHaveBeenCalled();
  });

  const waiting = (thread: string) =>
    ran(
      { thread },
      { noticeId: "agent-waiting:q", title: "Nova is waiting for your answer", body: "" },
    );

  it("reads a waiting question's row and skips its toast while its agent line is on screen", async () => {
    const hideLine = showChat(agentLinesScreenKey("thread-1"), shown);
    try {
      const question = waiting("thread-1");
      const { result, sentNotices } = setup([question], [workspace("notes")], "notes", {
        toast: question,
      });
      expect(result.current.sentNoticeToast).toBeNull();
      await waitFor(() =>
        expect(sentNotices.read).toHaveBeenCalledWith([
          { store: "local", noticeId: "agent-waiting:q" },
        ]),
      );
      expect(sentNotices.dismiss).not.toHaveBeenCalled();
    } finally {
      hideLine();
    }
  });

  it("toasts a waiting question whose chat shows without its agent line", () => {
    const question = waiting("thread-1");
    const { result, sentNotices } = setup([question], [workspace("notes")], "notes", {
      toast: question,
    });
    expect(result.current.sentNoticeToast?.notice).toBe(question);
    expect(sentNotices.read).not.toHaveBeenCalled();
  });
});

// "Sam mentioned you in #events" and "Sam replied in #events": the owner's
// row sits on the workspace, a member's on the share they joined it through.
describe("a message's notice", () => {
  const events = {
    id: "group-events",
    name: "events",
    slug: "events",
    kind: "channel" as const,
    type: "both" as const,
    createdAtMs: 0,
    updatedAtMs: 0,
    threadCount: 1,
    unreadCount: 0,
  };
  const said = (overrides: Partial<NoticeRow>) =>
    notice({
      kind: "chat-message",
      senderKind: "person",
      senderLabel: "Sam",
      body: "@Ana can you check the budget?",
      ...overrides,
    });
  const toMember = said({
    noticeId: "member",
    workspaceId: null,
    recipientShareId: "share-m",
    title: "Sam mentioned you in #events",
    target: { share: "share-m", thread: "thread-1", message: "m-1" },
  });
  const toOwner = said({
    noticeId: "owner",
    workspaceId: "notes",
    recipientShareId: null,
    title: "Sam replied in #events",
    target: { thread: "thread-1", message: "m-1" },
  });
  const joined = workspace("trip", { shareView: { shareId: "share-m", granterEmail: null } });
  beforeEach(() => {
    listChatChannels.mockResolvedValue({ channels: [events], fileThreads: [] });
    listChannelThreads.mockResolvedValue({
      threads: [
        {
          id: "thread-1",
          channelId: events.id,
          title: "t",
          createdAtMs: 0,
          updatedAtMs: 0,
          messageCount: 1,
          lastReadSequence: 0,
          unreadCount: 0,
        },
      ],
    });
  });
  afterEach(() => {
    listChatChannels.mockReset();
    listChannelThreads.mockReset();
  });

  it.each([
    ["a member's, in the workspace they joined", toMember, "trip"],
    ["the owner's, in their workspace", toOwner, "notes"],
  ])("opens %s at the message and reads it", async (_whose, row, here) => {
    const { result, sentNotices, openChat, onSwitchWorkspace } = setup(
      [row],
      [workspace("notes"), joined],
      here,
    );
    expect(result.current.sentNotices).toEqual([
      { notice: row, folder: null, openable: true, retryable: false },
    ]);
    await expect(result.current.onOpenSentNotice(row, live())).resolves.toBeNull();
    expect(openChat).toHaveBeenCalledExactlyOnceWith({
      level: "channel",
      channel: events,
      lane: "chat",
      focusMessageId: "m-1",
    });
    expect(sentNotices.read).toHaveBeenCalledWith([{ store: "account", noticeId: row.noticeId }]);
    expect(onSwitchWorkspace).not.toHaveBeenCalled();
  });

  it("goes from another workspace to the one that holds the message", async () => {
    const { result, onSwitchWorkspace, openChat } = setup(
      [toMember],
      [workspace("notes"), joined],
      "notes",
    );
    expect(result.current.sentNotices[0]?.folder).toBe("trip");
    await result.current.onOpenSentNotice(toMember, live());
    expect(onSwitchWorkspace).toHaveBeenCalledExactlyOnceWith(joined, {
      to: "chat",
      thread: "thread-1",
      message: "m-1",
    });
    expect(openChat).not.toHaveBeenCalled();
  });

  it("says it could not open the chat, not a run's thread, when the lookup fails", async () => {
    const cause = new Error("The workspace engine is not running.");
    listChatChannels.mockRejectedValueOnce(cause);
    const { result, reportShellError } = setup([toOwner], [workspace("notes")]);
    await expect(result.current.onOpenSentNotice(toOwner, live())).resolves.toBeNull();
    expect(reportShellError).toHaveBeenCalledWith(
      CHAT_LOOKUP_FAILED_NOTE,
      cause,
      expect.any(Function),
      undefined,
      "sent-notice-open:account:owner",
    );
  });

  describe("while its chat is on screen", () => {
    let shown: HTMLElement;
    let hide = () => undefined as void;
    beforeEach(() => {
      tellWindowFocused(true);
      shown = document.createElement("div");
      document.body.append(shown);
    });
    afterEach(() => {
      hide();
      shown.remove();
      tellWindowFocused(false);
    });

    it.each([
      ["a member's", toMember, "trip"],
      ["the owner's", toOwner, "notes"],
    ])("reads %s row and skips its toast, keeping the row", async (_whose, row, here) => {
      hide = showMessage("m-1", shown);
      const { result, sentNotices } = setup([row], [workspace("notes"), joined], here, {
        toast: row,
      });
      expect(result.current.sentNoticeToast).toBeNull();
      await waitFor(() =>
        expect(sentNotices.read).toHaveBeenCalledExactlyOnceWith([
          { store: "account", noticeId: row.noticeId },
        ]),
      );
      expect(sentNotices.hideToast).toHaveBeenCalled();
      expect(sentNotices.dismiss).not.toHaveBeenCalled();
      expect(result.current.sentNotices.map((described) => described.notice)).toEqual([row]);
    });

    it("reads the row once the person opens the message some other way", async () => {
      const { result, sentNotices } = setup([toOwner], [workspace("notes")], "notes", {
        toast: toOwner,
      });
      expect(result.current.sentNoticeToast?.notice).toBe(toOwner);
      expect(sentNotices.read).not.toHaveBeenCalled();
      await act(async () => {
        hide = showMessage("m-1", shown);
      });
      expect(sentNotices.read).toHaveBeenCalledExactlyOnceWith([
        { store: "account", noticeId: "owner" },
      ]);
      expect(sentNotices.hideToast).toHaveBeenCalledOnce();
    });

    // A reply in a post's collapsed comments is in the chat on screen, but
    // it does not show, so its row stays unread.
    it("keeps the row unread while its chat shows but its message does not", async () => {
      hide = showChat("thread-1", shown);
      const { sentNotices } = setup([toOwner], [workspace("notes")], "notes", { toast: toOwner });
      await act(async () => undefined);
      expect(sentNotices.read).not.toHaveBeenCalled();
      expect(sentNotices.hideToast).not.toHaveBeenCalled();
    });

    it("reads no row of another workspace, another chat, or one already read", () => {
      hide = showMessage("m-1", shown);
      const rows = [
        { ...toOwner, noticeId: "elsewhere", workspaceId: "other" },
        {
          ...toMember,
          noticeId: "other-share",
          recipientShareId: "share-x",
          target: { share: "share-x", thread: "thread-1", message: "m-1" },
        },
        { ...toOwner, noticeId: "other-chat", target: { thread: "thread-2", message: "m-2" } },
        { ...toOwner, noticeId: "read", readAtMs: 5 },
      ];
      const { sentNotices } = setup(rows, [workspace("notes"), workspace("other")], "notes");
      expect(sentNotices.read).not.toHaveBeenCalled();
    });
  });
});

describe("a share this workspace holds", () => {
  const shared = (noticeId: string, recipientShareId: string, readAtMs: number | null = null) =>
    notice({
      noticeId,
      kind: "share-received",
      recipientShareId,
      senderKind: "person",
      title: "Ana shared Trip with you",
      body: "Edit access · From Ana",
      target: { share: recipientShareId },
      readAtMs,
    });
  const rows = [
    shared("s1", "share-1"),
    shared("s2", "share-2"),
    notice({ noticeId: "report" }),
    shared("old", "share-1", 5),
  ];

  it.each([
    ["its own view", workspace("trip", { shareView: { shareId: "share-1", granterEmail: null } })],
    [
      "shared-with-me",
      workspace("trip", {
        shareMounts: [{ shareId: "share-1", label: "ana", granterEmail: null }],
      }),
    ],
  ])("reads only that share's unread row while this workspace holds it as %s", (_where, trip) => {
    const { sentNotices } = setup(rows, [trip], "trip");
    expect(sentNotices.read).toHaveBeenCalledExactlyOnceWith([
      { store: "account", noticeId: "s1" },
    ]);
    expect(sentNotices.dismiss).not.toHaveBeenCalled();
  });

  it("reads no row in a workspace that holds no share", () => {
    const trip = workspace("trip", { shareView: { shareId: "share-1", granterEmail: null } });
    const { sentNotices } = setup(rows, [workspace("notes"), trip], "notes");
    expect(sentNotices.read).not.toHaveBeenCalled();
  });

  it("asks once for a row whose read fails, which the list then shows unread", async () => {
    const listNotices = vi.fn(async () => ({
      account: "ana@example.com",
      notices: [shared("s1", "share-1")],
    }));
    const marks: ReturnType<typeof deferred<void>>[] = [];
    const markNotices = vi.fn(() => {
      const mark = deferred<void>();
      marks.push(mark);
      return mark.promise;
    });
    vi.stubGlobal("dohcDesktop", {
      ...(Reflect.get(globalThis, "dohcDesktop") as object),
      listNotices,
      markNotices,
      onNoticesChanged: () => () => undefined,
    });
    const {
      workspaces,
      workspaceId,
      openTarget,
      onSwitchWorkspace,
      onOpenShare,
      reportShellError,
      clearShellError,
    } = setup(
      [],
      [workspace("trip", { shareView: { shareId: "share-1", granterEmail: null } })],
      "trip",
    );
    const input = {
      workspaces,
      workspaceId,
      openTarget,
      onSwitchWorkspace,
      onOpenShare,
      reportShellError,
      clearShellError,
      reportShellFailure: vi.fn(),
      keptTyping,
    };
    const { result } = renderHook(() => {
      const sentNotices = useSentNotices(true);
      useSentNoticeProps({ ...input, sentNotices });
      return sentNotices;
    });
    await waitFor(() => expect(markNotices).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.notices[0]?.readAtMs).not.toBeNull());
    await act(async () => {
      marks[0]!.reject(new Error("offline"));
      await marks[0]!.promise.catch(() => undefined);
    });
    await waitFor(() => expect(listNotices).toHaveBeenCalledTimes(2));
    expect(result.current.notices.map((row) => row.readAtMs)).toEqual([null]);
    expect(markNotices).toHaveBeenCalledTimes(1);
  });
});
