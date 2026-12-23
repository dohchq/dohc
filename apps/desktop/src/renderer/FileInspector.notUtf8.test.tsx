// @vitest-environment jsdom
import { setupFileInspectorTests } from "./FileInspector.environment-fixture";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { documentWords } from "@dohc/interface-words/documents";
import type { DohcDesktopBridge } from "../ipc/bridgeContract";
import { DEFAULT_WORKSPACE_SETTINGS } from "../workspaces/workspaceSettings";
import { FileInspector } from "./FileInspector";
import { TEST_CONTENT_HASH } from "./FileInspector.draft-fixture";
import { stubEditorGlobals } from "./FileInspector.editor-fixture";
import { retainedOrphanedDraftPaths } from "./orphanedDrafts";
import { NO_REFRESH_CAUSES } from "./refreshCauses";

setupFileInspectorTests();

const bridgeMock = {
  platform: "linux" as const,
  onWorkspaceActivity: vi.fn(() => () => undefined),
  readWorkspaceText: vi.fn<DohcDesktopBridge["readWorkspaceText"]>(),
  writeWorkspaceText: vi.fn<DohcDesktopBridge["writeWorkspaceText"]>(),
  openEngineYDoc: vi.fn(async () => {
    throw new Error("No live session opens for this file.");
  }),
  listWorkspaceFiles: vi.fn(async () => ({ files: [], folders: [] })),
  readWorkspaceDatabase: vi.fn(async () => ({ tables: [] })),
  getWorkspaceSettings: vi.fn(async () => ({
    settings: DEFAULT_WORKSPACE_SETTINGS,
    source: "default" as const,
  })),
};

beforeEach(() => {
  vi.clearAllMocks();
  stubEditorGlobals();
  vi.stubGlobal("dohcDesktop", bridgeMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it.each([
  ["names.csv", "name\nJos\uFFFD\n", "csv-save-state"],
  ["names.txt", "Jos\uFFFD\n", "view-text-save-state"],
  ["page.html", "<p>Jos\uFFFD</p>\n", "view-text-save-state"],
  ["names.md", "Jos\uFFFD\n", null],
])("shows %s read-only and says why when it isn't UTF-8", async (path, text, chip) => {
  bridgeMock.readWorkspaceText.mockResolvedValue({
    text,
    truncated: false,
    contentHash: TEST_CONTENT_HASH,
    notUtf8: true,
  });
  render(<FileInspector workspaceId="ws-1" path={path} />);
  expect(await screen.findAllByText(documentWords.notUtf8)).toHaveLength(1);
  // The notice gives the reason, so the mark never says the file is shared.
  if (chip) expect((await screen.findByTestId(chip)).textContent).toContain("Read-only");
  expect(document.body.innerHTML).not.toContain("shared with you");
  for (const field of document.querySelectorAll<HTMLElement>("textarea, input[type=text]"))
    expect((field as HTMLTextAreaElement).readOnly || field.matches(":disabled")).toBe(true);
  expect(document.querySelector('[contenteditable="true"]')).toBeNull();
  expect(bridgeMock.openEngineYDoc).not.toHaveBeenCalled();
  expect(bridgeMock.writeWorkspaceText).not.toHaveBeenCalled();
});

it("keeps a UTF-8 file editable", async () => {
  bridgeMock.readWorkspaceText.mockResolvedValue({
    text: "\uFEFFname\nJosé\n",
    truncated: false,
    contentHash: TEST_CONTENT_HASH,
  });
  render(<FileInspector workspaceId="ws-1" path="names.csv" />);
  const field = (await screen.findByDisplayValue("José")) as HTMLTextAreaElement;
  expect(field.readOnly || field.disabled).toBe(false);
  expect(screen.queryByText(documentWords.notUtf8)).toBeNull();
});

it("sets an unsaved draft aside when the file stops being UTF-8, then locks", async () => {
  bridgeMock.readWorkspaceText.mockResolvedValue({
    text: "name\nJosé\n",
    truncated: false,
    contentHash: TEST_CONTENT_HASH,
  });
  const changed = "b".repeat(64);
  bridgeMock.writeWorkspaceText.mockResolvedValue({
    status: "conflict",
    currentContentHash: changed,
  });
  const view = render(
    <FileInspector workspaceId="ws-1" path="names.csv" refreshCauses={NO_REFRESH_CAUSES} />,
  );
  fireEvent.change(await screen.findByDisplayValue("José"), { target: { value: "José Ana" } });
  bridgeMock.readWorkspaceText.mockResolvedValue({
    text: "name\nJos\uFFFD\n",
    truncated: false,
    contentHash: changed,
    notUtf8: true,
  });
  view.rerender(
    <FileInspector
      workspaceId="ws-1"
      path="names.csv"
      refreshCauses={{ ...NO_REFRESH_CAUSES, history: 1 }}
    />,
  );
  await waitFor(() => expect(bridgeMock.readWorkspaceText).toHaveBeenCalledTimes(2));
  // The draft keeps its editor until its save meets the changed file.
  expect(await screen.findByText(documentWords.notUtf8, {}, { timeout: 5_000 })).toBeTruthy();
  expect(bridgeMock.writeWorkspaceText).toHaveBeenCalledWith(
    expect.objectContaining({ expectedContentHash: TEST_CONTENT_HASH }),
  );
  expect(retainedOrphanedDraftPaths("ws-1")).toEqual(["names.csv"]);
  expect(await screen.findByText("Jos\uFFFD")).toBeTruthy();
  expect(screen.queryByDisplayValue("José Ana")).toBeNull();
  for (const field of document.querySelectorAll<HTMLInputElement>("textarea, input[type=text]"))
    expect(field.readOnly || field.disabled).toBe(true);
});
