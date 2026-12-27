// @vitest-environment jsdom
import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { UpdateStateEvent } from "../ipc/bridgeContract";
import { deferred } from "../testing/deferred";
import { useDesktopUpdateStateFeed } from "./useDesktopUpdateStateFeed";
import {
  TitlebarUpdateButton,
  updateStatusLine,
  updateStep,
  useUpdateFailureNotices,
  type DesktopUpdate,
} from "./UpdateButton";

const BASE = {
  currentVersion: "1.2.3",
  channel: "latest" as const,
  canCheck: false,
  canInstall: false,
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

function update(state: UpdateStateEvent, run: DesktopUpdate["run"]): DesktopUpdate {
  return { state, step: updateStep(state, null), run, checking: false, answer: null };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("useDesktopUpdateStateFeed", () => {
  it.each([
    ["snapshot", available],
    ["event", downloading],
    ["command", downloading],
  ] as const)("shows the %s state when the initial read finishes", async (source, expected) => {
    const snapshot = deferred<UpdateStateEvent>();
    let emit!: (state: UpdateStateEvent) => void;
    const unsubscribe = vi.fn();
    vi.stubGlobal("dohcDesktop", {
      onUpdateState(listener: typeof emit) {
        emit = listener;
        return unsubscribe;
      },
      getUpdateState() {
        expect(emit).toBeTypeOf("function");
        return snapshot.promise;
      },
    });
    const onLiveState = vi.fn();
    const { result, unmount } = renderHook(() => useDesktopUpdateStateFeed(onLiveState));
    act(() => {
      if (source === "event") emit(downloading);
      if (source === "command") result.current.acceptUpdateResult(downloading);
    });
    await act(async () => {
      snapshot.resolve(available);
      await snapshot.promise;
    });
    expect(result.current.updateState).toEqual(expected);
    if (source === "event") expect(onLiveState).toHaveBeenCalledWith(downloading);
    unmount();
    expect(unsubscribe).toHaveBeenCalledOnce();
    emit(ready);
    expect(onLiveState).toHaveBeenCalledTimes(source === "event" ? 1 : 0);
  });
});

describe("useUpdateFailureNotices", () => {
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
