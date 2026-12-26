// @vitest-environment jsdom
import { cleanup, render as renderUi, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceSecretsState } from "@dohc/workspace-contracts/workspace-secrets";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { WorkspaceSecretsSettings } from "./WorkspaceSecretsSettings";

const bridgeMock = {
  listWorkspaceSecrets:
    vi.fn<(payload: { workspaceId: string }) => Promise<WorkspaceSecretsState>>(),
  setWorkspaceSecret:
    vi.fn<(payload: { workspaceId: string; secret: unknown }) => Promise<WorkspaceSecretsState>>(),
  deleteWorkspaceSecret:
    vi.fn<(payload: { workspaceId: string; name: string }) => Promise<WorkspaceSecretsState>>(),
  clearLocalWorkspaceSecrets:
    vi.fn<(payload: { workspaceId: string }) => Promise<WorkspaceSecretsState>>(),
  copyLocalWorkspaceSecretsToServer: vi.fn<
    (payload: {
      workspaceId: string;
      input: { expectedServerUrl: string; expectedAccountEmail?: string; names?: string[] };
    }) => Promise<{
      state: WorkspaceSecretsState;
      copied: string[];
      skipped: string[];
      failed: Array<{ name: string; error: string }>;
    }>
  >(),
  onCloudSessionChanged: vi.fn<
    (
      listener: (event: { sessionKey: string | null; phase: "changing" | "ready" }) => void,
    ) => () => void
  >(() => () => undefined),
};

const render = (ui: ReactElement) =>
  renderUi(ui, {
    wrapper: ({ children }) => (
      <WorkspaceSessionProvider workspaceId="ws-1">{children}</WorkspaceSessionProvider>
    ),
  });

beforeEach(() => {
  vi.clearAllMocks();
  bridgeMock.listWorkspaceSecrets.mockReset();
  (window as unknown as { dohcDesktop: typeof bridgeMock }).dohcDesktop = bridgeMock;
});

afterEach(() => {
  cleanup();
});

