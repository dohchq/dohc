// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { CONFLICT_PREVIEW_MAX_CHARS } from "./conflictPane";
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

it("flips the open files together without reading closed files or changing the merge", async () => {
  bridgeMock.readPrivateCopyReview.mockResolvedValue({
    ...REVIEW,
    files: [
      { path: "Itinerary.md", change: "edited", together: 0 },
      { path: "Budget.md", from: "Fares.md", change: "moved", edited: true, together: 1 },
      { path: "Map.png", change: "added", together: 2 },
    ],
  });
  const proposed = "# Train at ten\n<img src='trip.png'>\n";
  bridgeMock.readPrivateCopyReviewFile.mockImplementation(async ({ file }) =>
    file === 0
      ? { state: "text", before: "Train at nine", after: proposed }
      : { state: "text", before: "$30", after: "$25" },
  );
  const user = userEvent.setup();
  render(dialog());
  const changes = await screen.findByRole("radio", { name: "Changes", checked: true });
  expect(bridgeMock.readPrivateCopyReviewFile).not.toHaveBeenCalled();
  await user.click(screen.getByRole("checkbox", { name: "Merge Map.png" }));
  for (const name of [/^Fares\.md/u, /^Itinerary\.md/u])
    await user.click(screen.getByRole("button", { name }));
  expect(screen.getAllByTestId("private-copy-review-diff")).toHaveLength(2);
  await user.click(screen.getByRole("radio", { name: "Current" }));
  expect(screen.queryByTestId("private-copy-review-diff")).toBeNull();
  screen.getByText("$30");
  screen.getByText("Train at nine");
  expect(screen.queryByText("$25")).toBeNull();
  await user.keyboard("{ArrowRight}");
  expect(document.activeElement).toBe(
    screen.getByRole("radio", { name: "Proposed", checked: true }),
  );
  screen.getByText("$25");
  const itinerary = screen.getByRole("region", { name: "Proposed Itinerary.md" });
  expect(itinerary.textContent).toBe(proposed);
  expect(itinerary.querySelector("img")).toBeNull();
  expect(screen.queryByText("$30")).toBeNull();
  await user.keyboard("{ArrowRight}");
  expect(document.activeElement).toBe(changes);
  expect(screen.getAllByTestId("private-copy-review-diff")).toHaveLength(2);
  await user.keyboard("{ArrowRight}");
  expect(document.activeElement).toBe(screen.getByRole("radio", { name: "Peel", checked: true }));
  const paper = screen.getByRole("group", { name: "Peel Itinerary.md" });
  expect(paper.textContent).toContain("<img src='trip.png'>");
  expect(paper.querySelector("img")).toBeNull();
  const flip = within(paper).getByRole("button", { name: /Show current version/u });
  flip.focus();
  await user.keyboard("{ArrowLeft}");
  expect(within(paper).getByRole("button", { name: /Show proposed version/u })).toBe(flip);
  expect(document.activeElement).toBe(flip);
  await user.keyboard("[Space>]");
  within(paper).getByRole("button", { name: /Show current version/u });
  await user.keyboard("[/Space]");
  within(paper).getByRole("region", { name: "Current Itinerary.md" });
  const moved = within(screen.getByRole("group", { name: "Peel Fares.md to Budget.md" }));
  expect(moved.getByText("Budget.md").getAttribute("aria-hidden")).toBe("false");
  await user.click(moved.getByRole("button", { name: /Show current version/u }));
  expect(moved.getByText("Fares.md").getAttribute("aria-hidden")).toBe("false");
  expect(bridgeMock.readPrivateCopyReviewFile.mock.calls.map(([input]) => input.file)).toEqual([
    1, 0,
  ]);
  screen.getByRole("button", { name: "Merge 2 of 3 files" });
  expect(bridgeMock.settlePrivateCopyReview).not.toHaveBeenCalled();
});

