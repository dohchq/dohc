// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Titlebar } from "./Titlebar";
import type { WorkspaceSummary as Workspace } from "../ipc/bridgeContract";

const workspace: Workspace = {
  workspaceId: "ws-1",
  rootPath: "/home/sam/dohc",
  kind: "personal",
  mode: "local-first",
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Titlebar", () => {
  it("closes the workspace switcher on Escape and returns focus to it", () => {
    render(
      <Titlebar
        workspace={workspace}
        workspaces={[workspace]}
        onSwitchWorkspace={() => undefined}
      />,
    );
    const trigger = screen.getByTestId("workspace-switcher");

    fireEvent.click(trigger);
    expect(screen.getByRole("listbox", { name: "Workspaces" })).toBeTruthy();
    const option = screen.getByTestId("workspace-switcher-option").querySelector("button")!;
    option.focus();
    fireEvent.keyDown(option, { key: "Escape" });

    expect(screen.queryByRole("listbox", { name: "Workspaces" })).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
  });
});
