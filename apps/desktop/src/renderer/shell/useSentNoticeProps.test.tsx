// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ChatDispatchStateForThreadPayload,
  ChatDispatchStateForThreadResult,
  NoticeRow,
  RetryCollectionAutomationResult,
  RetryStoppedRunResult,
  WorkspaceSummary,
} from "../../ipc/bridgeContract";
import { SHARE_LOOKUP_FAILED_NOTE, useSentNoticeProps } from "./useSentNoticeProps";
import {
  ACCESS_ENDED_NOTE,
  CHAT_NOT_FOUND_NOTE,
  type NoticeTarget,
} from "../../notices/noticeTarget";
import { findNoticeChat } from "./findNoticeChat";
import { type SentNotices } from "./useSentNotices";
import type { ChatsNav } from "../workbench/ChatsView";
import { showMessage } from "../workbench/chatsOnScreen";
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
