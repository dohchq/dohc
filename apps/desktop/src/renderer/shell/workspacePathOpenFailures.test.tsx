// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspacePathOpenFailure } from "../../ipc/bridgeContract";
import { ConnectionNotices, useConnectionNotices } from "./connectionNotices";
import {
  useHeldWorkspacePathOpenFailures,
  useWorkspacePathOpenFailures,
  WorkspacePathOpenFailures,
} from "./workspacePathOpenFailures";

// Main's side: it holds each failure for the window until a take, and
// pushes a ping the window may or may not hear.
let held: WorkspacePathOpenFailure[] = [];
let ping: () => void = () => undefined;
let order: string[] = [];
const retryWorkspacePathOpen = vi.fn(async (_payload: { attemptId: string }) => undefined);

async function emit(failure: WorkspacePathOpenFailure) {
  held.push(failure);
  await act(async () => ping());
}

beforeEach(() => {
  held = [];
  ping = () => undefined;
  order = [];
  vi.stubGlobal("dohcDesktop", {
    platform: "win32",
    getUpdateState: () => new Promise(() => {}),
    onUpdateState: () => () => {},
    onWorkspacePathOpenFailed: (listener: () => void) => {
      order.push("listen");
      ping = listener;
      return () => {
        ping = () => undefined;
      };
    },
    takeWorkspacePathOpenFailures: async () => {
      order.push("take");
      return held.splice(0);
    },
    retryWorkspacePathOpen,
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  retryWorkspacePathOpen.mockReset();
});

function Owner(props: { workspaceId: string | null }) {
  const notices = useConnectionNotices();
  useWorkspacePathOpenFailures(props.workspaceId, notices.reportFailure);
  return (
    <ConnectionNotices
      notices={notices.notices}
      reportFailure={notices.reportFailure}
      onRetry={notices.retryNotice}
      onHide={notices.hideNotice}
      onDismiss={notices.dismissNotice}
    />
  );
}

// The window's root: it holds failures whether or not an owner is mounted.
// Each workspace gets its own owner, as the shell keys itself.
function Root(props: { owner: string | null | false }) {
  const holding = useHeldWorkspacePathOpenFailures();
  return (
    <WorkspacePathOpenFailures.Provider value={holding}>
      {props.owner === false ? null : <Owner key={String(props.owner)} workspaceId={props.owner} />}
    </WorkspacePathOpenFailures.Provider>
  );
}

function failure(
  cause: string,
  change: Partial<WorkspacePathOpenFailure> = {},
): WorkspacePathOpenFailure {
  return { attemptId: "attempt-1", path: "C:\\work\\Trips", cause, workspaceId: null, ...change };
}

async function copied(toast: HTMLElement): Promise<string> {
  const user = userEvent.setup();
  const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await user.click(within(toast).getByRole("button", { name: "Details" }));
  await user.click(within(toast).getByRole("button", { name: "Copy details" }));
  return String(writeText.mock.lastCall?.[0]);
}

describe("folders a launch could not open", () => {
  it("shows a failed move to Applications with Try again, which asks main to move again", async () => {
    const user = userEvent.setup();
    render(<Root owner={null} />);
    const said =
      "Failed to copy dohc.app. Drag dohc into Applications in Finder to move it yourself.";
    await emit({
      attemptId: "move-1",
      moveToApplications: true,
      cause: `Error: ${said}`,
      workspaceId: null,
    });

    const toast = await screen.findByTestId("workspace-shell-error");
    expect(toast.textContent).toContain(`dohc could not move itself to Applications. ${said}`);
    expect(await copied(toast)).toContain(
      `Error: dohc could not move itself to Applications. ${said}`,
    );
    await user.click(within(toast).getByRole("button", { name: "Try again" }));
    expect(retryWorkspacePathOpen).toHaveBeenCalledExactlyOnceWith({ attemptId: "move-1" });
  });

  it("drops a failure main tied to a workspace this window no longer shows", async () => {
    render(<Root owner="current" />);
    await emit(
      failure("Error [EBUSY]: EBUSY: resource busy or locked", { workspaceId: "previous" }),
    );
    expect(screen.queryByTestId("workspace-shell-error")).toBeNull();

    await emit(
      failure("Error [EBUSY]: EBUSY: resource busy or locked", { workspaceId: "current" }),
    );
    expect(await screen.findByTestId("workspace-shell-error")).toBeTruthy();
  });
});
