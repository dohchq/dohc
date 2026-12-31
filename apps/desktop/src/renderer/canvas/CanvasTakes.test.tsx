// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { resolveWorkspaceImageSrc } from "../editor/imageSrc";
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
  const ctx = canvasContext({ folder: "canvas-1", title: "Greenhouse", directOpen: true });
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
  const text = [
    "---",
    "season: May",
    "---",
    "",
    "# Bring seeds 🌱",
    "[Web](https://example.org) [Here](#beds) [Home](/Map.md)",
    "`![Example](photo.png)`",
    "~~~",
    "[Example](./Plan.md)",
    "~~~",
    "",
  ].join("\r\n");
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

it("pauses a private cross-folder copy before relative images can point somewhere else", async () => {
  const text = '![Map](<images/May map.png> "May")\r\n\r\n`[Example](./Plan.md)`\r\n';
  const { ctx, show, createWorkspaceFile } = setup([a], [text]);
  show();
  const check = await screen.findByText(/relative links and images/i);
  const location = screen.getByRole("combobox", { name: "Save in" });
  expect(screen.getByRole("option", { selected: true }).textContent).toContain("Archive");
  fireEvent.change(location, { target: { value: "canvas" } });
  expect(screen.getByText(/may need updating/).textContent).toContain("Archive");
  expect(screen.queryByText(/Anyone with access/)).toBeNull();
  expect(createWorkspaceFile).not.toHaveBeenCalled();
  expect(button("Create copy").getAttribute("aria-describedby")).toBe(check.id);
  fireEvent.click(button("Create copy"));
  await waitFor(() => expect(ctx.open).toHaveBeenCalledOnce());
  expect(createWorkspaceFile).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ relativePath: b.source.path, initialText: text }),
  );
});

it("keeps a shared picture beside the extra picture when just one note has both", async () => {
  const shared = "![Plan](plan.png)\n\n";
  const withDetail = shared + "![Detail](detail.png)\n\nEvening\n";
  const { show, ctx, createWorkspaceFile } = setup(
    [note("canvas-1/Plan.md"), note("Archive/Plan.md", 340)],
    [shared + "Morning\n", withDetail],
  );
  show();
  fireEvent.change(await screen.findByRole("combobox", { name: "Save in" }), {
    target: { value: "original" },
  });
  fireEvent.click(button("Use all B"));
  fireEvent.click(button("Preview"));
  expect(screen.getByRole("option", { selected: true }).textContent).toContain("Archive");
  fireEvent.click(button("Create new note"));
  await waitFor(() => expect(ctx.open).toHaveBeenCalledOnce());
  expect(createWorkspaceFile).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ relativePath: "Archive/Plan · Mix.md", initialText: withDetail }),
  );
});

it("keeps the chosen folder of a shared image line when changing an unrelated paragraph", async () => {
  const shared = "![Plan](plan.png)\n\n";
  const { show, ctx, createWorkspaceFile } = setup(
    [note("canvas-1/Plan.md"), note("Archive/Plan.md", 340)],
    [shared + "Morning\n\nGreen\n", shared + "Evening\n\nBlue\n"],
  );
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Use all B" }));
  fireEvent.change(screen.getByRole("combobox", { name: "Save in" }), {
    target: { value: "original" },
  });
  fireEvent.click(button("Use A for change 1"));
  fireEvent.click(button("Preview"));
  expect(screen.getByRole("option", { selected: true }).textContent).toContain("Archive");
  fireEvent.click(button("Create new note"));
  await waitFor(() => expect(ctx.open).toHaveBeenCalledOnce());
  expect(createWorkspaceFile).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      relativePath: "Archive/Plan · Mix.md",
      initialText: shared + "Morning\n\nBlue\n",
    }),
  );
});

