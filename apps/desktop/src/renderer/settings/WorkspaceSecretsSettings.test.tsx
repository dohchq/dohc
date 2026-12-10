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
});
