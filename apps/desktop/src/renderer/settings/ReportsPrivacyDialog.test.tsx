// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_WORKSPACE_SETTINGS } from "../../workspaces/workspaceSettings";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { ReportsPrivacyContent } from "./ReportsPrivacyDialog";

afterEach(() => {
  cleanup();
  delete window.dohcDesktop;
});

describe("ReportsPrivacyContent external links toggle", () => {
  it("loads and saves privacy.confirmExternalLinks and rolls back on refusal", async () => {
    let storedConfirm = false;
    const getWorkspaceSettings = vi.fn(async () => ({
      settings: {
        ...DEFAULT_WORKSPACE_SETTINGS,
        privacy: { confirmExternalLinks: storedConfirm },
      },
      source: storedConfirm ? ("stored" as const) : ("default" as const),
    }));
    const setWorkspaceSettings = vi
      .fn()
      .mockImplementationOnce(async () => {
        storedConfirm = true;
        return {
          settings: {
            ...DEFAULT_WORKSPACE_SETTINGS,
            privacy: { confirmExternalLinks: true },
          },
          source: "stored" as const,
        };
      })
      .mockResolvedValueOnce({
        settings: {
          ...DEFAULT_WORKSPACE_SETTINGS,
          privacy: { confirmExternalLinks: true },
        },
        source: "recovered" as const,
        refusal: "dohc could not read workspace settings.",
      });
    window.dohcDesktop = {
      getWorkspaceSettings,
      setWorkspaceSettings,
      readUsageRecord: vi.fn(async () => ({ enabled: false, entries: [] })),
    } as unknown as typeof window.dohcDesktop;

    const onError = vi.fn();
    render(
      <WorkspaceSessionProvider workspaceId="ws-1">
        <ReportsPrivacyContent workspaceId="ws-1" onError={onError} />
      </WorkspaceSessionProvider>,
    );

    const toggle = await screen.findByRole("switch", {
      name: "Ask before opening external links",
    });
    await waitFor(() => expect(toggle.hasAttribute("disabled")).toBe(false));
    expect(toggle.getAttribute("aria-checked")).toBe("false");

    fireEvent.click(toggle);
    await waitFor(() =>
      expect(setWorkspaceSettings).toHaveBeenCalledWith({
        workspaceId: "ws-1",
        patch: { privacy: { confirmExternalLinks: true } },
      }),
    );
    expect(toggle.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(toggle);
    await waitFor(() =>
      expect(onError).toHaveBeenCalledWith("dohc could not read workspace settings."),
    );
    expect(toggle.getAttribute("aria-checked")).toBe("true");
  });

  it("shows external link confirmation as on and disabled when workspace settings are recovered", async () => {
    window.dohcDesktop = {
      getWorkspaceSettings: vi.fn(async () => ({
        settings: DEFAULT_WORKSPACE_SETTINGS,
        source: "recovered" as const,
        warning: "dohc could not read .dohc/local/settings.local.json.",
      })),
      setWorkspaceSettings: vi.fn(),
      readUsageRecord: vi.fn(async () => ({ enabled: false, entries: [] })),
    } as unknown as typeof window.dohcDesktop;

    render(
      <WorkspaceSessionProvider workspaceId="ws-1">
        <ReportsPrivacyContent workspaceId="ws-1" onError={vi.fn()} />
      </WorkspaceSessionProvider>,
    );

    const toggle = await screen.findByRole("switch", {
      name: "Ask before opening external links",
    });
    await waitFor(() =>
      expect(screen.getByText("dohc could not read .dohc/local/settings.local.json.")).toBeTruthy(),
    );
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(toggle.hasAttribute("disabled")).toBe(true);
  });

  it("shows external link confirmation as on and disabled when reading settings fails", async () => {
    window.dohcDesktop = {
      getWorkspaceSettings: vi.fn(async () => {
        throw new Error("read failed");
      }),
      setWorkspaceSettings: vi.fn(),
      readUsageRecord: vi.fn(async () => ({ enabled: false, entries: [] })),
    } as unknown as typeof window.dohcDesktop;

    render(
      <WorkspaceSessionProvider workspaceId="ws-1">
        <ReportsPrivacyContent workspaceId="ws-1" onError={vi.fn()} />
      </WorkspaceSessionProvider>,
    );

    const toggle = await screen.findByRole("switch", {
      name: "Ask before opening external links",
    });
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
    expect(toggle.hasAttribute("disabled")).toBe(true);
  });
});
