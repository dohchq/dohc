// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { canvasContext } from "./canvasContext.testSupport";
import { StoryExport } from "./StoryExport";
import type { StoryFile } from "./storyFiles";

afterEach(() => {
  cleanup();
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

function open() {
  const stops = ["Ferry", "Diary", "Harbor"].map(stop);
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
  for (const name of [/Ferry/, /Harbor/]) fireEvent.click(screen.getByRole("checkbox", { name }));
  fireEvent.click(screen.getByRole("button", { name: "Review copy" }));
  return { room, rules, readWorkspaceText, exportDocumentFile };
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
