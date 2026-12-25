// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { APP_WAITS_KIND } from "../../ipc/bridgeConstants";
import type { MarkNoticesPayload, NoticeRow } from "../../ipc/bridgeContract";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { useAppWaitNotices } from "./useAppWaitNotices";
import { useSentNotices } from "./useSentNotices";
import { useShellError } from "./useShellError";

let rows: NoticeRow[];
const listeners = new Set<() => void>();
const changed = () => act(async () => listeners.forEach((listener) => listener()));
const api = {
  platform: "darwin",
  listNotices: vi.fn(async () => ({ account: null, notices: rows })),
  markNotices: vi.fn(async ({ mark, notices }: MarkNoticesPayload) => {
    const ids = new Set(notices.map(({ noticeId }) => noticeId));
    rows = rows.flatMap((row) =>
      !ids.has(row.noticeId) ? [row] : mark === "dismissed" ? [] : [{ ...row, readAtMs: 2 }],
    );
    listeners.forEach((listener) => listener());
  }),
  onNoticesChanged: (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
const row = (appRoot: string, body: string, more: Partial<NoticeRow> = {}): NoticeRow => ({
  store: "local",
  noticeId: `${APP_WAITS_KIND}:${appRoot}:${body}`,
  kind: APP_WAITS_KIND,
  workspaceId: "w",
  recipientShareId: null,
  senderKind: null,
  senderLabel: null,
  title: `${appRoot} waits for you`,
  body,
  target: { path: appRoot },
  createdAtMs: 1,
  readAtMs: null,
  postedHere: true,
  ...more,
});
const open = vi.fn();
const start = (workspaceId = "w", sessionKey: string | null = "me") =>
  renderHook(
    ({ sessionKey }) => {
      const shell = useShellError(workspaceId, () => {});
      useAppWaitNotices({
        workspaceId,
        sessionKey,
        notices: useSentNotices(true).notices,
        place: "App access",
        open,
        report: shell.reportShellFailure,
        clear: shell.clearIdentity,
      });
      return shell;
    },
    {
      initialProps: { sessionKey },
      wrapper: ({ children }: { children: ReactNode }) => (
        <WorkspaceSessionProvider workspaceId={workspaceId}>{children}</WorkspaceSessionProvider>
      ),
    },
  );
type Started = ReturnType<typeof start>;
/** Each row's title and words, and whether its toast is up. */
const seen = ({ result }: Started) =>
  result.current.shellErrors.map(({ title, message, seen }) => [title, message, !seen]);
const settle = () => act(async () => undefined);

beforeEach(() => {
  rows = [];
  listeners.clear();
  window.dohcDesktop = api as unknown as typeof window.dohcDesktop;
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  delete window.dohcDesktop;
});

it("shows one toast and row for an app that waits, and opens its place", async () => {
  const view = start();
  await settle();
  expect(seen(view)).toEqual([]);
  rows = [row("board", "It asks to use Stock.")];
  await changed();
  await waitFor(() =>
    expect(seen(view)).toEqual([["board waits for you", "It asks to use Stock.", true]]),
  );
  await changed();
  expect(seen(view)).toHaveLength(1);
  const [error] = view.result.current.shellErrors;
  // Nothing failed, so it offers no report.
  expect(error).toMatchObject({
    tone: "warning",
    change: true,
    retry: null,
    action: { label: "App access" },
  });
  act(() => view.result.current.runShellErrorAction(error!.id));
  expect(open).toHaveBeenCalledExactlyOnceWith("board", undefined);
  // Opening it leaves the row. Main takes it away once nothing waits.
  expect(seen(view)).toEqual([["board waits for you", "It asks to use Stock.", false]]);
  rows = [];
  await changed();
  await waitFor(() => expect(seen(view)).toEqual([]));
});

it("shows a request it told of before a restart without another toast, and a new one with it", async () => {
  rows = [row("board", "It asks to use Stock.")];
  const before = start();
  await waitFor(() => expect(seen(before)).toHaveLength(1));
  before.unmount();
  const view = start();
  await waitFor(() =>
    expect(seen(view)).toEqual([["board waits for you", "It asks to use Stock.", false]]),
  );
  rows = [row("board", "It asks to use Prices.")];
  await changed();
  await waitFor(() =>
    expect(seen(view)).toEqual([["board waits for you", "It asks to use Prices.", true]]),
  );
});

it("keeps a row for each place an app waits, and opens that one", async () => {
  const link = { account: "me", grantId: "g1", live: null };
  const ana = { account: "me", grantId: "g2", live: null, reference: "r", canvas: "c" };
  const at = (share: string, sharedApp: NoticeRow["sharedApp"]) =>
    row("board", share, { target: { path: "board", share }, sharedApp });
  rows = [row("board", "itself"), at("link", link), at("g2", ana)];
  const view = start();
  await waitFor(() => expect(seen(view)).toHaveLength(3));
  const { shellErrors } = view.result.current;
  expect(shellErrors.map(({ message, action }) => [message, action?.label])).toEqual([
    ["itself", "App access"],
    ["link", "Publish app"],
    ["g2", "Manage apps"],
  ]);
  for (const { id } of shellErrors) act(() => view.result.current.runShellErrorAction(id));
  expect(open.mock.calls).toEqual([
    ["board", undefined],
    ["board", link],
    ["board", ana],
  ]);
  rows = rows.slice(0, 2);
  await changed();
  await waitFor(() => expect(seen(view)).toHaveLength(2));
});

it("takes a person's address off the screen the moment the account goes, though no new list loads", async () => {
  const sharedApp = { account: "me", grantId: "g", live: null, reference: "r", canvas: "c" };
  const target = { path: "board", share: "g" };
  rows = [row("board", "For ana@example.test.", { target, sharedApp }), row("own", "Its access.")];
  const view = start();
  await waitFor(() => expect(seen(view)).toHaveLength(2));
  await settle();
  api.listNotices.mockRejectedValue(new Error("The disk is full."));
  try {
    const own = [["own waits for you", "Its access.", expect.anything()]];
    for (const sessionKey of [null, "someone-else"]) {
      view.rerender({ sessionKey });
      expect(seen(view)).toEqual(own);
      await changed();
      expect(seen(view)).toEqual(own);
    }
    view.rerender({ sessionKey: "me" });
    // It comes back to its own account, without another toast.
    expect(seen(view)).toContainEqual(["board waits for you", "For ana@example.test.", false]);
  } finally {
    api.listNotices.mockImplementation(async () => ({ account: null, notices: rows }));
  }
});

it("shows only this workspace's apps, and nothing else in the list", async () => {
  rows = [
    row("other", "It asks to use Stock.", { workspaceId: "v" }),
    row("board", "It asks to use Stock."),
    row("note", "Something else.", { kind: "mention" }),
  ];
  const view = start();
  await waitFor(() => expect(seen(view)).toHaveLength(1));
  view.unmount();
  const other = start("v");
  await waitFor(() =>
    expect(seen(other)).toEqual([["other waits for you", "It asks to use Stock.", true]]),
  );
});

it("dismisses the request in main, and shows it again if main couldn't", async () => {
  rows = [row("board", "It asks to use Stock.")];
  const view = start();
  await waitFor(() => expect(api.markNotices).toHaveBeenCalledOnce());
  await settle();
  const dismiss = () =>
    act(async () => view.result.current.dismissShellError(view.result.current.shellErrors[0]!.id));
  api.markNotices.mockRejectedValueOnce(new Error("The disk is full."));
  await dismiss();
  await waitFor(() =>
    expect(seen(view)).toEqual([["board waits for you", "It asks to use Stock.", false]]),
  );
  await dismiss();
  await settle();
  expect(rows).toEqual([]);
  expect(seen(view)).toEqual([]);
});

it("brings back no row whose dismissal fails after it was settled, replaced or left behind", async () => {
  const late = async () => {
    rows = [row("board", "It asks to use Stock.")];
    const view = start();
    await waitFor(() => expect(seen(view)).toHaveLength(1));
    await settle();
    const answer = Promise.withResolvers<void>();
    api.markNotices.mockReturnValueOnce(answer.promise);
    act(() => view.result.current.dismissShellError(view.result.current.shellErrors[0]!.id));
    return { view, fail: () => act(async () => answer.reject(new Error("The disk is full."))) };
  };
  const settled = await late();
  rows = [];
  await changed();
  await settled.fail();
  expect(seen(settled.view)).toEqual([]);
  settled.view.unmount();

  const replaced = await late();
  rows = [row("board", "It asks to use Prices.")];
  await changed();
  await replaced.fail();
  expect(seen(replaced.view)).toEqual([["board waits for you", "It asks to use Prices.", true]]);
});

it("brings back no row in a view that is gone by the time its dismissal fails", async () => {
  rows = [row("board", "It asks to use Stock.")];
  const report = vi.fn();
  const notices = rows;
  const view = renderHook(() =>
    useAppWaitNotices({
      workspaceId: "w",
      notices,
      place: "Your apps",
      open,
      report,
      clear: vi.fn(),
    }),
  );
  await settle();
  api.markNotices.mockRejectedValueOnce(new Error("The disk is full."));
  report.mock.lastCall![0].onDismiss();
  view.unmount();
  await settle();
  expect(report).toHaveBeenCalledOnce();
});
