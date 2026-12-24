// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { PrivateCopyReviewDialog } from "./PrivateCopyReviewDialog";

const bridgeMock = {
  readPrivateCopyReview: vi.fn(),
  readPrivateCopyReviewFile: vi.fn(),
  settlePrivateCopyReview: vi.fn(),
  showPrivateCopyFolder: vi.fn(),
};
vi.mock("../bridge", () => ({ bridge: () => bridgeMock }));

const REVIEW = {
  ...{ name: "Night train", workspace: "Trip", workspaceFolder: "/work/Trip", folder: "/c/n" },
  files: [
    { path: "app", change: "deleted", together: 0 },
    { path: "plan.md", change: "edited", together: 1 },
    { path: "app/index.ts", change: "added", together: 0 },
    { path: "Guests/Mina.md", change: "edited", together: 3, records: "Guests" },
  ],
  ...{ unlisted: [], notMerged: [".env"], notMergedTotal: 1 },
};
const onMerged = vi.fn();
const onFailed = vi.fn();
const onClose = vi.fn();
const dialog = (waiting = true) => (
  <WorkspaceSessionProvider workspaceId="trip">
    <PrivateCopyReviewDialog
      {...{ workspaceId: "trip", reviewId: "review", waiting, onMerged, onFailed, onClose }}
    />
  </WorkspaceSessionProvider>
);

beforeEach(() => {
  vi.resetAllMocks();
  bridgeMock.readPrivateCopyReview.mockResolvedValue(REVIEW);
  bridgeMock.readPrivateCopyReviewFile.mockResolvedValue({
    ...{ state: "text", before: "Train at nine\n", after: "Train at ten\n" },
  });
});
afterEach(cleanup);

it("shows each change and merges only the files left checked", async () => {
  bridgeMock.settlePrivateCopyReview.mockResolvedValue({
    ...{ ok: true, name: "Night train", workspace: "Trip", changesTotal: 1 },
  });
  const user = userEvent.setup();
  render(dialog());
  await screen.findByRole("heading", { name: "Merge “Night train” into Trip?" });
  // A stray key press can't approve it.
  await user.keyboard("{Enter} ");
  expect(bridgeMock.settlePrivateCopyReview).not.toHaveBeenCalled();

  await user.click(screen.getByRole("button", { name: /^plan\.md/u }));
  expect(bridgeMock.readPrivateCopyReviewFile).toHaveBeenCalledWith({
    ...{ workspaceId: "trip", reviewId: "review", file: 1 },
  });
  expect((await screen.findByTestId("private-copy-review-diff")).textContent).toContain(
    "Train at ten",
  );
  expect(screen.getByText("1 file can’t merge and stays in the copy")).toBeTruthy();

  // Files that need each other go together, and a Collection's records apart.
  await user.click(screen.getByRole("checkbox", { name: "Merge app/index.ts" }));
  const box = (name: string) => screen.getByRole<HTMLInputElement>("checkbox", { name });
  expect(box("Merge app").checked).toBe(false);
  const records = within(screen.getByRole("group", { name: "Records in Guests" }));
  await user.click(records.getByRole("checkbox", { name: "Records in Guests" }));
  await user.click(screen.getByRole("button", { name: "Merge 1 of 4 files" }));
  expect(bridgeMock.settlePrivateCopyReview).toHaveBeenCalledWith({
    ...{ workspaceId: "trip", reviewId: "review", decision: "merge", leaveOut: [0, 3] },
  });
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(onMerged).toHaveBeenCalledWith("Merged 1 file from “Night train” into Trip.");
});

it("counts and leaves out the files it can't list", async () => {
  bridgeMock.readPrivateCopyReview.mockResolvedValue({ ...REVIEW, unlisted: [0, 5] });
  const user = userEvent.setup();
  render(dialog());
  const more = await screen.findByRole<HTMLInputElement>("checkbox", { name: /^2 files more/u });
  // One of them goes with a file in the list.
  await user.click(screen.getByRole("checkbox", { name: "Merge app" }));
  expect([more.checked, more.indeterminate]).toEqual([false, true]);
  screen.getByRole("button", { name: "Merge 3 of 6 files" });
  await user.click(more);
  screen.getByRole("button", { name: "Merge 6 files" });
  for (const name of [/^2 files more/u, "Merge plan.md", "Records in Guests"])
    await user.click(screen.getByRole("checkbox", { name }));
  expect(screen.getByRole<HTMLButtonElement>("button", { name: /^Merge/u }).disabled).toBe(true);
});

it("says why a merge failed, and closes when the question ends elsewhere", async () => {
  const reason = "6 files changed after dohc asked about Night train.";
  bridgeMock.settlePrivateCopyReview.mockResolvedValue({
    ...{ ok: false, code: "changed", reason, paths: ["a", "b", "c", "d", "e", "f"] },
  });
  const user = userEvent.setup();
  const view = render(dialog());
  await user.click(await screen.findByRole("button", { name: "Merge 4 files" }));
  expect((await screen.findByRole("alert")).textContent).toBe(`${reason}abcdeand more`);
  view.rerender(dialog(false));
  expect(onClose).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Close" }));
  expect(onClose).toHaveBeenCalledTimes(1);
  view.unmount();

  const other = render(dialog());
  await screen.findByRole("button", { name: "Merge 4 files" });
  other.rerender(dialog(false));
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(2));
  other.unmount();

  // Another review takes its place while it merges.
  const answer = Promise.withResolvers<unknown>();
  bridgeMock.settlePrivateCopyReview.mockReturnValue(answer.promise);
  const replaced = render(dialog());
  await user.click(await screen.findByRole("button", { name: "Merge 4 files" }));
  replaced.unmount();
  answer.resolve({ ok: false, code: "stopped", reason: "The disk is full." });
  await waitFor(() => expect(onFailed).toHaveBeenCalledWith("“Night train”: The disk is full."));
  expect(onClose).toHaveBeenCalledTimes(2);
});
