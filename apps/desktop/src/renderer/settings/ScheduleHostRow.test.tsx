// @vitest-environment jsdom
import { act, cleanup, render as renderUi, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  DohcDesktopBridge,
  ScheduleHostComputer,
  ScheduleHostResult,
} from "../../ipc/bridgeContract";
import { deferred } from "../../testing/deferred";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { ScheduleHostRow } from "./ScheduleHostRow";

const render = (ui: ReactElement) =>
  renderUi(ui, {
    wrapper: ({ children }) => (
      <WorkspaceSessionProvider workspaceId="ws">{children}</WorkspaceSessionProvider>
    ),
  });

const SEP_20 = new Date(2026, 8, 20, 12).getTime();
const SEP_25 = new Date(2026, 8, 25, 12).getTime();

const computers: ScheduleHostComputer[] = [
  {
    installId: "desk",
    kind: "computer",
    label: "Ice's desktop",
    lastSeenMs: SEP_25,
    thisComputer: true,
  },
  {
    installId: "laptop",
    kind: "computer",
    label: "Ice's laptop",
    lastSeenMs: SEP_20,
    thisComputer: false,
  },
];

const relay = (
  overrides: Partial<Extract<ScheduleHostResult, { kind: "relay" }>> = {},
): ScheduleHostResult => ({
  kind: "relay",
  generation: 3,
  hostInstallId: "laptop",
  handoverFrom: null,
  computers,
  ...overrides,
});

type SessionListener = Parameters<DohcDesktopBridge["onCloudSessionChanged"]>[0];
const listeners: { session: SessionListener | null; host: ((workspaceId: string) => void) | null } =
  { session: null, host: null };

function install(fake: Partial<DohcDesktopBridge>) {
  window.dohcDesktop = {
    onCloudSessionChanged: (listener: SessionListener) => {
      listeners.session = listener;
      return () => {
        listeners.session = null;
      };
    },
    onScheduleHostChanged: (listener: (workspaceId: string) => void) => {
      listeners.host = listener;
      return () => {
        listeners.host = null;
      };
    },
    ...fake,
  } as DohcDesktopBridge;
}

afterEach(() => {
  cleanup();
  delete window.dohcDesktop;
});

