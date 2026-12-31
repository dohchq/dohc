// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import boats from "../../../../../examples/piano-by-sea/Boats.md?raw";
import vans from "../../../../../examples/piano-by-sea/Vans.md?raw";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { CanvasPlay } from "./CanvasPlay";
import type { CanvasPosition, CanvasStageHandle } from "./CanvasStage";
import { canvasContext } from "./canvasContext.testSupport";
import type { PlayEdge } from "./canvasPlayModel";
import { endTypeAhead } from "./typeAhead";
import type { CanvasContext, Placement } from "./types";

afterEach(() => {
  cleanup();
  endTypeAhead();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function widget(id: string, x: number): Placement {
  return {
    id,
    reference: id,
    bounds: { x, y: 0, width: 400, height: 320 },
    source: { kind: "file", path: id + ".md" },
    z: 1,
  };
}

const ferry = widget("Ferry", 0);
const bridge = widget("Bridge", 600);
const gate = widget("Gate", 1200);
const cards = [gate, bridge, ferry];
const button = (name: string) => screen.getByRole("button", { name });
const key = (key: string) => fireEvent.keyDown(document.activeElement!, { key });

function play(edges: PlayEdge[], received = false, initial = cards, home?: CanvasContext) {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.classList.contains("cv-play-window")
      ? new DOMRect(20, 60, 800, 400)
      : new DOMRect(0, 0, 840, 540);
  });
  const origin = { center: { x: -20, y: 500 }, zoom: 0.52 };
  const position = { current: origin as CanvasPosition | null };
  const restore = vi.fn((view: CanvasPosition | null) => (position.current = view));
  const stage = { current: { restore, moving: () => false } as unknown as CanvasStageHandle };
  const focus = vi.fn();
  function Canvas({ placements }: { placements: Placement[] }) {
    const [open, setOpen] = useState(false);
    return (
      <WorkspaceSessionProvider workspaceId="home">
        <button type="button" onClick={() => setOpen(true)}>
          Play canvas
        </button>
        {open && (
          <CanvasPlay
            received={received}
            exportFrom={home}
            ctx={{ title: "Crossing" }}
            placements={placements}
            title={(p) => p.id}
            active="Bridge"
            stage={stage}
            position={position}
            focus={focus}
            edges={edges}
            close={() => setOpen(false)}
          />
        )}
      </WorkspaceSessionProvider>
    );
  }
  const { rerender } = render(<Canvas placements={initial} />);
  const entry = button("Play canvas");
  entry.focus();
  fireEvent.click(entry);
  return {
    focus,
    origin,
    position,
    entry,
    change: (placements: Placement[]) => rerender(<Canvas placements={placements} />),
  };
}

it("waits at forks, treats a loop as a return and restores camera and both kinds of focus", async () => {
  const { focus, position, origin, entry } = play([
    { from: "Gate", to: "Bridge" },
    { from: "Gate", to: "Ferry", label: "By sea" },
    { from: "Ferry", to: "Gate" },
  ]);
  expect(focus).toHaveBeenLastCalledWith("Gate");
  expect(position.current?.center.x).toBe(1400);
  expect(position.current?.zoom).toBe(1.25);
  key("ArrowRight");
  expect(document.activeElement).toBe(button("Go to By sea · Ferry"));
  expect(focus).toHaveBeenLastCalledWith("Gate");
  key("1");
  expect(focus).toHaveBeenLastCalledWith("Ferry");
  key("ArrowRight");
  expect(focus).toHaveBeenLastCalledWith("Ferry");
  fireEvent.click(button("Return to Gate"));
  expect(focus).toHaveBeenLastCalledWith("Gate");
  key("2");
  expect(focus).toHaveBeenLastCalledWith("Bridge");
  fireEvent.click(button("Try another path"));
  expect(focus).toHaveBeenLastCalledWith("Gate");
  key("Escape");
  await Promise.resolve();
  expect(position.current).toEqual(origin);
  expect(focus).toHaveBeenLastCalledWith("Bridge");
  expect(document.activeElement).toBe(entry);
});

