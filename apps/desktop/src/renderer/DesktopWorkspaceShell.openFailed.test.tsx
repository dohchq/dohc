// @vitest-environment jsdom
import "./DesktopWorkspaceShell.testSupport";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ShareHandoffStatus } from "../ipc/bridgeContract";
import { collectionChangesAdmitted } from "./collectionChangeShells";
import {
  abandonPendingCollectionFieldWrites,
  collectionWriteFailures,
  discardCollectionFieldWrite,
  enqueueCollectionFieldWrite,
  resetCollectionFieldWritesForTests,
  CollectionFieldWriteHost,
} from "./collections/recordFieldWrites";
import { DesktopRoot } from "./DesktopRoot";
import type { Workspace } from "./DesktopWorkspaceShell";
import { makeBridge, OTHER_WORKSPACE, WORKSPACE } from "./DesktopWorkspaceShell.testHarness";

const INSIDE_SETTINGS =
  "This folder is inside the folder that holds dohc's own settings, so it cannot be a workspace.";
const refused = (channel: string, message: string) =>
  new Error(`Error invoking remote method '${channel}': WorkspaceFolderRefusalError: ${message}`);

// The real DesktopRoot over a registry that Remove from list changes, as
// main's forget does.
function renderRoot(registry: Workspace[], openFailure: Error) {
  let listed = registry;
  const bridge = makeBridge(Promise.resolve(null));
  bridge.openWorkspace.mockRejectedValueOnce(openFailure);
  const root = Object.assign(bridge, {
    windowRole: "workspace" as const,
    getWorkspaceRegistry: vi.fn(async () => ({ workspaces: listed })),
    forgetWorkspace: vi.fn(async ({ workspaceId }: { workspaceId: string }) => {
      listed = listed.filter((workspace) => workspace.workspaceId !== workspaceId);
    }),
    listNotices: vi.fn(async () => ({ account: null, notices: [] })),
    onNoticesChanged: vi.fn(() => () => undefined),
    onWorkspacePathOpenFailed: vi.fn(() => () => undefined),
    takeWorkspacePathOpenFailures: vi.fn(async () => []),
    readOldWindowState: vi.fn(async () => null),
    onOldWindowStateChanged: vi.fn(() => () => undefined),
    takeConnectServerRequest: vi.fn(async () => null),
    onConnectServerRequest: vi.fn(() => () => undefined),
    onShareHandoffStatus: vi.fn(() => () => undefined),
    getShareHandoffStatus: vi.fn(async (): Promise<ShareHandoffStatus> => ({ status: "idle" })),
    onWorkspaceActivated: vi.fn(() => () => undefined),
    getDefaultWorkspaceRoot: vi.fn(async () => "/home/sam/dohc"),
  });
  vi.stubGlobal("dohcDesktop", root);
  render(
    <>
      <CollectionFieldWriteHost />
      <DesktopRoot />
    </>,
  );
  return root;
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

  it("keeps Try again when the folder may come back, such as on a drive that is not connected", async () => {
    const bridge = renderRoot(
      [WORKSPACE, OTHER_WORKSPACE],
      new Error(
        "Error invoking remote method 'desktop:open-workspace': Error [ENOENT]: ENOENT: no such file or directory, stat '/home/sam/dohc/personal'",
      ),
    );

    const recovery = await screen.findByTestId("workspace-open-failed");
    expect(recovery.textContent).toContain("The file or folder is not there anymore.");
    expect(within(recovery).getByTestId("workspace-open-failed-folder").textContent).toBe(
      WORKSPACE.rootPath,
    );
    expect(within(recovery).getByRole("button", { name: "Open another workspace" })).toBeTruthy();
    expect(within(recovery).queryByRole("button", { name: "Remove from list" })).toBeNull();
    expect(within(recovery).getByRole("button", { name: "Copy details" })).toBeTruthy();

    fireEvent.click(within(recovery).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(bridge.openWorkspace).toHaveBeenCalledTimes(2));
    await screen.findByRole("button", { name: "Settings" });
    expect(bridge.forgetWorkspace).not.toHaveBeenCalled();
  });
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
