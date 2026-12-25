// @vitest-environment jsdom
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { NoticeRow, WorkspaceSummary } from "../../ipc/bridgeContract";
import { useSentNoticeProps } from "./useSentNoticeProps";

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

it("tells the person when Try again can't follow a moved app either, with another Try again", async () => {
  const failed: NoticeRow = {
    ...INVITATION,
    store: "local",
    kind: "share-move-failed",
    workspaceId: HOME.workspaceId,
    recipientShareId: null,
    senderKind: null,
    senderLabel: null,
    title: "Shared app link update is incomplete",
    postedHere: true,
  };
  const error = new Error("This link changed.");
  const retryShareMove = vi.fn(async (_input: { workspaceId: string }) => undefined as void);
  retryShareMove.mockRejectedValueOnce(error);
  vi.stubGlobal("dohcDesktop", { retryShareMove });
  const reportShellError = vi.fn();
  const { result } = renderHook(() =>
    useSentNoticeProps({
      sentNotices: {
        account: null,
        notices: [failed],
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
      openTarget: vi.fn(async () => null),
      onSwitchWorkspace: vi.fn(),
      onOpenShare: vi.fn(),
      reportShellError,
      clearShellError: vi.fn(),
      reportShellFailure: vi.fn(),
      keptTyping: { settled: true, failure: null, retry: vi.fn() },
    }),
  );
  result.current.onRetrySentNotice!(failed);
  await vi.waitFor(() =>
    expect(reportShellError).toHaveBeenCalledExactlyOnceWith(
      failed.title,
      error,
      expect.any(Function),
    ),
  );
  reportShellError.mock.calls[0]![2]();
  expect(retryShareMove.mock.calls).toEqual([[{ workspaceId: "home" }], [{ workspaceId: "home" }]]);
});
