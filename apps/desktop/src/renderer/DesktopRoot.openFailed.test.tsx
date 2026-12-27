// @vitest-environment jsdom
import { SYNCED as BASE_SYNCED } from "../testing/syncStatus";
import { WORKSPACE, OTHER_WORKSPACE, renderDesktopRoot } from "./DesktopRoot.fixture";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { SyncStatusResult, WorkspaceSummary as Workspace } from "../ipc/bridgeContract";
import { collectionChangesAdmitted } from "./collectionChangeShells";
import {
  abandonPendingCollectionFieldWrites,
  collectionWriteFailures,
  discardCollectionFieldWrite,
  enqueueCollectionFieldWrite,
  resetCollectionFieldWritesForTests,
} from "./collections/recordFieldWrites";

const SYNCED: SyncStatusResult = { ...BASE_SYNCED, state: "not-connected" };

const INSIDE_SETTINGS =
  "This folder is inside the folder that holds dohc's own settings, so it cannot be a workspace.";
const refused = (channel: string, message: string) =>
  new Error(`Error invoking remote method '${channel}': WorkspaceFolderRefusalError: ${message}`);

// The real DesktopRoot over a registry that Remove from list changes, as
// main's forget does.
function renderRoot(registry: Workspace[], openFailure: Error) {
  let listed = registry;
  const openWorkspace = vi.fn(async () => ({ workspace: OTHER_WORKSPACE }));
  openWorkspace.mockRejectedValueOnce(openFailure);
  const forgetWorkspace = vi.fn(async ({ workspaceId }: { workspaceId: string }) => {
    listed = listed.filter((workspace) => workspace.workspaceId !== workspaceId);
  });
  renderDesktopRoot({
    getWorkspaceRegistry: vi.fn(async () => ({ workspaces: listed })),
    openWorkspace,
    forgetWorkspace,
    getSyncStatus: vi.fn(async () => SYNCED),
    cloudStatus: vi.fn(async () => ({
      connected: false,
      settled: true,
      email: "",
      serverUrl: "",
      workspaceSynced: false,
    })),
    getDefaultWorkspaceRoot: vi.fn(async () => "/home/sam/dohc"),
  });
  return { openWorkspace, forgetWorkspace };
}

async function openedNext(bridge: ReturnType<typeof renderRoot>) {
  await screen.findByRole("button", { name: "Settings" });
  expect(screen.queryByRole("button", { name: "Workspace menu" })).toBeNull();
  expect(screen.queryByText("Canvases")).toBeNull();
  expect(collectionChangesAdmitted(OTHER_WORKSPACE.workspaceId)).toBe(true);
  expect(bridge.openWorkspace).toHaveBeenLastCalledWith({
    workspaceId: OTHER_WORKSPACE.workspaceId,
  });
  expect(screen.queryByTestId("workspace-open-failed")).toBeNull();
}

describe("workspace open failure", () => {
  it("offers Remove from list when the folder can never be a workspace, then opens the next workspace", async () => {
    const bridge = renderRoot(
      [WORKSPACE, OTHER_WORKSPACE],
      refused("desktop:open-workspace", INSIDE_SETTINGS),
    );

    const recovery = await screen.findByTestId("workspace-open-failed");
    expect(recovery.textContent).toContain("dohc could not open this workspace");
    expect(recovery.textContent).toContain(INSIDE_SETTINGS);
    const remove = within(recovery).getByRole("button", { name: "Remove from list" });
    expect(document.activeElement).toBe(remove);
    expect(within(recovery).queryByRole("button", { name: "Try again" })).toBeNull();
    expect(within(recovery).getByTestId("workspace-open-failed-folder").textContent).toBe(
      WORKSPACE.rootPath,
    );
    expect(recovery.textContent).not.toContain("Choose another workspace from the title bar");
    expect(within(recovery).getByRole("button", { name: "Copy details" })).toBeTruthy();

    fireEvent.click(remove);
    await waitFor(() =>
      expect(bridge.forgetWorkspace).toHaveBeenCalledWith({ workspaceId: WORKSPACE.workspaceId }),
    );
    expect(screen.queryByTestId("workspace-remove-confirm")).toBeNull();
    await openedNext(bridge);
  });

  it("waits for an unsaved change from the previous workspace before opening a canvas home", async () => {
    enqueueCollectionFieldWrite(OTHER_WORKSPACE.workspaceId, "tasks", {
      recordId: "rec-1",
      recordPath: "tasks/one.md",
      field: "done",
      value: true,
    });
    abandonPendingCollectionFieldWrites("Could not save.");
    try {
      const bridge = renderRoot([WORKSPACE], new Error("Open failed"));
      const recovery = await screen.findByTestId("workspace-open-failed");
      expect(recovery.textContent).toContain("change in another workspace has not saved");
      expect(bridge.openWorkspace).not.toHaveBeenCalled();
      act(() => discardCollectionFieldWrite(collectionWriteFailures()[0]!.id));
      await waitFor(() =>
        expect(bridge.openWorkspace).toHaveBeenCalledWith({ workspaceId: WORKSPACE.workspaceId }),
      );
      expect(collectionChangesAdmitted(WORKSPACE.workspaceId)).toBe(false);
    } finally {
      resetCollectionFieldWritesForTests();
    }
  });
});