it.each([
  ["Archive", "#plan.png"],
  ["canvas-1/Table for Two", "plan.png"],
])("keeps an image in %s named %s beside the copied note", async (folder, image) => {
  const text = "![Plan](" + image + ")\n";
  const { show, ctx, createWorkspaceFile } = setup([note(folder + "/Plan.md")], [text]);
  ctx.canvasTitles = new Map([[ctx.folder, ctx.title]]);
  show();
  await waitFor(() =>
    expect(
      screen.queryByRole("button", { name: "Create copy" }) ||
        createWorkspaceFile.mock.calls.length,
    ).toBeTruthy(),
  );
  expect(createWorkspaceFile).not.toHaveBeenCalled();
  fireEvent.click(button("Create copy"));
  await waitFor(() => expect(ctx.open).toHaveBeenCalledOnce());
  expect(createWorkspaceFile).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ relativePath: folder + "/Plan · Take 2.md", initialText: text }),
  );
});

it("keeps the chosen image's folder in a Mix and withdraws that choice for conflicting paths", async () => {
  const first = "![First](plan.png)\n\nMorning\n";
  const second = "![Second](plan.png)\n\nEvening\n";
  const { ctx, show, createWorkspaceFile } = setup([a, b], [first, second]);
  ctx.files = [
    { kind: "file", path: "Archive/plan.png" },
    { kind: "file", path: "canvas-1/plan.png" },
  ];
  show();
  await screen.findByRole("button", { name: "Use B for change 2" });
  fireEvent.click(button("Keep both for change 1"));
  expect(screen.queryByRole("combobox")).toBeNull();
  expect(screen.getByText(/may need updating/)).toBeTruthy();
  fireEvent.click(button("Use A for change 1"));
  fireEvent.click(button("Use B for change 2"));
  fireEvent.change(screen.getByRole("combobox", { name: "Save in" }), {
    target: { value: "original" },
  });
  fireEvent.click(button("Preview"));
  expect(screen.getByRole("option", { selected: true }).textContent).toContain("Archive");
  fireEvent.click(button("Create new note"));
  await waitFor(() => expect(ctx.open).toHaveBeenCalledOnce());
  const docPath = createWorkspaceFile.mock.calls[0]![0].relativePath;
  expect(createWorkspaceFile).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      relativePath: "Archive/Garden · Mix.md",
      initialText: first.replace("Morning", "Evening"),
    }),
  );
  expect(resolveWorkspaceImageSrc({ workspaceId: ctx.workspaceId, docPath }, "plan.png")).toBe(
    "dohc-file://home/Archive/plan.png",
  );
});

