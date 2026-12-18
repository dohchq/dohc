// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CollectionArchiveDialog } from "./CollectionArchiveDialog";
const backend = vi.hoisted(() => ({ dataset: vi.fn() }));
vi.mock("./bridge", () => ({ bridge: () => backend }));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
const props = () => ({
  datasetId: "dataset",
  workspaceId: "workspace",
  datasetPath: "data/dataset.json",
  name: "Fundraiser",
  onClose: vi.fn(),
  onChanged: vi.fn(),
  onError: vi.fn(),
});
it("shows affected apps before archiving and confirms the reverse path", async () => {
  backend.dataset.mockImplementation(async (value) =>
    value.action === "lifecycle"
      ? {
          kind: "lifecycle",
          archived: false,
          generation: 0,
          reason: "",
          apps: [{ appId: "public-form", binding: { operationIds: ["submit"] } }],
          nextCursor: null,
        }
      : { kind: "lifecycle-updated", archived: true, generation: 1 },
  );
  const p = props();
  render(<CollectionArchiveDialog {...p} />);
  expect(await screen.findByText("public-form")).toBeTruthy();
  expect(screen.getByText(/you can restore it from archived Collections/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Archive" }));
  await waitFor(() => expect(p.onChanged).toHaveBeenCalledOnce());
  expect(backend.dataset).toHaveBeenLastCalledWith({
    workspaceId: "workspace",
    datasetPath: "data/dataset.json",
    expectedDatasetId: "dataset",
    action: "archive",
  });
  expect(p.onClose).toHaveBeenCalledOnce();
});
