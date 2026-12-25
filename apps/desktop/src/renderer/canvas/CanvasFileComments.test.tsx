// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { FileWithComments } from "./CanvasFileComments";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const comment = (id: string) => ({
  thread: { id, title: "", createdAtMs: 1, updatedAtMs: 1 },
  messages: [
    {
      id: `${id}-1`,
      threadId: id,
      authorKind: "human",
      authorDisplayName: "Sam",
      body: `Says ${id}`,
      createdAtMs: 1,
      presentation: { group: "sam", hue: null, self: true },
    },
  ],
  resolvedMarks: [],
  viewerAuthorId: "sam",
});

type Activity = { workspaceId?: string; chatChanged?: true; paths?: string[] };
type Answer = { threadIds: string[] };

async function show(ask: () => Promise<Answer>, comments = [comment("mine"), comment("ours")]) {
  const listeners = new Set<(event: Activity) => void>();
  const listOwnerOnlyComments = vi.fn(ask);
  vi.stubGlobal("dohcDesktop", {
    platform: "darwin",
    listFileComments: async () => ({ fileObjectId: "object", canComment: true, comments }),
    listOwnerOnlyComments,
    onWorkspaceActivity: (listener: (event: Activity) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onCloudSessionChanged: () => () => undefined,
  });
  render(
    <WorkspaceSessionProvider workspaceId="home">
      <FileWithComments workspaceId="home" path="notes/a.md" report={vi.fn()} onOpenPath={vi.fn()}>
        page
      </FileWithComments>
    </WorkspaceSessionProvider>,
  );
  await act(async () => {});
  const emit = (event: Activity) =>
    act(async () => {
      for (const listener of listeners) listener(event);
    });
  return { emit, listOwnerOnlyComments };
}
// The comments marked "Only you", by their words.
const marked = () =>
  screen
    .queryAllByTestId("file-comment")
    .filter((card) => within(card).queryByText("Only you"))
    .map((card) => within(card).getByText(/^Says /).textContent);

it("marks a comment that nobody the file is shared with can read, and no other", async () => {
  const { listOwnerOnlyComments } = await show(async () => ({ threadIds: ["mine"] }));
  expect(marked()).toEqual(["Says mine"]);
  expect(screen.getByText("Only you").title).toBe(
    "Nobody you share this file with can read this comment.",
  );
  // One ask for the file, not one for each comment.
  expect(listOwnerOnlyComments.mock.calls).toEqual([[{ workspaceId: "home", path: "notes/a.md" }]]);
});

it("asks again after a share, a move or a sync changed something, and every 30 seconds", async () => {
  let threadIds: string[] = [];
  const { emit } = await show(async () => ({ threadIds }));
  expect(marked()).toEqual([]);
  threadIds = ["mine"];
  // Someone was named or removed, or it was undone.
  await emit({ workspaceId: "home" });
  expect(marked()).toEqual(["Says mine"]);
  threadIds = ["mine", "ours"];
  // The app sent a move.
  await emit({ workspaceId: "home", chatChanged: true, paths: [] });
  expect(marked()).toEqual(["Says mine", "Says ours"]);
  threadIds = [];
  await emit({ workspaceId: "other" });
  expect(marked()).toHaveLength(2);
  // A share that ended on another device.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(30_000);
  });
  expect(marked()).toEqual([]);
});

it("shows the comments without a mark until the server answers, and once it can't", async () => {
  let answer: () => Promise<Answer> = () => new Promise(() => {});
  const { emit } = await show(() => answer());
  expect(screen.getByText("Says mine")).toBeTruthy();
  expect(marked()).toEqual([]);
  answer = async () => ({ threadIds: ["mine"] });
  await emit({ workspaceId: "home" });
  expect(marked()).toEqual(["Says mine"]);
  answer = async () => {
    throw new Error("offline");
  };
  await emit({ workspaceId: "home" });
  expect(marked()).toEqual([]);
  // Asking again doesn't bring the old answer back.
  answer = () => new Promise(() => {});
  await emit({ workspaceId: "home" });
  expect(marked()).toEqual([]);
});

it("asks nothing for a file without comments", async () => {
  const { listOwnerOnlyComments } = await show(async () => ({ threadIds: [] }), []);
  expect(listOwnerOnlyComments).not.toHaveBeenCalled();
});
