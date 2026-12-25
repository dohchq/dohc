// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CollectionActionDialog, type CollectionActionDialogProps } from "./CollectionActionDialog";
import { deferred } from "../testing/deferred";
import type { AppBackendJson } from "@dohc/security-contract/app-backend";
const dataset: CollectionActionDialogProps["dataset"] = {
  datasetId: "data",
  name: "Event",
  revision: 1,
  revisionSha256: "a".repeat(64),
  tables: [],
  operations: [
    {
      operationId: "action",
      name: "draw",
      label: "Draw winner",
      kind: "action",
      access: "owner",
      readOnly: false,
      tableId: "table",
      fieldIds: [],
    },
  ],
};
function setup(overrides: Partial<CollectionActionDialogProps> = {}) {
  const invoke = vi.fn<CollectionActionDialogProps["invoke"]>(async () => ({
      result: { winner: "Alice" },
    })),
    onSettled = vi.fn(),
    onClose = vi.fn();
  const props = {
    workspaceId: "a",
    dataset,
    operationId: "action",
    invoke,
    onSettled,
    onClose,
    ...overrides,
  };
  return { props, invoke, onSettled, onClose, ...render(<CollectionActionDialog {...props} />) };
}
afterEach(cleanup);
describe("CollectionActionDialog", () => {
  it("cancels a running action and retries an unknown outcome with the same key", async () => {
    const first = deferred<{ result: AppBackendJson }>();
    const invoke = vi
      .fn<CollectionActionDialogProps["invoke"]>()
      .mockImplementationOnce((_request, signal) => {
        signal.addEventListener("abort", () => first.reject(signal.reason), { once: true });
        return first.promise;
      })
      .mockResolvedValue({ result: { winner: "Alice" } });
    const { onClose, onSettled } = setup({ invoke });
    fireEvent.click(screen.getByRole("button", { name: "Run action" }));
    expect((screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(invoke.mock.calls[0]![1].aborted).toBe(true);
    await screen.findByText("Action cancelled");
    expect(screen.getByText(/see if anything changed/)).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    expect(onSettled).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText("Action completed");
    expect(invoke.mock.calls[1]![0]).toEqual(invoke.mock.calls[0]![0]);
    expect(invoke.mock.calls[1]![1].aborted).toBe(false);
  });

  const refusal = (own: object) =>
    Object.assign(new Error("Not now"), { code: "operation_refused", ...own });
  it("keeps the key of an action that may have run while dohc itself sends nothing", async () => {
    const invoke = vi
      .fn<CollectionActionDialogProps["invoke"]>()
      .mockRejectedValueOnce(new Error("lost"))
      .mockRejectedValueOnce(refusal({ nothingSent: true }))
      .mockRejectedValueOnce(refusal({ nothingSent: true }))
      .mockResolvedValue({ result: { winner: "Alice" } });
    setup({ invoke });
    fireEvent.click(screen.getByRole("button", { name: "Run action" }));
    await screen.findByText("lost");
    for (let turn = 0; turn < 2; turn++) {
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      await screen.findByText("Not now");
      expect(screen.getByText("Action not confirmed")).toBeTruthy();
      expect(screen.queryByText("The Collection refused this action.")).toBe(null);
    }
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText("Action completed");
    expect(new Set(invoke.mock.calls.map(([request]) => request.idempotencyKey)).size).toBe(1);
  });
  // Another person changed the Collection's fields, and the page read them.
  const changed = { ...dataset, revision: 2, revisionSha256: "b".repeat(64) };
  it("still says that an action may have run after the Collection changes, and keeps its key", async () => {
    const invoke = vi
      .fn<CollectionActionDialogProps["invoke"]>()
      .mockRejectedValueOnce(new Error("lost"))
      .mockResolvedValue({ result: { winner: "Alice" } });
    const { props, rerender } = setup({ invoke });
    fireEvent.click(screen.getByRole("button", { name: "Run action" }));
    await screen.findByText("Action not confirmed");
    rerender(<CollectionActionDialog {...props} dataset={changed} />);
    expect(screen.getByText("Action not confirmed")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Run action" })).toBe(null);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText("Action completed");
    expect(invoke.mock.calls[1]![0]).toEqual(invoke.mock.calls[0]![0]);
  });
  it("shows the answer of an action that was running when the Collection changed", async () => {
    const answer = deferred<{ result: AppBackendJson }>();
    const invoke = vi.fn<CollectionActionDialogProps["invoke"]>(() => answer.promise);
    const { props, rerender } = setup({ invoke });
    fireEvent.click(screen.getByRole("button", { name: "Run action" }));
    rerender(<CollectionActionDialog {...props} dataset={changed} />);
    expect(screen.queryByRole("button", { name: "Run action" })).toBe(null);
    answer.resolve({ result: { winner: "Alice" } });
    await screen.findByText("Action completed");
    expect(invoke.mock.calls[0]![1].aborted).toBe(false);
    expect(invoke).toHaveBeenCalledOnce();
  });
  it.each(["unconfirmed", "running"])(
    "shows how an action that is %s ended after someone removes it, and offers no other",
    async (state) => {
      const first = deferred<{ result: AppBackendJson }>();
      const invoke = vi
        .fn<CollectionActionDialogProps["invoke"]>()
        .mockImplementationOnce(() => first.promise)
        // The Collection answers a request for an action it no longer has with a plain error.
        .mockRejectedValue(new Error("unknown operation"));
      const { props, rerender, onClose } = setup({ invoke });
      fireEvent.click(screen.getByRole("button", { name: "Run action" }));
      if (state === "unconfirmed") {
        first.reject(new Error("lost"));
        await screen.findByText("Action not confirmed");
      }
      rerender(<CollectionActionDialog {...props} dataset={{ ...changed, operations: [] }} />);
      if (state === "running") {
        expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
        first.resolve({ result: { winner: "Alice" } });
        await screen.findByText("Action completed");
      } else {
        expect(screen.getByText("Action not confirmed")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Try again" }));
        await screen.findByText("unknown operation");
        expect(screen.getByText("Action not confirmed")).toBeTruthy();
        expect(invoke.mock.calls[1]![0]).toEqual(invoke.mock.calls[0]![0]);
      }
      expect(screen.queryByRole("button", { name: "Run action" })).toBe(null);
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      expect(onClose).toHaveBeenCalledOnce();
    },
  );
  it("names the action as it was when it ran", async () => {
    const answer = deferred<{ result: AppBackendJson }>();
    const { props, rerender } = setup({ invoke: vi.fn(() => answer.promise) });
    const named = (label: string) => ({
      ...changed,
      operations: [{ ...dataset.operations[0]!, label }],
    });
    const title = () => screen.getByRole("heading").textContent;
    rerender(<CollectionActionDialog {...props} dataset={named("Pick winner")} />);
    expect(title()).toBe("Pick winner");
    fireEvent.click(screen.getByRole("button", { name: "Run action" }));
    rerender(<CollectionActionDialog {...props} dataset={named("Delete entries")} />);
    expect(title()).toBe("Pick winner");
    answer.resolve({ result: { winner: "Alice" } });
    await screen.findByText("Action completed");
    expect(title()).toBe("Pick winner");
  });
  it.each([
    ["the first try, which dohc never sent", [refusal({ nothingSent: true })]],
    ["a retry the Collection refused", [new Error("lost"), refusal({})]],
  ])("lets the person run it again after %s", async (_, answers) => {
    const invoke = vi.fn<CollectionActionDialogProps["invoke"]>();
    for (const answer of answers) invoke.mockRejectedValueOnce(answer);
    setup({ invoke });
    fireEvent.click(screen.getByRole("button", { name: "Run action" }));
    if (answers.length > 1)
      fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await screen.findByText("Not now");
    expect(screen.getByRole("button", { name: "Run action" })).toBeTruthy();
  });
});
