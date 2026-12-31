// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { registerYDocDelivery } from "../pendingYDocDeliveries";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { canvasContext } from "./canvasContext.testSupport";
import { compareNotes, composeNote } from "./canvasTakeDiff";
import { canTakeNotes, type TakeNote } from "./canvasTakesModel";
import { CanvasTakes } from "./CanvasTakes";
import { endTypeAhead } from "./typeAhead";

afterEach(() => {
  cleanup();
  endTypeAhead();
  vi.unstubAllGlobals();
});

function note(path: string, x = 0): TakeNote {
  return {
    id: path,
    reference: "ref-" + path,
    source: { kind: "file", path },
    bounds: { x, y: 50, width: 320, height: 240 },
    z: 1,
  };
}

const a = note("Archive/Garden.md");
const b = note("canvas-1/Garden · Take 2.md", 340);
const taken = Object.assign(new Error("Taken"), { code: "EEXIST" });
const button = (name: string) => screen.getByRole("button", { name });

function setup(selected: TakeNote[], texts: string[]) {
  const createWorkspaceFile = vi.fn(async ({ relativePath }: { relativePath: string }) => ({
    path: relativePath,
  }));
  const readWorkspaceText = vi.fn(async ({ relativePath }: { relativePath: string }) => ({
    text: texts[selected.findIndex(({ source }) => source.path === relativePath)]!,
    truncated: false,
    notUtf8: false,
  }));
  const retryEngineYDocSave = vi.fn(async () => "settled");
  const room = { id: "room", fileLinks: { kind: "any" }, roomShared: false };
  const links = selected.map(({ reference, source }) => ({
    reference,
    open: { to: "file", path: source.path },
  }));
  vi.stubGlobal("dohcDesktop", {
    platform: "win32",
    createWorkspaceFile,
    readWorkspaceText,
    retryEngineYDocSave,
    describeWorkReferences: async () => ({ links }),
    listChatChannels: async () => ({ channels: [room] }),
  });
  const ctx = canvasContext({ folder: "canvas-1", directOpen: true });
  ctx.channel = { ...ctx.channel, id: room.id };
  const close = vi.fn();
  const show = () =>
    render(
      <WorkspaceSessionProvider workspaceId={ctx.workspaceId}>
        <CanvasTakes ctx={ctx} selected={selected} close={close} />
      </WorkspaceSessionProvider>,
    );
  return {
    ctx,
    room,
    links,
    show,
    close,
    createWorkspaceFile,
    readWorkspaceText,
    retryEngineYDocSave,
  };
}

it("offers Compare only for distinct, owned Markdown sources", () => {
  expect(canTakeNotes([a, note("Draft.markdown")])).toBe(true);
  expect(canTakeNotes([a, { ...b, reference: a.reference }])).toBe(false);
  expect(canTakeNotes([a, note("archive/GARDEN.md")])).toBe(false);
  expect(canTakeNotes([note("SHARED-WITH-ME/Trip/Notes.md")])).toBe(false);
  expect(canTakeNotes([a, note("Draft.txt")])).toBe(false);
});

it("settles only this editor, survives a racing filename and places a separate copy beside it", async () => {
  const text = "---\r\nseason: May\r\n---\r\n\r\n# Bring seeds 🌱\r\n";
  const { ctx, show, createWorkspaceFile, retryEngineYDocSave, readWorkspaceText } = setup(
    [a],
    [text],
  );
  const order: string[] = [];
  const unregister = registerYDocDelivery({
    target: { workspaceId: ctx.workspaceId, path: a.source.path },
    pending: () => !order.length,
    flush: async () => {
      order.push("sent");
    },
  });
  try {
    retryEngineYDocSave.mockImplementation(async () => {
      order.push("settled");
      return "settled";
    });
    readWorkspaceText.mockImplementation(async () => {
      order.push("read");
      return { text, truncated: false, notUtf8: false };
    });
    createWorkspaceFile.mockRejectedValueOnce(taken);
    show();
    await waitFor(() => expect(ctx.open).toHaveBeenCalledOnce());
    expect(order).toEqual(["sent", "settled", "read"]);
    expect(readWorkspaceText).toHaveBeenCalledWith({
      workspaceId: "home",
      relativePath: "Archive/Garden.md",
      expectedVersionId: "main",
    });
    const next = "canvas-1/Garden · Take 3.md";
    expect(createWorkspaceFile.mock.calls.map(([call]) => call.relativePath)).toEqual([
      b.source.path,
      next,
    ]);
    expect(createWorkspaceFile).toHaveBeenLastCalledWith({
      workspaceId: "home",
      relativePath: next,
      expectedVersionId: "main",
      exclusive: true,
      initialText: text,
    });
    expect(ctx.open).toHaveBeenCalledWith(
      { kind: "file", path: next },
      { x: 340, y: 50 },
      "edit",
      expect.anything(),
    );
  } finally {
    unregister();
  }
});

