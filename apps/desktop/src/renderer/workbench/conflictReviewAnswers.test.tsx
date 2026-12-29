// @vitest-environment jsdom
// A file can change again while its question is open. Each answer names the
// copies it was given to, so a newer one is never replaced unread.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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

const onOpenHistory = vi.fn();

function show(onClose = () => {}) {
  render(
    <WorkspaceSessionProvider workspaceId="ws-1">
      <ConflictReviewDialog
        beginLineageOperation={async () => () => {}}
        workspaceId="ws-1"
        onWorkspaceStateChanged={() => {}}
        onOpenHistory={onOpenHistory}
        onClose={onClose}
      />
    </WorkspaceSessionProvider>,
  );
  return screen.findByTestId("version-conflict");
}

async function open(conflict: ReturnType<typeof asked>) {
  lists(conflict);
  await show();
}

const press = (name: string) => fireEvent.click(screen.getByTestId(`version-conflict-${name}`));

it("keeps hand-combined text on Finish later unless the person discards it", async () => {
  const close = vi.fn();
  lists(asked("first"));
  await show(close);
  press("combine");
  fireEvent.change(screen.getByRole("textbox", { name: "Combined copy" }), {
    target: { value: "Print 66. Keep the first proof." },
  });
  press("toggle");
  const finish = screen.getByRole("button", { name: "Finish later" });
  fireEvent.click(finish);
  expect(close).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Keep reviewing" }));
  press("toggle");
  expect(screen.getByDisplayValue("Print 66. Keep the first proof.")).toBeTruthy();

  fireEvent.click(finish);
  fireEvent.click(screen.getByRole("button", { name: "Discard edits" }));
  expect(close).toHaveBeenCalledTimes(1);
  expect(bridge.resolveWorkspaceVersionConflict).not.toHaveBeenCalled();
});

it("closes immediately after undoing the only change to a CRLF copy", async () => {
  const close = vi.fn();
  const conflict = asked("first", { incomingText: "Print 36.\r\n" });
  lists(conflict);
  await show(close);
  press("combine");
  const input = screen.getByRole("textbox", { name: "Combined copy" });
  fireEvent.change(input, { target: { value: "Print 66." } });
  fireEvent.change(input, { target: { value: "Print 36.\n" } });
  fireEvent.click(screen.getByRole("button", { name: "Finish later" }));
  expect(close).toHaveBeenCalledTimes(1);
});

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

it("leads to a note's versions in History", async () => {
  await open(asked("first"));
  expect(screen.getByTestId("version-conflict-own-text").textContent).toContain(
    "Your own text from before is in History.",
  );
  press("open-history");
  expect(onOpenHistory).toHaveBeenCalledWith("notes.md");
});

it("says nothing about History for a file that isn't a note", async () => {
  await open(asked("first", { path: "notes.txt" }));
  expect(screen.queryByTestId("version-conflict-own-text")).toBeNull();
});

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
  const finish = screen.getByRole("button", { name: "Finish later" }) as HTMLButtonElement;
  press("apply-combined");
  expect(finish.disabled).toBe(true);
  expect(await screen.findByText(CHANGED)).toBeTruthy();
  await waitFor(() => expect(finish.disabled).toBe(false));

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
  const close = vi.fn();
  lists(asked("first"));
  await show(close);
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
  fireEvent.click(screen.getByRole("button", { name: "Done" }));
  expect(close).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Discard edits" })).toBeTruthy();
  expect(screen.queryByText(/review unresolved files again/)).toBeNull();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.queryByRole("button", { name: "Discard edits" })).toBeNull();
  expect(screen.getByDisplayValue(/Print 66/)).toBeTruthy();
});

