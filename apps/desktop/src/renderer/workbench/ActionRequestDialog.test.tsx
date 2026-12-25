// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ActionRequestDialog } from "./ActionRequestDialog";

const settleActionRequest = vi.fn();
vi.mock("../bridge", () => ({ bridge: () => ({ settleActionRequest }) }));

const request = {
  ...{ requestId: "request", action: "Clear old orders", collection: "Orders" },
  ...{ operation: "clearOld", datasetPath: "fair/orders/dataset.json" },
  ...{ askedBy: "Codex", askedAtMs: 1, input: '{\n  "note": "\u202Esafe"\n}' },
};
const onRan = vi.fn();
const onFailed = vi.fn();
const onClose = vi.fn();
const dialog = (waiting = true) => (
  <ActionRequestDialog {...{ workspaceId: "shop", request, waiting, onRan, onFailed, onClose }} />
);
beforeEach(() => vi.resetAllMocks());
afterEach(cleanup);

it("shows what the action takes and runs it only when someone presses Run", async () => {
  settleActionRequest.mockResolvedValue({ refused: null });
  const user = userEvent.setup();
  render(dialog());
  screen.getByRole("heading", { name: "Run “Clear old orders” in Orders?" });
  expect(screen.getByText(/^Codex asked for this/u).textContent).toContain(
    "It runs clearOld from fair/orders/dataset.json once, with this input:",
  );
  expect(screen.getByLabelText("Input").textContent).toBe('{\n  "note": "\\u202esafe"\n}');
  // A stray key press can't approve it.
  await user.keyboard("{Enter} ");
  expect(settleActionRequest).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Run" }));
  expect(settleActionRequest).toHaveBeenCalledExactlyOnceWith({
    ...{ workspaceId: "shop", requestId: "request", decision: "run" },
  });
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(onRan).toHaveBeenCalledWith("Ran “Clear old orders” in Orders.");
});

it("says why the action did not run, and stays open to be read", async () => {
  settleActionRequest.mockResolvedValue({ refused: "No orders are that old." });
  const user = userEvent.setup();
  const { rerender } = render(dialog());
  await user.click(screen.getByRole("button", { name: "Run" }));
  expect((await screen.findByRole("alert")).textContent).toBe(
    "It did not run: No orders are that old.",
  );
  rerender(dialog(false));
  expect([onClose, onRan].map(({ mock }) => mock.calls.length)).toEqual([0, 0]);
  expect(screen.queryByRole("button", { name: "Run" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Close" }));
  expect(onClose).toHaveBeenCalled();
});

it("closes when it was answered in another window", async () => {
  const { rerender } = render(dialog());
  rerender(dialog(false));
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(settleActionRequest).not.toHaveBeenCalled();
});
