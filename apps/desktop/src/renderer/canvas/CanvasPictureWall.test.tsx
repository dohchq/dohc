// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { CanvasPictureWall } from "./CanvasPictureWall";
import { canvasContext } from "./canvasContext.testSupport";
import type { Picture } from "./pictureWall";
import type { CanvasContext } from "./types";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const button = (name: string) => screen.getByRole("button", { name });
const old = "Bay/Light.jpg";
const next = "Bay/Blue #7.png";
const another = "Pier/Blue #7.png";

function wall() {
  const room = { id: "studio", fileLinks: { kind: "any" } } as CanvasContext["channel"];
  const files = [
    old,
    another,
    "Bay/Sand.jpg",
    next,
    "shared-with-me/Guest.jpg",
    ".cache/Copy.png",
    "Deleted/Trip.jpg",
    "Notes.md",
  ];
  const ctx = canvasContext({
    folder: "Studio",
    channel: room,
    files: files.map((path) => ({ path, kind: "file" })),
  });
  const frames: Picture[] = [old, "Bay/Sand.jpg"].map((path, i) => ({
    id: String(i),
    reference: String(i).repeat(43),
    source: { kind: "file", path },
    bounds: { x: -320 + i * 400, y: 90, width: 320, height: 230 },
    z: i,
  }));
  const candidate = "c".repeat(43);
  const links = new Map(frames.map((p) => [p.reference, p.source.path]));
  const make = vi.fn(async ({ target }: { target: { path: string } }) => {
    links.set(candidate, target.path);
    return candidate;
  });
  const tokens = new Map(files.map((path, i) => [path, String(i).repeat(32)]));
  vi.stubGlobal("dohcDesktop", {
    onWorkspaceActivity: () => () => {},
    makeWorkReference: make,
    describeWorkReferences: async ({ references }: { references: string[] }) => ({
      links: references.map((reference) => ({
        reference,
        open: { to: "file", path: links.get(reference) },
      })),
    }),
    listChatChannels: async () => ({ channels: [room] }),
    listWorkspaceVersions: async () => ({ activeVersionId: "main" }),
    fileTokens: async ({ paths }: { paths: string[] }) => ({
      tokens: paths.map((p) => tokens.get(p)),
    }),
  });
  const keep = vi.fn(() => true);
  const close = vi.fn();
  const show = (workspaceId = ctx.workspaceId) => (
    <WorkspaceSessionProvider workspaceId={workspaceId}>
      <CanvasPictureWall
        ctx={ctx}
        placements={frames}
        start={frames[0]!}
        deletedFolders={new Set(["Deleted"])}
        keep={keep}
        close={close}
      />
    </WorkspaceSessionProvider>
  );
  const view = render(show());
  const ready = async (path: string) => {
    const preview = screen.getByAltText(path);
    const board = screen.getByRole("group", { name: "Pictures on this canvas" });
    for (const img of board.querySelectorAll("button img")) fireEvent.load(img);
    fireEvent.load(preview);
    await waitFor(() => expect(button("Keep change").getAttribute("aria-disabled")).toBe("false"));
    return preview;
  };
  return {
    ctx,
    frames,
    keep,
    close,
    make,
    ready,
    candidate,
    tokens,
    dialog: screen.getByRole("dialog"),
    leave: () => view.rerender(show("other")),
  };
}

