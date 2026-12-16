// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Titlebar, workspaceName } from "./Titlebar";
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

describe("workspaceName", () => {
  it("uses the final path segment and ignores trailing separators", () => {
    expect(workspaceName({ ...workspace, rootPath: "/home/sam/dohc/" })).toBe("dohc");
    expect(workspaceName({ ...workspace, rootPath: "C:\\Users\\ice\\dohc\\" })).toBe("dohc");
    expect(workspaceName({ ...workspace, rootPath: "/" })).toBe("Workspace");
  });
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

  it("marks a joined workspace with the Users icon and says the level once, on that workspace's own row", () => {
    const joined: Workspace = {
      ...workspace,
      workspaceId: "ws-2",
      rootPath: "/dohc/Community",
      shareView: {
        shareId: "s",
        granterEmail: null,
        access: "comment",
        subjectName: "Community",
        membership: true,
      },
    };
    render(
      <Titlebar
        workspace={joined}
        workspaces={[workspace, joined]}
        level="You can comment"
        onSwitchWorkspace={() => undefined}
      />,
    );

    fireEvent.click(screen.getByTestId("workspace-switcher"));
    expect(screen.getAllByText("You can comment")).toHaveLength(1);
    const [personalRow, joinedRow] = screen.getAllByTestId("workspace-switcher-option");
    expect(within(joinedRow!).getByTestId("workspace-switcher-level").textContent).toBe(
      "You can comment",
    );
    expect(within(personalRow!).queryByTestId("workspace-switcher-level")).toBeNull();
    expect(
      screen.queryAllByRole("presentation").filter((item) => item.closest("[role=listbox]")),
    ).toHaveLength(0);
    expect(within(personalRow!).queryByTestId("workspace-joined-mark")).toBeNull();
    expect(within(joinedRow!).getByTestId("workspace-joined-mark").getAttribute("aria-label")).toBe(
      "Joined workspace",
    );
  });
});
