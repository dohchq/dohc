// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deferred } from "../../testing/deferred";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { requestFileComment } from "../workbench/fileComments";
import {
  FileCommentsBeside,
  FileCommentsToggle,
  FileWithComments,
  useFileCommentsPanel,
  useFileCommentThreads,
} from "./CanvasFileComments";

let shown: DocumentVisibilityState = "visible";
beforeEach(() => {
  vi.useFakeTimers();
  shown = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => shown);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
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
type Answer = { threadIds: string[] | null };
const file = { workspaceId: "home", path: "notes/a.md", report: vi.fn(), onOpenPath: vi.fn() };

/** The owner's file window, by its comments alone. */
function OwnFile() {
  const threads = useFileCommentThreads({ ...file, enabled: true });
  const panel = useFileCommentsPanel(threads, true);
  return (
    <>
      <FileCommentsToggle panel={panel} />
      <FileCommentsBeside {...file} threads={threads} panel={panel} own />
    </>
  );
}

async function show(
  ask: () => Promise<Answer>,
  { comments = [comment("mine"), comment("ours")], window: shownFile = <OwnFile /> } = {},
) {
  const activity = new Set<(event: Activity) => void>();
  const session = new Set<(event: { phase: string }) => void>();
  const listen =
    <Event,>(listeners: Set<(event: Event) => void>) =>
    (listener: (event: Event) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    };
  const listOwnerOnlyComments = vi.fn(ask);
  vi.stubGlobal("dohcDesktop", {
    platform: "darwin",
    listFileComments: async () => ({ fileObjectId: "object", canComment: true, comments }),
    listOwnerOnlyComments,
    onWorkspaceActivity: listen(activity),
    onCloudSessionChanged: listen(session),
  });
  render(<WorkspaceSessionProvider workspaceId="home">{shownFile}</WorkspaceSessionProvider>);
  await act(async () => {});
  return {
    asked: listOwnerOnlyComments,
    emit: (event: Activity) =>
      act(async () => {
        for (const listener of activity) listener(event);
      }),
    account: (phase: string) =>
      act(async () => {
        for (const listener of session) listener({ phase });
      }),
  };
}
const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
// The comments that say "Only you", by their words. A label that only keeps its place says nothing.
const marked = () =>
  screen
    .queryAllByTestId("file-comment")
    .filter((card) => {
      const label = within(card).queryByText("Only you");
      return label !== null && !label.classList.contains("invisible");
    })
    .map((card) => within(card).getByText(/^Says /).textContent);

it("returns to a typed comment without replacing its text or quote", async () => {
  await show(async () => ({ threadIds: [] }));
  const start = (quote: string) =>
    act(() => requestFileComment(file.workspaceId, file.path, { kind: "comment", quote }));
  start("First selection");
  const field = screen.getByPlaceholderText("Comment on this text…") as HTMLTextAreaElement;
  fireEvent.change(field, { target: { value: "In progress" } });
  for (const again of [
    () => fireEvent.click(screen.getByTestId("file-comment-new")),
    () => start("Next selection"),
  ]) {
    field.blur();
    again();
    await wait(30);
    expect(field.value).toBe("In progress");
    expect(screen.getByText("First selection")).toBeTruthy();
    expect(document.activeElement).toBe(field);
  }
});

it("marks a comment that nobody the file is shared with can read, and no other", async () => {
  const { asked } = await show(async () => ({ threadIds: ["mine"] }));
  expect(marked()).toEqual(["Says mine"]);
  const why = "Nobody you share this file with can read this comment.";
  expect(screen.getByText("Only you").title).toBe(why);
  // A title is only for a pointer.
  expect(screen.getByText("Only you").textContent).toBe(`Only you. ${why}`);
  // One ask for the file, not one for each comment.
  expect(asked.mock.calls).toEqual([[{ workspaceId: "home", path: "notes/a.md" }]]);
});

it("says nothing from the moment something changed until the server answers again", async () => {
  let answer = async (): Promise<Answer> => ({ threadIds: ["mine"] });
  const { emit, account, asked } = await show(() => answer());
  const steps = {
    "a share": () => emit({ workspaceId: "home" }),
    "a sync": () => emit({ workspaceId: "home", chatChanged: true, paths: [] }),
    "another file": () => emit({ workspaceId: "home", paths: ["notes/b.md"] }),
    everything: () => emit({}),
    "signing out": () => account("changing"),
    "coming back": () => act(async () => void fireEvent.focus(window)),
  };
  for (const [what, change] of Object.entries(steps)) {
    expect(marked(), what).toEqual(["Says mine"]);
    const slow = deferred<Answer>();
    answer = () => slow.promise;
    await change();
    expect(marked(), what).toEqual([]);
    // More changes don't bring it back, and only the newest question's answer counts.
    const newest = deferred<Answer>();
    answer = () => newest.promise;
    await change();
    await act(async () => slow.resolve({ threadIds: ["mine", "ours"] }));
    expect(marked(), what).toEqual([]);
    await act(async () => newest.resolve({ threadIds: ["mine"] }));
  }
  expect(marked()).toEqual(["Says mine"]);
  const before = asked.mock.calls.length;
  await emit({ workspaceId: "other" });
  expect(asked).toHaveBeenCalledTimes(before);
  answer = async () => ({ threadIds: [] });
  await emit({ workspaceId: "home" });
  expect(screen.queryByText("Only you")).toBeNull();
});

it("says nothing while nobody can say", async () => {
  let answer: () => Promise<Answer> = () => new Promise(() => {});
  const { emit } = await show(() => answer());
  expect(screen.getByText("Says mine")).toBeTruthy();
  expect(marked()).toEqual([]);
  for (const unknown of [
    async () => ({ threadIds: null }),
    async () => {
      throw new Error("closed");
    },
  ]) {
    answer = async () => ({ threadIds: ["mine"] });
    await emit({ workspaceId: "home" });
    expect(marked()).toEqual(["Says mine"]);
    answer = unknown;
    // The regular question, which puts nothing in doubt by itself.
    await wait(30_000);
    expect(marked()).toEqual([]);
  }
});

it("asks every 30 seconds only while someone can see the comments", async () => {
  const slow = deferred<Answer>();
  let answer = async (): Promise<Answer> => ({ threadIds: ["mine"] });
  const { asked, emit } = await show(() => answer());
  // The label stays through a regular question.
  answer = () => slow.promise;
  await wait(30_000);
  expect(asked).toHaveBeenCalledTimes(2);
  expect(marked()).toEqual(["Says mine"]);
  // A share made on a phone.
  await act(async () => slow.resolve({ threadIds: [] }));
  expect(marked()).toEqual([]);

  const toggle = screen.getByTestId("file-comments-toggle");
  await act(async () => void fireEvent.click(toggle));
  await emit({ workspaceId: "home" });
  await wait(90_000);
  expect(asked).toHaveBeenCalledTimes(2);
  answer = async () => ({ threadIds: ["ours"] });
  await act(async () => void fireEvent.click(toggle));
  expect(asked).toHaveBeenCalledTimes(3);
  expect(marked()).toEqual(["Says ours"]);

  shown = "hidden";
  await act(async () => void fireEvent(document, new Event("visibilitychange")));
  await wait(90_000);
  expect(asked).toHaveBeenCalledTimes(3);
});

it("asks nothing for a file without comments, or one received from someone else", async () => {
  const none = await show(async () => ({ threadIds: ["mine"] }), { comments: [] });
  expect(none.asked).not.toHaveBeenCalled();
  cleanup();
  const received = <FileWithComments {...file}>page</FileWithComments>;
  const { asked, emit } = await show(async () => ({ threadIds: ["mine"] }), { window: received });
  expect(screen.getByText("Says mine")).toBeTruthy();
  await emit({ workspaceId: "home" });
  await wait(60_000);
  expect(asked).not.toHaveBeenCalled();
  expect(marked()).toEqual([]);
});
