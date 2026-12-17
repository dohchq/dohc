// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProposalReviewDialog } from "./ProposalReviewDialog";

const bridgeMock = {
  readShareProposalChanges: vi.fn(),
  readShareProposalFileContent: vi.fn(),
  settleShareProposal: vi.fn(),
};

vi.mock("../bridge", () => ({
  bridge: () => bridgeMock,
}));

function changes(overrides: Record<string, unknown> = {}) {
  return {
    proposedByEmail: "friend@dohc.test",
    files: [fileRow()],
    ...overrides,
  };
}

// A metadata row. The review lists these; content arrives only when a row is
// opened.
function fileRow(overrides: Record<string, unknown> = {}) {
  return {
    opIndex: 0,
    path: "docs/plan.md",
    operation: "write",
    drifted: false,
    afterByteLength: 10,
    ...overrides,
  };
}

async function openFile(user: ReturnType<typeof userEvent.setup>, index = 0) {
  const toggles = await screen.findAllByTestId("proposal-review-file-toggle");
  await user.click(toggles[index]!);
}

beforeEach(() => {
  vi.resetAllMocks();
  bridgeMock.readShareProposalChanges.mockResolvedValue(changes());
  bridgeMock.readShareProposalFileContent.mockResolvedValue({
    currentText: "one\ntwo\n",
    incomingText: "one\nthree\n",
  });
  bridgeMock.settleShareProposal.mockResolvedValue({ state: "accepted" });
});

afterEach(() => {
  cleanup();
});

function Session({ children }: { children: ReactNode }) {
  return <WorkspaceSessionProvider workspaceId="ws-1">{children}</WorkspaceSessionProvider>;
}

function renderDialog(props: { proposalId?: string; onSettled?: () => void } = {}) {
  const onClose = vi.fn();
  const onSettled = props.onSettled ?? vi.fn();
  const view = render(
    <ProposalReviewDialog
      workspaceId="ws-1"
      proposalId={props.proposalId ?? "proposal-1"}
      onSettled={onSettled}
      onClose={onClose}
    />,
    { wrapper: Session },
  );
  return { ...view, onClose, onSettled };
}

