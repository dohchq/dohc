// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type VisualPreviewRequest } from "../../ipc/bridgeContract";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { CanvasBackground } from "./CanvasBackground";
import { copyCanvasBackground } from "./copyCanvasBackground";

const folder = "canvas-b537f412-cb5f-483c-a3be-01fc7308c54e";
const page = `${folder}/canvas.background.html`;
const picture = `dohc-file://ws/${folder}/canvas.background.svg?v=0`;
const token = (n: number) => String(n).padStart(64, "0");

let html: string;
let truncated: boolean;
let refused: boolean;
const readWorkspaceText = vi.fn(async (_input: { relativePath: string }) => ({
  text: html,
  truncated,
  contentHash: truncated ? null : "hash",
}));
const visualPreview = vi.fn(async (input: VisualPreviewRequest) => {
  if (input.action === "close") return { kind: "closed" as const };
  if (refused) throw new Error("No room");
  return {
    kind: "opened" as const,
    token: token(opened().length),
    url: "http://preview/" + token(opened().length),
  };
});
const writeWorkspaceAsset = vi.fn(async (_input: unknown) => undefined);
const createWorkspaceFile = vi.fn(async (_input: unknown) => ({ path: "" }));
const requests = () => visualPreview.mock.calls.map(([input]) => input);
const opened = () => requests().filter((input) => input.action === "open");
const closed = () => requests().filter((input) => input.action === "close");

beforeEach(() => {
  html = "<p>waves</p>";
  truncated = false;
  refused = false;
  vi.stubGlobal("dohcDesktop", {
    platform: "win32",
    readWorkspaceText,
    visualPreview,
    writeWorkspaceAsset,
    createWorkspaceFile,
  });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete document.documentElement.dataset.systemReducedMotion;
});

const report = vi.fn();
function show(props: Partial<Parameters<typeof CanvasBackground>[0]> = {}) {
  const element = (next: typeof props) => (
    <WorkspaceSessionProvider workspaceId="ws">
      <CanvasBackground
        workspaceId="ws"
        picture={picture}
        page={page}
        pageRevision="0"
        play
        onScreen
        report={report}
        {...props}
        {...next}
      />
    </WorkspaceSessionProvider>
  );
  const view = render(element({}));
  return { ...view, update: (next: typeof props) => view.rerender(element(next)) };
}
const frame = () => screen.queryByTitle("Canvas background");

it("runs the page in a scripts-only sandbox over its picture, out of reach of focus and the pointer", async () => {
  const { container, unmount } = show();
  const running = await screen.findByTitle("Canvas background");
  expect(running.getAttribute("sandbox")).toBe("allow-scripts");
  expect(running.getAttribute("allow")).toBe(
    "focus-without-user-activation 'none'; autoplay 'none'",
  );
  expect(running.closest("[inert][aria-hidden]")).toBeTruthy();
  expect(container.querySelector("img")?.getAttribute("src")).toBe(picture);
  expect(opened()).toEqual([{ action: "open", workspaceId: "ws", kind: "file", html }]);
  unmount();
  await waitFor(() =>
    expect(closed()).toEqual([{ action: "close", workspaceId: "ws", token: token(1) }]),
  );
});

it("restarts for an edited page and keeps running through a change to other files", async () => {
  const { update } = show();
  await screen.findByTitle("Canvas background");
  update({ pageRevision: "1" });
  await waitFor(() => expect(readWorkspaceText).toHaveBeenCalledTimes(2));
  await act(async () => undefined);
  expect(opened()).toHaveLength(1);
  html = "<p>stars</p>";
  update({ pageRevision: "2" });
  await waitFor(() => expect(frame()?.getAttribute("src")).toContain(token(2)));
  expect(closed()).toHaveLength(1);
});

it("stops while the window is hidden or its canvas is out of view, and keeps the picture", async () => {
  const visibility = vi.spyOn(document, "visibilityState", "get");
  const { container, update } = show();
  await screen.findByTitle("Canvas background");
  visibility.mockReturnValue("hidden");
  act(() => void document.dispatchEvent(new Event("visibilitychange")));
  expect(frame()).toBeNull();
  expect(container.querySelector("img")).toBeTruthy();
  visibility.mockReturnValue("visible");
  act(() => void document.dispatchEvent(new Event("visibilitychange")));
  await screen.findByTitle("Canvas background");
  update({ onScreen: false });
  expect(frame()).toBeNull();
  expect(container.querySelector("img")).toBeTruthy();
});

it("shows one still frame and runs nothing when the person asks for less motion", async () => {
  const { container } = show();
  await screen.findByTitle("Canvas background");
  act(() => void (document.documentElement.dataset.systemReducedMotion = "true"));
  await waitFor(() => expect(frame()).toBeNull());
  expect(container.querySelector("img")).toBeNull();
  expect(container.querySelector("canvas")).toBeTruthy();
});

it("asks again before running a page that changed since the person started it", async () => {
  const onReplaced = vi.fn();
  const { update } = show({ onReplaced, play: false });
  await act(async () => undefined);
  expect(readWorkspaceText).not.toHaveBeenCalled();
  update({ play: true });
  await screen.findByTitle("Canvas background");
  // Out of view when the owner's change arrives.
  update({ play: true, onScreen: false });
  html = "<p>changed</p>";
  update({ play: true, pageRevision: "1" });
  await waitFor(() => expect(onReplaced).toHaveBeenCalled());
  expect(opened()).toHaveLength(1);
  update({ play: false, pageRevision: "1" });
  update({ play: true, pageRevision: "1" });
  await waitFor(() => expect(opened()).toHaveLength(2));
});

