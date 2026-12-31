// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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

function wall(extra: string[] = [], arrange?: (frames: Picture[]) => void, choices: string[] = []) {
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
    ...extra,
    ...choices,
  ];
  const ctx = canvasContext({
    folder: "Studio",
    channel: room,
    files: files.map((path) => ({ path, kind: "file" })),
  });
  const frames: Picture[] = [old, "Bay/Sand.jpg", ...extra].map((path, i) => ({
    id: String(i),
    reference: String(i).repeat(43),
    source: { kind: "file", path },
    bounds: { x: -320 + (i % 3) * 400, y: 90 + Math.floor(i / 3) * 300, width: 320, height: 230 },
    z: i,
  }));
  arrange?.(frames);
  const candidate = "c".repeat(43);
  const links = new Map(frames.map((p) => [p.reference, p.source.path]));
  const make = vi.fn(async ({ target }: { target: { path: string } }) => {
    links.set(candidate, target.path);
    return candidate;
  });
  const tokens = new Map(files.map((path, i) => [path, i.toString(16).padStart(32, "0")]));
  const check = vi.fn(async ({ paths }: { paths: string[] }) => ({
    tokens: paths.map((p) => tokens.get(p)),
  }));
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
    fileTokens: check,
  });
  const keep = vi.fn(() => true);
  const close = vi.fn();
  const show = (workspaceId = ctx.workspaceId) => (
    <WorkspaceSessionProvider workspaceId={workspaceId}>
      <CanvasPictureWall
        ctx={ctx}
        placements={frames}
        cards={frames}
        start={frames[0]!}
        deletedFolders={new Set(["Deleted"])}
        keep={keep}
        close={close}
      />
    </WorkspaceSessionProvider>
  );
  const view = render(show());
  const ready = async (path: string) => {
    const preview = await screen.findByAltText<HTMLImageElement>(path);
    const board = screen.getByRole("group", { name: "Pictures on this canvas" });
    await waitFor(() => expect(board.querySelector('[aria-pressed="true"] img[src]')).toBeTruthy());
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
    check,
    dialog: screen.getByRole("dialog"),
    leave: () => view.rerender(show("other")),
  };
}

