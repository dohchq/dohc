// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { canvasContext } from "./canvasContext.testSupport";
import { LastLight } from "./LastLight";
import { StoryExport } from "./StoryExport";
import type { StoryFile } from "./storyFiles";
import * as picture from "./storyPicture";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function stop(id: string): StoryFile {
  return {
    id,
    reference: "ref-" + id,
    source: { kind: "file", path: "Private/" + id + ".md" },
    bounds: { x: 0, y: 0, width: 280, height: 220 },
    z: 1,
  };
}

function choose(stops = ["Ferry", "Diary", "Harbor"].map(stop)) {
  const edges = [
    { from: "Harbor", to: "Ferry", label: "Cross the bay" },
    { from: "Harbor", to: "Diary", label: "Discarded branch" },
  ];
  const ctx = canvasContext({ folder: "canvas-1", title: "At sea", directOpen: true });
  ctx.channel = { ...ctx.channel, id: "room", fileLinks: { kind: "any" } };
  const room = { ...ctx.channel };
  const rules: { path: string; export: "excluded" | "redacted" }[] = [];
  const readWorkspaceText = vi.fn(async ({ relativePath }: { relativePath: string }) => ({
    text:
      "---\nowner: personal property\n---\n\nLook out for " +
      (relativePath.includes("Ferry") ? "seals\n\n![Pier](pier.png)" : "ships"),
  }));
  const exportDocumentFile = vi.fn(async (_input: { content: string }) => ({
    path: "At sea.html",
  }));
  vi.stubGlobal("dohcDesktop", {
    platform: "win32",
    readWorkspaceText,
    exportDocumentFile,
    retryEngineYDocSave: async () => "settled",
    listWorkspaceFiles: async () => ({
      files: stops.map((s) => s.source),
      visibility: { status: "ready", rules, ignoresCase: false },
    }),
    listChatChannels: async () => ({ channels: [room] }),
    listWorkspaceVersions: async () => ({ activeVersionId: "main" }),
    describeWorkReferences: async () => ({
      links: stops.map((s) => ({
        reference: s.reference,
        open: { to: "file", path: s.source.path },
      })),
    }),
  });
  render(
    <WorkspaceSessionProvider workspaceId={ctx.workspaceId}>
      <StoryExport ctx={ctx} stops={stops} edges={edges} close={vi.fn()} />
    </WorkspaceSessionProvider>,
  );
  expect(readWorkspaceText).not.toHaveBeenCalled();
  return { room, rules, readWorkspaceText, exportDocumentFile };
}

it("does not put unchecked files back in a selected copy when its route changes", () => {
  const ctx = canvasContext({ folder: "canvas-1", title: "At sea", directOpen: true });
  const stops = ["Harbor", "Diary"].map(stop);
  const view = (label: string) => (
    <WorkspaceSessionProvider workspaceId={ctx.workspaceId}>
      <StoryExport
        ctx={ctx}
        fromSelection
        stops={stops}
        edges={[{ from: "Harbor", to: "Diary", label }]}
        close={vi.fn()}
      />
    </WorkspaceSessionProvider>
  );
  const { rerender } = render(view("First crossing"));
  const diary = () => screen.getByRole<HTMLInputElement>("checkbox", { name: /Diary/ });
  expect(diary().checked).toBe(true);
  fireEvent.click(diary());
  rerender(view("Last crossing"));
  expect(diary().checked).toBe(false);
  const harbor = () => screen.getByRole<HTMLInputElement>("checkbox", { name: /Harbor/ });
  expect(harbor().checked).toBe(false);
  rerender(view("First crossing"));
  expect(harbor().checked).toBe(false);
});

function open() {
  const view = choose();
  for (const name of [/Ferry/, /Harbor/]) fireEvent.click(screen.getByRole("checkbox", { name }));
  fireEvent.click(screen.getByRole("button", { name: "Review copy" }));
  return view;
}