it("stops a page once its file can no longer be read or run, keeps the picture and says why", async () => {
  const { container, update } = show();
  await screen.findByTitle("Canvas background");
  vi.useFakeTimers();
  try {
    truncated = true;
    update({ pageRevision: "1" });
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(frame()).toBeNull();
    expect(closed()).toHaveLength(1);
    expect(container.querySelector("img")).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(1500));
    expect(report).toHaveBeenCalledWith(
      "dohc could not read this canvas’s background.",
      expect.objectContaining({ message: expect.stringContaining("up to 2 MB") }),
      expect.any(Function),
      "canvas-background",
    );
  } finally {
    vi.useRealTimers();
  }

  // The same page back again runs again.
  truncated = false;
  update({ pageRevision: "2" });
  await screen.findByTitle("Canvas background");

  refused = true;
  html = "<p>stars</p>";
  update({ pageRevision: "3" });
  await waitFor(() => expect(frame()).toBeNull());
  expect(report).toHaveBeenLastCalledWith(
    "dohc could not run this canvas’s background.",
    expect.objectContaining({ message: "No room" }),
    null,
    "canvas-background",
  );
});

it("asks for another start when the page a person started can't be read, and never runs its replacement", async () => {
  truncated = true;
  const onReplaced = vi.fn();
  const { update } = show({ onReplaced });
  await waitFor(() => expect(readWorkspaceText).toHaveBeenCalledTimes(1));
  await act(async () => undefined);
  truncated = false;
  update({ onReplaced, pageRevision: "1" });
  await waitFor(() => expect(onReplaced).toHaveBeenCalled());
  expect(opened()).toEqual([]);
});

it("asks again when the page changes after a start but before it could run", async () => {
  const onReplaced = vi.fn();
  const { update } = show({ onReplaced, onScreen: false });
  html = "<p>changed</p>";
  update({ onScreen: false, pageRevision: "1" });
  expect(onReplaced).toHaveBeenCalled();
  update({ play: false, pageRevision: "1" });
  update({ onScreen: true, pageRevision: "1" });
  await screen.findByTitle("Canvas background");
});

it("asks again when the window is hidden before a started page was read", async () => {
  const visibility = vi.spyOn(document, "visibilityState", "get");
  const onReplaced = vi.fn();
  readWorkspaceText.mockReturnValueOnce(new Promise(() => undefined));
  show({ onReplaced });
  await waitFor(() => expect(readWorkspaceText).toHaveBeenCalled());
  expect(onReplaced).not.toHaveBeenCalled();
  visibility.mockReturnValue("hidden");
  act(() => void document.dispatchEvent(new Event("visibilitychange")));
  expect(onReplaced).toHaveBeenCalled();
});

it("goes back to waiting for a start when a page can't be opened", async () => {
  refused = true;
  const onReplaced = vi.fn();
  show({ onReplaced });
  await waitFor(() => expect(onReplaced).toHaveBeenCalled());
  expect(report).toHaveBeenCalledTimes(1);
});

it("says why a page fails even while its file keeps changing", async () => {
  truncated = true;
  vi.useFakeTimers();
  try {
    const { update } = show();
    for (let n = 1; n <= 4; n++) {
      await act(() => vi.advanceTimersByTimeAsync(1000));
      update({ pageRevision: String(n) });
    }
  } finally {
    vi.useRealTimers();
  }
  expect(report).toHaveBeenCalled();
});

it("says a started page can't be read, then goes back to waiting for a start", async () => {
  truncated = true;
  const onReplaced = vi.fn();
  vi.useFakeTimers();
  try {
    show({ onReplaced });
    await act(() => vi.advanceTimersByTimeAsync(0));
    await act(() => vi.advanceTimersByTimeAsync(1500));
    expect(onReplaced).toHaveBeenCalled();
    expect(report).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it("says nothing when a file fails to load because it was just deleted", async () => {
  const { container, update, unmount } = show();
  await screen.findByTitle("Canvas background");
  vi.useFakeTimers();
  try {
    readWorkspaceText.mockRejectedValueOnce(new Error("No such file"));
    update({ pageRevision: "1", picture: picture + "1" });
    fireEvent.error(container.querySelector("img")!);
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(frame()).toBeNull();
    unmount();
    await vi.advanceTimersByTimeAsync(10_000);
  } finally {
    vi.useRealTimers();
  }
  expect(report).not.toHaveBeenCalled();
});

it("holds a picture of any shape still at a size the window can draw", () => {
  document.documentElement.dataset.systemReducedMotion = "true";
  const drawn: HTMLImageElement[] = [];
  vi.stubGlobal("Image", function () {
    const image = { naturalWidth: 1, naturalHeight: 1000 } as HTMLImageElement;
    drawn.push(image);
    return image;
  });
  const { container } = show({ page: undefined });
  drawn[0]!.onload?.call(drawn[0]!, new Event("load"));
  expect(container.querySelector("canvas")).toMatchObject({ width: 4, height: 3840 });
});

it("copies both files into another canvas under the same names", async () => {
  const files = { page, picture: `${folder}/canvas.background.png` };
  await copyCanvasBackground("ws", files, "canvas-copy");
  expect(writeWorkspaceAsset).toHaveBeenCalledWith({
    workspaceId: "ws",
    relativePath: "canvas-copy/canvas.background.png",
    copyOf: files.picture,
  });
  expect(createWorkspaceFile).toHaveBeenCalledWith({
    workspaceId: "ws",
    relativePath: "canvas-copy/canvas.background.html",
    initialText: html,
    exclusive: true,
  });
});