it("tries a picture across the actual frames, peeks without a write, then keeps just that choice", async () => {
  const user = userEvent.setup();
  const { dialog, ctx, frames, ready, make, keep, close, candidate } = wall();
  const strip = screen.getByRole("group", { name: "Other pictures in this home" });
  expect(within(strip).getAllByRole("button")).toHaveLength(2);
  expect(button("Try " + next).getAttribute("aria-pressed")).toBe("true");
  button("Try " + next).focus();
  await user.keyboard("{ArrowRight}");
  expect(document.activeElement).toBe(button("Try " + another));
  const search = screen.getByRole("searchbox", { name: "Find a picture or folder" });
  await user.type(search, another);
  expect(within(strip).getAllByRole("button")).toHaveLength(1);
  await user.clear(search);
  expect(button("Try " + another).getAttribute("aria-pressed")).toBe("true");
  expect(document.activeElement).toBe(search);
  await user.keyboard("{Enter}");
  expect(document.activeElement).toBe(dialog);
  await user.keyboard("{ArrowDown}");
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

it("compares six complete arrangements and opens the keyboard selection without keeping it", async () => {
  const user = userEvent.setup();
  const { ready, make, dialog, frames } = wall(["A.jpg", "B.jpg", "C.jpg", "D.jpg"]);
  const preview = await ready(next);
  expect(document.activeElement).toBe(dialog);
  const originals = () => [
    ...dialog.querySelectorAll<HTMLImageElement>("[data-picture-place] img"),
  ];
  await user.keyboard("g");
  const group = screen.getByRole("group", { name: "Choose an arrangement" });
  const options = within(group).getAllByRole("button");
  expect(options).toHaveLength(6);
  const images = (option: HTMLElement) => [...option.querySelectorAll("img")];
  for (const [i, option] of options.entries()) {
    expect(option.getAttribute("aria-label")).toBe(
      "See " + next + " in place of " + frames[i].source.path,
    );
    expect(images(option).map((img) => img.src)).toEqual(
      originals().map((img, j) => (i === j ? preview.src : img.src)),
    );
    for (const [j, img] of images(option).entries()) {
      const spot = originals()[j].parentElement!.style;
      expect([img.style.left, img.style.top, img.style.width, img.style.height]).toEqual([
        spot.left,
        spot.top,
        spot.width,
        spot.height,
      ]);
    }
  }
  expect(document.activeElement).toBe(options[0]);
  await user.keyboard("{ArrowDown}[Space>]");
  expect(document.activeElement).toBe(options[1]);
  expect(options.filter((option) => option.tabIndex === 0)).toEqual([options[1]]);
  for (const option of options) {
    expect(images(option).map((img) => img.src)).toEqual(originals().map((img) => img.src));
  }
  await user.keyboard("[/Space]{Enter}");
  expect(group.isConnected).toBe(false);
  expect(document.activeElement).toBe(dialog);
  expect(button("Try in place of Bay/Sand.jpg").getAttribute("aria-pressed")).toBe("true");
  fireEvent.keyDown(dialog, { key: "Enter", repeat: true });
  expect(make).not.toHaveBeenCalled();
});

it("sweeps a thumbnail to a different place and cancels without creating a reference", async () => {
  const { dialog, ready, close, make } = wall(["Far.jpg"], ([first, second, far]) => {
    second.bounds = { ...first.bounds, y: first.bounds.y + 300 };
    far.bounds = { ...first.bounds, y: first.bounds.y + 8000 };
  });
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
  const top = place.style.top;
  hit.mockReturnValue(place);
  point("pointermove");
  expect(place.style.top).toBe(top);
  point("lostpointercapture");
  expect(place.style.top).not.toBe(top);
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

it("does not accept new bytes behind the same preview when moving to another place", async () => {
  const user = userEvent.setup();
  const { ready, tokens, keep, make } = wall();
  await ready(next);
  tokens.set(next, "f".repeat(32));
  await user.keyboard("{ArrowDown}{Enter}");
  expect(keep).not.toHaveBeenCalled();
  expect(screen.getByRole("alert").textContent).toContain("changed");
  expect(make).not.toHaveBeenCalled();
});

it("waits for the newly checked original and candidate even if both were already on screen", async () => {
  const user = userEvent.setup();
  const { ready, tokens, keep, make, check } = wall();
  await ready(next);
  const sand = "Bay/Sand.jpg";
  const original = () => button("Try in place of " + sand).querySelector("img")!;
  const seen = original().src;
  const thumb = button("Try " + another).querySelector("img")!;
  fireEvent.load(thumb);
  const thumbnail = thumb.src;
  tokens.set(sand, "f".repeat(32));
  await user.keyboard("{ArrowDown}[Space>][/Space]{Enter}");
  expect(make).not.toHaveBeenCalled();
  expect(original().src).not.toBe(seen);
  fireEvent.load(original());
  await waitFor(() => expect(button("Keep change").getAttribute("aria-disabled")).toBe("false"));
  tokens.set(another, "e".repeat(32));
  const pending = Promise.withResolvers<{ tokens: (string | undefined)[] }>();
  check.mockReturnValueOnce(pending.promise);
  await user.keyboard("{ArrowRight}{Enter}");
  expect(make).not.toHaveBeenCalled();
  expect(screen.queryByAltText(another)).toBeNull();
  expect(check.mock.calls.at(-1)?.[0].paths).toEqual([sand, another]);
  await act(async () => pending.resolve({ tokens: [tokens.get(sand), tokens.get(another)] }));
  const preview = await screen.findByAltText<HTMLImageElement>(another);
  expect(preview.src).not.toBe(thumbnail);
  fireEvent.error(preview);
  await user.keyboard("{Enter}");
  expect(keep).not.toHaveBeenCalled();
  expect(screen.getByRole("alert").textContent).toContain("open both pictures");
});

it("keeps keyboard focus and readable local arrangements across a long wall and a distant place", async () => {
  const user = userEvent.setup();
  const { ready, dialog, make } = wall(
    Array.from({ length: 9 }, (_, i) => `Line ${i}.jpg`),
    (frames) => {
      frames.forEach(({ bounds }, i) => {
        bounds.x = i === 10 ? 8000 : 0;
        bounds.y = i * 300;
      });
    },
    Array.from({ length: 60 }, (_, i) => `Spare ${i}.jpg`),
  );
  const preview = await ready(next);
  expect(parseFloat(preview.style.height)).toBeGreaterThan(30);
  expect(dialog.querySelectorAll("[data-picture-place]").length).toBeLessThan(5);
  await user.keyboard("g{PageDown}");
  const selected = () => dialog.querySelector('.pw-options [aria-pressed="true"]');
  expect(document.activeElement).toBe(selected());
  const options = screen.getByRole("group", { name: "Choose an arrangement" });
  for (const option of within(options).getAllByRole("button")) {
    const replacement = option.querySelector<HTMLElement>(".pw-replacement")!;
    expect(parseFloat(replacement.style.width)).toBeGreaterThan(20);
    expect(parseFloat(replacement.style.height)).toBeGreaterThan(30);
  }
  await user.keyboard("{End}{Enter}");
  const last = button("Try in place of Line 8.jpg");
  expect(last.getAttribute("aria-pressed")).toBe("true");
  last.focus();
  await user.keyboard("{ArrowDown}");
  expect(document.activeElement).toBe(button("Try in place of " + old));
  button("Try " + next).focus();
  await user.keyboard("{End}");
  expect(document.activeElement).toBe(button("Try Spare 59.jpg"));
  await user.keyboard("{ArrowRight}");
  expect(document.activeElement).toBe(button("Try " + next));
  expect(make).not.toHaveBeenCalled();
});

it("leaves a partly covered picture behind its neighbour in both views, even when selected", async () => {
  const user = userEvent.setup();
  const { ready } = wall(["C.jpg"], ([front, back]) => {
    front.bounds = { x: 0, y: 0, width: 400, height: 300 };
    front.z = 10;
    back.bounds = { ...front.bounds, x: 200, y: 100 };
  });
  await ready(next);
  await user.keyboard("{ArrowDown}");
  const preview = await ready(next);
  const front = button("Try in place of " + old);
  const back = button("Try in place of Bay/Sand.jpg");
  expect(Number(front.style.zIndex)).toBeGreaterThan(Number(back.style.zIndex));
  expect(preview.style.zIndex).toBe(back.style.zIndex);
  await user.keyboard("g");
  const option = button("See " + next + " in place of Bay/Sand.jpg");
  const images = option.querySelectorAll("img");
  expect(Number(images[0].style.zIndex)).toBeGreaterThan(Number(images[1].style.zIndex));
});