it("saves the reviewed snapshots and renumbers only the selected branches", async () => {
  const { readWorkspaceText, exportDocumentFile } = open();
  await screen.findByText("Look out for ships");
  expect(screen.getByText(/pictures inside notes/i)).toBeTruthy();
  readWorkspaceText.mockResolvedValue({ text: "New private edit" });
  fireEvent.click(screen.getByRole("button", { name: "Save HTML file" }));
  await waitFor(() => expect(exportDocumentFile).toHaveBeenCalledOnce());
  const html = exportDocumentFile.mock.calls[0]![0].content;
  expect(exportDocumentFile.mock.calls[0]![0]).toMatchObject({
    playable: {
      channelId: "room",
      folder: "canvas-1",
      paths: ["Private/Ferry.md", "Private/Harbor.md"],
    },
  });
  expect(html).toContain("Look out for seals");
  expect(html).toContain("Cross the bay");
  expect(html).toContain('data-start="1"');
  expect(html).not.toMatch(/personal property|Diary|Discarded branch|New private edit|Private\//);
  expect(readWorkspaceText).toHaveBeenCalledTimes(2);
});

it.each(["share", "excluded", "redacted"] as const)(
  "rechecks a late %s before the native Save dialog",
  async (change) => {
    const { room, rules, exportDocumentFile } = open();
    await screen.findByText("Look out for ships");
    if (change === "share") room.roomShared = true;
    else rules.push({ path: "Private/Ferry.md", export: change });
    fireEvent.click(screen.getByRole("button", { name: "Save HTML file" }));
    await screen.findByRole("alert");
    expect(exportDocumentFile).not.toHaveBeenCalled();
  },
);

const button = (name: string) => screen.getByRole("button", { name });

it("keeps drawing across a scroll and verifies only the gathered, trimmed path", async () => {
  const { rules, readWorkspaceText, exportDocumentFile } = choose();
  fireEvent.click(button("Select all"));
  expect(readWorkspaceText).not.toHaveBeenCalled();
  fireEvent.click(button("Arrange and trim"));
  const field = await screen.findByRole("group", { name: "Story cards" });
  field.setPointerCapture = vi.fn();
  let top = -40;
  vi.spyOn(field, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, top, 300, 200));
  vi.spyOn(field.closest("section")!, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 300, 100),
  );
  for (const [i, name] of ["Ferry", "Diary", "Harbor"].entries()) {
    vi.spyOn(button(name), "getBoundingClientRect").mockImplementation(
      () => new DOMRect(i * 100, top, 90, 80),
    );
  }
  function point(type: string, x: number, target = field) {
    const event = new MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      clientX: x,
      clientY: 20,
    });
    Object.defineProperties(event, { isPrimary: { value: true }, pointerId: { value: 1 } });
    return fireEvent(target, event);
  }
  point("pointerdown", 40);
  point("pointermove", 240);
  expect(button("Diary").getAttribute("aria-pressed")).toBe("true");
  point("lostpointercapture", 240);
  expect(button("Ferry").getAttribute("aria-pressed")).toBe("false");
  // Model the browser's default focus scroll, which jsdom doesn't perform.
  const harbor = button("Harbor");
  vi.spyOn(harbor, "focus").mockImplementation((options) => {
    if (!options?.preventScroll) top = 0;
  });
  if (point("pointerdown", 240, harbor)) harbor.focus();
  point("pointerup", 140);
  expect(top).toBe(-40);
  expect(button("Diary").getAttribute("aria-description")).toBe("Stop 2");
  point("pointerdown", 40);
  point("pointercancel", 40);
  top = -50;
  expect(button("Ferry").getAttribute("aria-pressed")).toBe("false");
  point("pointerdown", 140);
  point("pointerup", 40);
  expect(button("Ferry").getAttribute("aria-description")).toBe("Stop 3");
  fireEvent.click(button("Gather 3"));
  const end = () => screen.getByRole("slider", { name: "Last stop in the copy" });
  expect(end().getAttribute("aria-valuetext")).toBe("3 of 3 · Ferry");
  fireEvent.change(end(), { target: { value: "2" } });
  fireEvent.click(button("Review copy"));
  expect(screen.getAllByRole("article").map((a) => a.querySelector("bdi")?.textContent)).toEqual([
    "Harbor",
    "Diary",
  ]);
  fireEvent.click(button("Back"));
  expect(end().getAttribute("aria-valuetext")).toBe("2 of 3 · Diary");
  fireEvent.click(button("Review copy"));
  rules.push({ path: "Private/Ferry.md", export: "excluded" });
  readWorkspaceText.mockResolvedValue({ text: "Later change" });
  fireEvent.click(button("Save HTML file"));
  await waitFor(() => expect(exportDocumentFile).toHaveBeenCalledOnce());
  const saved = exportDocumentFile.mock.calls[0]![0];
  expect(saved).toMatchObject({ playable: { paths: ["Private/Harbor.md", "Private/Diary.md"] } });
  expect(saved.content).toContain('data-start="0"');
  expect(saved.content).toContain('href="#s1" data-stop="02"><bdi>Diary</bdi>');
  expect(saved.content).not.toMatch(/Cross the bay|Discarded branch|Ferry|seals|Later change/);
  expect(readWorkspaceText).toHaveBeenCalledTimes(3);
});

it("undoes Start over by keyboard and sends the edited path on Back", async () => {
  const user = userEvent.setup();
  const back = vi.fn();
  render(
    <LastLight
      story={{
        title: "At sea",
        start: 0,
        stops: ["Ferry", "Diary", "Harbor"].map((title) => ({
          title,
          body: { kind: "note", markdown: title },
          exits: [],
        })),
      }}
      back={back}
      review={vi.fn()}
    />,
  );
  button("Diary").focus();
  await user.keyboard(" ");
  await user.tab();
  await user.keyboard("{Enter}");
  button("Ferry").focus();
  await user.keyboard(" ");
  button("Gather 3").focus();
  await user.keyboard("{Enter}");
  const end = () => screen.getByRole("slider", { name: "Last stop in the copy" });
  fireEvent.change(end(), { target: { value: "2" } });
  button("Start over").focus();
  await user.keyboard("{Enter}");
  expect(button("Gather").hasAttribute("disabled")).toBe(true);
  expect(document.activeElement).toBe(button("Undo"));
  await user.keyboard("{Enter}");
  expect(end().getAttribute("aria-valuetext")).toBe("2 of 3 · Harbor");
  button("Edit path").focus();
  await user.keyboard("{Enter}");
  button("Back").focus();
  await user.keyboard("{Enter}");
  expect(back).toHaveBeenCalledWith({ order: [1, 2], end: 0 });
});

