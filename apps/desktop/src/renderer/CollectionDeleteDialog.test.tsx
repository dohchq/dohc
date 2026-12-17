// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CollectionDeleteDialog, type CollectionDeletePreview } from "./CollectionDeleteDialog";
import { deferred } from "../testing/deferred";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const preview = (after: string | null = null): CollectionDeletePreview => ({
  cursor: {
    workspaceId: "w",
    datasetId: id(1),
    hostEpoch: "host",
    approvedRevisionHash: "a".repeat(64),
    revision: 3,
    digest: "b".repeat(64),
  },
  reviewToken: "c".repeat(64),
  name: "Fundraiser",
  archived: true,
  generation: 2,
  reason: "done",
  apps: after
    ? [{ appId: "admin", binding: { operationIds: [id(5)] } }]
    : [{ appId: "form", binding: { operationIds: [id(4)] } }],
  nextCursor: after ? null : "next",
  irreversible: true,
});
const props = () => ({
  workspaceId: "w",
  datasetId: id(1),
  name: "Fundraiser",
  folder: "Projects/Fundraiser",
  onLoad: vi.fn(async (input: { after?: string }) => preview(input.after ?? null)),
  onDelete: vi.fn(async () => ({ deleted: true as const, datasetId: id(1) })),
  onExport: vi.fn(async () => "Fundraiser.recovery"),
  onSaved: vi.fn(),
  onClose: vi.fn(),
  onDeleted: vi.fn(),
  onError: vi.fn(),
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
it("shows apps, saves optional recovery, pages with one review token, and requires acknowledgement", async () => {
  const p = props();
  render(<CollectionDeleteDialog {...p} />);
  expect(await screen.findByText("form")).toBeTruthy();
  expect(
    (screen.getByRole("button", { name: "Delete permanently" }) as HTMLButtonElement).disabled,
  ).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Save recovery file" }));
  fireEvent.click(
    within(screen.getByRole("dialog", { name: "Export Fundraiser?" })).getByRole("button", {
      name: "Save recovery file",
    }),
  );
  await waitFor(() => expect(p.onSaved).toHaveBeenCalledWith("Fundraiser.recovery"));
  expect(screen.getByText("Recovery file saved")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Save again" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "More apps" }));
  await screen.findByText("admin");
  expect(p.onLoad).toHaveBeenLastCalledWith(
    expect.objectContaining({ after: "next", limit: 50 }),
    expect.any(AbortSignal),
  );
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(screen.getByRole("button", { name: "Delete permanently" }));
  await waitFor(() =>
    expect(p.onDelete).toHaveBeenCalledWith(
      expect.objectContaining({
        reviewToken: "c".repeat(64),
        expected: preview().cursor,
        acknowledge: true,
      }),
      expect.any(AbortSignal),
    ),
  );
  expect(p.onDeleted).toHaveBeenCalledOnce();
});
it("opens on Save recovery file while the apps load, so Enter never reaches Details or the delete", async () => {
  const pending = deferred<CollectionDeletePreview>();
  const p = props();
  p.onLoad.mockReturnValueOnce(pending.promise);
  render(<CollectionDeleteDialog {...p} />);
  const save = screen.getByRole("button", { name: "Save recovery file" }) as HTMLButtonElement;
  expect(save.disabled).toBe(false);
  expect(document.activeElement).toBe(save);
  expect(
    screen
      .getByRole("dialog", { name: "Delete Fundraiser permanently?" })
      .getAttribute("aria-describedby"),
  ).toBe("delete-collection-body");
  await act(async () => pending.resolve(preview()));
});
