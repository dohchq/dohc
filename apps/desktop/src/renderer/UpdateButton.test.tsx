// @vitest-environment jsdom
import { cleanup, render, renderHook, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { UpdateStateEvent } from "../ipc/bridgeContract";
import {
  TitlebarUpdateButton,
  updateStatusLine,
  updateStep,
  useUpdateFailureNotices,
  type DesktopUpdate,
} from "./UpdateButton";

const bridgeMock = vi.hoisted(() => ({
  listener: null as ((state: UpdateStateEvent) => void) | null,
  getUpdateState: vi.fn(),
  onUpdateState: vi.fn(),
  checkForUpdates: vi.fn(),
}));
vi.mock("./bridge", () => ({ bridge: () => bridgeMock }));

const BASE = {
  currentVersion: "1.2.3",
  channel: "latest" as const,
  canCheck: false,
  canInstall: false,
};
const idle: UpdateStateEvent = {
  ...BASE,
  status: "idle",
  message: "Updates have not been checked yet.",
  canCheck: true,
};
const available: UpdateStateEvent = {
  ...BASE,
  status: "available",
  message: "dohc 1.2.4 is available.",
  version: "1.2.4",
};
const downloading: UpdateStateEvent = {
  ...BASE,
  status: "downloading",
  message: "Downloading update 1.2.4…",
  version: "1.2.4",
};
const ready: UpdateStateEvent = {
  ...BASE,
  status: "ready",
  message: "Update 1.2.4 is ready.",
  version: "1.2.4",
  canInstall: true,
};

const checkingState: UpdateStateEvent = {
  ...idle,
  status: "checking",
  message: "Checking for updates…",
};
const upToDate: UpdateStateEvent = {
  ...idle,
  status: "up-to-date",
  message: "dohc is up to date.",
};
const offline: UpdateStateEvent = {
  ...idle,
  status: "offline",
  message: "You are offline. dohc will check for updates again later.",
};

function update(
  state: UpdateStateEvent | null,
  run = vi.fn(async () => {}),
  extra: Partial<DesktopUpdate> = {},
): DesktopUpdate {
  return { state, step: updateStep(state, null), run, checking: false, answer: null, ...extra };
}

afterEach(cleanup);

describe("useUpdateFailureNotices", () => {
  it("reports each failure once, keeps a repeated one quiet, and clears the row once the step works", () => {
    const report = vi.fn();
    const clear = vi.fn();
    const failed: UpdateStateEvent = {
      ...idle,
      status: "error",
      message: "feed returned 500",
      failure: { step: "check", id: 1 },
    };
    const { rerender } = renderHook(
      (props: { state: UpdateStateEvent }) =>
        useUpdateFailureNotices(update(props.state), "ws-1", report, clear),
      { initialProps: { state: failed } },
    );

    expect(report).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "update",
        title: "dohc could not check for updates",
        message: "feed returned 500",
        details: [["Cause", "feed returned 500"]],
      }),
    );

    rerender({ state: { ...failed } });
    rerender({ state: { ...idle, status: "checking", message: "Checking for updates…" } });
    expect(report).toHaveBeenCalledOnce();
    expect(clear).not.toHaveBeenCalled();

    rerender({ state: { ...failed, failure: { step: "check", id: 2 } } });
    expect(report).toHaveBeenCalledTimes(2);

    rerender({ state: available });
    expect(clear).toHaveBeenCalledOnce();
  });

  it("says an update a person chose did not install, and says it again when Try again fails the same way", () => {
    const run = vi.fn(async () => {});
    const report = vi.fn();
    const clear = vi.fn();
    const notInstalled: UpdateStateEvent = {
      ...available,
      version: "1.2.5",
      message: "dohc is still on version 1.2.3.",
      failure: { step: "download", id: 70, notInstalled: "1.2.4" },
    };
    const { rerender } = renderHook(
      (props: { state: UpdateStateEvent }) =>
        useUpdateFailureNotices(update(props.state, run), "ws-1", report, clear),
      { initialProps: { state: notInstalled } },
    );

    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "dohc could not install the update",
        message: "dohc is still on version 1.2.3.",
        details: [],
      }),
    );
    expect(updateStatusLine(notInstalled)).toBe(
      "dohc could not install version 1.2.4 and is still on version 1.2.3.",
    );
    report.mock.calls[0]![0].retry();
    expect(run).toHaveBeenCalledWith("download");
    rerender({ state: { ...downloading, version: "1.2.5" } });
    rerender({ state: { ...notInstalled } });
    expect(report).toHaveBeenCalledTimes(2);
    expect(report.mock.calls[1]![0].quiet).toBe(false);
    expect(clear).not.toHaveBeenCalled();
  });

  it("says an asked check found dohc offline, retries the check, and clears once a check works", () => {
    const run = vi.fn(async () => {});
    const report = vi.fn();
    const clear = vi.fn();
    const success = vi.fn();
    const { rerender } = renderHook(
      (props: { state: UpdateStateEvent; answer: UpdateStateEvent | null }) =>
        useUpdateFailureNotices(
          update(props.state, run, { answer: props.answer }),
          "ws-1",
          report,
          clear,
          success,
        ),
      { initialProps: { state: offline, answer: null as UpdateStateEvent | null } },
    );
    expect(report).not.toHaveBeenCalled();

    rerender({ state: offline, answer: { ...offline } });
    expect(report).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        kind: "update",
        title: "dohc could not check for updates",
        message: "You are offline. dohc will check for updates again later.",
      }),
    );
    expect(success).not.toHaveBeenCalled();
    report.mock.calls[0]![0].retry();
    expect(run).toHaveBeenCalledWith("check");

    rerender({ state: checkingState, answer: null });
    rerender({ state: offline, answer: null });
    expect(clear).not.toHaveBeenCalled();
    rerender({ state: upToDate, answer: null });
    expect(clear).toHaveBeenCalledOnce();
  });
});

describe("TitlebarUpdateButton", () => {
  it("downloads only when pressed, and cannot be pressed while it downloads", async () => {
    const user = userEvent.setup();
    const run = vi.fn(async () => {});
    const { rerender } = render(<TitlebarUpdateButton update={update(available, run)} />);
    const button = screen.getByTestId("titlebar-update");
    expect(button.getAttribute("title")).toBe("Download update 1.2.4");
    expect(run).not.toHaveBeenCalled();

    await user.click(button);
    expect(run).toHaveBeenCalledWith("download");

    rerender(<TitlebarUpdateButton update={update({ ...downloading, percent: 42 }, run)} />);
    expect(screen.getByTestId("titlebar-update").getAttribute("aria-disabled")).toBe("true");
    await user.click(screen.getByTestId("titlebar-update"));
    expect(run).toHaveBeenCalledOnce();

    rerender(<TitlebarUpdateButton update={update(ready, run)} />);
    await user.click(screen.getByTestId("titlebar-update"));
    expect(run).toHaveBeenLastCalledWith("install");
  });
});