it("distinguishes missing sides and empty files, and keeps stale file warnings in either view", async () => {
  bridgeMock.readPrivateCopyReviewFile.mockImplementation(
    async ({ file }) =>
      [
        { state: "text", before: "Old file", after: null },
        { state: "changed" },
        { state: "text", before: null, after: "" },
      ][file],
  );
  const user = userEvent.setup();
  render(dialog());
  await user.click(await screen.findByRole("radio", { name: "Proposed" }));
  expect(bridgeMock.readPrivateCopyReviewFile).not.toHaveBeenCalled();
  for (const name of [/Deleted/u, /^app\/index\.ts/u, /^plan\.md/u])
    await user.click(screen.getByRole("button", { name }));
  screen.getByText("This file would be deleted.");
  screen.getByText("Empty file");
  screen.getByText(/This file changed after/u);
  await user.click(screen.getByRole("radio", { name: "Current" }));
  screen.getByText("Old file");
  screen.getByText("This file isn’t in the workspace.");
  screen.getByText(/This file changed after/u);
  expect(screen.queryByText("Empty file")).toBeNull();
  await user.click(screen.getByRole("radio", { name: "Peel" }));
  screen.getByText(/This file changed after/u);
  expect(screen.queryByRole("group", { name: "Peel plan.md" })).toBeNull();
  screen.getByText("This file would be deleted.");
  screen.getByText("This file isn’t in the workspace.");
});

it.each([
  ["binary", "added", "Current", "This file isn’t in the workspace."],
  ["large", "deleted", "Proposed", "This file would be deleted."],
])("shows an absent side for a %s file that was %s", async (state, change, name, message) => {
  bridgeMock.readPrivateCopyReview.mockResolvedValue({
    ...REVIEW,
    files: [{ path: "Map.tif", change, together: 0 }],
  });
  bridgeMock.readPrivateCopyReviewFile.mockResolvedValue({ state });
  const user = userEvent.setup();
  render(dialog());
  await user.click(await screen.findByRole("radio", { name }));
  await screen.findByText(message);
  expect(screen.queryByText(/Look at it in/)).toBeNull();
});

it.each(["binary", "large"])("points to the right folder for a %s edit", async (state) => {
  bridgeMock.readPrivateCopyReview.mockResolvedValue({
    ...REVIEW,
    files: [{ path: "Map.tif", change: "edited", together: 0 }],
  });
  bridgeMock.readPrivateCopyReviewFile.mockResolvedValue({ state });
  const user = userEvent.setup();
  render(dialog());
  await screen.findByText(/Look at it in the copy’s folder/u);
  await user.click(screen.getByRole("radio", { name: "Current" }));
  screen.getByText(/Look at it in the workspace’s folder/u);
  await user.click(screen.getByRole("radio", { name: "Proposed" }));
  screen.getByText(/Look at it in the copy’s folder/u);
  await user.click(screen.getByRole("radio", { name: "Peel" }));
  screen.getByText(state === "binary" ? /Peel can’t compare pictures/u : /too large to show/u);
  expect(screen.queryByRole("group", { name: "Peel Map.tif" })).toBeNull();
  expect(bridgeMock.readPrivateCopyReviewFile).toHaveBeenCalledOnce();
});

it("bounds a long text preview and reveals more on request", async () => {
  const after = "a".repeat(CONFLICT_PREVIEW_MAX_CHARS) + "end";
  bridgeMock.readPrivateCopyReviewFile.mockResolvedValue({ state: "text", before: null, after });
  const user = userEvent.setup();
  render(dialog());
  await user.click(await screen.findByRole("radio", { name: "Proposed" }));
  await user.click(screen.getByRole("button", { name: /^app\/index\.ts/u }));
  const preview = screen.getByRole("region", { name: "Proposed app/index.ts" });
  expect(preview.textContent?.length).toBe(CONFLICT_PREVIEW_MAX_CHARS);
  await user.click(screen.getByRole("button", { name: /Show more/u }));
  expect(preview.textContent).toBe(after);
  await user.click(screen.getByRole("radio", { name: "Peel" }));
  screen.getByText(/Peel fits 200,000 characters per side.*200,003/u);
  expect(screen.queryByRole("button", { name: "Keep proposed" })).toBeNull();
  expect(bridgeMock.readPrivateCopyReviewFile).toHaveBeenCalledOnce();
});

