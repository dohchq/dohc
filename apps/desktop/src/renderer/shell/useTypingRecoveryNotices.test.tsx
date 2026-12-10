// @vitest-environment jsdom
import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TypingRecoveryFailure } from "../../workspaces/outageTypingRecovery";
import { INVALID_AUTHOR_MESSAGE } from "../../workspaces/typingRecoveryWords";
import { useTypingRecoveryNotices } from "./useTypingRecoveryNotices";

const state = vi.hoisted(() => ({
  read: vi.fn<
    (input: { workspaceId: string; action: string }) => Promise<{
      failures: TypingRecoveryFailure[];
      outcome?: "copied" | "discarded" | "missing" | "imported" | "replayed" | "covered";
      momentId?: string | null;
    }>
  >(),
  listeners: new Set<(event: { workspaceId?: string; paths?: string[] }) => void>(),
}));
vi.mock("../bridge", () => ({
  bridge: () => ({
    typingRecovery: state.read,
    onWorkspaceActivity: (
      listener: (event: { workspaceId?: string; paths?: string[] }) => void,
    ) => {
      state.listeners.add(listener);
      return () => state.listeners.delete(listener);
    },
  }),
}));
afterEach(cleanup);
beforeEach(() => {
  state.read.mockReset().mockResolvedValue({ failures: [] });
  state.listeners.clear();
});
const noticeOptions = () => ({
  showSuccessNotice: vi.fn(),
  showWarningNotice: vi.fn(),
  openHistory: vi.fn(),
  importedRecovery: vi.fn(async () => {}),
});
const failure: TypingRecoveryFailure = { kind: "checkpoint", path: "note.md", detail: "disk full" };
const activity = (workspaceId?: string, paths?: string[]) =>
  act(() => {
    for (const listener of state.listeners) listener({ workspaceId, paths });
  });

it("ignores another workspace's activity and a late reply from the previous workspace", async () => {
  let resolve!: (reply: { failures: TypingRecoveryFailure[] }) => void;
  state.read.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const reportShellFailure = vi.fn();
  const clearKind = vi.fn();
  const hook = renderHook(
    ({ workspaceId }) =>
      useTypingRecoveryNotices({
        ...noticeOptions(),
        workspaceId,
        ready: true,
        reportShellFailure,
        clearKind,
        clearIdentity: vi.fn(),
      }),
    { initialProps: { workspaceId: "a" } },
  );
  activity("b");
  expect(state.read).toHaveBeenCalledTimes(1);
  hook.rerender({ workspaceId: "b" });
  await act(async () => {
    resolve({ failures: [failure] });
  });
  expect(reportShellFailure).not.toHaveBeenCalled();
  hook.unmount();
  expect(state.listeners.size).toBe(0);
});

it("copies each refused record without clearing its row or discarding it", async () => {
  const one = {
    kind: "import" as const,
    path: "note.md",
    detail: "invalid-author",
    reason: "invalid-author" as const,
    checkpointId: "one",
  };
  const two = { ...one, checkpointId: "two" };
  state.read.mockResolvedValue({ failures: [one, two] });
  const reportShellFailure = vi.fn();
  const clearIdentity = vi.fn();
  renderHook(() =>
    useTypingRecoveryNotices({
      ...noticeOptions(),
      workspaceId: "a",
      ready: true,
      reportShellFailure,
      clearKind: vi.fn(),
      clearIdentity,
    }),
  );
  await waitFor(() => expect(reportShellFailure).toHaveBeenCalledTimes(2));
  const row = reportShellFailure.mock.calls[0]![0];
  expect(row).toMatchObject({
    message: INVALID_AUTHOR_MESSAGE,
    identity: "typing-import:one",
    action: { label: "Copy your typing" },
  });
  expect(row.retry).toBeUndefined();
  act(() => row.action.run());
  await waitFor(() =>
    expect(state.read).toHaveBeenCalledWith({
      workspaceId: "a",
      action: "copy",
      checkpointId: "one",
    }),
  );
  expect(clearIdentity).not.toHaveBeenCalled();
  expect(state.read.mock.calls.some(([input]) => input.action === "discard")).toBe(false);
});

const refused: TypingRecoveryFailure = {
  kind: "import",
  path: "note.md",
  detail: "invalid-author",
  reason: "invalid-author",
  checkpointId: "one",
};
function Harness(props: Parameters<typeof useTypingRecoveryNotices>[0]) {
  return useTypingRecoveryNotices(props);
}
const options = () => ({
  ...noticeOptions(),
  workspaceId: "a",
  ready: true,
  reportShellFailure: vi.fn(),
  clearKind: vi.fn(),
  clearIdentity: vi.fn(),
});
it("asks once before Discard, keeps the copy on Cancel, and cancels on a workspace switch", async () => {
  const input = options();
  state.read.mockResolvedValue({ failures: [refused] });
  const user = userEvent.setup();
  const view = render(<Harness {...input} />);
  await waitFor(() => expect(input.reportShellFailure).toHaveBeenCalledOnce());
  const ask = input.reportShellFailure.mock.calls[0]![0].action.additional[0].run;
  act(ask);
  expect(screen.getByRole("dialog").textContent).toContain("This cannot be undone.");
  expect(state.read.mock.calls.some(([call]) => call.action === "discard")).toBe(false);
  await user.click(screen.getByTestId("typing-discard-cancel"));
  expect(screen.queryByRole("dialog")).toBeNull();
  act(ask);
  await user.click(screen.getByTestId("typing-discard-confirm"));
  await waitFor(() =>
    expect(state.read).toHaveBeenCalledWith({
      workspaceId: "a",
      action: "discard",
      checkpointId: "one",
    }),
  );
  act(ask);
  view.rerender(<Harness {...input} workspaceId="b" />);
  expect(screen.queryByRole("dialog")).toBeNull();
  state.read.mockClear();
  act(ask);
  expect(state.read).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).toBeNull();
});
