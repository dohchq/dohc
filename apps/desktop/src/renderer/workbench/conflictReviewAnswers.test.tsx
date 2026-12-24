// @vitest-environment jsdom
// A file can change again while its question is open. Each answer names the
// copies it was given to, so a newer one is never replaced unread.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WorkspaceVersionConflict } from "../../ipc/bridgeContract";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { ConflictReviewDialog } from "./ConflictReviewDialog";

const CHANGED =
  "This file changed before your choice was applied, so nothing was replaced. Read it again, then choose.";

const asked = (review: string, overrides: Partial<WorkspaceVersionConflict> = {}) => ({
  conflictId: "c-1",
  path: "notes.md",
  incomingPath: null,
  sourceVersionId: "main",
  targetVersionId: "main",
  origin: "sync",
  contentKind: "text",
  currentText: "Print 30.\n",
  incomingText: "Print 36.\n",
  baseText: null,
  waitingVersion: null,
  review: { id: review },
  ...overrides,
});

const bridge = {
  listWorkspaceVersionConflicts: vi.fn(),
  listWorkspaceVersions: vi.fn(),
  resolveWorkspaceVersionConflict: vi.fn(),
  onWorkspaceActivity: vi.fn(),
};

const lists = (conflict: ReturnType<typeof asked>) =>
  bridge.listWorkspaceVersionConflicts.mockResolvedValue({
    conflicts: [conflict],
    nextAfterConflictId: null,
  });

const refuses = () => {
  const stale = new Error("conflict-stale-target");
  stale.name = "DaemonRefusalError";
  bridge.resolveWorkspaceVersionConflict.mockRejectedValueOnce(stale);
};

const sent = () =>
  bridge.resolveWorkspaceVersionConflict.mock.calls.map(([request]) => request.reviewId);

beforeEach(() => {
  for (const mock of Object.values(bridge)) mock.mockReset();
  bridge.onWorkspaceActivity.mockReturnValue(() => {});
  bridge.listWorkspaceVersions.mockResolvedValue({
    versions: [{ id: "main", name: "Main", kind: "main", createdAtMs: 0, canMergeIntoMain: false }],
    activeVersionId: "main",
  });
  bridge.resolveWorkspaceVersionConflict.mockResolvedValue({
    conflicts: [],
    nextAfterConflictId: null,
  });
  vi.stubGlobal("dohcDesktop", bridge);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function open(conflict: ReturnType<typeof asked>) {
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

const press = (name: string) => fireEvent.click(screen.getByTestId(`version-conflict-${name}`));

it.each(["keep-current", "keep-incoming"])(
  "says the file changed, shows it, and sends the next %s for what it shows",
  async (choice) => {
    await open(asked("first"));
    refuses();
    lists(asked("second", { currentText: "Print 42.\n" }));
    press(choice);
    expect(await screen.findByText(/Print 42/)).toBeTruthy();
    expect(screen.getByTestId("version-conflict-error").textContent).toContain(CHANGED);

    press(choice);
    await waitFor(() => expect(sent()).toEqual(["first", "second"]));
  },
);

/** Lets a test tell the dialog that the file changed. */
function activity() {
  let tell!: (event: object) => void;
  bridge.onWorkspaceActivity.mockImplementation((listener: typeof tell) => {
    tell = listener;
    return () => {};
  });
  return () => tell({ workspaceId: "ws-1", paths: ["notes.md"], pathSetChanged: false });
}

it("sends a combined copy for the copies it was started from until it is refused", async () => {
  const changed = activity();
  await open(asked("first"));
  press("combine");
  fireEvent.change(screen.getByTestId("version-conflict-combined-input"), {
    target: { value: "Print 66.\n" },
  });

  lists(asked("second", { currentText: "Print 42.\n" }));
  changed();
  expect(await screen.findByText(/Print 42/)).toBeTruthy();
  refuses();
  press("apply-combined");
  expect(await screen.findByText(CHANGED)).toBeTruthy();

  press("apply-combined");
  await waitFor(() => expect(sent()).toEqual(["first", "second"]));
  expect(bridge.resolveWorkspaceVersionConflict.mock.lastCall?.[0].resolution).toEqual({
    kind: "keep-combined",
    text: "Print 66.\n",
  });
});

it("sends a refused combined copy for the first list after it, not for a later change", async () => {
  const changed = activity();
  await open(asked("first"));
  press("combine");
  // Something else refused it: the next list still shows the same copies.
  refuses();
  lists(asked("first"));
  const read = bridge.listWorkspaceVersionConflicts.mock.calls.length;
  press("apply-combined");
  expect(await screen.findByText(CHANGED)).toBeTruthy();
  await waitFor(() =>
    expect(bridge.listWorkspaceVersionConflicts.mock.calls.length).toBeGreaterThan(read),
  );

  lists(asked("second", { currentText: "Print 42.\n" }));
  changed();
  expect(await screen.findByText(/Print 42/)).toBeTruthy();
  press("apply-combined");
  await waitFor(() => expect(sent()).toEqual(["first", "first"]));
});

it("keeps what a person wrote when the question closes by itself", async () => {
  const changed = activity();
  await open(asked("first"));
  press("combine");
  fireEvent.change(screen.getByTestId("version-conflict-combined-input"), {
    target: { value: "Print 66.\n" },
  });

  bridge.listWorkspaceVersionConflicts.mockResolvedValue({
    conflicts: [],
    nextAfterConflictId: null,
  });
  changed();
  expect(await screen.findByText(/no longer asks about this file/)).toBeTruthy();
  expect(screen.getByDisplayValue(/Print 66/)).toBeTruthy();
  expect(screen.queryByTestId("version-conflict-apply-combined")).toBeNull();
});

it.each([true, false])("leaves no text behind once a choice is applied (%s)", async (typed) => {
  await open(asked("first"));
  press("combine");
  if (typed) {
    fireEvent.change(screen.getByTestId("version-conflict-combined-input"), {
      target: { value: "Print 66.\n" },
    });
  }
  press("apply-combined");
  expect(await screen.findByTestId("conflict-review-empty")).toBeTruthy();
  expect(screen.queryByTestId("version-conflict")).toBeNull();
});

it.each([
  [
    ["Orders/left.pdf", "Orders/right.pdf"],
    ["Orders/left.pdf", "Orders/right.pdf"],
  ],
  [
    ["Orders/left.md", "Orders/right.md"],
    ["Orders/left", "Orders/right"],
  ],
  // Without the endings these would look the same.
  [
    ["Orders/order.md", "Orders/order.markdown"],
    ["Orders/order.md", "Orders/order.markdown"],
  ],
])("names both files when the two computers have it at %j", async ([path, incomingPath], shown) => {
  await open(asked("first", { path, incomingPath }));
  expect(
    screen.getAllByTestId("version-conflict-side-path").map((line) => line.textContent),
  ).toEqual(shown);
});