it("never makes a stale or partial copy when settlement fails or the retry reads a prefix", async () => {
  const { show, links, retryEngineYDocSave, readWorkspaceText, createWorkspaceFile } = setup(
    [a],
    ["old"],
  );
  retryEngineYDocSave.mockRejectedValueOnce(new Error("not saved"));
  readWorkspaceText.mockResolvedValueOnce({ text: "only part", truncated: true, notUtf8: false });
  show();
  await screen.findByRole("alert");
  expect(readWorkspaceText).not.toHaveBeenCalled();
  fireEvent.click(button("Try again"));
  await screen.findByText(/Only part of/);
  links[0]!.open.path = "Archive/Moved.md";
  fireEvent.click(button("Try again"));
  await screen.findByText(/A note moved/);
  expect(createWorkspaceFile).not.toHaveBeenCalled();
});

it("compares an insertion with an empty note and lets Escape leave without creating anything", async () => {
  const { show, close, room, createWorkspaceFile } = setup([a, b], ["", "![Map](./map.png)\n"]);
  room.roomShared = true;
  const { container } = show();
  await screen.findByRole("button", { name: "Use B for change 1" });
  expect(screen.queryByRole("button", { name: /Keep both/ })).toBeNull();
  expect(screen.getByText(/Anyone with access/)).toBeTruthy();
  fireEvent.click(button("Use all B"));
  fireEvent.click(button("Preview"));
  expect(container.querySelector("img")).toBeNull();
  expect(screen.getByText("![Map](./map.png)")).toBeTruthy();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(close).toHaveBeenCalledOnce();
  expect(createWorkspaceFile).not.toHaveBeenCalled();
});

it("checks sharing again and retires a pending creation without retrying in another workspace", async () => {
  const { ctx, room, createWorkspaceFile, show } = setup([a], ["Private plan"]);
  room.roomShared = true;
  const save = Promise.withResolvers<{ path: string }>();
  createWorkspaceFile.mockReturnValueOnce(save.promise);
  const view = show();
  await screen.findByText(/Anyone with access/);
  expect(createWorkspaceFile).not.toHaveBeenCalled();
  fireEvent.click(button("Create copy"));
  expect(createWorkspaceFile).toHaveBeenCalledOnce();
  view.unmount();
  await act(async () => save.reject(taken));
  expect(createWorkspaceFile).toHaveBeenCalledOnce();
  expect(ctx.open).not.toHaveBeenCalled();
  expect(ctx.refresh).not.toHaveBeenCalled();
});

it("keeps the chosen properties together, previews mixed passages and writes exactly that note", async () => {
  const first = "---\nseason: May\n---\n\nMeet at dawn\n\nBring a rake\n";
  const second = "---\nseason: June\n---\n\nMeet at noon\n\nBring a fork\n";
  const { ctx, show, createWorkspaceFile } = setup([b, a], [second, first]);
  show();
  const properties = await screen.findByRole("button", { name: "Use A for change 1" });
  expect(screen.queryByRole("button", { name: "Keep both for change 1" })).toBeNull();
  fireEvent.keyDown(properties, { key: "ArrowRight" });
  expect(document.activeElement).toBe(button("Use B for change 1"));
  fireEvent.click(button("Keep both for change 3"));
  fireEvent.click(button("Preview"));
  const expected = "---\nseason: June\n---\n\nMeet at dawn\n\nBring a rake\n\nBring a fork\n";
  const preview = screen.getByRole("region", { name: "New note preview" });
  expect(preview.textContent).toBe("Garden · Mix" + expected);
  fireEvent.click(button("Revisit change 3 from B"));
  expect(document.activeElement).toBe(button("Use B for change 3"));
  expect(button("Keep both for change 3").getAttribute("aria-pressed")).toBe("true");
  expect(createWorkspaceFile).not.toHaveBeenCalled();
  fireEvent.click(button("Create new note"));
  await waitFor(() => expect(ctx.open).toHaveBeenCalledOnce());
  expect(createWorkspaceFile).toHaveBeenCalledExactlyOnceWith({
    workspaceId: "home",
    relativePath: "canvas-1/Garden · Mix.md",
    expectedVersionId: "main",
    exclusive: true,
    initialText: expected,
  });
});

it("retains every line of long notes beyond the diff display and the source's exact line endings", () => {
  const prefix = "Same line\n".repeat(900);
  const left = prefix + "A\n".repeat(1500) + "Same tail";
  const right = prefix.replaceAll("\n", "\r\n") + "B\r\n".repeat(1400) + "Same tail\r\n";
  const { parts, changes } = compareNotes(
    { properties: "", body: left },
    { properties: "", body: right },
  );
  expect(changes).toBe(1);
  expect(composeNote(parts, ["A"]).text).toBe(left);
  expect(composeNote(parts, ["B"]).text).toBe(right);
  expect(composeNote(parts, ["both"]).text).toBe(
    prefix + "A\n".repeat(1500) + "\n" + "B\r\n".repeat(1400) + "Same tail",
  );
  // Two distant edits in a long notebook should still be independently selectable.
  const first = { properties: "", body: "Friday\n" + prefix + "Early\n" };
  const second = { properties: "", body: "Monday\n" + prefix + "Late\n" };
  const spread = compareNotes(first, second);
  expect(composeNote(spread.parts, ["B", "A"]).text).toBe("Monday\n" + prefix + "Early\n");
});