it("shows the folders of namesakes and checks the chosen paths in Compare and Preview", async () => {
  const folder = "canvas-17c25a28-9316-491c-b559-462341037bf0";
  const first = "[Beds][plan]\n\n[plan]: ../Beds.md#May\n\nMorning\n";
  const second = "[Beds][plan]\n\n[plan]: ./Seeds.md\n\nEvening\n";
  const { ctx, show, createWorkspaceFile } = setup(
    [note(folder + "/Spring/Garden.md"), note("canvas-1/Garden.md", 340)],
    [first, second],
  );
  ctx.canvasTitles = new Map([[folder, "Almanac"]]);
  const { container } = show();
  await screen.findByRole("heading", { name: "Garden · Almanac/Spring" });
  expect(screen.getByRole("heading", { name: "Garden · Greenhouse" })).toBeTruthy();
  expect(container.innerHTML).not.toContain(folder);
  expect(screen.queryByRole("combobox")).toBeNull();
  expect(screen.getByText(/relative links and images/i)).toBeTruthy();
  fireEvent.click(button("Use B for change 1"));
  expect(screen.queryByText(/relative links and images/i)).toBeNull();
  fireEvent.click(button("Use all B"));
  expect(screen.queryByText(/relative links and images/i)).toBeNull();
  fireEvent.click(button("Use A for change 1"));
  fireEvent.click(button("Preview"));
  expect(button("Revisit change 1 from A").title).toContain("Almanac/Spring");
  expect(screen.getByText(/relative links and images/i)).toBeTruthy();
  expect(createWorkspaceFile).not.toHaveBeenCalled();
  fireEvent.click(button("Create new note"));
  await waitFor(() => expect(ctx.open).toHaveBeenCalledOnce());
  expect(createWorkspaceFile).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      relativePath: "canvas-1/Garden · Mix.md",
      initialText: first.replace("Morning", "Evening"),
    }),
  );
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
  const hidden = "canvas-915b8f99-d7a9-4a5a-a295-cd1c94475caf";
  const { show, close, room, createWorkspaceFile } = setup(
    [note(hidden + "/Map.md"), note("canvas-1/Map.md", 340)],
    ["", "![Map](./map.png)\n"],
  );
  room.roomShared = true;
  const { container } = show();
  await screen.findByRole("button", { name: "Use B for change 1" });
  expect(screen.getByText("Another canvas")).toBeTruthy();
  expect(container.innerHTML).not.toContain(hidden);
  expect(screen.queryByRole("button", { name: /Keep both/ })).toBeNull();
  expect(screen.getByText(/Anyone with access/)).toBeTruthy();
  fireEvent.click(button("Use all B"));
  fireEvent.click(button("Preview"));
  expect(screen.queryByText(/relative links and images/i)).toBeNull();
  expect(container.querySelector("img")).toBeNull();
  expect(screen.getByText("![Map](./map.png)")).toBeTruthy();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(close).toHaveBeenCalledOnce();
  expect(createWorkspaceFile).not.toHaveBeenCalled();
});

it("checks sharing again and retires a pending creation without retrying in another workspace", async () => {
  const { ctx, room, createWorkspaceFile, show } = setup(
    [a],
    ["Private plan for [[June|next month]]"],
  );
  room.roomShared = true;
  const save = Promise.withResolvers<{ path: string }>();
  createWorkspaceFile.mockReturnValueOnce(save.promise);
  const view = show();
  await screen.findByText(/Anyone with access/);
  expect(screen.getByText(/relative links and images/i)).toBeTruthy();
  expect(screen.queryByRole("combobox")).toBeNull();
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

it("reads a letter as prose, exposes formatting-only changes and saves the original spelling", async () => {
  const first = "# Jun\r\n\r\nMeet me **at noon**.\r\n\r\n*Come soon*\r\n";
  const second = first.replace("noon", "dawn").replace("*Come soon*", "_Come soon_");
  const inert = '\r\n<img src="https://example.org/remote">\r\n\r\n~~~\r\n# Sample\r\n~~~\r\n';
  const { show, ctx, createWorkspaceFile } = setup([a, b], [first + inert, second + inert]);
  const { container } = show();
  await screen.findByRole("button", { name: "Use B for change 1" });
  const pages = screen.getByRole("region", { name: "Note passages" });
  expect(pages.textContent).not.toContain("# Jun");
  expect(pages.textContent).toContain("# Sample");
  expect(button("Use B for change 1").querySelector("strong")?.textContent).toBe("at dawn");
  expect(button("Use B for change 2").textContent).toContain("_Come soon_");
  fireEvent.click(button("Use B for change 1"));
  fireEvent.click(button("Show Markdown source"));
  expect(pages.textContent).toContain("# Jun");
  expect(button("Use B for change 1").textContent).toContain("**at dawn**");
  fireEvent.click(button("Show Markdown source"));
  fireEvent.click(button("Preview"));
  expect(container.querySelector("img, a, iframe")).toBeNull();
  const preview = screen.getByRole("region", { name: "New note preview" });
  expect(preview.querySelector("strong")?.textContent).toBe("at dawn");
  expect(preview.querySelector("em")?.textContent).toBe("Come soon");
  fireEvent.click(button("Create new note"));
  await waitFor(() => expect(ctx.open).toHaveBeenCalledOnce());
  expect(createWorkspaceFile).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ initialText: first.replace("noon", "dawn") + inert }),
  );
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
