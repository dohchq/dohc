// @vitest-environment jsdom
import "./DesktopWorkspaceShell.testSupport";
import "./settings/SettingsDialog";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { CollectionFieldWriteHost } from "./collections/recordFieldWrites";
import {
  DesktopWorkspaceShell,
  WORKSPACE,
  makeBridge,
  shellBootstrapProps,
} from "./DesktopWorkspaceShell.testHarness";

type OldWindow = { openElsewhere: boolean } | null;

function renderShell(bridge: ReturnType<typeof makeBridge>) {
  vi.stubGlobal("dohcDesktop", bridge);
  const shell = (oldWindow: OldWindow) => (
    <>
      <CollectionFieldWriteHost />
      <DesktopWorkspaceShell
        workspace={WORKSPACE}
        workspaces={[WORKSPACE]}
        {...shellBootstrapProps(bridge)}
        onSwitchWorkspace={() => {}}
        oldWindow={oldWindow}
      />
    </>
  );
  const view = render(shell(null));
  return (oldWindow: OldWindow) => view.rerender(shell(oldWindow));
}

const settings = () => screen.queryByTestId("settings-dialog");
const cloud = () => document.querySelector('[role="dialog"][aria-label="Sync and sharing"]');
const scrims = () => document.querySelectorAll("[data-dohc-modal].bg-scrim").length;

describe("the shell's dialogs", () => {
  it("opens Cloud above Settings with one scrim, keeps both through a stop, and closes Cloud first", async () => {
    const bridge = makeBridge(Promise.resolve(null));
    bridge.cloudStatus.mockResolvedValue({ connected: false, settled: true });
    const user = userEvent.setup();
    const show = renderShell(bridge);
    await waitFor(() => expect(screen.getByTestId("workspace-shell").dataset.ready).toBe("true"));

    act(() => bridge.emitMenuCommand("settings"));
    const dialog = await screen.findByTestId("settings-dialog", undefined, { timeout: 5000 });
    await user.click(within(dialog).getByRole("button", { name: "Sync and sharing" }));
    await user.click(await screen.findByTestId("settings-cloud-connect"));
    await waitFor(() => expect(cloud()).not.toBeNull());
    expect(settings()).not.toBeNull();
    expect(scrims()).toBe(1);

    // Settings and Cloud belong to the account, so a stop leaves both.
    show({ openElsewhere: true });
    await screen.findByTestId("workspace-old-window");
    expect(settings()).not.toBeNull();
    expect(cloud()).not.toBeNull();

    await user.keyboard("{Escape}");
    await waitFor(() => expect(cloud()).toBeNull());
    expect(settings()).not.toBeNull();
    expect(scrims()).toBe(1);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(settings()).toBeNull());
  });

  it("in a stopped window keeps Open a share, only as its own workspace, and hides Go to…", async () => {
    const bridge = makeBridge(Promise.resolve(null));
    const user = userEvent.setup();
    const show = renderShell(bridge);
    await waitFor(() => expect(screen.getByTestId("workspace-shell").dataset.ready).toBe("true"));
    const openShare = async () => {
      await user.click(screen.getByTestId("workspace-switcher"));
      await user.click(await screen.findByTestId("workspace-switcher-open-share"));
      return screen.findByTestId("open-shared-view");
    };
    // The choice between adding the share to this workspace and opening it separately.
    const howToOpen = () => screen.queryByRole("radiogroup", { name: "How to open it" });

    await openShare();
    expect(howToOpen()).not.toBeNull();
    expect(screen.getByTestId("titlebar-quick-open")).toBeTruthy();
    show({ openElsewhere: true });
    await screen.findByTestId("workspace-old-window");
    await waitFor(() => expect(howToOpen()).toBeNull());
    expect(screen.queryByTestId("titlebar-quick-open")).toBeNull();
    const view = screen.getByTestId("open-shared-view");

    await user.click(within(view).getByRole("button", { name: "Back" }));
    await waitFor(() => expect(screen.queryByTestId("open-shared-view")).toBeNull());
    await openShare();
    expect(howToOpen()).toBeNull();
  });
});