it("jumps by map, goes back along the chosen path and skips a repointed widget on exit", () => {
  const { focus, position, change } = play([]);
  expect(screen.getByText(/Draw arrows/)).toBeTruthy();
  key("m");
  fireEvent.click(screen.getByRole("button", { name: /Gate/ }));
  expect(focus).toHaveBeenLastCalledWith("Gate");
  key("ArrowLeft");
  expect(focus).toHaveBeenLastCalledWith("Ferry");
  key("ArrowRight");
  expect(focus).toHaveBeenLastCalledWith("Bridge");
  change([ferry, { ...bridge, reference: "Different" }, widget("Gate", 3500)]);
  expect(focus).toHaveBeenLastCalledWith("Ferry");
  key("ArrowRight");
  expect(position.current?.center.x).toBe(3700);
  key("Home");
  expect(focus).toHaveBeenLastCalledWith("Ferry");
  key("Escape");
  expect(focus).toHaveBeenLastCalledWith(null);
});

it("reads a long page without sending its editor keys or losing its previous place", () => {
  const { entry } = play([]);
  const host = entry.parentElement!;
  host.dataset.currentCanvas = "crossing";
  const card = document.createElement("article");
  card.className = "cv-card";
  card.dataset.cvActive = "";
  card.dataset.cvId = ferry.id;
  const pane = document.createElement("div");
  pane.dataset.testid = "view-markdown";
  Object.defineProperties(pane, {
    clientHeight: { value: 200 },
    scrollHeight: { value: 1600 },
  });
  pane.scrollTop = 50;
  card.append(pane);
  host.append(card);
  key("PageDown");
  expect(pane.scrollTop).toBe(220);
  fireEvent.wheel(screen.getByRole("dialog").querySelector(".cv-play-window")!, { deltaY: 80 });
  expect(pane.scrollTop).toBe(300);
  key("ArrowRight");
  expect(pane.scrollTop).toBe(50);
});

it("drops a withdrawn destination from an open received map and leaves out authoring hints", () => {
  const { change } = play([], true);
  expect(screen.getByText("Following the layout")).toBeTruthy();
  key("m");
  change([ferry]);
  expect(screen.queryByText("Bridge")).toBeNull();
  key("Escape");
  expect(screen.getByRole("dialog", { name: "Play Crossing" })).toBeTruthy();
  expect(screen.queryByText(/Add another widget|Draw arrows/)).toBeNull();
  change([]);
  expect(screen.getByText("No widgets are available to play.")).toBeTruthy();
  fireEvent.click(button("Back to canvas"));
  expect(screen.queryByRole("dialog")).toBeNull();
});

function crossing(received = false, rules: { path: string; export: "excluded" }[] = []) {
  const ctx = canvasContext({ folder: "canvas-1", directOpen: true });
  ctx.channel = { ...ctx.channel, id: "room", fileLinks: { kind: "any" } };
  const stops = ["Piano", "Fish Market", "Shipyard", "Lighthouse", "Vans", "Boats"].map((name, i) =>
    widget(name, i * 500),
  );
  const readWorkspaceText = vi.fn(async ({ relativePath }: { relativePath: string }) => ({
    text: relativePath === "Vans.md" ? vans : boats,
  }));
  const versions = { activeVersionId: "main" };
  const createWorkspaceFile = vi.fn(async ({ relativePath }: { relativePath: string }) => ({
    path: relativePath,
  }));
  vi.stubGlobal("dohcDesktop", {
    platform: "win32",
    createWorkspaceFile,
    readWorkspaceText,
    retryEngineYDocSave: async () => "settled",
    listWorkspaceFiles: async () => ({
      files: stops.map((s) => s.source),
      visibility: { status: "ready", rules, ignoresCase: false },
    }),
    listChatChannels: async () => ({ channels: [ctx.channel] }),
    listWorkspaceVersions: async () => versions,
    describeWorkReferences: async () => ({
      links: stops.map((s) => ({
        reference: s.reference,
        open: { to: "file", path: s.id + ".md" },
      })),
    }),
  });
  return {
    ...play([{ from: "Piano", to: "Lighthouse" }], received, stops, ctx),
    ctx,
    createWorkspaceFile,
    stops,
    versions,
    readWorkspaceText,
  };
}