describe("Schedules run on", () => {
  it("starts a handover when another computer is chosen, then waits for it", async () => {
    const chooseScheduleHost = vi.fn(async () =>
      relay({ generation: 4, hostInstallId: "desk", handoverFrom: "laptop" }),
    );
    install({ readScheduleHost: vi.fn(async () => relay()), chooseScheduleHost });
    render(<ScheduleHostRow workspaceId="ws" />);
    await userEvent.click(await screen.findByTestId("schedule-host-desk"));
    expect(chooseScheduleHost).toHaveBeenCalledWith({
      workspaceId: "ws",
      installId: "desk",
      generation: 3,
    });
    const waiting = await screen.findByTestId("schedule-host-handover");
    expect(waiting.textContent).toContain(
      `Waiting for Ice's laptop to hand over. Last seen ${new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(SEP_20)}.`,
    );
  });

  it("asks before taking over, and says a run can repeat", async () => {
    const takeOverScheduleHost = vi.fn(async () => relay({ generation: 5, hostInstallId: "desk" }));
    install({
      readScheduleHost: vi.fn(async () =>
        relay({ generation: 4, hostInstallId: "desk", handoverFrom: "laptop" }),
      ),
      takeOverScheduleHost,
    });
    render(<ScheduleHostRow workspaceId="ws" />);
    const waiting = await screen.findByTestId("schedule-host-handover");
    await userEvent.click(within(waiting).getByRole("button", { name: "Take over now" }));
    expect(takeOverScheduleHost).not.toHaveBeenCalled();
    expect(within(waiting).getByRole("alert").textContent).toBe(
      "If Ice's laptop is still on, a scheduled run could repeat.",
    );
    await userEvent.click(within(waiting).getByRole("button", { name: "Cancel" }));
    expect(within(waiting).queryByRole("alert")).toBeNull();

    await userEvent.click(within(waiting).getByRole("button", { name: "Take over now" }));
    await userEvent.click(within(waiting).getByRole("button", { name: "Take over now" }));
    expect(takeOverScheduleHost).toHaveBeenCalledWith({ workspaceId: "ws", generation: 4 });
    expect(await screen.findByTestId("schedule-host-desk")).toBeTruthy();
    expect(screen.queryByTestId("schedule-host-handover")).toBeNull();
  });

  it("says why it cannot choose, shows this computer for a workspace that never synced, and hides for a shared view", async () => {
    install({
      readScheduleHost: vi.fn(async (): Promise<ScheduleHostResult> => ({
        kind: "note",
        message: "Sign in to the account that synced this workspace.",
      })),
    });
    const { unmount } = render(<ScheduleHostRow workspaceId="ws" />);
    expect((await screen.findByTestId("schedule-host-note")).textContent).toBe(
      "Sign in to the account that synced this workspace.",
    );
    unmount();
    install({
      readScheduleHost: vi.fn(async (): Promise<ScheduleHostResult> => ({ kind: "this-computer" })),
    });
    const local = render(<ScheduleHostRow workspaceId="ws" />);
    expect((await screen.findByTestId("schedule-host-note")).textContent).toBe("This computer");
    local.unmount();
    const read = deferred<ScheduleHostResult>();
    install({ readScheduleHost: vi.fn(() => read.promise) });
    render(<ScheduleHostRow workspaceId="ws" />);
    await act(async () => read.resolve({ kind: "none" }));
    expect(screen.queryByTestId("settings-row-schedule-host")).toBeNull();
  });

  it("reports a failed read through the shell and offers Try again", async () => {
    const onError = vi.fn();
    const readScheduleHost = vi
      .fn()
      .mockRejectedValueOnce(new Error("dohc could not reach your server."))
      .mockResolvedValueOnce(relay());
    install({ readScheduleHost });
    render(<ScheduleHostRow workspaceId="ws" onError={onError} />);
    await userEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(onError).toHaveBeenCalledWith("dohc could not reach your server.", expect.any(Error));
    expect(await screen.findByTestId("schedule-host-laptop")).toBeTruthy();
  });

  it("starts over when the account changes, and never shows the old account's answer", async () => {
    const first = deferred<ScheduleHostResult>();
    const readScheduleHost = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(relay({ hostInstallId: "desk" }));
    install({ readScheduleHost });
    render(<ScheduleHostRow workspaceId="ws" />);
    act(() => listeners.session?.({ sessionKey: "bo", phase: "changing", settled: false }));
    await act(async () => first.resolve(relay()));
    expect(
      screen.queryByTestId("settings-row-schedule-host"),
      "the old account's answer",
    ).toBeNull();
    act(() => listeners.session?.({ sessionKey: "bo", phase: "ready", settled: true }));
    expect((await screen.findByTestId("schedule-host-desk")).getAttribute("aria-pressed")).toBe(
      "true",
    );
  });

  it("says why the server cannot take a workspace's schedules", async () => {
    const onError = vi.fn();
    const server = {
      installId: "server",
      kind: "server",
      label: "This server",
      lastSeenMs: SEP_25,
      thisComputer: false,
    } as const;
    install({
      readScheduleHost: vi.fn(async () => relay({ computers: [server, ...computers] })),
      chooseScheduleHost: vi.fn(async () => {
        throw new Error(
          "This server is running automations for as many workspaces as it can. Choose one of your computers.",
        );
      }),
    });
    render(<ScheduleHostRow workspaceId="ws" onError={onError} />);
    await userEvent.click(await screen.findByTestId("schedule-host-server"));
    await vi.waitFor(() =>
      expect(onError).toHaveBeenCalledWith(
        "This server is running automations for as many workspaces as it can. Choose one of your computers.",
        expect.any(Error),
      ),
    );
    expect(screen.getByTestId("schedule-host-laptop").getAttribute("aria-pressed")).toBe("true");
  });

  it("clears busy when a host-change event arrives before a pending choice resolves", async () => {
    const pendingChoose = deferred<ScheduleHostResult>();
    const readScheduleHost = vi
      .fn()
      .mockResolvedValueOnce(relay({ hostInstallId: "laptop", generation: 1 }))
      .mockResolvedValueOnce(relay({ hostInstallId: "desk", generation: 2 }));
    const chooseScheduleHost = vi.fn().mockReturnValueOnce(pendingChoose.promise);
    install({ readScheduleHost, chooseScheduleHost });

    render(<ScheduleHostRow workspaceId="ws" />);
    await userEvent.click(await screen.findByTestId("schedule-host-desk"));
    expect(screen.getByTestId("schedule-host-laptop").getAttribute("aria-disabled")).toBe("true");

    // Host change event arrives before the IPC mutation resolves (normal success path).
    act(() => listeners.host?.("ws"));
    await vi.waitFor(() =>
      expect(screen.getByTestId("schedule-host-desk").getAttribute("aria-pressed")).toBe("true"),
    );
    expect(screen.getByTestId("schedule-host-laptop").getAttribute("aria-disabled")).toBe("false");

    await act(async () => pendingChoose.resolve(relay({ hostInstallId: "desk", generation: 2 })));
    expect(screen.getByTestId("schedule-host-laptop").getAttribute("aria-disabled")).toBe("false");
  });
});
