// @vitest-environment jsdom
import { deferred } from "../../testing/deferred";
import { cleanup, render as renderUi, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  IncomingWebhookCreatedResult,
  IncomingWebhooksState,
} from "@dohc/workspace-contracts/incoming-webhooks";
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
  it("closes the previous workspace's dialog when the caller switches in place", async () => {
    const user = userEvent.setup();
    bridgeMock.listIncomingWebhooks.mockResolvedValue({
      kind: "ready",
      serverOrigin: "https://sync.example.com",
      webhooks: [],
      limit: 20,
    });
    const panel = (workspaceId: string) => (
      <WorkspaceSessionProvider workspaceId={workspaceId}>
        <WorkspaceWebhooksSettings workspaceId={workspaceId} />
      </WorkspaceSessionProvider>
    );
    const view = renderUi(panel("ws-1"));
    await user.click(await screen.findByTestId("incoming-webhooks-add"));
    expect(screen.getByTestId("incoming-webhook-create-dialog")).toBeTruthy();
    view.rerender(panel("ws-2"));
    await screen.findByTestId("incoming-webhooks-add");
    expect(screen.queryByTestId("incoming-webhook-create-dialog")).toBeNull();
  });
  const webhookId = "whk_aaaaaaaaaaaaaaaaaaaaaaaa";
  const activeHook = {
    webhookId,
    name: "iPhone Shortcut",
    collectionPath: "Incoming",
    collectionId: null,
    paused: false,
    pauseReason: null,
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_000_000,
    lastDeliveryAtMs: null,
    pendingCount: 0,
    recentDeliveries: [],
  };

  it("keeps the first change's result while another webhook waits", async () => {
    const user = userEvent.setup();
    const other = { ...activeHook, name: "Second", webhookId: "whk_bbbbbbbbbbbbbbbbbbbbbbbb" };
    const state = {
      kind: "ready" as const,
      serverOrigin: "https://drive.dohc.computer",
      webhooks: [activeHook, other],
      limit: 20,
    };
    bridgeMock.listIncomingWebhooks.mockResolvedValueOnce(state);
    const pending = deferred<IncomingWebhooksState>();
    bridgeMock.updateIncomingWebhook.mockReturnValueOnce(pending.promise);
    const onError = vi.fn();
    render(<WorkspaceWebhooksSettings workspaceId="ws-1" onError={onError} />);
    await user.click(await screen.findByTestId("incoming-webhook-toggle-" + webhookId));
    const second = screen.getByTestId<HTMLButtonElement>(
      "incoming-webhook-toggle-" + other.webhookId,
    );
    await user.click(second);
    expect.soft(bridgeMock.updateIncomingWebhook).toHaveBeenCalledOnce();
    expect
      .soft((screen.getByTestId("incoming-webhooks-add") as HTMLButtonElement).disabled)
      .toBe(true);
    pending.reject(Error("Not saved"));
    await waitFor(() => expect(onError).toHaveBeenCalledOnce());
    expect(second.disabled).toBe(false);
    expect(screen.getByTestId("incoming-webhooks-origin").textContent).toBe("dohc Drive");
  });
  it("offers a retry when checking an unavailable server fails", async () => {
    const user = userEvent.setup();
    bridgeMock.listIncomingWebhooks
      .mockResolvedValueOnce({ kind: "unavailable", message: "Server unavailable" })
      .mockRejectedValueOnce(Error("Offline"))
      .mockResolvedValueOnce({
        kind: "ready",
        serverOrigin: "https://sync.example.com",
        webhooks: [],
        limit: 20,
      });
    render(<WorkspaceWebhooksSettings workspaceId="ws-1" />);
    await user.click(await screen.findByRole("button", { name: "Check again" }));
    await screen.findByTestId("incoming-webhooks-retry");
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByTestId("incoming-webhooks-empty")).toBeTruthy();
  });
  it("creates a webhook, shows one-time URL and curl, pauses, rotates, and deletes", async () => {
    const user = userEvent.setup();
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
});
