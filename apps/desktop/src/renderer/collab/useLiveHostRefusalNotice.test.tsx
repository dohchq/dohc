// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ShareEditStands } from "../shell/shareAccessCheck";
import { useLiveHostRefusalNotice } from "./useLiveHostRefusalNotice";

const report = vi.hoisted(() => vi.fn());
vi.mock("../shell/useDocumentSaveNotices", () => ({ reportLiveHostRefusal: report }));
afterEach(() => {
  cleanup();
  report.mockReset();
});

const LOST = {
  state: "failed" as const,
  message: "dohc lost its live connection to this page.",
  reason: "dohc lost its live connection to this page.",
};
function page(editStands: () => Promise<boolean>) {
  return renderHook(
    (state: { refusal: typeof LOST | null; editable: boolean }) =>
      useLiveHostRefusalNotice({
        workspaceId: "share",
        path: "Trip.md",
        available: false,
        retry: () => undefined,
        ...state,
      }),
    {
      initialProps: { refusal: LOST as typeof LOST | null, editable: true },
      wrapper: ({ children }) => (
        <ShareEditStands.Provider value={editStands}>{children}</ShareEditStands.Provider>
      ),
    },
  );
}

it("blames the connection only once the server says Edit still stands", async () => {
  const answer = Promise.withResolvers<boolean>();
  page(() => answer.promise);
  expect(report).not.toHaveBeenCalled();
  await act(async () => answer.resolve(true));
  expect(report).toHaveBeenCalledExactlyOnceWith(
    "share",
    "Trip.md",
    expect.objectContaining({ reason: LOST.reason }),
  );
});

it("raises nothing when the owner lowered this person's access, and clears an earlier row", async () => {
  const view = page(async () => false);
  await act(async () => undefined);
  expect(report).not.toHaveBeenCalled();
  view.rerender({ refusal: null, editable: false });
  expect(report).toHaveBeenCalledExactlyOnceWith("share", "Trip.md", null);
});
