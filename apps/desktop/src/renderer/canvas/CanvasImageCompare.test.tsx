// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { CanvasImageCompare } from "./CanvasImageCompare";
import { canvasContext } from "./canvasContext.testSupport";
import { comparisonPng } from "./imageComparePng";
import type { CanvasContext, Placement } from "./types";

vi.mock("./imageComparePng", () => ({ comparisonPng: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const first = "Day/Light #1.png";
const second = "Night/Light #1.png";

function comparison(api = {}) {
  const ctx = canvasContext({ folder: "Studio" });
  const close = vi.fn();
  const selected: Placement[] = [first, second].map((path, i) => ({
    id: path,
    reference: "link-" + path,
    bounds: { x: 0, y: 0, width: 200, height: 300 },
    z: i,
    source: { kind: "file", path, expectedObjectId: i ? undefined : "id&a" },
  }));
  type Activity = { workspaceId: string; paths: string[] };
  const listeners = new Set<(event: Activity) => void>();
  vi.stubGlobal("dohcDesktop", {
    ...api,
    onWorkspaceActivity(listener: (event: Activity) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  const show = (workspaceId: string) => (
    <WorkspaceSessionProvider workspaceId={workspaceId}>
      <CanvasImageCompare ctx={ctx} selected={selected} close={close} />
    </WorkspaceSessionProvider>
  );
  const view = render(show(ctx.workspaceId));
  return {
    close,
    ctx,
    listeners,
    change: (next: Partial<CanvasContext>) => {
      Object.assign(ctx, next);
      view.rerender(show(ctx.workspaceId));
    },
    switchHome: () => view.rerender(show("other")),
    save: (path: string, workspaceId = ctx.workspaceId) =>
      act(() => {
        for (const listener of listeners) listener({ workspaceId, paths: [path] });
      }),
  };
}

function copyFixture() {
  const room = { id: "studio", fileLinks: { kind: "any" } } as CanvasContext["channel"];
  const tokens = ["1".repeat(32), "2".repeat(32)];
  const write = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { write } });
  vi.stubGlobal(
    "ClipboardItem",
    class {
      constructor(public data: Record<string, Blob>) {}
    },
  );
  const channels = vi.fn().mockResolvedValue({ channels: [room] });
  const links = [first, second].map((path) => ({
    reference: "link-" + path,
    open: { to: "file", path },
  }));
  const view = comparison({
    listChatChannels: channels,
    listWorkspaceVersions: async () => ({ activeVersionId: "main" }),
    describeWorkReferences: async () => ({ links }),
    fileTokens: async () => ({ tokens: tokens.slice() }),
  });
  const png = new Blob(["pixels"], { type: "image/png" });
  const draw = vi.mocked(comparisonPng).mockReset().mockResolvedValue(png);
  const button = () => screen.getByRole("button", { name: "Copy image" });
  const ready = () => waitFor(() => expect(button().getAttribute("aria-disabled")).toBe("false"));
  return { ...view, room, tokens, channels, links, write, draw, png, button, ready };
}

function load(path: string) {
  const img = screen.getByAltText(path);
  Object.defineProperties(img, { naturalWidth: { value: 360 }, naturalHeight: { value: 240 } });
  fireEvent.load(img);
  return img;
}

it("keeps keyboard focus and the exact split through A/B, zoom and layout switches", async () => {
  const { close, ctx } = comparison();
  const original = load(first);
  load(second);
  const stage = screen.getByRole("region", { name: "Image previews" });
  const divider = () => screen.getByRole("slider");
  divider().focus();
  fireEvent.keyDown(divider(), { key: "PageUp" });
  expect(divider().getAttribute("aria-valuenow")).toBe("60");
  fireEvent.keyDown(divider(), { key: "a" });
  expect(screen.queryByRole("slider")).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(stage));
  expect(screen.getByRole("img")).toBe(original);
  fireEvent.keyDown(stage, { key: "b" });
  expect(screen.getByRole("img").getAttribute("alt")).toBe(second);
  fireEvent.keyDown(stage, { key: "b" });
  expect(fireEvent.wheel(stage, { deltaY: -60, cancelable: true })).toBe(false);
  expect(screen.getByRole("button", { name: "Fit both images" }).textContent).toContain("×");
  fireEvent.click(screen.getByRole("button", { name: "Swap sides" }));
  expect(divider().getAttribute("aria-valuetext")).toBe("60% B, 40% A");
  const split = screen.getByRole("radio", { name: "Split" });
  fireEvent.keyDown(split, { key: "ArrowRight" });
  expect(screen.getByRole("radio", { name: "Side by side" }).getAttribute("aria-checked")).toBe(
    "true",
  );
  expect(screen.getByAltText(first)).toBe(original);
  fireEvent.click(split);
  expect(divider().getAttribute("aria-valuenow")).toBe("60");
  fireEvent.keyDown(stage, { key: "0" });
  expect(screen.getByRole("button", { name: "Fit both images" }).textContent).toBe("Fit");
  fireEvent.keyDown(stage, { key: "Escape" });
  expect(close).toHaveBeenCalledOnce();
  expect(ctx.open).not.toHaveBeenCalled();
  expect(ctx.refresh).not.toHaveBeenCalled();
});

it("can recover the handle from an edge and stops sweeping on lost capture", () => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(50, 0, 600, 400),
  );
  comparison();
  load(first);
  load(second);
  const stage = screen.getByRole("region", { name: "Image previews" });
  const divider = screen.getByRole("slider");
  stage.setPointerCapture = vi.fn();
  function point(target: HTMLElement, type: string, x: number) {
    const event = new MouseEvent(type, { bubbles: true, clientX: x, clientY: 200 });
    Object.defineProperties(event, { isPrimary: { value: true }, pointerId: { value: 4 } });
    fireEvent(target, event);
  }
  point(divider, "pointerdown", 350);
  point(stage, "pointermove", 20);
  expect(divider.getAttribute("aria-valuenow")).toBe("0");
  point(stage, "lostpointercapture", 20);
  point(stage, "pointermove", 400);
  expect(divider.getAttribute("aria-valuenow")).toBe("0");
  // The grip moved in from the edge. Grabbing it mustn't jump the seam to the grip.
  point(divider, "pointerdown", 72);
  point(stage, "pointermove", 372);
  point(stage, "pointerup", 372);
  expect(divider.getAttribute("aria-valuenow")).toBe("50");
  fireEvent.keyDown(divider, { key: "+" });
  point(stage, "pointerdown", 500);
  point(stage, "pointerup", 500);
  expect(divider.getAttribute("aria-valuenow")).toBe("75");
});

it("isolates a failed read, retries only it, and drops stale images and listeners on a home switch", () => {
  const { save, listeners, switchHome } = comparison();
  const original = load(first);
  expect(original.getAttribute("src")).toMatch(
    /^dohc-file:\/\/home\/Day\/Light%20%231.png\?objectId=id%26a&read=/,
  );
  const failed = screen.getByAltText(second);
  fireEvent.error(failed);
  expect(screen.getByRole("alert").textContent).toContain(second);
  expect(screen.queryByRole("slider")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  const replacement = load(second);
  expect(replacement.getAttribute("src")).not.toBe(failed.getAttribute("src"));
  fireEvent.error(failed);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByAltText(first)).toBe(original);
  save(first, "other");
  save("unrelated.png");
  expect(screen.getByAltText(first)).toBe(original);
  save(first);
  expect(screen.getByAltText(first)).not.toBe(original);
  expect(screen.getByAltText(second)).toBe(replacement);
  expect(screen.queryByRole("slider")).toBeNull();
  switchHome();
  fireEvent.load(original);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(listeners.size).toBe(0);
});

it("offers copy only on private local Main and checks the Room and the selected files again", async () => {
  const { change, room, channels, links, tokens, button, ready, draw, write } = copyFixture();
  const absent = () => expect(screen.queryByRole("button", { name: "Copy image" })).toBeNull();
  change({ channel: room, directOpen: false });
  absent();
  change({ directOpen: true, channel: { ...room, roomShared: true } });
  absent();
  change({ channel: room, openVersion: { id: "draft" } });
  absent();
  change({ openVersion: null });
  load(first);
  load(second);
  await ready();
  fireEvent.keyDown(button(), { key: "a" });
  fireEvent.click(button());
  expect(channels).not.toHaveBeenCalled();
  fireEvent.keyDown(button(), { key: "a" });
  channels.mockResolvedValueOnce({ channels: [{ ...room, roomShared: true }] });
  fireEvent.click(button());
  expect((await screen.findByRole("alert")).textContent).toContain("private canvas");
  links[0].open.path = "Moved.png";
  fireEvent.click(button());
  expect((await screen.findByRole("alert")).textContent).toContain("changed");
  links[0].open.path = first;
  tokens[0] = "3".repeat(32);
  fireEvent.click(button());
  expect((await screen.findByRole("alert")).textContent).toContain("changed");
  expect(draw).not.toHaveBeenCalled();
  tokens[0] = "1".repeat(32);
  channels.mockResolvedValueOnce({ channels: [room] }).mockResolvedValueOnce({ channels: [] });
  fireEvent.click(button());
  expect((await screen.findByRole("alert")).textContent).toContain("private canvas");
  expect(draw).toHaveBeenCalledOnce();
  expect(write).not.toHaveBeenCalled();
});

it("drops an unfinished PNG on a new load or home switch and reports only a confirmed copy", async () => {
  const { change, room, button, ready, save, switchHome, draw, png, write } = copyFixture();
  change({ channel: room, directOpen: true });
  load(first);
  load(second);
  await ready();
  const slow = Promise.withResolvers<Blob>();
  draw.mockReturnValueOnce(slow.promise);
  fireEvent.click(button());
  fireEvent.click(button());
  await waitFor(() => expect(draw).toHaveBeenCalledOnce());
  save(first);
  await act(async () => slow.resolve(png));
  expect(write).not.toHaveBeenCalled();
  load(first);
  await ready();
  write.mockRejectedValueOnce(new Error("denied"));
  fireEvent.click(button());
  expect((await screen.findByRole("alert")).textContent).toContain("clipboard");
  fireEvent.click(button());
  await waitFor(() => expect(button().textContent).toBe("Copied"));
  expect(write).toHaveBeenLastCalledWith([{ data: { "image/png": png } }]);
  const late = Promise.withResolvers<Blob>();
  draw.mockReturnValueOnce(late.promise);
  fireEvent.click(button());
  await waitFor(() => expect(draw).toHaveBeenCalledTimes(4));
  switchHome();
  await act(async () => late.resolve(png));
  expect(write).toHaveBeenCalledTimes(2);
});