it("tries a picture across the actual frames, peeks without a write, then keeps just that choice", async () => {
  const { dialog, ctx, frames, ready, make, keep, close, candidate } = wall();
  const strip = screen.getByRole("group", { name: "Other pictures in this home" });
  expect(within(strip).getAllByRole("button")).toHaveLength(2);
  expect(button("Try " + next).getAttribute("aria-pressed")).toBe("true");
  fireEvent.keyDown(dialog, { key: "ArrowRight" });
  fireEvent.keyDown(dialog, { key: "ArrowDown" });
  const preview = await ready(another);
  const destination = button("Try in place of Bay/Sand.jpg");
  expect(destination.style.left).toBe(preview.style.left);
  expect(parseFloat(preview.style.left)).toBeCloseTo(55.56);
  fireEvent.keyDown(dialog, { key: " " });
  expect(preview.hidden).toBe(true);
  fireEvent.click(button("Keep change"));
  fireEvent.keyUp(dialog, { key: " " });
  expect(preview.hidden).toBe(false);
  expect(make).not.toHaveBeenCalled();
  fireEvent.keyDown(dialog, { key: "Enter" });
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  const file = { kind: "file", path: another };
  expect(make).toHaveBeenCalledExactlyOnceWith({ workspaceId: "home", target: file });
  expect(keep).toHaveBeenCalledExactlyOnceWith(frames[1], file, candidate);
  expect(ctx.open).not.toHaveBeenCalled();
});

it("shows one arrangement per place and opens the chosen one without keeping it", async () => {
  const { ready, make, dialog } = wall();
  const preview = await ready(next);
  fireEvent.keyDown(dialog, { key: "g" });
  const group = screen.getByRole("group", { name: "Choose an arrangement" });
  const options = within(group).getAllByRole("button");
  const images = () =>
    options.map((b) => [...b.querySelectorAll("img")].map((img) => img.getAttribute("src")));
  const url = preview.getAttribute("src");
  expect(images()).toEqual([
    [url, expect.stringContaining("Sand.jpg")],
    [expect.stringContaining("Light.jpg"), url],
  ]);
  fireEvent.keyDown(dialog, { key: " " });
  expect(images()[0]).toEqual(images()[1]);
  fireEvent.keyUp(dialog, { key: " " });
  fireEvent.click(options[1]!);
  expect(group.isConnected).toBe(false);
  expect(button("Try in place of Bay/Sand.jpg").getAttribute("aria-pressed")).toBe("true");
  expect(make).not.toHaveBeenCalled();
});

it("sweeps a thumbnail to a different place and cancels without creating a reference", async () => {
  const { dialog, ready, close, make } = wall();
  const thumb = button("Try " + another);
  thumb.setPointerCapture = vi.fn();
  const hit = vi.spyOn(document, "elementFromPoint");
  function point(type: string, from = thumb) {
    const event = new MouseEvent(type, { bubbles: true, clientX: 200, clientY: 50 });
    Object.defineProperties(event, { isPrimary: { value: true }, pointerId: { value: 2 } });
    fireEvent(from, event);
  }
  point("pointerdown");
  const place = button("Try in place of Bay/Sand.jpg");
  hit.mockReturnValue(place);
  point("pointermove");
  point("lostpointercapture");
  hit.mockReturnValue(button("Try in place of " + old));
  point("pointermove");
  const preview = await ready(another);
  expect(place.getAttribute("aria-pressed")).toBe("true");
  place.setPointerCapture = vi.fn();
  point("pointerdown", place);
  point("pointermove", place);
  point("lostpointercapture", place);
  fireEvent.click(place, { detail: 1 });
  expect(button("Try in place of " + old).getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(button("Original"));
  expect(preview.hidden).toBe(true);
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(close).toHaveBeenCalledOnce();
  expect(make).not.toHaveBeenCalled();
});

it("refuses unseen new bytes and drops a late reference after leaving the home", async () => {
  const { ready, make, keep, tokens, leave, candidate } = wall();
  await ready(next);
  tokens.set(next, "f".repeat(32));
  fireEvent.click(button("Keep change"));
  expect((await screen.findByRole("alert")).textContent).toContain("changed");
  expect(keep).not.toHaveBeenCalled();
  fireEvent.click(button("Refresh"));
  await ready(next);
  const delayed = Promise.withResolvers<string>();
  make.mockReturnValueOnce(delayed.promise);
  fireEvent.click(button("Keep change"));
  expect(make).toHaveBeenCalledTimes(2);
  leave();
  await act(async () => delayed.resolve(candidate));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(keep).not.toHaveBeenCalled();
});
