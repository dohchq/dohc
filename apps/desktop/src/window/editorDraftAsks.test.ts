import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createEditorDraftAsks } from "./editorDraftAsks";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function asking(...open: number[]) {
  const windows = new Set(open);
  const ask = vi.fn();
  const asks = createEditorDraftAsks({ windows: () => [...windows], ask });
  const saved = asks.saved({ workspaceId: "home", path: "Notes.txt", save: true });
  const askId = ask.mock.calls[0]?.[0].askId as string;
  return {
    windows,
    ask,
    saved,
    answer: (window: number, unsaved: boolean) => asks.answer(window, { askId, unsaved }),
  };
}

it("waits for every window on the workspace, and counts each window once", async () => {
  const h = asking(1, 2);
  let settled = false;
  void h.saved.then(() => (settled = true));
  h.answer(1, false);
  h.answer(1, false);
  h.answer(9, false);
  await vi.advanceTimersByTimeAsync(0);
  expect(settled).toBe(false);
  h.answer(2, false);
  expect(await h.saved).toBe(true);
});

it("says so as soon as one window still holds text", async () => {
  const h = asking(1, 2);
  h.answer(2, true);
  expect(await h.saved).toBe(false);
});

it("takes no answer as unsaved, unless that window closed", async () => {
  const silent = asking(1);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await silent.saved).toBe(false);
  const closed = asking(1);
  closed.windows.clear();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await closed.saved).toBe(true);
});

it("asks nobody when no window shows the workspace", async () => {
  const h = asking();
  expect(await h.saved).toBe(true);
  expect(h.ask).not.toHaveBeenCalled();
});