it("peels in place, cancels an interrupted pull and never treats a drag as a choice", async () => {
  bridgeMock.readPrivateCopyReviewFile.mockResolvedValue({
    state: "text",
    before: "Train at nine\nStation\nTea\r\n",
    after: "Train at ten\nTwo beds\nStation\nTea",
  });
  const user = userEvent.setup();
  render(dialog());
  await user.click(await screen.findByRole("radio", { name: "Peel" }));
  await user.click(screen.getByRole("button", { name: /^plan\.md/u }));
  const flip = await screen.findByRole("button", { name: "Show current version of plan.md" });
  const page = flip.parentElement!;
  expect([...page.querySelectorAll("mark")].map((mark) => mark.textContent)).toEqual([
    "nine",
    "ten",
  ]);
  // The new line must not shift Station, even if the other side wraps.
  const [current, proposed] = page.querySelectorAll(".pc-peel-paper");
  expect(current.children[2].textContent).toBe("Station");
  expect(proposed.children[2].textContent).toBe("Station");
  expect(current.children[3].textContent).toContain("CRLF");
  expect(proposed.children[3].textContent).toContain("No newline");
  await user.click(screen.getByRole("button", { name: "Next change" }));
  screen.getByText("Change 2 of 2");

  page.getBoundingClientRect = () => new DOMRect(50, 0, 500, 200);
  page.setPointerCapture = vi.fn();
  function point(type: string, x: number) {
    const event = new MouseEvent(type, { bubbles: true, clientX: x });
    Object.defineProperties(event, { isPrimary: { value: true }, pointerId: { value: 4 } });
    fireEvent(page, event);
  }
  point("pointerdown", 55);
  point("pointermove", 450);
  expect(page.style.getPropertyValue("--peel-cut")).toBe("80%");
  point("lostpointercapture", 450);
  expect(page.style.getPropertyValue("--peel-cut")).toBe("");
  expect(proposed.getAttribute("aria-hidden")).toBe("false");
  point("pointerdown", 55);
  point("pointermove", 450);
  point("pointerup", 450);
  fireEvent.click(page, { detail: 1 });
  expect(current.getAttribute("aria-hidden")).toBe("false");
  screen.getByRole("button", { name: "Keep proposed", pressed: true });
  expect(bridgeMock.readPrivateCopyReviewFile).toHaveBeenCalledOnce();
  expect(bridgeMock.settlePrivateCopyReview).not.toHaveBeenCalled();
});

it("chooses whole linked groups on the paper and sends them only on Merge", async () => {
  bridgeMock.readPrivateCopyReview.mockResolvedValue({ ...REVIEW, unlisted: [0, 5] });
  bridgeMock.readPrivateCopyReviewFile.mockResolvedValue({
    state: "text",
    before: null,
    after: "print('trip')",
  });
  const answer = Promise.withResolvers<unknown>();
  bridgeMock.settlePrivateCopyReview.mockReturnValue(answer.promise);
  const user = userEvent.setup();
  render(dialog());
  await user.click(await screen.findByRole("radio", { name: "Peel" }));
  await user.click(screen.getByRole("button", { name: /^app\/index\.ts/u }));
  const paper = within(await screen.findByRole("group", { name: "Peel app/index.ts" }));
  await user.click(paper.getByText("Keep applies to 3 files together · 1 unlisted"));
  paper.getByText("app app/index.ts");
  const keep = paper.getByRole<HTMLButtonElement>("button", { name: "Keep current" });
  await user.click(keep);
  screen.getByRole("checkbox", { name: "Merge app", checked: false });
  screen.getByRole("checkbox", { name: "Merge app/index.ts", checked: false });
  const more = screen.getByRole<HTMLInputElement>("checkbox", { name: /^2 files more/u });
  expect(more.indeterminate).toBe(true);
  await user.click(paper.getByRole("button", { name: "Keep proposed" }));
  screen.getByRole("checkbox", { name: "Merge app", checked: true });
  await user.click(keep);
  expect(bridgeMock.settlePrivateCopyReview).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Merge 3 of 6 files" }));
  expect(keep.disabled).toBe(true);
  expect(bridgeMock.settlePrivateCopyReview).toHaveBeenCalledWith({
    workspaceId: "trip",
    reviewId: "review",
    decision: "merge",
    leaveOut: [0],
  });
  answer.resolve({ ok: false, code: "changed", reason: "Trip changed." });
  await screen.findByRole("alert");
  expect(keep.disabled).toBe(true);
  expect(onMerged).not.toHaveBeenCalled();
});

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