it("remembers drawn cards by identity after going back for another file", async () => {
  choose();
  for (const name of [/Ferry/, /Harbor/]) fireEvent.click(screen.getByRole("checkbox", { name }));
  fireEvent.click(button("Arrange and trim"));
  fireEvent.click(await screen.findByRole("button", { name: "Harbor" }));
  fireEvent.click(button("Ferry"));
  fireEvent.click(button("Back"));
  fireEvent.click(screen.getByRole("checkbox", { name: /Ferry/ }));
  fireEvent.click(screen.getByRole("checkbox", { name: /Diary/ }));
  fireEvent.click(button("Arrange and trim"));
  fireEvent.click(await screen.findByRole("button", { name: "Diary" }));
  fireEvent.click(button("Gather 2"));
  fireEvent.click(button("Review copy"));
  expect(screen.getAllByRole("article").map((a) => a.querySelector("bdi")?.textContent)).toEqual([
    "Harbor",
    "Diary",
  ]);
});

it("keeps the unpicked ending out after going back to change the title", async () => {
  const { exportDocumentFile } = choose();
  fireEvent.click(button("Select all"));
  fireEvent.click(button("Arrange and trim"));
  fireEvent.click(await screen.findByRole("button", { name: "Harbor" }));
  fireEvent.click(button("Ferry"));
  fireEvent.click(button("Back"));
  fireEvent.change(screen.getByLabelText("Title in the file"), { target: { value: "Crossing" } });
  fireEvent.click(button("Continue path"));
  fireEvent.click(await screen.findByRole("button", { name: "Gather 2" }));
  fireEvent.click(button("Review copy"));
  expect(screen.getByText("Crossing")).toBeTruthy();
  fireEvent.click(button("Save HTML file"));
  await waitFor(() => expect(exportDocumentFile).toHaveBeenCalledOnce());
  expect(exportDocumentFile.mock.calls[0]![0].content).not.toMatch(/Diary|Discarded branch/);
});

it("distinguishes same-name drafts locally without exporting folder names", async () => {
  const stops = [stop("a"), stop("b")];
  stops[0]!.source.path = "East/Ending.md";
  stops[1]!.source.path = "West/Ending.md";
  const { exportDocumentFile } = choose(stops);
  fireEvent.click(button("Select all"));
  fireEvent.click(button("Arrange and trim"));
  await screen.findByRole("group", { name: "Story cards" });
  fireEvent.click(button("Ending · West"));
  fireEvent.click(button("Gather 1"));
  fireEvent.click(button("Review copy"));
  expect(screen.queryByText(/East|West/)).toBeNull();
  fireEvent.click(button("Save HTML file"));
  await waitFor(() => expect(exportDocumentFile).toHaveBeenCalledOnce());
  const saved = exportDocumentFile.mock.calls[0]![0];
  expect(saved).toMatchObject({ playable: { paths: ["West/Ending.md"] } });
  expect(saved.content).not.toMatch(/East|West/);
});

it("previews the chosen sides, skips unchecked files and rechecks access", async () => {
  const stops = ["Dawn", "Dusk", "Harbor", "Diary"].map(stop);
  for (const file of stops.slice(0, 2)) file.source.path = file.id + ".png";
  const encode = vi.spyOn(picture, "storyPicture").mockResolvedValue("data:image/png;base64,AA==");
  const { room, readWorkspaceText, exportDocumentFile } = choose(stops);
  for (const name of [/Dawn/, /Dusk/, /Harbor/]) {
    fireEvent.click(screen.getByRole("checkbox", { name }));
  }
  fireEvent.click(button("Arrange and trim"));
  await screen.findByRole("button", { name: "Harbor" });
  expect(encode).toHaveBeenCalledTimes(2);
  expect(readWorkspaceText).toHaveBeenCalledTimes(1);
  expect(readWorkspaceText.mock.calls[0]![0].relativePath).toBe("Private/Harbor.md");
  for (const name of ["Harbor", "Dusk.png", "Dawn.png"]) fireEvent.click(button(name));
  fireEvent.click(button("Gather 3"));
  const split = screen.getByRole("slider", { name: "Preview the opening comparison" });
  fireEvent.change(split, { target: { value: "60" } });
  expect(split.getAttribute("aria-valuetext")).toBe("60% Dusk.png, 40% Dawn.png");
  fireEvent.click(button("Review copy"));
  expect(screen.getAllByRole("img").map((img) => img.getAttribute("alt"))).toEqual([
    "Dusk.png",
    "Dawn.png",
  ]);
  room.roomShared = true;
  fireEvent.click(button("Save HTML file"));
  await screen.findByRole("alert");
  expect(exportDocumentFile).not.toHaveBeenCalled();
});
