// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VersionMenuHarness } from "./WorkspaceVersions.testHarness";

const bridgeMock = {
  listWorkspaceVersions: vi.fn(),
  switchWorkspaceVersion: vi.fn(),
  createWorkspaceVersion: vi.fn(),
  mergeWorkspaceVersion: vi.fn(),
  updateWorkspaceVersion: vi.fn(),
  listWorkspaceVersionConflicts: vi.fn(),
  listVersionLastChanges: vi.fn(),
};

const MAIN = {
  id: "main",
  name: "Main",
  kind: "main" as const,
  createdAtMs: 0,
  canMergeIntoMain: false,
};
const DRAFT = {
  id: "draft",
  name: "Draft",
  kind: "named" as const,
  createdAtMs: 1,
  canMergeIntoMain: true,
};

beforeEach(() => {
  for (const mock of Object.values(bridgeMock)) mock.mockReset();
  bridgeMock.listWorkspaceVersions.mockResolvedValue({
    versions: [MAIN, DRAFT],
    activeVersionId: "draft",
  });
  bridgeMock.switchWorkspaceVersion.mockResolvedValue({
    activeVersionId: "main",
    changedFileCount: 1,
  });
  bridgeMock.listVersionLastChanges.mockResolvedValue({ versions: [] });
  vi.stubGlobal("dohcDesktop", bridgeMock);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

type MenuExtra = Pick<
  ComponentProps<typeof VersionMenuHarness>,
  "onShareVersion" | "onOpenAllVersions" | "onOpenHistory" | "onMergeOpenChange" | "enabled"
>;

function renderMenu(extra: MenuExtra = {}) {
  const props = {
    onWorkspaceStateChanged: vi.fn(),
    onError: vi.fn<ComponentProps<typeof VersionMenuHarness>["onError"]>(),
    clearError: vi.fn<ComponentProps<typeof VersionMenuHarness>["clearError"]>(),
    onMergeNotice: vi.fn<ComponentProps<typeof VersionMenuHarness>["onMergeNotice"]>(),
  };
  const menu = (more: MenuExtra) => (
    <VersionMenuHarness
      workspaceId="ws-1"
      activeTabDirty={false}
      beginLineageOperation={async () => () => {}}
      onConflictError={() => {}}
      onOpenCompare={() => {}}
      {...props}
      {...extra}
      {...more}
    />
  );
  const view = render(menu({}));
  return { ...props, rerender: (more: MenuExtra) => view.rerender(menu(more)) };
}

async function openOn(user: ReturnType<typeof userEvent.setup>, active: string) {
  await waitFor(() => expect(screen.getByTestId("version-menu-active").textContent).toBe(active));
  await user.click(screen.getByTestId("version-menu-button"));
}

function acrossIpc(channel: string, error: string): Error {
  return new Error(`Error invoking remote method '${channel}': ${error}`);
}

describe("VersionMenu", () => {
  it("creates on Enter, holds the dialog while it creates, then closes it in the new version", async () => {
    const ideas = {
      id: "ideas",
      name: "Ideas",
      kind: "named" as const,
      createdAtMs: 3,
      canMergeIntoMain: false,
    };
    let finish!: (value: unknown) => void;
    bridgeMock.createWorkspaceVersion.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const user = userEvent.setup();
    const props = renderMenu();
    await openOn(user, "Draft");
    await user.click(screen.getByTestId("version-new"));
    await user.type(screen.getByTestId("version-new-input"), "Ideas{Enter}");
    await waitFor(() =>
      expect(screen.getByTestId("version-new-create").textContent).toBe("Creating…"),
    );
    expect(screen.getByTestId<HTMLButtonElement>("version-new-cancel").disabled).toBe(true);
    await user.keyboard("{Escape}");
    expect(screen.getByTestId("version-new-dialog")).toBeTruthy();
    await act(async () => finish({ versions: [MAIN, DRAFT, ideas], activeVersionId: "ideas" }));
    expect(screen.queryByTestId("version-new-dialog")).toBeNull();
    expect(bridgeMock.createWorkspaceVersion).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      name: "Ideas",
    });
    expect(props.onWorkspaceStateChanged).toHaveBeenCalledWith("ideas");
    expect(screen.getByTestId("version-menu-active").textContent).toBe("Ideas");
  });

  it("reports any other create failure with a Try again that creates the same name", async () => {
    const failure = acrossIpc("desktop:create-workspace-version", "Error: The engine stopped.");
    bridgeMock.createWorkspaceVersion.mockRejectedValueOnce(failure);
    const user = userEvent.setup();
    const props = renderMenu();
    await openOn(user, "Draft");
    await user.click(screen.getByTestId("version-new"));
    await user.type(screen.getByTestId("version-new-input"), "Ideas{Enter}");
    await waitFor(() =>
      expect(props.onError).toHaveBeenCalledWith(
        expect.any(String),
        failure,
        expect.any(Function),
        "version-create:ws-1:Ideas",
      ),
    );
    expect(screen.getByTestId<HTMLInputElement>("version-new-input").value).toBe("Ideas");
    expect(screen.queryByTestId("version-menu-error")).toBeNull();

    await user.keyboard("{Escape}");
    expect(screen.queryByTestId("version-new-dialog")).toBeNull();
    const ideas = {
      id: "ideas",
      name: "Ideas",
      kind: "named" as const,
      createdAtMs: 3,
      canMergeIntoMain: false,
    };
    bridgeMock.createWorkspaceVersion.mockResolvedValueOnce({
      versions: [MAIN, DRAFT, ideas],
      activeVersionId: "ideas",
    });
    act(() => props.onError.mock.calls[0]![2]!());
    expect(screen.getByTestId<HTMLInputElement>("version-new-input").value).toBe("Ideas");
    await waitFor(() =>
      expect(screen.getByTestId("version-menu-active").textContent).toBe("Ideas"),
    );
    expect(bridgeMock.createWorkspaceVersion).toHaveBeenLastCalledWith({
      workspaceId: "ws-1",
      name: "Ideas",
    });
    expect(props.onWorkspaceStateChanged).toHaveBeenCalledWith("ideas");
    expect(props.clearError).toHaveBeenCalledWith("version-create:ws-1:Ideas");
  });

  const merged = {
    mergedFileCount: 1,
    unchangedFileCount: 0,
    conflictCount: 0,
    replacedProtectedPaths: [],
    skippedProtectedPaths: [],
    conflicts: [],
    nextAfterConflictId: null,
  };

  async function confirmMerge(user: ReturnType<typeof userEvent.setup>) {
    await openOn(user, "Draft");
    await user.click(screen.getByTestId("version-merge"));
    await user.click(screen.getByTestId("version-merge-confirm"));
  }

  it("shows a failed merge in the dialog, where Merge into Main merges again", async () => {
    bridgeMock.mergeWorkspaceVersion.mockRejectedValueOnce(
      acrossIpc("desktop:merge-workspace-version", "Error: The engine stopped."),
    );
    const user = userEvent.setup();
    const props = renderMenu();
    await confirmMerge(user);
    const dialog = screen.getByTestId("version-merge-dialog");
    await waitFor(() =>
      expect(within(dialog).getByTestId("version-merge-failure-words").textContent).toBe(
        "The engine stopped.",
      ),
    );
    // The words say it all, so there is nothing more to copy.
    expect(within(dialog).queryByRole("button", { name: "Details" })).toBeNull();
    const confirm = screen.getByTestId<HTMLButtonElement>("version-merge-confirm");
    expect(confirm.textContent).toBe("Merge into Main");
    expect(confirm.disabled).toBe(false);
    expect(document.activeElement).toBe(confirm);
    expect(confirm.getAttribute("aria-describedby")).toBe(
      within(dialog).getByTestId("version-merge-failure-words").id,
    );
    expect(within(dialog).queryByRole("alert")).toBeNull();
    expect(props.onError).not.toHaveBeenCalled();

    bridgeMock.mergeWorkspaceVersion.mockResolvedValueOnce(merged);
    await user.click(confirm);
    await waitFor(() =>
      expect(screen.getByTestId("version-merge-status").textContent).toBe(
        "Merged 1 file into Main",
      ),
    );
    expect(screen.queryByTestId("version-merge-failure")).toBeNull();
    expect(bridgeMock.mergeWorkspaceVersion).toHaveBeenCalledTimes(2);
    expect(props.onError).not.toHaveBeenCalled();
  });
});
