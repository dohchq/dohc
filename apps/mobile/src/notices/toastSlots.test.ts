import { expect, it } from "vitest";
import { clearWorkspaceToasts, NO_TOASTS, showToast } from "./toastSlots";

const capture = { tone: "failure", title: "Paper bags", workspaceId: "shop" } as const;
const undo = {
  tone: "success",
  title: "Added Stock",
  holdsUndo: true,
  workspaceId: "shop",
} as const;
const done = { tone: "success", title: "Done", holdsUndo: true } as const;

it("keeps Undo visible over a capture and clears both on a home switch", () => {
  const shown = showToast(NO_TOASTS, undo);
  const queued = showToast(shown, capture);
  expect(queued).toEqual({ shown: undo, waiting: capture });
  expect(clearWorkspaceToasts(queued)).toEqual(NO_TOASTS);
  expect(clearWorkspaceToasts(showToast(NO_TOASTS, capture))).toEqual(NO_TOASTS);
});

it("keeps account-wide notices when switching homes", () => {
  expect(clearWorkspaceToasts({ shown: done, waiting: capture })).toEqual({
    shown: done,
    waiting: null,
  });
  const notice = { tone: "failure", title: "Unable to connect" } as const;
  expect(clearWorkspaceToasts({ shown: undo, waiting: notice })).toEqual({
    shown: notice,
    waiting: null,
  });
});
