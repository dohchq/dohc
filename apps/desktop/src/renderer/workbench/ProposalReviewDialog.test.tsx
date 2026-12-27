// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProposalFileLiveError, ipcWireError } from "../../ipc/errorWords";
import { ProposalReviewDialog } from "./ProposalReviewDialog";

const bridgeMock = {
  readShareProposalChanges: vi.fn(),
  readShareProposalFileContent: vi.fn(),
  settleShareProposal: vi.fn(),
  stopOwnerLiveDocument: vi.fn(),
};

// The refusal as the window gets it: main's error through Electron's one string.
function liveRefusal(files: { objectId: string; path: string }[]): Error {
  const relayWords = `dohc could not accept these changes because ${files[0]!.path} is being edited live. Stop live editing for it with dohc document stop, or ask your agent to, then accept them.`;
  const wire = ipcWireError(new ProposalFileLiveError(relayWords, files));
  return new Error(`Error invoking remote method 'desktop:settle-share-proposal': ${String(wire)}`);
}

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

function renderDialog() {
  const onClose = vi.fn();
  render(
    <ProposalReviewDialog
      workspaceId="ws-1"
      proposalId="proposal-1"
      onSettled={() => {}}
      onClose={onClose}
    />,
    { wrapper: Session },
  );
  return { onClose };
}

describe("ProposalReviewDialog", () => {
  it("retries an unreadable row on reopen and keeps a successful read", async () => {
    const user = userEvent.setup();
    const read = bridgeMock.readShareProposalFileContent;
    read.mockRejectedValueOnce(new Error("Unavailable"));
    bridgeMock.readShareProposalChanges.mockResolvedValue(changes({ files: [fileRow()] }));
    renderDialog();
    const toggle = await screen.findByTestId("proposal-review-file-toggle");
    expect(read).not.toHaveBeenCalled();
    await user.click(toggle);
    await screen.findByTestId("proposal-review-file-error");
    await user.click(toggle);
    await user.click(toggle);
    await waitFor(() => expect(screen.queryByTestId("proposal-review-file-error")).toBeNull());
    expect(read).toHaveBeenCalledTimes(2);
    await user.click(toggle);
    await user.click(toggle);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("can review another proposal while the first decision is in flight", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const decision = Promise.withResolvers<{ state: "accepted" }>();
    bridgeMock.settleShareProposal.mockReturnValueOnce(decision.promise);
    const review = (proposalId: string) => (
      <ProposalReviewDialog
        workspaceId="ws-1"
        proposalId={proposalId}
        onSettled={() => {}}
        onClose={onClose}
      />
    );
    const view = render(review("proposal-1"), { wrapper: Session });
    await user.click(await screen.findByTestId("proposal-review-accept"));
    expect(bridgeMock.settleShareProposal).toHaveBeenCalledOnce();
    view.rerender(review("proposal-2"));
    const accept = await screen.findByTestId("proposal-review-accept");
    await act(async () => decision.resolve({ state: "accepted" }));
    expect(onClose).not.toHaveBeenCalled();
    expect((accept as HTMLButtonElement).disabled).toBe(false);
    await user.click(accept);
    expect(bridgeMock.settleShareProposal).toHaveBeenLastCalledWith({
      workspaceId: "ws-1",
      proposalId: "proposal-2",
      decision: "accept",
    });
  });

  it("says an offered app is an app, what it asks for, and that accepting doesn't run it", async () => {
    bridgeMock.readShareProposalChanges.mockResolvedValue(
      changes({
        files: [
          fileRow({ path: "canvas/trip/app.publish.json" }),
          fileRow({ opIndex: 1, path: "canvas/trip/main.ts" }),
          fileRow({ opIndex: 2, path: "canvas/odd/app.publish.json" }),
        ],
        apps: [
          {
            folder: "canvas/trip",
            lists: ["Trips", "Stays", "Food", "Costs", "Guests", null],
            more: true,
          },
          { folder: "canvas/odd", lists: null },
        ],
      }),
    );
    renderDialog();
    const [trip, odd] = await screen.findAllByTestId("proposal-review-app");
    expect(trip!.textContent).toContain(
      "trip is an app. It asks to use Trips, Stays, Food, Costs and Guests. It asks for a list that dohc can’t find here. It also asks for access beyond your lists",
    );
    expect(trip!.textContent).toContain("can’t run or use your data until you review it");
    expect(trip!.textContent).not.toContain("left out");
    expect(odd!.textContent).toContain("can’t say which lists it asks for");

    // What it says about accepting follows the files the owner selected.
    const user = userEvent.setup();
    await user.click(screen.getByRole("checkbox", { name: "Select canvas/trip/main.ts" }));
    expect(trip!.textContent).toContain("You’ve left out one of its files, so it may not work.");
    await user.click(screen.getByRole("checkbox", { name: "Select canvas/odd/app.publish.json" }));
    expect(odd!.textContent).toContain("accepting won’t add it");
    expect(odd!.textContent).not.toContain("Accepting adds its files");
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

  it("offers Stop live editing when Accept is refused for a file edited live, then Accept again", async () => {
    const user = userEvent.setup();
    bridgeMock.settleShareProposal
      .mockRejectedValueOnce(liveRefusal([{ objectId: "object-plan", path: "docs/plan.md" }]))
      .mockResolvedValueOnce({ state: "accepted" });
    let stop: (value: { keptEdits: "none" }) => void = () => undefined;
    bridgeMock.stopOwnerLiveDocument.mockReturnValue(new Promise((resolve) => (stop = resolve)));
    const { onClose } = renderDialog();

    await user.click(await screen.findByTestId("proposal-review-accept"));
    const refusal = await screen.findByTestId("proposal-review-live");
    expect(refusal.textContent).toContain(
      "dohc could not accept these changes because docs/plan.md is being edited live. Stopping live editing ends it for everyone editing docs/plan.md. Stop it, then accept them.",
    );
    expect(screen.queryByTestId("proposal-review-error")).toBeNull();

    await user.click(screen.getByTestId("proposal-review-stop-live"));
    expect(screen.getByTestId("proposal-review-stop-live").textContent).toBe("Stopping…");
    expect((screen.getByTestId("proposal-review-accept") as HTMLButtonElement).disabled).toBe(true);
    expect(bridgeMock.stopOwnerLiveDocument).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      path: "docs/plan.md",
      objectId: "object-plan",
    });
    await act(async () => stop({ keptEdits: "none" }));
    expect((await screen.findByTestId("proposal-review-live-stopped")).textContent).toBe(
      "Live editing stopped for docs/plan.md. Accept the changes again. Others can't edit it live until you resume it with dohc document resume.",
    );
    expect(screen.queryByTestId("proposal-review-live")).toBeNull();

    await user.click(screen.getByTestId("proposal-review-accept"));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(bridgeMock.settleShareProposal).toHaveBeenCalledTimes(2);
  });
});
