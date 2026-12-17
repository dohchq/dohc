// @vitest-environment jsdom
import { cleanup, render as renderUi, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  IncomingWebhookCreatedResult,
  IncomingWebhooksState,
} from "@dohc/workspace-contracts/incoming-webhooks";
import { AUTOMATION_SERVER_INSTALL_ID } from "@dohc/workspace-contracts/relay";
import type { ScheduleHostResult } from "../../ipc/bridgeContract";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { WorkspaceWebhooksSettings } from "./WorkspaceWebhooksSettings";

const bridgeMock = {
  listIncomingWebhooks:
    vi.fn<(payload: { workspaceId: string }) => Promise<IncomingWebhooksState>>(),
  createIncomingWebhook:
    vi.fn<
      (payload: { workspaceId: string; input: unknown }) => Promise<IncomingWebhookCreatedResult>
    >(),
  updateIncomingWebhook:
    vi.fn<(payload: { workspaceId: string; input: unknown }) => Promise<IncomingWebhooksState>>(),
  rotateIncomingWebhook:
    vi.fn<
      (payload: { workspaceId: string; webhookId: string }) => Promise<IncomingWebhookCreatedResult>
    >(),
  deleteIncomingWebhook:
    vi.fn<
      (payload: { workspaceId: string; webhookId: string }) => Promise<IncomingWebhooksState>
    >(),
  readScheduleHost: vi.fn<(payload: { workspaceId: string }) => Promise<ScheduleHostResult>>(
    async () => ({ kind: "none" }),
  ),
  chooseScheduleHost:
    vi.fn<
      (payload: {
        workspaceId: string;
        installId: string;
        generation: number;
      }) => Promise<ScheduleHostResult>
    >(),
  onScheduleHostChanged: vi.fn<(listener: (workspaceId: string) => void) => () => void>(
    () => () => undefined,
  ),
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

describe("WorkspaceWebhooksSettings", () => {
  it("creates a webhook, shows one-time URL and curl, pauses, rotates, and deletes", async () => {
    const user = userEvent.setup();
    const webhookId = "whk_aaaaaaaaaaaaaaaaaaaaaaaa";
    const activeHook = {
      webhookId,
      name: "iPhone Shortcut",
      collectionPath: "Inbox",
      collectionId: null,
      paused: false,
      pauseReason: null,
      createdAtMs: 1_700_000_000_000,
      updatedAtMs: 1_700_000_000_000,
      lastDeliveryAtMs: null,
      pendingCount: 0,
      recentDeliveries: [],
    };
    const pausedHook = { ...activeHook, paused: true, pauseReason: "Paused by owner" };
    const firstToken = "a".repeat(43);
    const secondToken = "b".repeat(43);

    bridgeMock.listIncomingWebhooks.mockResolvedValue({
      kind: "ready",
      serverOrigin: "https://sync.example.com",
      webhooks: [],
      limit: 20,
    });
    bridgeMock.createIncomingWebhook.mockResolvedValueOnce({
      webhook: activeHook,
      token: firstToken,
      endpointUrl: `https://sync.example.com/sync/hooks/${firstToken}`,
      webhooks: [activeHook],
      limit: 20,
    });
    bridgeMock.updateIncomingWebhook.mockResolvedValueOnce({
      kind: "ready",
      serverOrigin: "https://sync.example.com",
      webhooks: [pausedHook],
      limit: 20,
    });
    bridgeMock.rotateIncomingWebhook.mockResolvedValueOnce({
      webhook: pausedHook,
      token: secondToken,
      endpointUrl: `https://sync.example.com/sync/hooks/${secondToken}`,
      webhooks: [pausedHook],
      limit: 20,
    });
    bridgeMock.deleteIncomingWebhook.mockResolvedValueOnce({
      kind: "ready",
      serverOrigin: "https://sync.example.com",
      webhooks: [],
      limit: 20,
    });

    render(<WorkspaceWebhooksSettings workspaceId="ws-1" />);
    expect(await screen.findByTestId("incoming-webhooks-empty")).toBeTruthy();

    await user.click(screen.getByTestId("incoming-webhooks-add"));
    await user.click(screen.getByTestId("incoming-webhook-create-submit"));
    expect(screen.getByTestId("incoming-webhook-name-error")).toBeTruthy();
    expect(bridgeMock.createIncomingWebhook).not.toHaveBeenCalled();

    await user.type(screen.getByTestId("incoming-webhook-name-input"), "iPhone Shortcut");
    await user.click(screen.getByTestId("incoming-webhook-create-submit"));

    expect(await screen.findByTestId("incoming-webhook-reveal-dialog")).toBeTruthy();
    expect(screen.getByTestId("incoming-webhook-reveal-url").textContent).toBe(
      `https://sync.example.com/sync/hooks/${firstToken}`,
    );
    expect(screen.getByTestId("incoming-webhook-reveal-curl").textContent).toContain(firstToken);
    await user.click(screen.getByTestId("incoming-webhook-reveal-done"));
    await waitFor(() => expect(screen.queryByTestId("incoming-webhook-reveal-dialog")).toBeNull());
    // Token is gone from DOM once dismissed.
    expect(document.body.textContent).not.toContain(firstToken);
    expect(screen.getByTestId(`incoming-webhook-row-${webhookId}`)).toBeTruthy();

    // Pause
    await user.click(screen.getByTestId(`incoming-webhook-toggle-${webhookId}`));
    await waitFor(() =>
      expect(screen.getByTestId(`incoming-webhook-toggle-${webhookId}`).textContent).toContain(
        "Resume",
      ),
    );

    // Rotate -> confirm -> one-time reveal of rotated URL
    await user.click(screen.getByTestId(`incoming-webhook-rotate-${webhookId}`));
    expect(screen.getByTestId("incoming-webhook-confirm-rotate")).toBeTruthy();
    await user.click(screen.getByTestId("incoming-webhook-confirm-rotate-action"));
    expect(await screen.findByTestId("incoming-webhook-reveal-dialog")).toBeTruthy();
    expect(screen.getByTestId("incoming-webhook-reveal-url").textContent).toBe(
      `https://sync.example.com/sync/hooks/${secondToken}`,
    );
    await user.click(screen.getByTestId("incoming-webhook-reveal-done"));

    // Delete
    await user.click(screen.getByTestId(`incoming-webhook-delete-${webhookId}`));
    expect(screen.getByTestId("incoming-webhook-confirm-delete")).toBeTruthy();
    await user.click(screen.getByTestId("incoming-webhook-confirm-delete-action"));
    expect(await screen.findByTestId("incoming-webhooks-empty")).toBeTruthy();
  });

  it("shows unavailable state for local-only workspaces and ignores slow workspace A responses after switching to B", async () => {
    bridgeMock.listIncomingWebhooks.mockImplementation(async ({ workspaceId }) =>
      workspaceId === "ws-a"
        ? {
            kind: "unavailable",
            message: "Incoming webhooks require a synced workspace.",
          }
        : {
            kind: "ready",
            serverOrigin: "https://sync.example.com",
            webhooks: [],
            limit: 20,
          },
    );

    const view = renderUi(
      <WorkspaceSessionProvider workspaceId="ws-a">
        <WorkspaceWebhooksSettings workspaceId="ws-a" />
      </WorkspaceSessionProvider>,
    );
    expect(await screen.findByTestId("incoming-webhooks-unavailable")).toBeTruthy();

    view.rerender(
      <WorkspaceSessionProvider workspaceId="ws-b">
        <WorkspaceWebhooksSettings workspaceId="ws-b" />
      </WorkspaceSessionProvider>,
    );
    expect(await screen.findByTestId("incoming-webhooks-empty")).toBeTruthy();
  });

  it("prompts to switch the automation host to server explicitly and tracks handover until ready", async () => {
    const user = userEvent.setup();
    let hostListener: ((workspaceId: string) => void) | undefined;
    bridgeMock.onScheduleHostChanged.mockImplementation((listener) => {
      hostListener = listener;
      return () => {
        hostListener = undefined;
      };
    });

    const computers = [
      {
        installId: AUTOMATION_SERVER_INSTALL_ID,
        kind: "server" as const,
        label: "dohc server",
        lastSeenMs: 1_700_000_000_000,
        thisComputer: false,
      },
      {
        installId: "laptop-1",
        kind: "computer" as const,
        label: "Ice Laptop",
        lastSeenMs: 1_700_000_000_000,
        thisComputer: true,
      },
    ];
    bridgeMock.listIncomingWebhooks.mockResolvedValue({
      kind: "ready",
      serverOrigin: "https://sync.example.com",
      webhooks: [],
      limit: 20,
    });
    bridgeMock.readScheduleHost.mockResolvedValueOnce({
      kind: "relay",
      generation: 4,
      hostInstallId: "laptop-1",
      handoverFrom: null,
      computers,
    });
    bridgeMock.chooseScheduleHost.mockResolvedValueOnce({
      kind: "relay",
      generation: 5,
      hostInstallId: AUTOMATION_SERVER_INSTALL_ID,
      handoverFrom: "laptop-1",
      computers,
    });

    render(<WorkspaceWebhooksSettings workspaceId="ws-1" />);
    const prompt = await screen.findByTestId("incoming-webhooks-host-prompt");
    expect(prompt.textContent).toContain("moves all automations and schedules");
    expect(bridgeMock.chooseScheduleHost).not.toHaveBeenCalled();

    await user.click(screen.getByTestId("incoming-webhooks-switch-host-server"));
    expect(bridgeMock.chooseScheduleHost).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      installId: AUTOMATION_SERVER_INSTALL_ID,
      generation: 4,
    });
    expect(await screen.findByTestId("incoming-webhooks-host-handover")).toBeTruthy();

    // Once handover completes and host change fires, both prompt and handover banner clear.
    bridgeMock.readScheduleHost.mockResolvedValueOnce({
      kind: "relay",
      generation: 6,
      hostInstallId: AUTOMATION_SERVER_INSTALL_ID,
      handoverFrom: null,
      computers,
    });
    hostListener?.("ws-1");
    await waitFor(() => expect(screen.queryByTestId("incoming-webhooks-host-handover")).toBeNull());
    expect(screen.queryByTestId("incoming-webhooks-host-prompt")).toBeNull();
  });

  it("defers reads while cloud session is changing and retires stale server controls if the new session fails", async () => {
    let sessionListener:
      | ((event: { sessionKey: string | null; phase: "changing" | "ready" }) => void)
      | undefined;
    bridgeMock.onCloudSessionChanged.mockImplementation((listener) => {
      sessionListener = listener;
      return () => {
        sessionListener = undefined;
      };
    });

    const computers = [
      {
        installId: AUTOMATION_SERVER_INSTALL_ID,
        kind: "server" as const,
        label: "dohc server",
        lastSeenMs: 1_700_000_000_000,
        thisComputer: false,
      },
      {
        installId: "laptop-1",
        kind: "computer" as const,
        label: "Ice Laptop",
        lastSeenMs: 1_700_000_000_000,
        thisComputer: true,
      },
    ];
    bridgeMock.listIncomingWebhooks.mockResolvedValueOnce({
      kind: "ready",
      serverOrigin: "https://sync-a.example.com",
      webhooks: [],
      limit: 20,
    });
    bridgeMock.readScheduleHost.mockResolvedValueOnce({
      kind: "relay",
      generation: 4,
      hostInstallId: "laptop-1",
      handoverFrom: null,
      computers,
    });

    render(<WorkspaceWebhooksSettings workspaceId="ws-1" />);
    expect(await screen.findByTestId("incoming-webhooks-host-prompt")).toBeTruthy();
    expect(bridgeMock.listIncomingWebhooks).toHaveBeenCalledTimes(1);
    expect(bridgeMock.readScheduleHost).toHaveBeenCalledTimes(1);

    // Entering phase "changing" retires old controls and issues zero reads until "ready".
    sessionListener?.({ sessionKey: null, phase: "changing" });
    await waitFor(() => expect(screen.queryByTestId("incoming-webhooks-host-prompt")).toBeNull());
    expect(screen.queryByTestId("incoming-webhooks-panel")).toBeNull();
    expect(bridgeMock.listIncomingWebhooks).toHaveBeenCalledTimes(1);
    expect(bridgeMock.readScheduleHost).toHaveBeenCalledTimes(1);

    // When the new session becomes ready and its host read fails, stale switch controls never return.
    bridgeMock.listIncomingWebhooks.mockResolvedValueOnce({
      kind: "ready",
      serverOrigin: "https://sync-b.example.com",
      webhooks: [],
      limit: 20,
    });
    bridgeMock.readScheduleHost.mockRejectedValueOnce(new Error("new session offline"));
    sessionListener?.({ sessionKey: "session-b", phase: "ready" });

    expect(await screen.findByTestId("incoming-webhooks-origin")).toBeTruthy();
    expect(screen.getByTestId("incoming-webhooks-origin").textContent).toBe("sync-b.example.com");
    expect(screen.queryByTestId("incoming-webhooks-host-prompt")).toBeNull();
    expect(bridgeMock.listIncomingWebhooks).toHaveBeenCalledTimes(2);
    expect(bridgeMock.readScheduleHost).toHaveBeenCalledTimes(2);
  });
});
