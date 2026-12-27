// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useShellError } from "./useShellError";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("live-editing refusals", () => {
  afterEach(() => {
    delete window.dohcDesktop;
  });

  it("stops live editing for the page a refusal names, and keeps the row to try again", async () => {
    const stopOwnerLiveDocument = vi.fn(async () => ({ keptEdits: "none" }));
    window.dohcDesktop = { stopOwnerLiveDocument } as unknown as typeof window.dohcDesktop;
    const retry = vi.fn();
    const { result } = renderHook(() => useShellError("ws-a"));
    act(() =>
      result.current.reportShellError(
        "Could not rename the page.",
        new Error(
          'LivePageOwnedError: dohc cannot rename "Plans/a.md" while it has live editing on\nStop live editing for this page, then rename it again.',
        ),
        retry,
      ),
    );
    const row = result.current.shellErrors[0]!;
    expect(row.title).toBe('dohc cannot rename "Plans/a.md" while it has live editing on');
    expect(row.action?.label).toBe("Stop live editing");

    await act(async () => result.current.runShellErrorAction(row.id));

    expect(stopOwnerLiveDocument).toHaveBeenCalledWith({ workspaceId: "ws-a", path: "Plans/a.md" });
    // Stop may set live edits aside, so the person tries again, not Stop.
    expect(retry).not.toHaveBeenCalled();
    expect(result.current.shellErrors.map((shown) => shown.message)).toEqual([
      "Stop live editing for this page, then rename it again.",
      'Live editing stopped for "Plans/a.md".',
    ]);
  });

  it("stops each page in a refused folder that still has live editing on, and says which", async () => {
    const stopOwnerLiveDocument = vi.fn(async () => ({ keptEdits: "none" }));
    const doc = (path: string, extra: Record<string, unknown> = {}) => ({
      path,
      objectId: `object-${path}`,
      status: "ready",
      canResume: false,
      ...extra,
    });
    window.dohcDesktop = {
      stopOwnerLiveDocument,
      listOwnerLiveDocuments: vi.fn(async () => ({
        documents: [
          doc("Trip/a.md"),
          doc("Trip/b.md", { stopping: true }),
          doc("Trip/old.md", { status: "retired", stopped: true }),
          doc("Tripping.md"),
        ],
        nextCursor: null,
      })),
    } as unknown as typeof window.dohcDesktop;
    const { result } = renderHook(() => useShellError("ws-a"));
    act(() =>
      result.current.reportShellError(
        "Could not delete the folder.",
        new Error(
          'LiveFolderError: dohc cannot delete "Trip" while a page in it has live editing on\nStop live editing for every page in this folder, then delete the folder again.',
        ),
      ),
    );

    await act(async () => result.current.runShellErrorAction(result.current.shellErrors[0]!.id));

    expect(stopOwnerLiveDocument.mock.calls).toEqual([
      [{ workspaceId: "ws-a", path: "Trip/a.md", objectId: "object-Trip/a.md" }],
    ]);
    expect(result.current.shellErrors.at(-1)!.message).toBe(
      'Live editing stopped for "Trip/a.md".',
    );
  });
});

it("offers a retry before suggesting a key restore when History cannot read or create the key", () => {
  const { result } = renderHook(() => useShellError("ws-a"));
  const retry = vi.fn();
  act(() => result.current.reportSecretKeyUnavailable("key-corrupt", retry));

  const notice = result.current.shellErrors[0]!;
  expect(notice.message).toContain("read or create the workspace secret key");
  expect(notice.message).toContain("Check free space and folder permissions, then try again.");
  expect(notice.message).toContain("If the file is damaged, restore .dohc/engine/secret.key");
  expect(notice.retry).toBe(retry);

  act(() => result.current.reportSecretKeyUnavailable(null, retry));
  expect(result.current.shellErrors).toHaveLength(0);
});
