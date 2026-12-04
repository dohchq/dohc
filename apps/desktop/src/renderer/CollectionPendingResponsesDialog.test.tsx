// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../testing/deferred";
import {
  CollectionPendingResponsesDialog,
  type CollectionPendingResponsesDialogProps,
  type PendingResponsesPage,
} from "./CollectionPendingResponsesDialog";
const datasetId = "00000000-0000-4000-8000-000000000001";
const saved = {
  reference: "a".repeat(64),
  operation: "Submit registration",
  recordedAtMs: 1000,
  revision: 3,
  outcome: "committed" as const,
  attachmentCount: 1,
};
afterEach(cleanup);
function fixture() {
  const onLoad = vi
    .fn<CollectionPendingResponsesDialogProps["onLoad"]>()
    .mockResolvedValue({ datasetId, entries: [saved], nextAfter: null });
  const onReconcile = vi
    .fn<CollectionPendingResponsesDialogProps["onReconcile"]>()
    .mockResolvedValue({ cleared: true });
  return {
    workspaceId: "w",
    datasetId,
    name: "Fundraiser",
    onLoad,
    onReconcile,
    onCancel: vi
      .fn<CollectionPendingResponsesDialogProps["onCancel"]>()
      .mockResolvedValue({ cancelled: true }),
    onClose: vi.fn(),
    onError: vi.fn(),
  };
}
describe("CollectionPendingResponsesDialog", () => {
  it("requires an explicit warning acknowledgement before clearing the confirmed response", async () => {
    const props = fixture();
    render(<CollectionPendingResponsesDialog {...props} />);
    await screen.findByText(/Saved in revision 3/);
    expect(screen.queryByText(saved.reference)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Clear retry" }));
    const confirmation = await screen.findByRole("alertdialog");
    expect(confirmation.textContent).toContain("person might not have seen a confirmation");
    expect(confirmation.textContent).toContain("This cannot be undone");
    expect(props.onReconcile).not.toHaveBeenCalled();
    props.onLoad.mockResolvedValueOnce({ datasetId, entries: [], nextAfter: null });
    fireEvent.click(within(confirmation).getByRole("button", { name: "Clear retry" }));
    await waitFor(() =>
      expect(props.onReconcile).toHaveBeenCalledWith(
        { workspaceId: "w", datasetId, reference: saved.reference, acknowledge: true },
        expect.any(AbortSignal),
      ),
    );
    await screen.findByText("No pending responses.");
  });
  it("keeps unconfirmed attempts for the original app", async () => {
    const props = fixture();
    props.onLoad.mockResolvedValue({
      datasetId,
      entries: [
        {
          ...saved,
          outcome: "unconfirmed",
          recordedAtMs: null,
          revision: null,
          attachmentCount: 0,
        },
      ],
      nextAfter: null,
    });
    render(<CollectionPendingResponsesDialog {...props} />);
    await screen.findByText("dohc has not confirmed a saved result yet.");
    expect(screen.getByText("Retry in the original app")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Clear retry" })).toBeNull();
    expect(props.onCancel).not.toHaveBeenCalled();
  });
  it("requires an explicit irreversible cancellation and waits for host confirmation", async () => {
    const props = fixture(),
      pending = deferred<{ cancelled: true }>();
    props.onLoad.mockResolvedValue({
      datasetId,
      entries: [{ ...saved, outcome: "unconfirmed", recordedAtMs: null, revision: null }],
      nextAfter: null,
    });
    props.onCancel.mockImplementation(() => pending.promise);
    render(<CollectionPendingResponsesDialog {...props} />);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel response" }));
    const confirmation = screen.getByRole("alertdialog");
    expect(confirmation.textContent).toContain("an older retry cannot save later");
    expect(confirmation.textContent).toContain("cannot be undone");
    expect(props.onCancel).not.toHaveBeenCalled();
    fireEvent.click(within(confirmation).getByRole("button", { name: "Cancel response" }));
    expect(props.onCancel).toHaveBeenCalledWith(
      { workspaceId: "w", datasetId, reference: saved.reference, acknowledge: true },
      expect.any(AbortSignal),
    );
    expect(
      screen.getByText("dohc has not confirmed a saved result yet. 1 attached file."),
    ).toBeTruthy();
    props.onLoad.mockResolvedValue({ datasetId, entries: [], nextAfter: null });
    await act(async () => pending.resolve({ cancelled: true }));
    await screen.findByText("No pending responses.");
    expect(props.onReconcile).not.toHaveBeenCalled();
  });
  it("ignores a previous workspace's late response and aborts its request", async () => {
    const props = fixture(),
      pending = deferred<PendingResponsesPage>();
    props.onLoad
      .mockImplementationOnce(() => pending.promise)
      .mockResolvedValueOnce({ datasetId, entries: [], nextAfter: null });
    const view = render(<CollectionPendingResponsesDialog {...props} />);
    view.rerender(<CollectionPendingResponsesDialog {...props} workspaceId="other" />);
    expect(props.onLoad.mock.calls[0]![1].aborted).toBe(true);
    await act(async () => pending.resolve({ datasetId, entries: [saved], nextAfter: null }));
    await screen.findByText("No pending responses.");
    expect(screen.queryByText("Submit registration")).toBeNull();
  });
  it("says in the dialog when responses cannot load, and Try again reads them", async () => {
    const props = fixture();
    props.onLoad.mockReset().mockRejectedValueOnce(new Error("Offline"));
    render(<CollectionPendingResponsesDialog {...props} />);
    expect(screen.getByRole("heading").textContent).toBe("Pending responses for Fundraiser");
    const failed = await screen.findByTestId("pending-responses-failed");
    expect(failed.textContent).toContain("dohc could not load pending responses.");
    expect(props.onError).not.toHaveBeenCalled();
    props.onLoad.mockResolvedValueOnce({ datasetId, entries: [saved], nextAfter: null });
    fireEvent.click(within(failed).getByRole("button", { name: "Try again" }));
    await screen.findByText(/Saved in revision 3/);
    expect(screen.queryByTestId("pending-responses-failed")).toBeNull();
    expect(screen.getByText("Saved").className).not.toContain("text-success");
  });
});
