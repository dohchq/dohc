// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { resumeLiveEditing, retryLiveShares } from "./liveTryAgain";

const row = (path: string, extra: Record<string, unknown> = {}) => ({
  path,
  objectId: `object-${path}`,
  status: "unavailable",
  reason: "session-host-refused",
  canResume: true,
  ...extra,
});

afterEach(() => {
  delete window.dohcDesktop;
});

it("resumes each document a Notice is about once, and leaves one its owner stopped or released", async () => {
  const listOwnerLiveDocuments = vi
    .fn()
    .mockResolvedValueOnce({
      documents: [
        row("a.md"),
        row("stopped.md", { stopped: true }),
        row("stopping.md", { stopping: true }),
        row("large.md", { canResume: false }),
        // Ending an edit share releases a document with no reason; opening it starts it again.
        row("released.md", { status: "retired", reason: undefined }),
      ],
      nextCursor: "stopped.md",
    })
    // Each page repeats the live documents ahead of its retired ones.
    .mockResolvedValueOnce({ documents: [row("a.md"), row("b.md")], nextCursor: null });
  const resumeOwnerLiveDocument = vi.fn(async ({ path }: { path: string }) => {
    if (path === "b.md") throw new Error("The server refused it.");
    return {};
  });
  window.dohcDesktop = {
    listOwnerLiveDocuments,
    resumeOwnerLiveDocument,
  } as unknown as typeof window.dohcDesktop;

  const result = await resumeLiveEditing("ws");

  expect(listOwnerLiveDocuments).toHaveBeenNthCalledWith(2, {
    workspaceId: "ws",
    retiredAfter: "stopped.md",
  });
  expect(resumeOwnerLiveDocument.mock.calls.map(([input]) => input.path)).toEqual(["a.md", "b.md"]);
  expect(result.tried).toBe(2);
  expect(result.failed).toEqual([{ names: ["b.md"], error: new Error("The server refused it.") }]);
  expect(result.done).toEqual(["a.md"]);
});

it("does not count a document whose Resume ended as resumed", async () => {
  window.dohcDesktop = {
    listOwnerLiveDocuments: vi.fn(async () => ({
      documents: [row("moved.md"), row("kept.md")],
      nextCursor: null,
    })),
    resumeOwnerLiveDocument: vi.fn(async ({ path }: { path: string }) =>
      path === "moved.md" ? { ended: true } : { already: true },
    ),
  } as unknown as typeof window.dohcDesktop;

  const result = await resumeLiveEditing("ws");

  expect(result).toEqual({ tried: 2, failed: [], done: ["kept.md"] });
});

it("starts each refused share again and names the files of one that fails", async () => {
  const listOwnerLiveRefusals = vi
    .fn()
    .mockResolvedValueOnce({
      refusals: [{ shareId: "s1", paths: ["a.md"], code: "x", message: "m" }],
      nextCursor: "s1",
    })
    .mockResolvedValueOnce({
      refusals: [{ shareId: "s2", paths: ["b.md", "c.md"], code: "x", message: "m" }],
      nextCursor: null,
    });
  const retryOwnerLiveShare = vi.fn(async ({ shareId }: { shareId: string }) => {
    if (shareId === "s2") throw new Error("Still refused.");
  });
  window.dohcDesktop = {
    listOwnerLiveRefusals,
    retryOwnerLiveShare,
  } as unknown as typeof window.dohcDesktop;

  const result = await retryLiveShares("ws");

  expect(listOwnerLiveRefusals).toHaveBeenNthCalledWith(2, { workspaceId: "ws", after: "s1" });
  expect(retryOwnerLiveShare.mock.calls.map(([input]) => input.shareId)).toEqual(["s1", "s2"]);
  expect(result).toEqual({
    tried: 2,
    failed: [{ names: ["b.md", "c.md"], error: new Error("Still refused.") }],
  });
});
