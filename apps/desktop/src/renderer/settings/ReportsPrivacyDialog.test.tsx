// @vitest-environment jsdom
import { deferred } from "../../testing/deferred";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_WORKSPACE_SETTINGS } from "../../workspaces/workspaceSettings";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { ReportsPrivacyContent } from "./ReportsPrivacyDialog";

afterEach(() => {
  cleanup();
  delete window.dohcDesktop;
});

describe("ReportsPrivacyContent external links toggle", () => {
  it("keeps saves ordered when Privacy is closed and reopened", async () => {
    const first = deferred<void>();
    const changes: boolean[] = [];
    let stored = true;
    const read = () => ({
      settings: { ...DEFAULT_WORKSPACE_SETTINGS, privacy: { confirmExternalLinks: stored } },
      source: "stored" as const,
    });
    window.dohcDesktop = {
      getWorkspaceSettings: async () => read(),
      setWorkspaceSettings: async ({
        patch,
      }: {
        patch: { privacy: { confirmExternalLinks: boolean } };
      }) => {
        const value = patch.privacy.confirmExternalLinks;
        changes.push(value);
        if (changes.length === 1) await first.promise;
        stored = value;
        return read();
      },
      readUsageRecord: vi.fn(async () => ({ enabled: false, entries: [] })),
    } as unknown as typeof window.dohcDesktop;
    const panel = <ReportsPrivacyContent workspaceId="ws-1" onError={vi.fn()} />;
    const view = render(
      <WorkspaceSessionProvider workspaceId="ws-1">{panel}</WorkspaceSessionProvider>,
    );
    const toggle = async () => {
      const button = await screen.findByRole("switch", {
        name: "Ask before opening external links",
      });
      await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
      return button;
    };
    const initial = await toggle();
    fireEvent.click(initial);
    fireEvent.click(initial);
    await waitFor(() => expect(changes).toEqual([false]));
    view.rerender(<WorkspaceSessionProvider workspaceId="ws-1" />);
    view.rerender(<WorkspaceSessionProvider workspaceId="ws-1">{panel}</WorkspaceSessionProvider>);
    const reopened = await toggle();
    fireEvent.click(reopened);
    await act(async () => first.resolve());
    await waitFor(() => expect(changes).toHaveLength(3));
    expect(changes).toEqual([false, true, false]);
    expect(stored).toBe(false);
    expect(reopened.getAttribute("aria-checked")).toBe("false");
  });
  it.each(["refused", "rejected"])(
    "shows the last saved value when the second rapid toggle is %s",
    async (failure) => {
      const first = deferred<void>();
      let stored = true;
      const read = () => ({
        settings: { ...DEFAULT_WORKSPACE_SETTINGS, privacy: { confirmExternalLinks: stored } },
        source: "stored" as const,
      });
      const save = vi
        .fn()
        .mockImplementationOnce(async () => {
          await first.promise;
          stored = false;
          return read();
        })
        .mockImplementationOnce(async () => {
          if (failure === "rejected") throw Error("Unavailable");
          return { ...read(), refusal: "Not saved" };
        });
      window.dohcDesktop = {
        getWorkspaceSettings: async () => read(),
        setWorkspaceSettings: save,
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
      fireEvent.click(toggle);
      expect(toggle.getAttribute("aria-checked")).toBe("false");
      fireEvent.click(toggle);
      expect(toggle.getAttribute("aria-checked")).toBe("true");
      await act(async () => first.resolve());
      await waitFor(() => expect(onError).toHaveBeenCalledOnce());
      expect(stored).toBe(false);
      await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
    },
  );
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

    const onWorkspaceSettingsRead = vi.fn();
    const onError = vi.fn();
    render(
      <WorkspaceSessionProvider workspaceId="ws-1">
        <ReportsPrivacyContent
          workspaceId="ws-1"
          onError={onError}
          onWorkspaceSettingsRead={onWorkspaceSettingsRead}
        />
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
    expect(onWorkspaceSettingsRead).toHaveBeenCalledWith(
      expect.objectContaining({ source: "default" }),
    );
    expect(onWorkspaceSettingsRead).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "recovered",
        refusal: "dohc could not read workspace settings.",
      }),
    );
    expect(toggle.getAttribute("aria-checked")).toBe("true");
  });
});
