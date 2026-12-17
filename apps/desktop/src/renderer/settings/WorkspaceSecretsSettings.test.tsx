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
  (window as unknown as { dohcDesktop: typeof bridgeMock }).dohcDesktop = bridgeMock;
});

afterEach(() => {
  cleanup();
});

describe("WorkspaceSecretsSettings", () => {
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

  it("ignores a slow workspace A mutation after switching to workspace B and refreshes on sign-out", async () => {
    const user = userEvent.setup();
    let sessionListener:
      | ((event: { sessionKey: string | null; phase: "changing" | "ready" }) => void)
      | undefined;
    bridgeMock.onCloudSessionChanged.mockImplementation((listener) => {
      sessionListener = listener;
      return () => {
        sessionListener = undefined;
      };
    });

    bridgeMock.listWorkspaceSecrets.mockImplementation(async ({ workspaceId }) => ({
      kind: "ready",
      storage: "server",
      secrets:
        workspaceId === "ws-a"
          ? [
              {
                name: "SECRET_A",
                usage: "http-url",
                allowedHosts: [],
                generation: 1,
                createdAtMs: 1,
                updatedAtMs: 1,
              },
            ]
          : [
              {
                name: "SECRET_B",
                usage: "http-url",
                allowedHosts: [],
                generation: 1,
                createdAtMs: 2,
                updatedAtMs: 2,
              },
            ],
      limit: 50,
    }));

    let resolveLateSave!: (value: WorkspaceSecretsState) => void;
    bridgeMock.setWorkspaceSecret.mockImplementationOnce(
      () =>
        new Promise<WorkspaceSecretsState>((resolve) => {
          resolveLateSave = resolve;
        }),
    );

    const view = renderUi(
      <WorkspaceSessionProvider workspaceId="ws-a">
        <WorkspaceSecretsSettings workspaceId="ws-a" />
      </WorkspaceSessionProvider>,
    );
    expect(await screen.findByTestId("workspace-secret-row-SECRET_A")).toBeTruthy();

    await user.click(screen.getByTestId("workspace-secrets-add"));
    await user.type(screen.getByTestId("workspace-secret-name-input"), "NEW_A");
    await user.click(screen.getByRole("radio", { name: "Webhook link" }));
    await user.type(
      screen.getByTestId("workspace-secret-value-input"),
      "https://hooks.example.com/a",
    );
    await user.click(screen.getByTestId("workspace-secret-save"));

    view.rerender(
      <WorkspaceSessionProvider workspaceId="ws-b">
        <WorkspaceSecretsSettings workspaceId="ws-b" />
      </WorkspaceSessionProvider>,
    );
    expect(await screen.findByTestId("workspace-secret-row-SECRET_B")).toBeTruthy();

    resolveLateSave({
      kind: "ready",
      storage: "server",
      secrets: [
        {
          name: "NEW_A",
          usage: "http-url",
          allowedHosts: [],
          generation: 1,
          createdAtMs: 3,
          updatedAtMs: 3,
        },
      ],
      limit: 50,
    });
    await Promise.resolve();
    expect(screen.getByTestId("workspace-secret-row-SECRET_B")).toBeTruthy();
    expect(screen.queryByTestId("workspace-secret-row-NEW_A")).toBeNull();

    bridgeMock.listWorkspaceSecrets.mockResolvedValueOnce({
      kind: "unavailable",
      storage: "server",
      message: "Sign in to your server to manage this workspace's secrets.",
    });
    sessionListener?.({ sessionKey: null, phase: "ready" });
    expect(await screen.findByTestId("workspace-secrets-unavailable")).toBeTruthy();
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
    expect(dialog.textContent).toContain("https://sync.example.com");
    expect(dialog.textContent).toContain("owner@example.com");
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

  it("shows partial copy results alongside unavailable state when refresh goes offline and clears on session change", async () => {
    const user = userEvent.setup();
    let sessionListener:
      | ((event: { sessionKey: string | null; phase: "changing" | "ready" }) => void)
      | undefined;
    bridgeMock.onCloudSessionChanged.mockImplementation((listener) => {
      sessionListener = listener;
      return () => {
        sessionListener = undefined;
      };
    });

    const initialState: WorkspaceSecretsState = {
      kind: "ready",
      storage: "server",
      serverUrl: "https://sync.example.com",
      accountEmail: "owner@example.com",
      localCopies: true,
      localCopyNames: ["FIRST", "SECOND"],
      secrets: [],
      limit: 50,
    };
    bridgeMock.listWorkspaceSecrets.mockResolvedValueOnce(initialState);
    bridgeMock.copyLocalWorkspaceSecretsToServer.mockResolvedValueOnce({
      state: {
        kind: "unavailable",
        storage: "server",
        message: "dohc could not reach your server to load workspace secrets.",
      },
      copied: ["FIRST"],
      skipped: [],
      failed: [{ name: "SECOND", error: "network offline" }],
    });

    render(<WorkspaceSecretsSettings workspaceId="ws-1" />);
    await user.click(await screen.findByTestId("workspace-secrets-copy-local"));
    await user.click(screen.getByTestId("workspace-secrets-confirm-copy-local-action"));

    const summaryBanner = await screen.findByTestId("workspace-secrets-copy-summary");
    expect(summaryBanner.textContent).toContain("Copied 1 secret to your server");
    expect(summaryBanner.textContent).toContain("SECOND: network offline");
    expect(screen.getByTestId("workspace-secrets-unavailable")).toBeTruthy();

    bridgeMock.listWorkspaceSecrets.mockResolvedValueOnce({
      kind: "unavailable",
      storage: "server",
      message: "Sign in to your server to manage this workspace's secrets.",
    });
    sessionListener?.({ sessionKey: null, phase: "ready" });
    await screen.findByText("Sign in to your server to manage this workspace's secrets.");
    expect(screen.queryByTestId("workspace-secrets-copy-summary")).toBeNull();
  });
});
