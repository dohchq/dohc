// @vitest-environment jsdom
import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UpdateStateEvent } from "../ipc/bridgeContract";
import {
  TitlebarUpdateButton,
  updateFailureTitle,
  updateStatusLine,
  updateStep,
  useDesktopUpdate,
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

describe("updateStep", () => {
  it("names each step a person can take, and only the found update's steps get an icon", () => {
    const step = (state: UpdateStateEvent, pending: "check" | "install" | null = null) => {
      const s = updateStep(state, pending)!;
      return {
        action: s.action,
        label: s.label,
        percent: s.percent,
        title: s.title,
        icon: s.Icon !== null,
      };
    };
    expect(step(idle)).toEqual({
      action: "check",
      label: "Check for updates",
      percent: undefined,
      title: "Check for updates",
      icon: false,
    });
    expect(step(idle, "check")).toMatchObject({ action: null, label: "Checking…", icon: false });
    expect(step({ ...idle, canCheck: false })).toMatchObject({
      action: null,
      label: "Check for updates",
    });
    expect(step(available)).toEqual({
      action: "download",
      label: "Update",
      percent: undefined,
      title: "Download update 1.2.4",
      icon: true,
    });
    expect(step(downloading)).toEqual({
      action: null,
      label: "Downloading…",
      percent: undefined,
      title: "Downloading update 1.2.4",
      icon: true,
    });
    expect(step({ ...downloading, percent: 41.6 })).toEqual({
      action: null,
      label: "Downloading",
      percent: 42,
      title: "Downloading update 1.2.4, 42%",
      icon: true,
    });
    expect(step(ready)).toEqual({
      action: "install",
      label: "Restart to update",
      percent: undefined,
      title: "Restart to install update 1.2.4",
      icon: true,
    });
    expect(step(ready, "install")).toMatchObject({
      action: null,
      label: "Restarting…",
      icon: true,
    });
    expect(updateStep(null, null)).toBeNull();
  });
});

describe("updateFailureTitle", () => {
  it("names the step that failed, and no version", () => {
    expect(updateFailureTitle("check")).toBe("dohc could not check for updates");
    expect(updateFailureTitle("download")).toBe("dohc could not download the update");
    expect(updateFailureTitle("install")).toBe("dohc could not install the update");
  });
});

describe("updateStatusLine", () => {
  it("leads a failure with the step that failed, and names the version the title leaves out", () => {
    expect(updateStatusLine(available)).toBe("dohc 1.2.4 is available.");
    expect(
      updateStatusLine({
        ...available,
        message: "socket hang up",
        failure: { step: "download", id: 2 },
      }),
    ).toBe("dohc could not download version 1.2.4. socket hang up");
    expect(
      updateStatusLine({
        ...ready,
        message: "Run this command in a terminal to install it.",
        failure: { step: "install", id: 3 },
      }),
    ).toBe("dohc could not install version 1.2.4. Run this command in a terminal to install it.");
    expect(
      updateStatusLine({
        ...idle,
        status: "error",
        message: "feed returned 500",
        failure: { step: "check", id: 4 },
      }),
    ).toBe("dohc could not check for updates. feed returned 500");
  });
});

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

  it("files a failure it already toasted as a quiet row in the next workspace", () => {
    const report = vi.fn();
    const failed = {
      ...available,
      message: "socket hang up",
      failure: { step: "download" as const, id: 41 },
    };
    const first = renderHook(() =>
      useUpdateFailureNotices(update(failed), "ws-1", report, () => {}),
    );
    first.unmount();
    renderHook(() => useUpdateFailureNotices(update(failed), "ws-2", report, () => {}));
    expect(report.mock.calls.map(([failure]) => failure.quiet)).toEqual([false, true]);
  });

  it("titles every failed step with no version", () => {
    const report = vi.fn();
    const failures: UpdateStateEvent[] = [
      {
        ...idle,
        status: "error",
        message: "feed returned 500",
        failure: { step: "check", id: 101 },
      },
      { ...available, message: "socket hang up", failure: { step: "download", id: 102 } },
      {
        ...ready,
        message: "Run this command in a terminal to install it.",
        failure: { step: "install", id: 103 },
      },
      {
        ...available,
        version: "1.2.5",
        message: "dohc is still on version 1.2.3.",
        failure: { step: "download", id: 104, notInstalled: "1.2.4" },
      },
    ];
    for (const failed of failures) {
      renderHook(() =>
        useUpdateFailureNotices(update(failed), "ws-titles", report, () => {}),
      ).unmount();
    }
    const titles = report.mock.calls.map(([failure]) => failure.title as string);
    expect(titles).toEqual([
      "dohc could not check for updates",
      "dohc could not download the update",
      "dohc could not install the update",
      "dohc could not install the update",
    ]);
    for (const title of titles) expect(title).not.toMatch(/\d/);
  });

  it("retries the step that failed", () => {
    const run = vi.fn(async () => {});
    const report = vi.fn();
    const failed = {
      ...available,
      message: "socket hang up",
      failure: { step: "download" as const, id: 1 },
    };
    renderHook(() => useUpdateFailureNotices(update(failed, run), "ws-1", report, () => {}));

    report.mock.calls[0]![0].retry();
    expect(run).toHaveBeenCalledWith("download");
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

  it("answers a check a person asked for, and says nothing for a check dohc ran itself", () => {
    const report = vi.fn();
    const success = vi.fn();
    const { rerender } = renderHook(
      (props: { answer: UpdateStateEvent | null }) =>
        useUpdateFailureNotices(
          update(upToDate, undefined, { answer: props.answer }),
          "ws-1",
          report,
          () => {},
          success,
        ),
      { initialProps: { answer: null as UpdateStateEvent | null } },
    );
    expect(success).not.toHaveBeenCalled();

    const asked = { ...upToDate };
    rerender({ answer: asked });
    expect(success).toHaveBeenCalledExactlyOnceWith("dohc 1.2.3 is the latest version.");
    rerender({ answer: asked });
    expect(success).toHaveBeenCalledOnce();

    rerender({ answer: { ...upToDate, currentVersion: undefined } });
    expect(success).toHaveBeenLastCalledWith("dohc is the latest version.");
    expect(report).not.toHaveBeenCalled();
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

  it("clears a failed check once a check from Settings finds dohc offline", () => {
    const report = vi.fn();
    const clear = vi.fn();
    const failed: UpdateStateEvent = {
      ...idle,
      message: "feed 500",
      failure: { step: "check", id: 90 },
    };
    const { rerender } = renderHook(
      (props: { state: UpdateStateEvent }) =>
        useUpdateFailureNotices(update(props.state), "ws-1", report, clear),
      { initialProps: { state: failed } },
    );
    expect(report).toHaveBeenCalledOnce();
    rerender({ state: offline });
    expect(clear).toHaveBeenCalledOnce();
    expect(report).toHaveBeenCalledOnce();
  });
});

describe("useDesktopUpdate", () => {
  const send = (state: UpdateStateEvent) => act(() => bridgeMock.listener?.(state));

  beforeEach(() => {
    bridgeMock.listener = null;
    bridgeMock.getUpdateState.mockReset().mockResolvedValue(upToDate);
    bridgeMock.onUpdateState.mockReset().mockImplementation((listener) => {
      bridgeMock.listener = listener;
      return () => {};
    });
    bridgeMock.checkForUpdates.mockReset();
  });

  it("keeps checking through a background check it joined, then answers once", async () => {
    bridgeMock.checkForUpdates.mockResolvedValue({ checked: false, state: checkingState });
    const { result } = renderHook(() => useDesktopUpdate(null));
    send(upToDate);

    await act(() => result.current.run("check"));
    expect(result.current.checking).toBe(true);
    expect(result.current.answer).toBeNull();

    send(offline);
    expect(result.current.checking).toBe(false);
    expect(result.current.answer).toEqual(offline);
    const answer = result.current.answer;

    send(checkingState);
    send(upToDate);
    expect(result.current.checking).toBe(false);
    expect(result.current.answer).toBe(answer);
  });

  it("answers a joined check whose answer arrives before its reply", async () => {
    let reply: (value: { checked: false; state: UpdateStateEvent }) => void = () => {};
    bridgeMock.checkForUpdates.mockReturnValue(
      new Promise((resolve) => {
        reply = resolve;
      }),
    );
    const { result } = renderHook(() => useDesktopUpdate(null));
    send(upToDate);

    let asked: Promise<void> = Promise.resolve();
    act(() => {
      asked = result.current.run("check");
    });
    send(offline);
    await act(async () => {
      reply({ checked: false, state: checkingState });
      await asked;
    });
    expect(result.current.checking).toBe(false);
    expect(result.current.answer).toEqual(offline);
    expect(result.current.state).toEqual(offline);
  });

  it("answers at once when the check itself answers", async () => {
    bridgeMock.checkForUpdates.mockResolvedValue({ checked: true, state: upToDate });
    const { result } = renderHook(() => useDesktopUpdate(null));
    send(upToDate);

    await act(() => result.current.run("check"));
    expect(result.current.checking).toBe(false);
    expect(result.current.answer).toEqual(upToDate);
  });

  it("stops checking without an answer when the check never reached the updater", async () => {
    bridgeMock.checkForUpdates.mockRejectedValue(new Error("ipc closed"));
    const report = vi.fn();
    const { result } = renderHook(() => useDesktopUpdate(report));
    send(upToDate);

    await act(() => result.current.run("check"));
    expect(report).toHaveBeenCalledOnce();
    expect(result.current.checking).toBe(false);
    expect(result.current.answer).toBeNull();
  });
});

describe("TitlebarUpdateButton", () => {
  it("shows nothing until an update is found", () => {
    render(<TitlebarUpdateButton update={update(idle)} />);
    expect(screen.queryByTestId("titlebar-update")).toBeNull();
    expect(screen.queryByTestId("titlebar-update-checking")).toBeNull();
  });

  it("says it is checking while a check a person asked for runs", () => {
    render(<TitlebarUpdateButton update={update(checkingState, undefined, { checking: true })} />);
    const status = screen.getByRole("status");
    expect(status.getAttribute("data-testid")).toBe("titlebar-update-checking");
    expect(status.getAttribute("title")).toBe("Checking for updates");
    expect(status.textContent).toContain("Checking for updates");
    expect(screen.queryByRole("button")).toBeNull();
  });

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
