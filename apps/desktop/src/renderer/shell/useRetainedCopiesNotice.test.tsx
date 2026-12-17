// @vitest-environment jsdom
import {
  act,
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  DeleteRetainedCopiesResult,
  ListRetainedCopiesResult,
  RetainedCopiesSummary,
} from "../../ipc/bridgeContract";
import {
  RETAINED_COPIES_NOTICE_BYTES,
  forgetRetainedCopiesNoticesForTests,
  useRetainedCopiesNotice,
} from "./useRetainedCopiesNotice";
import { useShellError } from "./useShellError";

configure({ asyncUtilTimeout: 10_000 });
vi.setConfig({ testTimeout: 20_000 });

const MB = 1024 * 1024;
const above: RetainedCopiesSummary = { count: 1200, bytes: RETAINED_COPIES_NOTICE_BYTES + 44 * MB };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function harness(initial: { workspaceId: string; summary: RetainedCopiesSummary | undefined }) {
  const bridge = {
    listRetainedCopies: vi.fn(
      async (_: { workspaceId: string }): Promise<ListRetainedCopiesResult> => ({
        copies: [
          { id: 3, revision: 10 },
          { id: 4, revision: 11 },
        ],
        more: false,
        total: { count: 2, bytes: 2 * 200 * MB },
      }),
    ),
    deleteRetainedCopies: vi.fn(
      async (_: {
        workspaceId: string;
        copies: { id: number; revision: number }[];
        acceptLateWriteRisk: true;
      }): Promise<DeleteRetainedCopiesResult> => ({
        deleted: 2,
        skipped: 0,
        failed: 0,
        remaining: { count: 0, bytes: 0 },
      }),
    ),
  };
  vi.stubGlobal("dohcDesktop", bridge);
  const shell: { current: ReturnType<typeof useShellError> | null } = { current: null };
  function Shell(props: { workspaceId: string; summary: RetainedCopiesSummary | undefined }) {
    const errors = useShellError(props.workspaceId);
    shell.current = errors;
    const notice = useRetainedCopiesNotice({
      workspaceId: props.workspaceId,
      workspaceName: props.workspaceId === "ws-a" ? "Notes" : "Trips",
      summary: props.summary,
      show: errors.showRetainedCopies,
      showDone: errors.showSuccessNotice,
      report: errors.reportShellFailure,
      reportError: errors.reportShellError,
    });
    return <>{notice}</>;
  }
  const rendered = render(<Shell {...initial} />);
  return {
    bridge,
    rerender: (next: { workspaceId: string; summary: RetainedCopiesSummary | undefined }) =>
      rendered.rerender(<Shell {...next} />),
    errors: () => shell.current!.shellErrors,
    row: () => shell.current!.shellErrors.find((error) => error.kind === "retained-copies"),
    run: (id: string) => act(() => shell.current!.runShellErrorAction(id)),
    dismiss: (id: string) => act(() => shell.current!.dismissShellError(id)),
  };
}

beforeEach(() => {
  localStorage.clear();
  forgetRetainedCopiesNoticesForTests();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("useRetainedCopiesNotice", () => {
  it("lists the copies, asks, and deletes only what the person confirmed", async () => {
    const h = harness({ workspaceId: "ws-a", summary: above });
    h.run(h.row()!.id);
    const dialog = await screen.findByTestId("retained-copies-confirm");
    expect(dialog.textContent).toContain("Delete 2 old file copies from Notes?");
    expect(dialog.textContent).toContain("Close other programs using this workspace first.");
    expect(dialog.textContent).toContain("This cannot be undone.");
    fireEvent.click(screen.getByTestId("retained-copies-cancel"));
    expect(screen.queryByTestId("retained-copies-confirm")).toBeNull();
    expect(h.bridge.deleteRetainedCopies).not.toHaveBeenCalled();

    h.run(h.row()!.id);
    fireEvent.click(await screen.findByTestId("retained-copies-delete"));
    await waitFor(() => expect(h.errors().some((error) => error.tone === "success")).toBe(true));
    expect(h.bridge.deleteRetainedCopies).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "ws-a",
      copies: [
        { id: 3, revision: 10 },
        { id: 4, revision: 11 },
      ],
      acceptLateWriteRisk: true,
    });
    expect(h.errors().find((error) => error.tone === "success")?.message).toBe(
      "Deleted 2 old file copies",
    );
    expect(h.row()).toBeUndefined();
  });

  it("closes the question and stops deleting when the window changes workspaces", async () => {
    const h = harness({ workspaceId: "ws-a", summary: above });
    h.run(h.row()!.id);
    await screen.findByTestId("retained-copies-confirm");
    h.rerender({ workspaceId: "ws-b", summary: undefined });
    expect(screen.queryByTestId("retained-copies-confirm")).toBeNull();

    h.rerender({ workspaceId: "ws-a", summary: above });
    const copies = Array.from({ length: 150 }, (_, id) => ({ id, revision: 1 }));
    h.bridge.listRetainedCopies.mockResolvedValueOnce({ copies, more: false, total: above });
    const first = deferred<DeleteRetainedCopiesResult>();
    h.bridge.deleteRetainedCopies.mockReturnValueOnce(first.promise);
    h.run(h.row()!.id);
    fireEvent.click(await screen.findByTestId("retained-copies-delete"));
    await waitFor(() => expect(h.bridge.deleteRetainedCopies).toHaveBeenCalledOnce());
    h.rerender({ workspaceId: "ws-b", summary: undefined });
    await act(async () => first.resolve({ deleted: 100, skipped: 0, failed: 0, remaining: above }));
    expect(h.bridge.deleteRetainedCopies).toHaveBeenCalledOnce();
    expect(h.errors()).toEqual([]);
  });
});
