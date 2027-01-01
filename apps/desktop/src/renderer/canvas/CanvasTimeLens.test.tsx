// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type {
  EngineMomentRecord,
  ReadEngineMomentResult,
  WorkspaceActivityEvent,
} from "../../ipc/bridgeContract";
import { deferred } from "../../testing/deferred";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { CanvasTimeLens } from "./CanvasTimeLens";
import { endTypeAhead } from "./typeAhead";
import { compareSaves, onScreen, pageAt, type LensPage } from "./timeLens";
import type { CanvasContext } from "./types";

afterEach(() => {
  cleanup();
  endTypeAhead();
  vi.unstubAllGlobals();
});

const path = "Studio/Signal.md";
const page: LensPage = {
  id: "signal",
  bounds: { x: 200, y: 100, width: 410, height: 380 },
  z: 2,
  source: { kind: "file", path },
};
const camera = { x: 50, y: -10, zoom: 0.5 };
const room = { id: "room", fileLinks: { kind: "any" } };
const save = (id: string): EngineMomentRecord => ({
  id,
  path,
  versionId: "main",
  objectId: "signal-id",
  operation: "write",
  recordedAtMs: 1000,
  momentOrder: 1,
  origin: "ydoc",
});
const newest = save("newest");
const older = { ...save("older"), path: "Drafts/Signal.md" };
const lost = "Bring the blue lantern.";
const before = "Opening.\n" + lost + "\nEnd.";
const now = "Opening.\nBring the red boat.\nEnd.";
const detail = (m: EngineMomentRecord, afterText: string): ReadEngineMomentResult => ({
  moment: { ...m, afterText, beforeText: null },
});

function setup() {
  const events = new Set<(e: WorkspaceActivityEvent) => void>();
  const api = {
    platform: "win32",
    listWorkspaceFiles: vi.fn(async () => ({
      files: [{ path, kind: "file" }],
      visibility: { status: "ready", rules: [] },
    })),
    listFileChats: vi.fn(async () => ({ fileObjectId: "signal-id", threads: [] })),
    listEngineMoments: vi.fn(async () => ({
      activeVersionId: "main",
      moments: [
        newest,
        { ...save("secret"), protected: true },
        { ...save("renamed"), objectId: "another-object" },
        { ...save("elsewhere"), versionId: "draft" },
        older,
      ],
      nextCursor: null,
    })),
    readEngineMoment: vi.fn(
      async ({ momentId }: { momentId: string }): Promise<ReadEngineMomentResult> =>
        momentId === "newest" ? detail(newest, now) : detail(older, before),
    ),
    listChatChannels: vi.fn(async () => ({ channels: [room] })),
    createWorkspaceFile: vi.fn(async ({ relativePath }: { relativePath: string }) => ({
      path: relativePath,
    })),
    onWorkspaceActivity: (listen: (e: WorkspaceActivityEvent) => void) => {
      events.add(listen);
      return () => events.delete(listen);
    },
    onCloudSessionChanged: () => () => {},
  };
  vi.stubGlobal("dohcDesktop", api);
  const open = vi.fn();
  const close = vi.fn();
  const notice = vi.fn();
  const lens = (workspaceId = "home", placements = [page]) => (
    <WorkspaceSessionProvider workspaceId={workspaceId}>
      <CanvasTimeLens
        ctx={
          {
            workspaceId,
            folder: "canvas-a",
            canvasTitles: new Map([["canvas-a", "Canvas A"]]),
            directOpen: true,
            channel: room,
            files: placements.map((p) => ({ path: p.source.path, kind: "file" })),
            folders: [],
            refresh: vi.fn(),
            notice,
            open,
          } as unknown as CanvasContext
        }
        placements={placements}
        camera={camera}
        title={() => "Signal"}
        close={close}
      />
    </WorkspaceSessionProvider>
  );
  return {
    api,
    open,
    close,
    notice,
    lens,
    activity: (e: WorkspaceActivityEvent) =>
      act(() => {
        for (const listen of events) listen(e);
      }),
  };
}

it("recovers a selected part across a rename, skipping protected, replaced and draft moments and retrying a name race", async () => {
  const { api, open, close, notice, lens } = setup();
  api.createWorkspaceFile.mockRejectedValueOnce(
    Object.assign(new Error("Taken"), { code: "EEXIST" }),
  );
  render(lens());
  const text = await screen.findByDisplayValue(lost);
  expect(api.listEngineMoments).toHaveBeenCalledWith({
    workspaceId: "home",
    objectId: "signal-id",
    limit: 50,
  });
  expect(api.readEngineMoment.mock.calls.map(([p]) => p.momentId)).toEqual(["newest", "older"]);
  expect(screen.getByDisplayValue("Bring the red boat.")).toBeTruthy();
  fireEvent.select(text, { target: { selectionStart: 10, selectionEnd: 22 } });
  fireEvent.click(screen.getByRole("button", { name: "Recover selection as note" }));
  await waitFor(() => expect(open).toHaveBeenCalledOnce());
  const recovered = "canvas-a/Recovered Signal 2.md";
  expect(api.createWorkspaceFile).toHaveBeenLastCalledWith({
    workspaceId: "home",
    relativePath: recovered,
    initialText: "blue lantern",
    expectedVersionId: "main",
    exclusive: true,
  });
  expect(open).toHaveBeenCalledWith(
    { kind: "file", path: recovered },
    { x: 630, y: 100 },
    "edit",
    expect.objectContaining({
      note: { workspaceId: "home", versionId: "main", path: recovered },
      blank: false,
    }),
  );
  expect(close).toHaveBeenCalledOnce();
  expect(notice).toHaveBeenCalledOnce();
});

