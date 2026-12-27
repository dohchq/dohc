// @vitest-environment jsdom
import { SYNCED as BASE_SYNCED } from "../testing/syncStatus";
import { WORKSPACE, OTHER_WORKSPACE, renderDesktopRoot } from "./DesktopRoot.fixture";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ServerAccountDeletionPreview, ServerAccountDeleteResult } from "@dohc/cli/account";
import type { SyncStatusResult, WorkspaceSummary as Workspace } from "../ipc/bridgeContract";
import { deferred } from "../testing/deferred";

type SessionEvent = { sessionKey: string | null; phase: "changing" | "ready" };
type DeleteResult = ServerAccountDeleteResult;

// Kept across tests: the account row counts sign-ins with one listener for the
// life of the window, registered on the first bridge that asks.
const sessionListeners = new Set<(event: SessionEvent) => void>();
function announceSession(sessionKey: string | null) {
  act(() => {
    for (const listener of [...sessionListeners]) listener({ sessionKey, phase: "ready" });
  });
}

const SYNCED: SyncStatusResult = { ...BASE_SYNCED, lastSyncedAtMs: 1 };

const server = "https://cloud.dohc.test";
const SIGNED_IN = {
  connected: true,
  settled: true,
  email: "me@dohc.test",
  serverUrl: server,
  workspaceSynced: false,
};
const SIGNED_OUT = {
  connected: false,
  settled: true,
  email: "",
  serverUrl: "",
  workspaceSynced: false,
};
const preview: ServerAccountDeletionPreview = {
  email: "me@dohc.test",
  server,
  workspaces: [{ workspaceId: "ws-notes", name: "Notes" }],
  workspacesElsewhere: 0,
  storedBytes: 1024,
  ownedShareCount: 0,
  heldGrantCount: 0,
  previewToken: "token-1",
};
const DELETED = `Deleted me@dohc.test on ${server}. Workspaces on this computer stay.`;

function renderRoot(deleteAccount: () => Promise<DeleteResult>) {
  let signedIn = true;
  const registry: Workspace[] = [{ ...WORKSPACE, sync: "on" }, OTHER_WORKSPACE];
  const previewServerAccountDeletion = vi.fn(async () => preview);
  const deleteServerAccount = vi.fn(deleteAccount);
  const retryServerAccountDisconnect = vi.fn(
    async (_input: Record<string, never>): Promise<null> => null,
  );
  const openWorkspace = vi.fn(async ({ workspaceId }: { workspaceId: string }) => ({
    workspace: registry.find((w) => w.workspaceId === workspaceId) ?? WORKSPACE,
  }));

  renderDesktopRoot({
    getWorkspaceRegistry: vi.fn(async () => ({ workspaces: registry })),
    openWorkspace,
    getSyncStatus: vi.fn(async () => SYNCED),
    cloudStatus: vi.fn(async () => (signedIn ? SIGNED_IN : SIGNED_OUT)),
    onCloudSessionChanged: vi.fn((listener: (event: SessionEvent) => void) => {
      sessionListeners.add(listener);
      return () => {
        sessionListeners.delete(listener);
      };
    }),
    previewServerAccountDeletion,
    deleteServerAccount,
    retryServerAccountDisconnect,
    getDefaultWorkspaceRoot: vi.fn(async () => "/home/sam/dohc/new"),
  });
  return {
    bridge: { deleteServerAccount, retryServerAccountDisconnect },
    disconnect() {
      signedIn = false;
      announceSession(null);
    },
  };
}

async function openCanvasSyncSettings() {
  fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
  fireEvent.click(screen.getByTestId("canvas-settings-sync"));
  return screen.findByTestId("settings-row-account");
}

function chooseDeleteAccount(row: HTMLElement) {
  fireEvent.click(within(row).getByTestId("cloud-account-more"));
  fireEvent.click(screen.getByTestId("cloud-delete-account"));
}

async function sendDelete(bridge: ReturnType<typeof renderRoot>["bridge"]) {
  chooseDeleteAccount(await openCanvasSyncSettings());
  await screen.findByTestId("server-account-delete-scope");
  fireEvent.change(screen.getByTestId("server-account-delete-password"), {
    target: { value: "correct horse" },
  });
  fireEvent.click(screen.getByTestId("server-account-delete-confirm"));
  await waitFor(() => expect(bridge.deleteServerAccount).toHaveBeenCalledTimes(1));
}

describe("deleting the server account from Settings", () => {
  it("keeps the deletion's message and reports a failed disconnect, whose Try again disconnects again", async () => {
    const DISCONNECT_FAILED = `dohc could not finish disconnecting from ${server}.`;
    const answer = deferred<DeleteResult>();
    const { bridge, disconnect } = renderRoot(() => answer.promise);
    bridge.retryServerAccountDisconnect.mockRejectedValueOnce(new Error("store still failed"));
    await sendDelete(bridge);

    disconnect();
    await act(async () =>
      answer.resolve({
        ok: true,
        finished: true,
        email: "me@dohc.test",
        server,
        disconnectError: "store failed",
      }),
    );
    expect((await screen.findByTestId("workspace-shell-error")).textContent).toContain(
      DISCONNECT_FAILED,
    );
    fireEvent.click(screen.getByTestId("notice-center-toggle"));
    expect(
      within(await screen.findByTestId("notice-center")).getAllByText(DELETED).length,
    ).toBeGreaterThan(0);
    fireEvent.click(screen.getByTestId("notice-center-toggle"));
    await screen.findByTestId("notice-toasts");
    expect(bridge.retryServerAccountDisconnect).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("workspace-shell-error-retry"));
    expect(bridge.retryServerAccountDisconnect).toHaveBeenCalledWith({});
    expect((await screen.findByTestId("workspace-shell-error")).textContent).toContain(
      DISCONNECT_FAILED,
    );
    fireEvent.click(screen.getByTestId("workspace-shell-error-retry"));
    expect(bridge.retryServerAccountDisconnect).toHaveBeenCalledTimes(2);
    await act(async () => {});
    expect(screen.queryByTestId("workspace-shell-error")).toBeNull();
  });
});
