// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  EngineMomentDetailRecord,
  HistoryPolicyUnreadableResult,
} from "../../ipc/bridgeContract";
import { EngineMomentDiffPage } from "./EngineMomentDiffPage";
import {
  HistoryHiddenState,
  historyHiddenWords,
  restoreRulesUnreadableWords,
} from "./HistoryPolicyStates";
import { momentDiffTabPath } from "./workbenchState";

const noop = () => {};
const PARSER = "visibility.toml: TOML parse error at line 3, column 9";
const hidden: HistoryPolicyUnreadableResult = {
  status: "policy-unreadable",
  unreadable: [".dohc/visibility.toml"],
  policyErrors: [PARSER],
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("History hidden by its rules", () => {
  it("names what dohc can't read and what to do", () => {
    expect(historyHiddenWords([".dohc/visibility.toml"])).toBe(
      "dohc cannot read .dohc/visibility.toml, so History is hidden. Fix the file.",
    );
    expect(historyHiddenWords([".dohc/files.toml", ".dohc/visibility.toml"])).toBe(
      "dohc cannot read .dohc/files.toml and .dohc/visibility.toml, so History is hidden. Fix the files.",
    );
    expect(historyHiddenWords([".dohc"])).toBe(
      "dohc cannot read this workspace's .dohc folder, so History is hidden. Fix the folder.",
    );
    expect(restoreRulesUnreadableWords([".dohc/visibility.toml"])).toBe(
      "dohc could not restore this file because it cannot read .dohc/visibility.toml. Fix the file.",
    );
    expect(restoreRulesUnreadableWords([".dohc"])).toBe(
      "dohc could not restore this file because it cannot read this workspace's .dohc folder. Fix the folder.",
    );
  });
});

describe("the file each rules panel opens", () => {
  const buttons = () =>
    screen
      .getAllByRole("button")
      .map((button) => button.getAttribute("aria-label") ?? button.textContent);

  it.each([
    [[".dohc/visibility.toml"], ".dohc/visibility.toml", "Open visibility.toml"],
    [[".dohc/files.toml"], ".dohc/files.toml", "Open files.toml"],
    [[".dohc/files.toml", ".dohc/visibility.toml"], ".dohc/files.toml", "Open files.toml"],
  ] as const)(
    "hidden by %j: opens %s first, then reads again on Try again",
    async (unreadable, file, label) => {
      const user = userEvent.setup();
      const onOpenFile = vi.fn();
      const onRetry = vi.fn();
      render(
        <HistoryHiddenState
          testId="history-policy-hidden"
          result={{ ...hidden, unreadable: [...unreadable] }}
          onOpenFile={onOpenFile}
          onRetry={onRetry}
        />,
      );
      expect(buttons()).toEqual([label, "Try again", "Copy details"]);
      await user.click(screen.getByRole("button", { name: label }));
      expect(onOpenFile).toHaveBeenCalledExactlyOnceWith(file);
      expect(onRetry).not.toHaveBeenCalled();
      await user.click(screen.getByRole("button", { name: "Try again" }));
      expect(onRetry).toHaveBeenCalledOnce();
      expect(onOpenFile).toHaveBeenCalledOnce();
    },
  );
});

function moment(): EngineMomentDetailRecord {
  return {
    id: "m-1",
    versionId: "main",
    path: "notes/plan.md",
    recordedAtMs: 100,
    operation: "write",
    origin: "local-file",
    beforeText: "one\n",
    afterText: "two\n",
  };
}

type PageProps = Parameters<typeof EngineMomentDiffPage>[0];
type Mock = ReturnType<typeof vi.fn>;

function renderPage(readEngineMoment: Mock, restoreEngineMomentFile: Mock = vi.fn()) {
  vi.stubGlobal("dohcDesktop", { readEngineMoment, restoreEngineMomentFile });
  const calls = {
    onPathResolved: vi.fn(),
    onOpenRulesFile: vi.fn(),
    onError: vi.fn(),
    onSettled: vi.fn(),
    onReopenRestore: vi.fn(),
    onRestoreRequestTaken: vi.fn(),
  };
  let props: PageProps = {
    workspaceId: "ws-1",
    tabPath: momentDiffTabPath("m-1"),
    onBeforeRestore: async () => noop,
    onOpenFile: noop,
    registerActiveUndo: noop,
    onRestored: noop,
    onStopAndRestore: noop,
    historyAnswer: { answer: 1 },
    restoreRequested: false,
    ...calls,
  };
  const view = render(<EngineMomentDiffPage {...props} />);
  const update = (next: Partial<PageProps>) => {
    props = { ...props, ...next };
    view.rerender(<EngineMomentDiffPage {...props} />);
  };
  return { ...calls, update };
}

describe("a History diff the rules hide", () => {
  it("shows the hidden state and reads again on Try again", async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce({ ...hidden, moment: null })
      .mockResolvedValue({ moment: moment() });
    const page = renderPage(read);
    const state = await screen.findByTestId("engine-diff-hidden");
    expect(state.textContent).not.toContain("TOML parse error");
    fireEvent.click(screen.getByRole("button", { name: "Open visibility.toml" }));
    expect(page.onOpenRulesFile).toHaveBeenCalledExactlyOnceWith(".dohc/visibility.toml");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByTestId("engine-diff-lines")).toBeTruthy();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("restores again on Try again after a fresh read, and offers Undo restore after it", async () => {
    const refused = new Error(
      `Error invoking remote method 'desktop:restore-engine-moment-file': RestorePolicyRefusalError [policy-unreadable]: .dohc/visibility.toml: ${PARSER}`,
    );
    const restore = vi
      .fn()
      .mockRejectedValueOnce(refused)
      .mockResolvedValue({ restored: "text", restoredMomentId: "restore-1" });
    const read = vi.fn().mockResolvedValue({ moment: moment() });
    const page = renderPage(read, restore);
    await screen.findByTestId("engine-diff-lines");
    await act(async () => {
      fireEvent.click(screen.getByTestId("engine-diff-restore-file"));
    });
    expect(page.onError).toHaveBeenCalledWith(
      "dohc could not restore notes/plan.md.",
      refused,
      expect.any(Function),
      "history-restore:notes/plan.md",
      "notes/plan.md",
    );
    expect(screen.queryByTestId("engine-diff-restore-status")).toBeNull();
    expect(screen.getByTestId("engine-moment-diff-page").textContent).not.toContain(
      "TOML parse error",
    );

    (page.onError.mock.calls[0]![2] as () => void)();
    expect(page.onReopenRestore).toHaveBeenCalledWith("m-1", "notes/plan.md");
    expect(restore).toHaveBeenCalledOnce();

    page.update({ restoreRequested: true });
    await waitFor(() => expect(restore).toHaveBeenCalledTimes(2));
    expect(read).toHaveBeenCalledTimes(2);
    expect(page.onRestoreRequestTaken).toHaveBeenCalledOnce();
    page.update({ restoreRequested: false });
    await screen.findByTestId("engine-diff-restore-status");
    expect(restore).toHaveBeenCalledTimes(2);
    expect(page.onSettled).toHaveBeenCalledWith("history-restore:notes/plan.md");
    expect(screen.getByTestId("engine-diff-restore-status").textContent).toBe(
      "Restored the earlier state. Undo restore is available here.",
    );
    expect(screen.getByTestId("engine-diff-undo-restore")).toBeTruthy();
  });

  it("runs a retried Undo again directly", async () => {
    const restore = vi
      .fn()
      .mockResolvedValueOnce({ restored: "text", restoredMomentId: "restore-1" })
      .mockRejectedValueOnce(new Error("dohc is busy."))
      .mockResolvedValue({ restored: "text", restoredMomentId: "undo-1" });
    const page = renderPage(vi.fn().mockResolvedValue({ moment: moment() }), restore);
    await screen.findByTestId("engine-diff-lines");
    await act(async () => {
      fireEvent.click(screen.getByTestId("engine-diff-restore-file"));
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("engine-diff-undo-restore"));
    });
    expect(page.onError).toHaveBeenCalledWith(
      "dohc could not undo the restore of notes/plan.md.",
      expect.any(Error),
      expect.any(Function),
      "history-restore:notes/plan.md",
      "notes/plan.md",
    );
    await act(async () => {
      (page.onError.mock.calls[0]![2] as () => void)();
    });
    expect(restore).toHaveBeenCalledTimes(3);
    expect(restore).toHaveBeenLastCalledWith({ workspaceId: "ws-1", momentId: "restore-1" });
    expect(page.onReopenRestore).not.toHaveBeenCalled();
    expect(screen.getByTestId("engine-diff-restore-status").textContent).toBe(
      "Undid the restore. This was recorded in History.",
    );
  });
});
