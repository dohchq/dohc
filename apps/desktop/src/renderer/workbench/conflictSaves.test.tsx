// @vitest-environment jsdom
// A question whose file is neither save offers each save and the file, says
// which is which, and never answers for texts that changed since.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WorkspaceVersionConflict } from "../../ipc/bridgeContract";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { formatDayClock } from "../time";
import { ConflictReviewDialog } from "./ConflictReviewDialog";

const MINE = 1_790_000_000_000;
const THEIRS = MINE + 3 * 60_000;

function joined(
  review: Partial<NonNullable<WorkspaceVersionConflict["review"]>> = {},
  currentText = "Ana's big suitcaseLaptop's small bag\n",
): WorkspaceVersionConflict {
  return {
    conflictId: "c-1",
    path: "Packing.md",
    sourceVersionId: "main",
    targetVersionId: "main",
    origin: "sync",
    contentKind: "text",
    currentText,
    incomingText: "Laptop's small bag\n",
    baseText: "Bag\n",
    waitingVersion: null,
    review: {
      id: "review-1",
      file: "joined",
      saves: [
        { id: "save-a", thisComputer: true, savedAtMs: MINE, text: "Ana's big suitcase\n" },
        { id: "save-b", thisComputer: false, savedAtMs: THEIRS, text: "Laptop's small bag\n" },
      ],
      ...review,
    },
  };
}

const bridgeMock = {
  listWorkspaceVersionConflicts: vi.fn(),
  listWorkspaceVersions: vi.fn(),
  resolveWorkspaceVersionConflict: vi.fn(),
  onWorkspaceActivity: vi.fn(),
};

beforeEach(() => {
  for (const mock of Object.values(bridgeMock)) mock.mockReset();
  bridgeMock.onWorkspaceActivity.mockReturnValue(() => {});
  bridgeMock.listWorkspaceVersions.mockResolvedValue({ versions: [], activeVersionId: "main" });
  bridgeMock.resolveWorkspaceVersionConflict.mockResolvedValue({
    conflicts: [],
    nextAfterConflictId: null,
  });
  vi.stubGlobal("dohcDesktop", bridgeMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const lists = (conflict: WorkspaceVersionConflict) =>
  bridgeMock.listWorkspaceVersionConflicts.mockResolvedValue({
    conflicts: [conflict],
    nextAfterConflictId: null,
  });

async function open(conflict: WorkspaceVersionConflict) {
  lists(conflict);
  render(
    <WorkspaceSessionProvider workspaceId="ws-1">
      <ConflictReviewDialog
        beginLineageOperation={async () => () => {}}
        workspaceId="ws-1"
        onWorkspaceStateChanged={() => {}}
        onClose={() => {}}
      />
    </WorkspaceSessionProvider>,
  );
  await screen.findByTestId("version-conflict");
}

/** Each choice as a screen reader names it: group, text and button. */
const choices = () =>
  screen
    .getAllByRole("group")
    .map((group) => [
      group.getAttribute("aria-label"),
      within(group).getByTestId("version-conflict-side-text").textContent,
      within(group).getByRole("button").textContent,
    ]);

it("offers each computer's save and the joined text, each under its own name", async () => {
  await open(joined());
  expect(choices()).toEqual([
    [
      `This computer · ${formatDayClock(MINE)}`,
      "Ana's big suitcase\n",
      "Keep this computer's save",
    ],
    [
      `Another computer · ${formatDayClock(THEIRS)}`,
      "Laptop's small bag\n",
      "Keep the other computer's save",
    ],
    ["Joined by dohc", "Ana's big suitcaseLaptop's small bag\n", "Keep the joined text"],
  ]);
  expect(screen.getByTestId("version-conflict-review").textContent).toBe(
    "dohc joined saves made apart, so this file is not what any computer saved. Both saves are in History.",
  );
});

it.each([
  ["Keep this computer's save", { kind: "keep-save", saveId: "save-a" }],
  ["Keep the other computer's save", { kind: "keep-save", saveId: "save-b" }],
  ["Keep the joined text", { kind: "keep-current" }],
])("answers %s with the review it was chosen from", async (name, resolution) => {
  await open(joined());
  fireEvent.click(screen.getByRole("button", { name }));
  await waitFor(() =>
    expect(bridgeMock.resolveWorkspaceVersionConflict).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      conflictId: "c-1",
      resolution,
      reviewId: "review-1",
    }),
  );
});

it("does not call a file someone edited since joined", async () => {
  await open(joined({ file: "edited" }, "One bag each\n"));
  expect(choices().at(-1)).toEqual(["Edited since", "One bag each\n", "Keep the edited text"]);
  expect(screen.getByTestId("version-conflict-review").textContent).toBe(
    "This file was edited after the question opened. Both saves are in History.",
  );
});

it("shows only the save it is certain of, and does not promise both", async () => {
  const saves = joined().review!.saves.slice(1);
  await open(joined({ saves }));
  expect(choices().map(([name]) => name)).toEqual([
    `Another computer · ${formatDayClock(THEIRS)}`,
    "Joined by dohc",
  ]);
  expect(screen.getByTestId("version-conflict-review").textContent).toBe(
    "dohc joined changes made apart in this file. It can't tell what each computer saved.",
  );
});

it("keeps today's two sides when the file is one of the saves", async () => {
  await open(joined({ file: "side" }, "Ana's big suitcase\n"));
  expect(choices().map(([name]) => name)).toEqual(["On this machine", "On your other machine"]);
  expect(screen.queryByTestId("version-conflict-review")).toBeNull();
});

it("replaces nothing from texts that changed since, and shows the new ones", async () => {
  await open(joined());
  bridgeMock.resolveWorkspaceVersionConflict.mockRejectedValue(
    new Error("DaemonRefusalError: conflict-stale-target"),
  );
  lists(joined({ id: "review-2", file: "edited" }, "One bag each\n"));
  fireEvent.click(screen.getByRole("button", { name: "Keep the joined text" }));
  expect((await screen.findByTestId("version-conflict-error")).textContent).toBe(
    "This file changed before your choice was applied, so nothing was replaced. Read it again, then choose.",
  );
  fireEvent.click(await screen.findByRole("button", { name: "Keep the edited text" }));
  await waitFor(() =>
    expect(bridgeMock.resolveWorkspaceVersionConflict).toHaveBeenLastCalledWith(
      expect.objectContaining({ reviewId: "review-2" }),
    ),
  );
});
