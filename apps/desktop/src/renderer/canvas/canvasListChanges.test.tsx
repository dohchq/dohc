// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { collectionChangeShell, collectionChangesAdmitted } from "../collectionChangeShells";
import { useCanvasListChanges } from "./canvasListChanges";

it("sends a list card's record changes once the canvas has opened its workspace, and reports to its notices", () => {
  const reports = { reportError: vi.fn(), clearIdentity: vi.fn(), showSuccess: vi.fn() };
  const { rerender, unmount } = renderHook(
    ({ opened }) => useCanvasListChanges("home", opened, reports),
    { initialProps: { opened: false } },
  );
  expect(collectionChangesAdmitted("home")).toBe(false);
  rerender({ opened: true });
  expect(collectionChangesAdmitted("home")).toBe(true);
  const cause = new Error("disk full");
  collectionChangeShell("home")!.onError("Couldn’t save Tasks.", cause, null, "tasks-row");
  expect(reports.reportError).toHaveBeenCalledWith(
    "Couldn’t save Tasks.",
    cause,
    null,
    undefined,
    "tasks-row",
    undefined,
    undefined,
  );
  const undo = vi.fn(),
    onDismiss = vi.fn();
  collectionChangeShell("home")!.onNotice!("Saved the edit", undo, {
    identity: "saved",
    onDismiss,
  });
  expect(reports.showSuccess).toHaveBeenCalledWith(
    "Saved the edit",
    undo,
    undefined,
    undefined,
    undefined,
    "saved",
    onDismiss,
  );
  unmount();
  expect(collectionChangesAdmitted("home")).toBe(false);
  expect(collectionChangeShell("home")).toBeUndefined();
});
