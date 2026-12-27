// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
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
it("copies each refused record without clearing its row or discarding it", async () => {
  const input = options();
  const { reportShellFailure, clearIdentity } = input;
  state.read.mockResolvedValue({ failures: [refused, { ...refused, checkpointId: "two" }] });
  render(<Harness {...input} />);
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
  showSuccessNotice: vi.fn(),
  showWarningNotice: vi.fn(),
  openHistory: vi.fn(),
  importedRecovery: vi.fn(async () => {}),
  workspaceId: "a",
  ready: true,
  reportShellFailure: vi.fn(),
  clearKind: vi.fn(),
  clearIdentity: vi.fn(),
});
it("clears a resolved import notice without losing an unrelated kept copy", async () => {
  const input = options();
  state.read.mockResolvedValueOnce({
    failures: [{ kind: "import", path: "", detail: "could not read" }, refused],
  });
  const view = render(<Harness {...input} />);
  await waitFor(() => expect(input.reportShellFailure).toHaveBeenCalledTimes(2));
  const unread = input.reportShellFailure.mock.calls[0]![0];
  expect(unread.identity).toBe("typing-import");
  expect(unread.target).toBeUndefined();
  state.read.mockResolvedValue({ failures: [refused] });
  view.rerender(<Harness {...input} ready={false} />);
  view.rerender(<Harness {...input} />);
  await waitFor(() => expect(input.reportShellFailure).toHaveBeenCalledTimes(3));
  expect(input.clearIdentity).toHaveBeenCalledExactlyOnceWith(unread.identity);
  expect(input.clearKind).not.toHaveBeenCalledWith("typing-import");
  expect(input.reportShellFailure.mock.calls[2]![0].identity).toBe("typing-import:one");
});

it("keeps discard available without offering a file target when the path is lost", async () => {
  const input = options();
  state.read.mockResolvedValue({ failures: [{ ...refused, path: "" }] });
  render(<Harness {...input} />);
  await waitFor(() => expect(input.reportShellFailure).toHaveBeenCalledOnce());
  const row = input.reportShellFailure.mock.calls[0]![0];
  expect(row.target).toBeUndefined();
  act(row.action.additional[0].run);
  expect(screen.getByRole("dialog").textContent).toContain("an unknown file");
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

it("reads again on the next activity after a failed read, and not on every status change", async () => {
  const input = options();
  state.read.mockRejectedValueOnce(new Error("not open yet"));
  render(<Harness {...input} />);
  await waitFor(() => expect(state.read).toHaveBeenCalledOnce());
  await act(async () => undefined);
  state.read.mockResolvedValue({ failures: [refused] });
  const status = { workspaceId: "a", chatChanged: true, paths: [] };
  act(() => state.listeners.forEach((listener) => listener(status)));
  await waitFor(() => expect(input.reportShellFailure).toHaveBeenCalledOnce());
  act(() => state.listeners.forEach((listener) => listener(status)));
  expect(state.read).toHaveBeenCalledTimes(2);
});
