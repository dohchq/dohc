// @vitest-environment jsdom
import "./DesktopWorkspaceShell.testSupport";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { CollectionFieldWriteHost } from "./collections/recordFieldWrites";
import type { Workspace } from "./DesktopWorkspaceShell";
import {
  DesktopWorkspaceShell,
  SHARE_VIEW,
  WORKSPACE,
  makeBridge,
  makeShareBridge,
  shellBootstrapProps,
} from "./DesktopWorkspaceShell.testHarness";

type OldWindow = { openElsewhere: boolean } | null;

function renderShell(
  bridge: ReturnType<typeof makeBridge>,
  oldWindow: OldWindow,
  workspace: Workspace = WORKSPACE,
) {
  vi.stubGlobal("dohcDesktop", bridge);
  const shell = (old: OldWindow) => (
    <>
      <CollectionFieldWriteHost />
      <DesktopWorkspaceShell
        workspace={workspace}
        workspaces={[workspace]}
        {...shellBootstrapProps(bridge)}
        onSwitchWorkspace={() => {}}
        oldWindow={old}
      />
    </>
  );
  const view = render(shell(oldWindow));
  return (old: OldWindow) => view.rerender(shell(old));
}

const workbenchInert = () => screen.getByTestId("workspace-workbench").hasAttribute("inert");

describe("a window Forget left showing its workspace", () => {
  it("stops the workbench and follows whether another window shows the workspace", async () => {
    const bridge = makeBridge(Promise.resolve(null));
    const user = userEvent.setup();
    const show = renderShell(bridge, null);
    await waitFor(() => expect(workbenchInert()).toBe(false));
    expect(screen.queryByTestId("workspace-old-window")).toBeNull();

    show({ openElsewhere: true });
    const state = await screen.findByTestId("workspace-old-window");
    expect(state.getAttribute("role")).toBe("alert");
    expect(within(state).getByRole("heading").textContent).toBe(
      "This workspace is open in another window.",
    );
    expect(
      within(state)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["Go to that window"]);
    const go = within(state).getByRole("button", { name: "Go to that window" });
    expect(document.activeElement).toBe(go);
    expect(workbenchInert()).toBe(true);
    await user.click(go);
    expect(bridge.goToWorkspaceWindow).toHaveBeenCalledExactlyOnceWith({});
    expect(bridge.closeThisWindow).not.toHaveBeenCalled();

    show({ openElsewhere: false });
    const stopped = screen.getByTestId("workspace-old-window");
    expect(within(stopped).getByRole("heading").textContent).toBe(
      "This window cannot edit this workspace anymore.",
    );
    expect(
      within(stopped)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["Close this window"]);
    const close = within(stopped).getByRole("button", { name: "Close this window" });
    expect(document.activeElement).toBe(close);
    expect(workbenchInert()).toBe(true);
    await user.click(close);
    expect(bridge.closeThisWindow).toHaveBeenCalledOnce();

    show({ openElsewhere: true });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Go to that window" }));
  });

  // Dialogs float above the stopped workbench, so each one that can change the
  // workspace closes when the window stops.
  it("closes the dialogs that could change the workspace", async () => {
    const bridge = makeBridge(Promise.resolve(null));
    bridge.typingRecovery.mockResolvedValue({
      failures: [
        {
          kind: "import",
          path: "note.md",
          detail: "invalid-author",
          reason: "invalid-author",
          checkpointId: "one",
        },
      ],
    });
    const user = userEvent.setup();
    const show = renderShell(bridge, null);
    await waitFor(() => expect(workbenchInert()).toBe(false));
    await user.click(await screen.findByRole("button", { name: "Discard your typing" }));
    expect(screen.getByTestId("typing-discard-dialog")).toBeTruthy();
    act(() => bridge.emitMenuCommand("command-palette"));
    await user.type(await screen.findByRole("combobox", { name: "Command" }), "Workspace apps");
    await user.click(await screen.findByRole("button", { name: /^Workspace apps…/ }));
    act(() => bridge.emitMenuCommand("quick-capture"));
    await screen.findByRole("dialog", { name: "Workspace apps" });
    await screen.findByTestId("quick-capture-dialog");

    show({ openElsewhere: true });
    await screen.findByTestId("workspace-old-window");
    expect(screen.queryByTestId("typing-discard-dialog")).toBeNull();
    expect(screen.queryByRole("dialog", { name: "Workspace apps" })).toBeNull();
    expect(screen.queryByTestId("quick-capture-dialog")).toBeNull();
  });

  it("closes Personal apps in a joined workspace", async () => {
    const joined: Workspace = {
      ...SHARE_VIEW,
      shareView: { ...SHARE_VIEW.shareView!, membership: true },
    };
    const bridge = makeShareBridge();
    const user = userEvent.setup();
    const show = renderShell(bridge, null, joined);
    await waitFor(() => expect(workbenchInert()).toBe(false));
    act(() => bridge.emitMenuCommand("command-palette"));
    await user.type(await screen.findByRole("combobox", { name: "Command" }), "Personal apps");
    await user.click(await screen.findByRole("button", { name: /^Personal apps…/ }));
    await screen.findByRole("dialog", { name: "Personal apps" });

    show({ openElsewhere: true });
    await screen.findByTestId("workspace-old-window");
    expect(screen.queryByRole("dialog", { name: "Personal apps" })).toBeNull();
  });
});
