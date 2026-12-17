// @vitest-environment jsdom
import { cleanup, render, renderHook, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { UpdateStateEvent } from "../ipc/bridgeContract";
import {
  TitlebarUpdateButton,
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
