// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudStatusResult } from "../ipc/bridgeContract";
import { CloudLogin } from "./CloudLogin";
const bridgeMock = {
  cloudStatus: vi.fn(),
  cloudEnableSync: vi.fn(),
  cloudLoginStart: vi.fn(),
  cloudLoginPoll: vi.fn(),
  cloudLogout: vi.fn(),
  onCloudSessionChanged: vi.fn(),
  openExternalUrl: vi.fn(),
  platform: "linux",
  insecureLoopbackServersForTests: false,
  // A panel with no owner above it raises its own notices through the shell's
  // notice center, which follows the update feed while it is mounted.
  getUpdateState: vi.fn(),
  onUpdateState: vi.fn(),
};

vi.mock("./bridge", () => ({
  bridge: () => bridgeMock,
}));

const CONNECTED: CloudStatusResult = {
  connected: true,
  settled: true,
  email: "ice@dohc.dev",
  serverUrl: "https://dohc.example.test",
};

beforeEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
  bridgeMock.cloudStatus.mockResolvedValue({ connected: false });
  bridgeMock.cloudLoginStart.mockResolvedValue({
    userCode: "ABCD",
    verificationUri: "https://cloud.dohc.dev/device",
  });
  bridgeMock.cloudLogout.mockResolvedValue(undefined);
  bridgeMock.onCloudSessionChanged.mockReturnValue(() => undefined);
  bridgeMock.openExternalUrl.mockResolvedValue(undefined);
  bridgeMock.getUpdateState.mockResolvedValue({ status: "idle", message: "Up to date" });
  bridgeMock.onUpdateState.mockReturnValue(() => undefined);
  bridgeMock.insecureLoopbackServersForTests = false;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("CloudLogin", () => {
  it.each([
    ["off this machine", "http://dohc.example.test", false],
    ["off this machine under the e2e switch", "http://dohc.example.test", true],
  ])(
    "asks for https when the address is plain http %s",
    async (_where, address, insecureLoopback) => {
      bridgeMock.insecureLoopbackServersForTests = insecureLoopback;
      render(<CloudLogin />);
      await screen.findByTestId("cloud-server-url");
      fireEvent.change(screen.getByTestId("cloud-server-url"), {
        target: { value: address },
      });
      fireEvent.click(screen.getByTestId("cloud-connect-start"));

      expect(screen.getByTestId("cloud-connection-error").textContent).toBe(
        "Enter an HTTPS server address.",
      );
      expect(bridgeMock.cloudLoginStart).not.toHaveBeenCalled();
    },
  );

  it("sends a failed post-login status refresh to Notices instead of claiming a session", async () => {
    vi.useFakeTimers();
    const onConnected = vi.fn();
    bridgeMock.cloudStatus
      .mockResolvedValueOnce({ connected: false, serverUrl: "https://dohc.example.test" })
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ ...CONNECTED, serverUrl: "https://dohc.example.test" });
    bridgeMock.cloudLoginPoll.mockResolvedValueOnce({
      status: "complete",
      email: "ice@dohc.dev",
    });

    render(<CloudLogin onConnected={onConnected} />);
    await act(async () => {});
    fireEvent.click(screen.getByTestId("cloud-connect-start"));
    await act(async () => {});
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });

    expect(screen.getByTestId("cloud-connection-unknown")).toBeTruthy();
    expect(screen.queryByTestId("settings-row-account")).toBeNull();
    expect(onConnected).not.toHaveBeenCalled();
    expect(screen.getByTestId("workspace-shell-error").textContent).toContain(
      "dohc could not check this connection after sign-in.",
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId("workspace-shell-error-retry"));
    });

    expect(screen.getByTestId("settings-row-account").textContent).toContain("ice@dohc.dev");
    expect(screen.queryByTestId("workspace-shell-error")).toBeNull();
    expect(bridgeMock.cloudStatus).toHaveBeenCalledTimes(3);
    expect(bridgeMock.cloudLoginStart).toHaveBeenCalledTimes(1);
    expect(onConnected).toHaveBeenCalledTimes(1);
  });
});