describe("ProposalReviewDialog", () => {
  it("states a file it could not read, and keeps both decisions available", async () => {
    const user = userEvent.setup();
    bridgeMock.readShareProposalFileContent.mockRejectedValue(
      new Error("Error: dohc could not read that file."),
    );
    renderDialog();
    await screen.findByTestId("proposal-review-file");

    await openFile(user);

    expect((await screen.findByTestId("proposal-review-file-error")).textContent).toContain(
      "dohc could not read that file.",
    );
    expect(
      screen.getByTestId("proposal-review-decline").hasAttribute("disabled"),
      "one unreadable file that disables Decline leaves the granter unable to answer the rest",
    ).toBe(false);
    expect(screen.getByTestId("proposal-review-accept").hasAttribute("disabled")).toBe(false);

    bridgeMock.readShareProposalFileContent.mockResolvedValue({
      currentText: "one\n",
      incomingText: "two\n",
    });
    await openFile(user);
    await openFile(user);
    expect(
      (await screen.findByTestId("proposal-review-diff-lines")).textContent,
      "caching a failed read leaves a transient relay error looking permanent",
    ).toContain("two");
  });

  it("states drift on the file that drifted, and only on that file", async () => {
    bridgeMock.readShareProposalChanges.mockResolvedValue(
      changes({
        files: [
          fileRow({ drifted: true }),
          fileRow({
            opIndex: 1,
            path: "docs/notes.md",
            operation: "delete",
            afterByteLength: null,
          }),
        ],
      }),
    );
    renderDialog();

    const files = await screen.findAllByTestId("proposal-review-file");
    expect(files).toHaveLength(2);
    const drift = screen.getAllByTestId("proposal-review-drift");
    expect(
      drift.map((line) => line.textContent),
      "dropping the drift line hides that the granter's copy moved",
    ).toEqual(["This file changed since they sent it."]);
    expect(files[0]!.dataset.drifted).toBe("true");
    expect(files[1]!.dataset.drifted).toBeUndefined();
    expect(files[1]!.textContent).toContain("Removed");
    expect(screen.getByTestId("proposal-review-drift-summary").textContent).toBe(
      "1 file changed since they sent it. You will choose which copy to keep.",
    );
    expect(screen.getByTestId("proposal-review-accept").textContent).toBe("Accept 2 files");
  });

  it("accepts the whole submission", async () => {
    const user = userEvent.setup();
    const onSettled = vi.fn();
    const { onClose } = renderDialog({ onSettled });

    await user.click(await screen.findByTestId("proposal-review-accept"));
    await waitFor(() =>
      expect(bridgeMock.settleShareProposal).toHaveBeenCalledWith({
        workspaceId: "ws-1",
        proposalId: "proposal-1",
        decision: "accept",
      }),
    );
    expect(onSettled).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it("lets the owner accept individual files, refreshes remaining files, and groups new Collection files together", async () => {
    const user = userEvent.setup();
    const onSettled = vi.fn();
    bridgeMock.readShareProposalChanges
      .mockResolvedValueOnce(
        changes({
          files: [
            fileRow({ opIndex: 0, path: "docs/tasks/dataset.json", isNew: true }),
            fileRow({ opIndex: 1, path: "docs/tasks/schema.sql", isNew: true }),
            fileRow({ opIndex: 2, path: "docs/readme.md" }),
          ],
        }),
      )
      .mockResolvedValueOnce(
        changes({
          files: [
            fileRow({ opIndex: 0, path: "docs/tasks/dataset.json", isNew: true }),
            fileRow({ opIndex: 1, path: "docs/tasks/schema.sql", isNew: true }),
          ],
        }),
      );
    bridgeMock.settleShareProposal.mockResolvedValueOnce({ state: "open", remainingOps: 2 });

    const { onClose } = renderDialog({ onSettled });
    const checkboxes = await screen.findAllByTestId("proposal-review-file-select");
    expect(checkboxes).toHaveLength(3);
    expect(screen.getAllByTestId("proposal-review-collection-group")).toHaveLength(2);
    expect(screen.getByTestId("proposal-review-accept").textContent).toBe("Accept 3 files");

    // Unchecking one file of the new Collection unchecks both Collection files together.
    await user.click(checkboxes[0]!);
    expect((checkboxes[0] as HTMLInputElement).checked).toBe(false);
    expect((checkboxes[1] as HTMLInputElement).checked).toBe(false);
    expect((checkboxes[2] as HTMLInputElement).checked).toBe(true);
    expect(screen.getByTestId("proposal-review-accept").textContent).toBe("Accept 1 of 3 files");

    await user.click(screen.getByTestId("proposal-review-accept"));
    await waitFor(() =>
      expect(bridgeMock.settleShareProposal).toHaveBeenCalledWith({
        workspaceId: "ws-1",
        proposalId: "proposal-1",
        decision: "accept",
        opIndices: [2],
      }),
    );
    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getAllByTestId("proposal-review-file")).toHaveLength(2));
    expect(screen.getByTestId("proposal-review-decline").textContent).toBe("Decline all remaining");
  });

  it("keeps controls disabled while refreshing remaining files after a partial accept and collapses nested Collections", async () => {
    const user = userEvent.setup();
    let releaseRefresh!: () => void;
    bridgeMock.readShareProposalChanges
      .mockResolvedValueOnce(
        changes({
          files: [
            fileRow({ opIndex: 0, path: "docs/outer/collection.yaml", isNew: true }),
            fileRow({ opIndex: 1, path: "docs/outer/inner/dataset.json", isNew: true }),
            fileRow({ opIndex: 2, path: "docs/loose.md" }),
          ],
        }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseRefresh = () =>
              resolve(
                changes({
                  files: [
                    fileRow({ opIndex: 0, path: "docs/outer/collection.yaml", isNew: true }),
                    fileRow({ opIndex: 1, path: "docs/outer/inner/dataset.json", isNew: true }),
                  ],
                }),
              );
          }),
      );
    bridgeMock.settleShareProposal.mockResolvedValueOnce({ state: "open", remainingOps: 2 });

    renderDialog();
    const checkboxes = await screen.findAllByTestId("proposal-review-file-select");
    // Unchecking the nested inner Collection unchecks the outer Collection too (one disjoint group).
    await user.click(checkboxes[1]!);
    expect((checkboxes[0] as HTMLInputElement).checked).toBe(false);
    expect((checkboxes[1] as HTMLInputElement).checked).toBe(false);
    expect((checkboxes[2] as HTMLInputElement).checked).toBe(true);

    await user.click(screen.getByTestId("proposal-review-accept"));
    await waitFor(() => expect(releaseRefresh).toBeTypeOf("function"));
    // Controls remain disabled until the refreshed list lands.
    expect((screen.getByTestId("proposal-review-accept") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("proposal-review-decline") as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect((screen.getByTestId("proposal-review-later") as HTMLButtonElement).disabled).toBe(true);

    await act(async () => {
      releaseRefresh();
    });
    await waitFor(() => expect(screen.getAllByTestId("proposal-review-file")).toHaveLength(2));
    // Unchecked files stay unchecked across refreshes so Accept stays disabled
    // until the owner explicitly selects them, while Decline/Finish later re-enable.
    await waitFor(() =>
      expect((screen.getByTestId("proposal-review-decline") as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
    expect((screen.getByTestId("proposal-review-accept") as HTMLButtonElement).disabled).toBe(true);
    const refreshedBoxes = screen.getAllByTestId("proposal-review-file-select");
    expect((refreshedBoxes[0] as HTMLInputElement).checked).toBe(false);
    expect((refreshedBoxes[1] as HTMLInputElement).checked).toBe(false);
  });

  it("preserves deselected files across failure refreshes so retry never accepts excluded files", async () => {
    const user = userEvent.setup();
    const makeTwoFiles = () =>
      changes({
        files: [
          fileRow({ opIndex: 0, path: "docs/a.md" }),
          fileRow({ opIndex: 1, path: "docs/b.md" }),
        ],
      });
    bridgeMock.readShareProposalChanges
      .mockResolvedValueOnce(makeTwoFiles())
      .mockResolvedValueOnce(makeTwoFiles())
      .mockResolvedValueOnce(changes({ files: [fileRow({ opIndex: 1, path: "docs/b.md" })] }));
    bridgeMock.settleShareProposal
      .mockRejectedValueOnce(new Error("Temporary conflict"))
      .mockRejectedValueOnce(new Error("Network dropped"));

    renderDialog();
    const boxes = await screen.findAllByTestId("proposal-review-file-select");
    // Uncheck B so only A is selected.
    await user.click(boxes[1]!);
    expect(screen.getByTestId("proposal-review-accept").textContent).toBe("Accept 1 of 2 files");

    // 1. Refusal refreshes the list, B stays unchecked, and retrying submits only A.
    await user.click(screen.getByTestId("proposal-review-accept"));
    expect((await screen.findByTestId("proposal-review-error")).textContent).toBe(
      "Temporary conflict",
    );
    await waitFor(() => expect(bridgeMock.readShareProposalChanges).toHaveBeenCalledTimes(2));
    const afterRefusal = screen.getAllByTestId("proposal-review-file-select");
    expect((afterRefusal[0] as HTMLInputElement).checked).toBe(true);
    expect((afterRefusal[1] as HTMLInputElement).checked).toBe(false);

    // 2. Retry drops after A committed on the server -> refresh leaves only excluded B -> Accept disabled.
    await user.click(screen.getByTestId("proposal-review-accept"));
    await waitFor(() =>
      expect(bridgeMock.settleShareProposal).toHaveBeenLastCalledWith({
        workspaceId: "ws-1",
        proposalId: "proposal-1",
        decision: "accept",
        opIndices: [0],
      }),
    );
    await waitFor(() => expect(screen.getAllByTestId("proposal-review-file")).toHaveLength(1));
    expect((screen.getByTestId("proposal-review-accept") as HTMLButtonElement).disabled).toBe(true);
    // And the checkbox stays reachable so the owner can explicitly opt back in to B.
    const remainingBox = screen.getByTestId("proposal-review-file-select") as HTMLInputElement;
    expect(remainingBox.checked).toBe(false);
    await user.click(remainingBox);
    expect((screen.getByTestId("proposal-review-accept") as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it("states a refused decision instead of closing over it", async () => {
    const user = userEvent.setup();
    bridgeMock.settleShareProposal.mockRejectedValue(
      new Error(
        "Error invoking remote method 'desktop:settle-share-proposal': Error: This share was ended.",
      ),
    );
    const { onClose } = renderDialog();

    await user.click(await screen.findByTestId("proposal-review-accept"));
    expect((await screen.findByTestId("proposal-review-error")).textContent).toBe(
      "This share was ended.",
    );
    expect(onClose).not.toHaveBeenCalled();
  });

  it("drops an answer that belongs to a replaced window", async () => {
    let releaseFirst: (() => void) | null = null;
    bridgeMock.readShareProposalChanges.mockImplementation(
      async () =>
        await new Promise((resolve) => {
          if (releaseFirst === null) {
            releaseFirst = () => resolve(changes({ proposedByEmail: "stale@dohc.test" }));
            return;
          }
          resolve(changes({ proposedByEmail: "current@dohc.test" }));
        }),
    );

    const { rerender } = renderDialog();
    await waitFor(() => expect(releaseFirst).not.toBeNull());
    rerender(
      <ProposalReviewDialog
        workspaceId="ws-1"
        proposalId="proposal-2"
        onSettled={() => {}}
        onClose={() => {}}
      />,
    );
    expect((await screen.findByRole("dialog")).textContent).toContain(
      "Changes from current@dohc.test",
    );

    // Let the retired answer settle all the way through, so the assertion
    // below sees what it would have painted.
    releaseFirst!();
    for (let flush = 0; flush < 4; flush += 1) {
      await act(async () => {});
    }
    expect(
      screen.getByRole("dialog").textContent,
      "dropping the liveness token repaints a replaced window",
    ).not.toContain("stale@dohc.test");
    expect(screen.getByRole("dialog").textContent).toContain("Changes from current@dohc.test");
  });
});
