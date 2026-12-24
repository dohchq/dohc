// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { CanvasShareApps } from "./CanvasShareApps";

const api = vi.hoisted(() => ({
  publishOwnerApp: vi.fn(),
  readLayout: vi.fn(),
  resolveCardsReporting: vi.fn(),
}));
vi.mock("../bridge", () => ({ bridge: () => api }));
vi.mock("./canvasStore", () => api);

const reference = "A".repeat(43);
const publicationId = "b".repeat(64);
const included = { reference, publicationId, authorityRevision: 2 };
const inventory = { kind: "canvasApps", apps: [included], generation: 7 };
const canvas = { reference, generation: 7, expectedCurrentPublicationId: publicationId };
const review = {
  kind: "canvasPrepared",
  approvalId: "one",
  candidateDigest: "c".repeat(64),
  canvas,
  capabilities: [
    { kind: "dataset", datasetId: "stock", name: "Stock", operations: [{ name: "read" }] },
  ],
};
const panel = () => (
  <WorkspaceSessionProvider workspaceId="ws">
    <CanvasShareApps
      workspaceId="ws"
      canvasId="one"
      close={() => {}}
      person={{
        shareId: "share",
        grantId: "grant",
        name: "Ben",
        email: "ben@example.org",
        access: "view",
        generation: 7,
      }}
    />
  </WorkspaceSessionProvider>
);
const click = async (name: string) => fireEvent.click(await screen.findByRole("button", { name }));

beforeEach(() => {
  vi.resetAllMocks();
  api.readLayout.mockResolvedValue({ layout: { cards: [{ reference }] } });
  api.resolveCardsReporting.mockResolvedValue({
    sources: new Map([[reference, { kind: "app", path: "Tally" }]]),
    missed: false,
  });
  api.publishOwnerApp.mockResolvedValueOnce(inventory).mockResolvedValue({ kind: "cancelled" });
});
afterEach(cleanup);

it("releases a pending review when the panel closes", async () => {
  api.publishOwnerApp.mockResolvedValueOnce(review);
  const view = render(panel());
  await click("Review");
  await screen.findByRole("button", { name: "Update app" });
  view.unmount();
  expect(api.publishOwnerApp).toHaveBeenLastCalledWith({
    action: "cancel",
    workspaceId: "ws",
    approvalId: "one",
  });
});

it("discards a review that arrives after switching recipients", async () => {
  const held = Promise.withResolvers<typeof review>();
  api.publishOwnerApp.mockReturnValueOnce(held.promise);
  const view = render(panel());
  await click("Review");
  view.unmount();
  held.resolve(review);
  await waitFor(() =>
    expect(api.publishOwnerApp).toHaveBeenLastCalledWith({
      action: "cancel",
      workspaceId: "ws",
      approvalId: "one",
    }),
  );
});

it("shows list actions and reviews a new generation after a stale update", async () => {
  api.publishOwnerApp
    .mockResolvedValueOnce(review)
    .mockRejectedValueOnce(Error("The access changed."))
    .mockResolvedValueOnce({ ...inventory, generation: 8, apps: [] })
    .mockResolvedValueOnce({
      ...review,
      canvas: { ...canvas, generation: 8, expectedCurrentPublicationId: null },
    });
  render(panel());
  await click("Review");
  await screen.findByText(/Stock.*read/);
  expect(api.publishOwnerApp).toHaveBeenNthCalledWith(2, {
    action: "prepare",
    workspaceId: "ws",
    appRoot: "Tally",
    shareId: "share",
    grantId: "grant",
    canvas,
  });
  await click("Update app");
  expect(api.publishOwnerApp).toHaveBeenNthCalledWith(3, {
    action: "approve",
    workspaceId: "ws",
    approvalId: "one",
    candidateDigest: review.candidateDigest,
  });
  await screen.findByRole("alert");
  await click("Review");
  await screen.findByRole("button", { name: "Include app" });
  expect(api.publishOwnerApp).toHaveBeenLastCalledWith(
    expect.objectContaining({
      canvas: { reference, generation: 8, expectedCurrentPublicationId: null },
    }),
  );
});

it("can remove an inclusion after losing the placement and source mapping", async () => {
  api.readLayout.mockRejectedValue(Error("Missing layout"));
  api.resolveCardsReporting.mockResolvedValue({ sources: new Map(), missed: true });
  api.publishOwnerApp
    .mockResolvedValueOnce({ kind: "withdrawn" })
    .mockResolvedValueOnce({ ...inventory, apps: [] });
  render(panel());
  await screen.findByText(/Unavailable app/);
  expect(screen.queryByRole("button", { name: "Review" })).toBeNull();
  await click("Remove");
  await waitFor(() =>
    expect(api.publishOwnerApp).toHaveBeenCalledWith({
      action: "withdraw",
      workspaceId: "ws",
      publicationId,
      expectedAuthorityRevision: 2,
    }),
  );
  await screen.findByText("Place an app on this canvas to include it.");
  expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
});

it("offers no app from another version, since a share gives Main's", async () => {
  api.resolveCardsReporting.mockResolvedValue({
    sources: new Map([[reference, { kind: "app", path: "Tally", versionId: "draft" }]]),
    missed: false,
  });
  api.publishOwnerApp.mockReset().mockResolvedValue({ ...inventory, apps: [] });
  render(panel());
  await screen.findByText("Place an app on this canvas to include it.");
  expect(screen.queryByRole("button", { name: "Review" })).toBeNull();
});