it.each(["still asked about", "closed"])(
  "reads on after another answer to learn if the file being written about is %s",
  async (outcome) => {
    const other = asked("other", { conflictId: "c-0", path: "other.md" });
    const between = asked("between", { conflictId: "c-05", path: "between.md" });
    const written = asked("first");
    bridge.listWorkspaceVersionConflicts.mockImplementation(async ({ afterConflictId }) =>
      afterConflictId === undefined
        ? { conflicts: [other], nextAfterConflictId: "c-0" }
        : { conflicts: [written], nextAfterConflictId: null },
    );
    await show();
    fireEvent.click(screen.getByTestId("conflict-list-show-more"));
    await waitFor(() => expect(screen.getAllByTestId("version-conflict")).toHaveLength(2));
    const expand = (path: string) => {
      const card = within(screen.getByRole("region", { name: `Conflict in ${path}` }));
      const toggle = card.getByTestId("version-conflict-toggle");
      if (toggle.getAttribute("aria-expanded") === "false") fireEvent.click(toggle);
    };
    expand("notes.md");
    press("combine");
    fireEvent.change(screen.getByTestId("version-conflict-combined-input"), {
      target: { value: "Print 66.\n" },
    });

    let answerNextPage!: (page: object) => void;
    bridge.listWorkspaceVersionConflicts.mockReturnValue(
      new Promise((resolve) => {
        answerNextPage = resolve;
      }),
    );
    bridge.resolveWorkspaceVersionConflict.mockResolvedValueOnce({
      conflicts: [between],
      nextAfterConflictId: "c-05",
    });
    expand("other.md");
    press("keep-current");
    await screen.findByRole("region", { name: "Conflict in between.md" });
    // Until the rest of the list is read, the question is not called closed.
    expect(screen.queryByTestId("version-conflict-closed")).toBeNull();

    const stillOpen = outcome === "still asked about";
    answerNextPage({ conflicts: stillOpen ? [written] : [], nextAfterConflictId: null });
    await waitFor(() => expect(screen.queryByTestId("conflict-list-show-more")).toBeNull());
    expect(screen.queryByTestId("version-conflict-closed") === null).toBe(stillOpen);
    expand("notes.md");
    expect(screen.getByDisplayValue(/Print 66/)).toBeTruthy();
    if (!stillOpen) return;
    press("apply-combined");
    await waitFor(() => expect(sent()).toEqual(["other", "first"]));
  },
);

it("still calls a question closed after another answer puts the list back on its first page", async () => {
  const changed = activity();
  await open(asked("first"));
  press("combine");
  fireEvent.change(screen.getByTestId("version-conflict-combined-input"), {
    target: { value: "Print 66.\n" },
  });
  lists(asked("other", { conflictId: "c-0", path: "other.md" }));
  changed();
  await screen.findByTestId("version-conflict-closed");

  // The next page can't be read.
  bridge.listWorkspaceVersionConflicts.mockRejectedValue(new Error("unreachable"));
  bridge.resolveWorkspaceVersionConflict.mockResolvedValueOnce({
    conflicts: [asked("between", { conflictId: "c-05", path: "between.md" })],
    nextAfterConflictId: "c-05",
  });
  const other = within(screen.getByRole("region", { name: "Conflict in other.md" }));
  fireEvent.click(other.getByTestId("version-conflict-toggle"));
  press("keep-current");
  await screen.findByRole("region", { name: "Conflict in between.md" });
  const written = within(screen.getByRole("region", { name: "Conflict in notes.md" }));
  expect(written.getByTestId("version-conflict-closed")).toBeTruthy();
  expect(written.queryByTestId("version-conflict-apply-combined")).toBeNull();
});

it("shows what a person wrote when the file is no longer text", async () => {
  const changed = activity();
  await open(asked("first"));
  press("combine");
  fireEvent.change(screen.getByTestId("version-conflict-combined-input"), {
    target: { value: "Print 66.\n" },
  });
  lists(
    asked("second", {
      contentKind: "binary",
      currentText: null,
      currentBinary: { byteLength: 8 },
    } as Partial<WorkspaceVersionConflict>),
  );
  changed();
  expect(await screen.findByText(/This file is no longer text/)).toBeTruthy();
  expect(screen.getByDisplayValue(/Print 66/)).toBeTruthy();
  expect(screen.queryByTestId("version-conflict-apply-combined")).toBeNull();
  press("keep-current");
  await waitFor(() => expect(sent()).toEqual(["second"]));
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
