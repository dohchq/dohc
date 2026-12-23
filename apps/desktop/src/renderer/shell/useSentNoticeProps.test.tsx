// @vitest-environment jsdom
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { NoticeRow, WorkspaceSummary } from "../../ipc/bridgeContract";
import { CHATS_INVITATION_NOTE } from "../../notices/noticeTarget";
import { useSentNoticeProps } from "./useSentNoticeProps";
import type { SentNotices } from "./useSentNotices";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const HOME: WorkspaceSummary = {
  workspaceId: "home",
  rootPath: "/home/ana/home",
  kind: "personal",
  mode: "local-first",
};

const INVITATION: NoticeRow = {
  store: "account",
  noticeId: "n1",
  kind: "share-received",
  workspaceId: null,
  recipientShareId: "share-1",
  senderKind: "person",
  senderLabel: "Owner",
  title: "Owner shared a Group with you",
  body: "",
  target: {},
  createdAtMs: 1_000,
  readAtMs: 1_000,
  postedHere: false,
};

it("says where to join a Group invitation, since desktop has no Chats", async () => {
  vi.stubGlobal("dohcDesktop", {
    getRelayReceivedShare: vi.fn(async () => ({ found: true, chats: true })),
  });
  const sentNotices: SentNotices = {
    account: "me@example.com",
    notices: [INVITATION],
    settled: true,
    listFailure: null,
    relist: vi.fn(),
    toast: null,
    hideToast: vi.fn(),
    read: vi.fn(async () => undefined),
    dismiss: vi.fn(async () => undefined),
  };
  const openTarget = vi.fn(async () => null);
  const onSwitchWorkspace = vi.fn();
  const { result } = renderHook(() =>
    useSentNoticeProps({
      sentNotices,
      workspaceId: HOME.workspaceId,
      workspaces: [HOME],
      openTarget,
      onSwitchWorkspace,
      onOpenShare: vi.fn(),
      reportShellError: vi.fn(),
      clearShellError: vi.fn(),
      reportShellFailure: vi.fn(),
      keptTyping: { settled: true, failure: null, retry: vi.fn() },
    }),
  );

  const note = await result.current.onOpenSentNotice!(INVITATION, new AbortController().signal);
  expect(note).toBe(CHATS_INVITATION_NOTE);
  expect(openTarget).not.toHaveBeenCalled();
  expect(onSwitchWorkspace).not.toHaveBeenCalled();
});

// The server pauses an incoming webhook whose List is gone, and only
// Settings › Automations can resume it; the List may no longer exist.
it("opens Settings › Automations for a paused incoming webhook, and the List for a failed delivery", async () => {
  const webhook = (noticeId: string): NoticeRow => ({
    ...INVITATION,
    noticeId,
    kind: "automation-failed",
    workspaceId: HOME.workspaceId,
    recipientShareId: null,
    senderLabel: "dohc server",
    title: 'Incoming webhook "Leads form" paused',
    target: { path: "Leads" },
  });
  const paused = webhook("incoming-webhook-paused:delivery-1");
  const failed = webhook("incoming-webhook-failed:delivery-2");
  vi.stubGlobal("dohcDesktop", {});
  const openTarget = vi.fn(async () => null);
  const { result } = renderHook(() =>
    useSentNoticeProps({
      sentNotices: {
        account: "me@example.com",
        notices: [paused, failed],
        settled: true,
        listFailure: null,
        relist: vi.fn(),
        toast: null,
        hideToast: vi.fn(),
        read: vi.fn(async () => undefined),
        dismiss: vi.fn(async () => undefined),
      },
      workspaceId: HOME.workspaceId,
      workspaces: [HOME],
      openTarget,
      onSwitchWorkspace: vi.fn(),
      onOpenShare: vi.fn(),
      reportShellError: vi.fn(),
      clearShellError: vi.fn(),
      reportShellFailure: vi.fn(),
      keptTyping: { settled: true, failure: null, retry: vi.fn() },
    }),
  );

  await result.current.onOpenSentNotice!(paused, new AbortController().signal);
  expect(openTarget).toHaveBeenLastCalledWith({ to: "automations-settings" }, expect.anything());
  await result.current.onOpenSentNotice!(failed, new AbortController().signal);
  expect(openTarget).toHaveBeenLastCalledWith({ to: "file", path: "Leads" }, expect.anything());
});

// Someone can have a canvas's list through its operations alone. A notice
// about it names the canvas share and no file (ADR 0023).
it("opens the received canvas for a notice that names no file, from another workspace", async () => {
  const told: NoticeRow = {
    ...INVITATION,
    kind: "automation-notify",
    title: "Tell Ben",
    body: "Ink came in",
    target: { automation: "collection:list-1#tell", run: "run-1" },
  };
  const canvas: WorkspaceSummary = {
    ...HOME,
    workspaceId: "canvas-view",
    rootPath: "/home/ana/canvas",
    shareView: { shareId: "share-1", access: "view" } as NonNullable<WorkspaceSummary["shareView"]>,
  };
  vi.stubGlobal("dohcDesktop", {});
  const openTarget = vi.fn(async () => null);
  const onSwitchWorkspace = vi.fn();
  const render = (workspaceId: string) =>
    renderHook(() =>
      useSentNoticeProps({
        sentNotices: {
          account: "me@example.com",
          notices: [told],
          settled: true,
          listFailure: null,
          relist: vi.fn(),
          toast: null,
          hideToast: vi.fn(),
          read: vi.fn(async () => undefined),
          dismiss: vi.fn(async () => undefined),
        },
        workspaceId,
        workspaces: [HOME, canvas],
        openTarget,
        onSwitchWorkspace,
        onOpenShare: vi.fn(),
        reportShellError: vi.fn(),
        clearShellError: vi.fn(),
        reportShellFailure: vi.fn(),
        keptTyping: { settled: true, failure: null, retry: vi.fn() },
      }),
    ).result.current;

  const elsewhere = render(HOME.workspaceId);
  expect(elsewhere.sentNotices).toMatchObject([{ openable: true }]);
  await elsewhere.onOpenSentNotice!(told, new AbortController().signal);
  expect(onSwitchWorkspace).toHaveBeenCalledWith(canvas, undefined);
  // The canvas is already open here, so there is nothing more to open.
  expect(render(canvas.workspaceId).sentNotices).toMatchObject([{ openable: false }]);
  expect(openTarget).not.toHaveBeenCalled();
});