describe("WorkspaceSecretsSettings", () => {
  it("closes the previous workspace's dialog when the caller switches in place", async () => {
    const user = userEvent.setup();
    bridgeMock.listWorkspaceSecrets.mockResolvedValue({
      kind: "unavailable",
      storage: "local",
      message: "Unavailable",
      canDelete: true,
    });
    const panel = (workspaceId: string) => (
      <WorkspaceSessionProvider workspaceId={workspaceId}>
        <WorkspaceSecretsSettings workspaceId={workspaceId} />
      </WorkspaceSessionProvider>
    );
    const view = renderUi(panel("ws-1"));
    await user.click(await screen.findByTestId("workspace-secrets-clear-local"));
    expect(screen.getByTestId("workspace-secrets-confirm-clear-local")).toBeTruthy();
    view.rerender(panel("ws-2"));
    await screen.findByTestId("workspace-secrets-clear-local");
    expect(screen.queryByTestId("workspace-secrets-confirm-clear-local")).toBeNull();
  });
  it("reports a failed re-read over the previous answer and retries it", async () => {
    const user = userEvent.setup();
    bridgeMock.listWorkspaceSecrets
      .mockResolvedValueOnce({
        kind: "unavailable",
        storage: "server",
        message: "Server unavailable",
      })
      .mockRejectedValueOnce(Error("Offline"))
      .mockResolvedValueOnce({ kind: "ready", storage: "server", secrets: [], limit: 50 });
    render(<WorkspaceSecretsSettings workspaceId="ws-1" />);
    await user.click(await screen.findByRole("button", { name: "Check again" }));
    await screen.findByTestId("workspace-secrets-retry");
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByTestId("workspace-secrets-empty")).toBeTruthy();
  });
  it("deletes a damaged local vault only after the person confirms", async () => {
    const user = userEvent.setup();
    bridgeMock.listWorkspaceSecrets.mockResolvedValue({
      kind: "unavailable",
      storage: "local",
      message: "This workspace's secrets on this computer are damaged.",
      canDelete: true,
    });
    bridgeMock.clearLocalWorkspaceSecrets.mockResolvedValueOnce({
      kind: "ready",
      storage: "local",
      secrets: [],
      limit: 50,
    });

    render(<WorkspaceSecretsSettings workspaceId="ws-1" />);
    await user.click(await screen.findByTestId("workspace-secrets-clear-local"));
    await user.click(screen.getByTestId("workspace-secrets-cancel-clear-local"));
    expect(bridgeMock.clearLocalWorkspaceSecrets).not.toHaveBeenCalled();

    await user.click(screen.getByTestId("workspace-secrets-clear-local"));
    await user.click(screen.getByTestId("workspace-secrets-confirm-clear-local-action"));
    expect(await screen.findByTestId("workspace-secrets-empty")).toBeTruthy();
    expect(bridgeMock.clearLocalWorkspaceSecrets).toHaveBeenCalledWith({ workspaceId: "ws-1" });
  });

  it("edits allowed websites without re-entering the API key value, shows sync-paused notice, and copies local secrets only after owner confirmation", async () => {
    const user = userEvent.setup();
    const initialState: WorkspaceSecretsState = {
      kind: "ready",
      storage: "server",
      syncPaused: true,
      serverUrl: "https://sync.example.com",
      accountEmail: "owner@example.com",
      localCopies: true,
      localCopyNames: ["LOCAL_KEY", "API_KEY"],
      secrets: [
        {
          name: "API_KEY",
          usage: "http-header",
          allowedHosts: ["api.example.com"],
          generation: 1,
          createdAtMs: 1,
          updatedAtMs: 1,
        },
      ],
      limit: 50,
    };
    bridgeMock.listWorkspaceSecrets.mockResolvedValue(initialState);
    bridgeMock.setWorkspaceSecret.mockResolvedValueOnce({
      ...initialState,
      secrets: [
        {
          name: "API_KEY",
          usage: "http-header",
          allowedHosts: ["api.example.com", "extra.example.com"],
          generation: 2,
          createdAtMs: 1,
          updatedAtMs: 2,
        },
      ],
    });
    bridgeMock.copyLocalWorkspaceSecretsToServer.mockResolvedValueOnce({
      state: {
        ...initialState,
        secrets: [
          ...initialState.secrets,
          {
            name: "LOCAL_KEY",
            usage: "http-url",
            allowedHosts: [],
            generation: 1,
            createdAtMs: 3,
            updatedAtMs: 3,
          },
        ],
      },
      copied: ["LOCAL_KEY"],
      skipped: ["API_KEY"],
      failed: [],
    });

    render(<WorkspaceSecretsSettings workspaceId="ws-1" />);
    expect(await screen.findByTestId("workspace-secrets-sync-paused")).toBeTruthy();

    await user.click(screen.getByTestId("workspace-secret-edit-hosts-API_KEY"));
    expect(screen.queryByTestId("workspace-secret-value-input")).toBeNull();
    const hostsInput = screen.getByTestId("workspace-secret-hosts-input");
    await user.clear(hostsInput);
    await user.type(hostsInput, "api.example.com, extra.example.com");
    await user.click(screen.getByTestId("workspace-secret-save"));
    expect(bridgeMock.setWorkspaceSecret).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      secret: {
        name: "API_KEY",
        mode: "update-hosts",
        usage: "http-header",
        allowedHosts: ["api.example.com", "extra.example.com"],
        expectedGeneration: 1,
        expectedCreatedAtMs: 1,
      },
    });

    await user.click(screen.getByTestId("workspace-secrets-copy-local"));
    const dialog = screen.getByTestId("workspace-secrets-confirm-copy-local");
    expect(dialog.textContent).toContain("LOCAL_KEY to sync.example.com (owner@example.com).");
    expect(dialog.textContent).toContain("server operator can unseal");
    expect(bridgeMock.copyLocalWorkspaceSecretsToServer).not.toHaveBeenCalled();

    await user.click(screen.getByTestId("workspace-secrets-confirm-copy-local-action"));
    expect(bridgeMock.copyLocalWorkspaceSecretsToServer).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      input: {
        expectedServerUrl: "https://sync.example.com",
        expectedAccountEmail: "owner@example.com",
        names: ["LOCAL_KEY"],
      },
    });
    expect(await screen.findByTestId("workspace-secret-row-LOCAL_KEY")).toBeTruthy();
    expect(screen.getByTestId("workspace-secrets-local-copies").textContent).toContain(
      "Copied 1 secret to your server",
    );

    // Deleting a server secret clears the stale copy summary so "Copy to server" describes current state.
    bridgeMock.deleteWorkspaceSecret.mockResolvedValueOnce(initialState);
    await user.click(screen.getByTestId("workspace-secret-delete-LOCAL_KEY"));
    await user.click(screen.getByTestId("workspace-secret-confirm-delete-action"));
    expect(await screen.findByTestId("workspace-secrets-copy-local")).toBeTruthy();
    expect(screen.getByTestId("workspace-secrets-local-copies").textContent).not.toContain(
      "Copied 1 secret",
    );
  });
});
