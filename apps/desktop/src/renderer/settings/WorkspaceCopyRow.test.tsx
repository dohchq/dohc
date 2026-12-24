// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WorkspaceCopyPreview, WorkspaceCopyResult } from "../../ipc/workspaceCopyOperations";
import { deferred } from "../../testing/deferred";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { WorkspaceCopyRow } from "./WorkspaceCopyRow";

const bridgeMock = {
  previewWorkspaceCopy: vi.fn(),
  copyWorkspace: vi.fn(),
  pickWorkspaceRoot: vi.fn(),
  openWorkspaceWindow: vi.fn(),
};
vi.mock("../bridge", () => ({ bridge: () => bridgeMock }));

const none = { count: 0, names: [] };
const leftOut = {
  secrets: { count: 1, names: [".env"] },
  untracked: none,
  ignoredFolders: none,
  links: none,
  folderRules: none,
  other: none,
};
const preview: WorkspaceCopyPreview = {
  destination: "C:/work/Studio copy",
  files: 12,
  canvases: 1,
  canvasesLeft: { count: 1, names: ["canvas-a/canvas.dohc.json"] },
  automations: 1,
  automationsLeft: none,
  collections: [
    { name: "Orders", savedAtMs: Date.now(), unsent: 2 },
    { name: "Stock", savedAtMs: Date.now(), unsent: 0 },
  ],
  collectionsLeft: [{ name: "Old list", reason: "archived" }],
  leftOut,
};
const result: WorkspaceCopyResult = {
  workspaceId: "copied",
  rootPath: "C:/work/Studio copy",
  files: 12,
  canvases: 1,
  collections: preview.collections,
  collectionsLeft: [...preview.collectionsLeft, { name: "Visits", reason: "failed" }],
  automationsOff: { count: 1, names: ["automations.yaml"] },
  automationsLeft: none,
  canvasesLeft: none,
  widgetsLeft: 2,
  leftOut,
};

const row = (offered: boolean) => (
  <WorkspaceSessionProvider workspaceId="ws-1">
    <WorkspaceCopyRow workspaceId="ws-1" home="“Studio”" offered={offered} />
  </WorkspaceSessionProvider>
);
const confirm = () => screen.getByTestId<HTMLButtonElement>("copy-workspace-confirm");

beforeEach(() => {
  for (const method of Object.values(bridgeMock)) method.mockReset();
  bridgeMock.previewWorkspaceCopy.mockResolvedValue(preview);
  bridgeMock.copyWorkspace.mockResolvedValue(result);
  bridgeMock.openWorkspaceWindow.mockResolvedValue(undefined);
});
afterEach(cleanup);

it("offers the copy only when the server doesn't have the workspace", () => {
  const { rerender } = render(row(false));
  expect(screen.queryByTestId("settings-row-copy-workspace")).toBeNull();
  rerender(row(true));
  expect(screen.getByTestId("settings-row-copy-workspace").textContent).toContain(
    "This server doesn't have this workspace for your account.",
  );
  expect(bridgeMock.previewWorkspaceCopy).not.toHaveBeenCalled();
});

it("says what comes along and what stays, copies, then opens the new workspace", async () => {
  render(row(true));
  fireEvent.click(screen.getByTestId("copy-workspace-open"));
  await waitFor(() => expect(confirm().disabled).toBe(false));
  const dialog = screen.getByRole("dialog").textContent;
  expect(dialog).toContain("History and chats stay in this workspace.");
  expect(dialog).toContain("12 files, 1 canvas and 2 Collections come along.");
  expect(dialog).toContain("Automations come along switched off.");
  expect(screen.getByTestId("copy-workspace-left-out").textContent).toContain("1 protected file");

  const collections = () => screen.getByTestId("copy-workspace-collections").textContent;
  expect(collections()).toMatch(/Orders: records saved Today, /u);
  expect(collections()).toContain("2 unsent changes stay here.");
  expect(collections()).toContain("Files attached to records don't come along.");
  expect(dialog).toContain("Canvases dohc couldn't read: 1");
  expect(collections()).toContain("Old list stays here: it is archived.");

  const copying = deferred<WorkspaceCopyResult>();
  bridgeMock.copyWorkspace.mockReturnValueOnce(copying.promise);
  fireEvent.click(confirm());
  expect(bridgeMock.copyWorkspace).toHaveBeenCalledWith({
    workspaceId: "ws-1",
    destination: "C:/work/Studio copy",
  });
  await waitFor(() => expect(confirm().textContent).toBe("Copying…"));
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  expect(screen.getByRole("dialog")).toBeTruthy();

  copying.resolve(result);
  const openNew = await screen.findByTestId("copy-workspace-open-new");
  expect(screen.getByRole("dialog").textContent).toContain(
    "2 widgets left off because their work stayed behind.",
  );
  expect(collections()).toContain("Visits stays here: dohc couldn't copy its records.");
  fireEvent.click(openNew);
  expect(bridgeMock.openWorkspaceWindow).toHaveBeenCalledWith({ workspaceId: "copied" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("says why a copy stopped and suggests another folder for the next try", async () => {
  bridgeMock.copyWorkspace.mockRejectedValueOnce(new Error("notes/a.md changed while copying."));
  render(row(true));
  fireEvent.click(screen.getByTestId("copy-workspace-open"));
  await waitFor(() => expect(confirm().disabled).toBe(false));
  bridgeMock.previewWorkspaceCopy.mockResolvedValue({
    ...preview,
    destination: "C:/work/Studio copy 2",
  });
  fireEvent.click(confirm());
  await waitFor(() =>
    expect(screen.getByTestId("copy-workspace-problem").textContent).toContain("notes/a.md"),
  );
  await waitFor(() => expect(confirm().disabled).toBe(false));
  fireEvent.click(confirm());
  await waitFor(() =>
    expect(bridgeMock.copyWorkspace).toHaveBeenLastCalledWith({
      workspaceId: "ws-1",
      destination: "C:/work/Studio copy 2",
    }),
  );
});

it("shows why a workspace can't be copied now and checks again", async () => {
  bridgeMock.previewWorkspaceCopy.mockRejectedValueOnce(
    new Error("Ask your agent to switch to Main, or run dohc version switch main. Then try again."),
  );
  render(row(true));
  fireEvent.click(screen.getByTestId("copy-workspace-open"));
  fireEvent.click(await screen.findByTestId("copy-workspace-retry"));
  await waitFor(() => expect(confirm().disabled).toBe(false));
  expect(screen.queryByTestId("copy-workspace-problem")).toBeNull();
});

it("needs a folder when dohc has none to suggest, and keeps an open dialog after sync recovers", async () => {
  bridgeMock.previewWorkspaceCopy.mockResolvedValue({ ...preview, destination: null });
  bridgeMock.pickWorkspaceRoot.mockResolvedValue("D:/new");
  const { rerender } = render(row(true));
  fireEvent.click(screen.getByTestId("copy-workspace-open"));
  fireEvent.click(await screen.findByTestId("copy-workspace-choose"));
  await waitFor(() => expect(confirm().disabled).toBe(false));
  rerender(row(false));
  fireEvent.click(confirm());
  expect(bridgeMock.copyWorkspace).toHaveBeenCalledWith({
    workspaceId: "ws-1",
    destination: "D:/new",
  });
  await screen.findByTestId("copy-workspace-open-new");
});