function pick(label: string, value: string) {
  fireEvent.change(screen.getByRole("combobox", { name: label }), { target: { value } });
}

async function suggest() {
  fireEvent.click(button("Find a path"));
  await screen.findByRole("combobox", { name: "First route note" });
  pick("First route note", "Vans");
  pick("Second route note", "Boats");
}

it("joins the two sample notes without using a shortcut in ink, then plays either crossing", async () => {
  const { focus, change, stops, readWorkspaceText } = crossing();
  await suggest();
  expect(readWorkspaceText).not.toHaveBeenCalled();
  fireEvent.click(button("Compare links"));
  await screen.findByText("Only together");
  expect(screen.getAllByText("No path")).toHaveLength(2);
  expect(screen.getByText("2 steps")).toBeTruthy();
  expect(readWorkspaceText.mock.calls.map(([read]) => read.relativePath).sort()).toEqual([
    "Boats.md",
    "Vans.md",
  ]);
  pick("Start", "Lighthouse");
  expect(button("Play path").hasAttribute("disabled")).toBe(true);
  pick("Start", "Piano");
  pick("Destination", "Shipyard");
  expect(screen.queryByText("Only together")).toBeNull();
  pick("Destination", "Lighthouse");
  fireEvent.click(button("Play path"));
  expect(screen.queryByRole("button", { name: "Save playable copy" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Keep this path" })).toBeNull();
  fireEvent.click(button("Go to Vans · The van has a tail lift. · Fish Market"));
  expect(focus).toHaveBeenLastCalledWith("Fish Market");
  fireEvent.click(button("Next Boats · Jo’s ferry takes 300 kg. · Lighthouse"));
  expect(focus).toHaveBeenLastCalledWith("Lighthouse");
  fireEvent.click(button("Try another path"));
  key("2");
  expect(focus).toHaveBeenLastCalledWith("Shipyard");
  change(stops.filter((s) => s.id !== "Boats"));
  expect(screen.queryByText(/deck crane/)).toBeNull();
  expect(button("Next Lighthouse")).toBeTruthy();
});

async function arrive() {
  const home = crossing();
  await suggest();
  fireEvent.click(button("Compare links"));
  await screen.findByText("Only together");
  fireEvent.click(button("Play path"));
  key("1");
  key("ArrowRight");
  fireEvent.click(button("Keep this path"));
  await screen.findByRole("textbox", { name: "Page title" });
  return home;
}

it("keeps just the reviewed crossing after changing the fork and title", async () => {
  const { ctx, createWorkspaceFile, readWorkspaceText } = await arrive();
  expect(screen.getByText("The van has a tail lift.")).toBeTruthy();
  fireEvent.click(button("Back to Play"));
  fireEvent.click(button("Try another path"));
  key("2");
  key("ArrowRight");
  fireEvent.click(button("Keep this path"));
  const field = await screen.findByRole("textbox", { name: "Page title" });
  const markdown = () =>
    screen.getByRole("dialog", { name: "Keep this path" }).querySelector("pre")!.textContent;
  const reviewed = markdown();
  expect(reviewed).toContain(
    "[[/Piano.md|Piano]] → [[/Shipyard.md|Shipyard]] — The flatbed fits the gate.",
  );
  expect(reviewed).toContain(
    "[[/Shipyard.md|Shipyard]] → [[/Lighthouse.md|Lighthouse]] — The tug has a deck crane.",
  );
  expect(reviewed).not.toMatch(/Boats|Vans|Fish Market|tail lift/);
  fireEvent.change(field, { target: { value: "Late crossing" } });
  expect(markdown()).toBe(reviewed);
  expect(createWorkspaceFile).not.toHaveBeenCalled();
  const create = button("Create page");
  fireEvent.click(create);
  fireEvent.click(create);
  await waitFor(() => expect(ctx.open).toHaveBeenCalledOnce());
  const path = "canvas-1/Late crossing.md";
  expect(createWorkspaceFile).toHaveBeenCalledExactlyOnceWith({
    workspaceId: "home",
    relativePath: path,
    expectedVersionId: "main",
    exclusive: true,
    initialText: reviewed,
  });
  expect(ctx.open).toHaveBeenCalledWith(
    { kind: "file", path },
    undefined,
    "edit",
    expect.anything(),
  );
  expect(readWorkspaceText).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("rechecks Main after preview and refuses a late second placement", async () => {
  const { change, stops, versions, createWorkspaceFile } = await arrive();
  versions.activeVersionId = "draft";
  fireEvent.click(button("Create page"));
  await screen.findByRole("alert");
  expect(createWorkspaceFile).not.toHaveBeenCalled();
  versions.activeVersionId = "main";
  change([...stops, { ...stops[1]!, id: "market again" }]);
  expect((await screen.findByRole("alert")).textContent).toMatch(/repeated cards/);
  expect(button("Create page").hasAttribute("disabled")).toBe(true);
  expect(createWorkspaceFile).not.toHaveBeenCalled();
  change(stops.filter((stop) => stop.id !== "Fish Market"));
  expect(screen.queryByRole("dialog", { name: "Keep this path" })).toBeNull();
  expect(button("Next Lighthouse")).toBeTruthy();
});

it("never retries a lost reply or opens a page that might not have been created", async () => {
  const { ctx, createWorkspaceFile } = await arrive();
  createWorkspaceFile.mockRejectedValueOnce(new Error("The request timed out."));
  fireEvent.click(button("Create page"));
  expect((await screen.findByRole("alert")).textContent).toMatch(/Check Files/);
  expect(button("Create page").hasAttribute("disabled")).toBe(true);
  fireEvent.click(button("Back to Play"));
  expect(createWorkspaceFile).toHaveBeenCalledOnce();
  expect(ctx.open).not.toHaveBeenCalled();
});

it("plays a local-only stop but keeps it out of a saved path", async () => {
  crossing(false, [{ path: "Shipyard.md", export: "excluded" }]);
  await suggest();
  fireEvent.click(button("Compare links"));
  await screen.findByText("Only together");
  fireEvent.click(button("Play path"));
  key("2");
  key("ArrowRight");
  fireEvent.click(button("Save this path"));
  await screen.findByText("Select all");
  expect(screen.getAllByRole("checkbox")).toHaveLength(3);
  expect(screen.queryByText("Fish Market")).toBeNull();
  fireEvent.click(button("Select all"));
  fireEvent.click(button("Review copy"));
  expect((await screen.findByRole("alert")).textContent).toMatch(/Shipyard.*out of exports/);
});

it("returns to ordinary Play without having to exit the canvas", async () => {
  crossing();
  await suggest();
  fireEvent.click(button("Compare links"));
  await screen.findByText("Only together");
  fireEvent.click(button("Play path"));
  fireEvent.click(button("Leave path"));
  expect(button("Route map")).toBeTruthy();
  expect(button("Next Lighthouse")).toBeTruthy();
});

it("doesn't read a route note after a version switch", async () => {
  const { versions, readWorkspaceText } = crossing();
  await suggest();
  versions.activeVersionId = "draft";
  fireEvent.click(button("Compare links"));
  await screen.findByRole("alert");
  expect(readWorkspaceText).not.toHaveBeenCalled();
});

it("ignores examples, missing cards and web links even when the link text names a real card", async () => {
  const { readWorkspaceText } = crossing();
  readWorkspaceText.mockResolvedValue({
    text: [
      "~~~",
      "- [Piano](Piano.md) → [Shipyard](Shipyard.md)",
      "~~~",
      "",
      "- [Piano](Piano.md) → [Lighthouse](https://example.org/Lighthouse.md)",
      "- [Piano](Piano.md) → [Shipyard](Unknown.md)",
      "- [Piano](Piano.md) → [Nearby](../Shipyard.md)",
      "- [Piano](Piano.md) → [Vans](Vans.md)",
    ].join("\n"),
  });
  await suggest();
  fireEvent.click(button("Compare links"));
  await screen.findByText(/No usable steps/);
  expect(screen.queryByRole("button", { name: "Play path" })).toBeNull();
  expect(readWorkspaceText).toHaveBeenCalledTimes(2);
});

it("keeps route notes out of received Play even if handed a local context", () => {
  crossing(true);
  expect(screen.queryByRole("button", { name: "Find a path" })).toBeNull();
});