it("refuses a newly shared canvas, then a withdrawn moment, with no write or false success", async () => {
  const { api, open, close, notice, lens } = setup();
  render(lens());
  const recover = await screen.findByRole("button", { name: "Recover passage as note" });
  api.listChatChannels.mockResolvedValueOnce({
    channels: [{ ...room, fileLinks: { kind: "shared" } }],
  });
  fireEvent.click(recover);
  expect((await screen.findByRole("alert")).textContent).toContain("private");
  api.readEngineMoment.mockResolvedValueOnce({ status: "untracked", moment: null });
  fireEvent.click(recover);
  await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("access rules"));
  expect(screen.queryByDisplayValue(lost)).toBeNull();
  expect(api.createWorkspaceFile).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
  expect(notice).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
});

it("retires late text when rules change and a pending recovery when switching homes", async () => {
  const { api, lens, activity } = setup();
  const waiting = deferred<ReadEngineMomentResult>();
  api.readEngineMoment
    .mockResolvedValueOnce(detail(newest, now))
    .mockReturnValueOnce(waiting.promise);
  const view = render(lens());
  await waitFor(() => expect(api.readEngineMoment).toHaveBeenCalledTimes(2));
  api.listWorkspaceFiles.mockResolvedValueOnce({
    files: [],
    visibility: { status: "unavailable", rules: [] },
  });
  activity({ paths: [".dohc/files.toml"] });
  await screen.findByText(/unavailable or hidden/);
  await act(async () => waiting.resolve(detail(older, before)));
  expect(screen.queryByDisplayValue(lost)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Refresh saves" }));
  const recover = await screen.findByRole("button", { name: "Recover passage as note" });
  const pending = deferred<{ channels: (typeof room)[] }>();
  api.listChatChannels.mockReturnValueOnce(pending.promise);
  fireEvent.click(recover);
  await waitFor(() => expect(api.listChatChannels).toHaveBeenCalledOnce());
  view.rerender(lens("other-home", []));
  await act(async () => pending.resolve({ channels: [room] }));
  expect(api.createWorkspaceFile).not.toHaveBeenCalled();
  expect(screen.queryByDisplayValue(lost)).toBeNull();
});

it("names a single save’s preimage honestly and keeps the reading open after a failed create", async () => {
  const { api, lens, open, close } = setup();
  api.listEngineMoments.mockResolvedValue({
    activeVersionId: "main",
    moments: [newest],
    nextCursor: null,
  });
  api.readEngineMoment.mockResolvedValue({
    moment: { ...newest, beforeText: before, afterText: now },
  });
  api.createWorkspaceFile.mockRejectedValue(new Error("Write rejected"));
  render(lens());
  await screen.findByDisplayValue(lost);
  expect(screen.getByRole("slider").getAttribute("aria-valuetext")).toMatch(/^Before /);
  fireEvent.click(screen.getByRole("button", { name: "Full page" }));
  expect((screen.getByLabelText("Earlier text") as HTMLTextAreaElement).value).toBe(before);
  fireEvent.click(screen.getByRole("button", { name: "Recover page as note" }));
  await screen.findByRole("alert");
  expect(api.createWorkspaceFile).toHaveBeenCalledWith(
    expect.objectContaining({ initialText: before }),
  );
  expect(open).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
});

it("reaches and recovers the text before the oldest edit even after later saves", async () => {
  const { api, lens, open, activity } = setup();
  const first = "Find the lighthouse.";
  api.readEngineMoment.mockImplementation(async ({ momentId }) =>
    momentId === newest.id
      ? detail(newest, now)
      : { moment: { ...older, beforeText: first, afterText: before } },
  );
  render(lens());
  await screen.findByDisplayValue(lost);
  const earlier = screen.getByRole("button", { name: "Earlier save" });
  expect(earlier.hasAttribute("disabled")).toBe(false);
  fireEvent.click(earlier);
  await screen.findByDisplayValue(first);
  activity({ workspaceId: "home" });
  expect(screen.queryByDisplayValue(first)).toBeNull();
  await screen.findByDisplayValue(first);
  expect(screen.getByRole("slider").getAttribute("aria-valuetext")).toMatch(/^Before /);
  fireEvent.click(screen.getByRole("button", { name: "Recover passage as note" }));
  await waitFor(() => expect(open).toHaveBeenCalledOnce());
  expect(api.createWorkspaceFile).toHaveBeenCalledWith(
    expect.objectContaining({ initialText: first }),
  );
});

it("keeps the same saved passage and selection as new edits arrive, but retires both on replacement", async () => {
  const { api, lens, activity } = setup();
  render(lens());
  const text = await screen.findByDisplayValue(lost);
  fireEvent.select(text, { target: { selectionStart: 10, selectionEnd: 22 } });
  const fresh = save("fresh");
  api.listEngineMoments.mockResolvedValue({
    activeVersionId: "main",
    moments: [fresh, newest, older],
    nextCursor: null,
  });
  api.readEngineMoment.mockImplementation(async ({ momentId }) =>
    momentId === fresh.id
      ? detail(fresh, "Opening.\nBring the white sail.\nEnd.")
      : momentId === newest.id
        ? detail(newest, now)
        : detail(older, before),
  );
  activity({ workspaceId: "home", paths: [path], pathSetChanged: false });
  await screen.findByDisplayValue("Bring the white sail.");
  const selected = screen.getByDisplayValue(lost) as HTMLTextAreaElement;
  expect(selected.value.slice(selected.selectionStart, selected.selectionEnd)).toBe("blue lantern");
  expect(screen.getByRole("button", { name: "Recover selection as note" })).toBeTruthy();
  // If the current text now matches, there is no diff passage to hold
  // the selection. It still belongs to the very same saved page.
  const same = save("same");
  api.listEngineMoments.mockResolvedValueOnce({
    activeVersionId: "main",
    moments: [same, fresh, newest, older],
    nextCursor: null,
  });
  api.readEngineMoment.mockResolvedValueOnce(detail(same, before));
  activity({ workspaceId: "home", paths: [path] });
  await waitFor(() =>
    expect((screen.getByLabelText("Earlier text") as HTMLTextAreaElement).value).toBe(before),
  );
  const full = screen.getByLabelText("Earlier text") as HTMLTextAreaElement;
  expect(full.value.slice(full.selectionStart, full.selectionEnd)).toBe("blue lantern");
  api.listFileChats.mockResolvedValue({ fileObjectId: "replacement", threads: [] });
  activity({ workspaceId: "home", paths: [path], pathSetChanged: true });
  expect(screen.queryByDisplayValue(lost)).toBeNull();
  await screen.findByText(/No saved page text|no longer available/);
  expect(screen.queryByText("Recover selection as note")).toBeNull();
  expect(api.createWorkspaceFile).not.toHaveBeenCalled();
});

it("keeps relative images beside a private linked page and preserves its exact Markdown", async () => {
  const { api, lens, open } = setup();
  const linked = save("linked");
  const image = "# Route\r\n\r\n![Pier](plan.png)\r\n";
  api.listEngineMoments.mockResolvedValue({
    activeVersionId: "main",
    moments: [newest, linked],
    nextCursor: null,
  });
  api.readEngineMoment.mockImplementation(async ({ momentId }) =>
    momentId === newest.id ? detail(newest, now) : detail(linked, image),
  );
  render(lens());
  fireEvent.click(await screen.findByRole("button", { name: "Full page" }));
  fireEvent.click(screen.getByRole("button", { name: "Recover page as note" }));
  await waitFor(() => expect(open).toHaveBeenCalledOnce());
  expect(api.createWorkspaceFile).toHaveBeenCalledWith(
    expect.objectContaining({ relativePath: "Studio/Recovered Signal.md", initialText: image }),
  );
});

it("warns about an image from a former folder only while the chosen text includes it", async () => {
  const { api, lens, open } = setup();
  const image = "Route ![Pier](plan.png)";
  api.readEngineMoment.mockImplementation(async ({ momentId }) =>
    momentId === newest.id ? detail(newest, now) : detail(older, image),
  );
  render(lens());
  const earlier = await screen.findByDisplayValue(image);
  expect(screen.getByText(/relative links and images/i)).toBeTruthy();
  fireEvent.select(earlier, { target: { selectionStart: 0, selectionEnd: 5 } });
  expect(screen.queryByText(/relative links and images/i)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Recover selection as note" }));
  await waitFor(() => expect(open).toHaveBeenCalledOnce());
  expect(api.createWorkspaceFile).toHaveBeenCalledWith(
    expect.objectContaining({ relativePath: "canvas-a/Recovered Signal.md", initialText: "Route" }),
  );
});

it("keeps separate edits apart and never offers a clipped passage from a large diff", () => {
  expect(compareSaves("A\r\nB\r\nC", "X\nB\nY").passages).toEqual([
    { past: "A", latest: "X", offset: 0 },
    { past: "C", latest: "Y", offset: 4 },
  ]);
  expect(compareSaves("Long\n".repeat(1000), "Short\n".repeat(1000))).toEqual({
    passages: [],
    large: true,
  });
});

it("targets the frontmost page under a panned, zoomed glass", () => {
  expect(onScreen(page.bounds, camera)).toEqual({ x: 150, y: 40, width: 205, height: 190 });
  expect(pageAt([page, { ...page, z: 1, id: "behind" }], { x: 300, y: 200 })).toBe(page);
});
