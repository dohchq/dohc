// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudStatusResult } from "../ipc/bridgeContract";
import { CloudLogin } from "./CloudLogin";
import { deferred } from "../testing/deferred";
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
  it("rejects a server address that is not an origin", async () => {
    render(<CloudLogin />);
    await screen.findByTestId("cloud-server-url");
    fireEvent.change(screen.getByTestId("cloud-server-url"), {
      target: { value: "https://dohc.example.test/api" },
    });
    fireEvent.click(screen.getByTestId("cloud-connect-start"));

    expect(screen.getByTestId("cloud-connection-error").textContent).toBe(
      "Enter a server address like https://dohc.example.com.",
    );
    const serverUrl = screen.getByTestId("cloud-server-url");
    expect(serverUrl.getAttribute("aria-invalid")).toBe("true");
    expect(serverUrl.getAttribute("aria-describedby")).toBe("cloud-connection-error");
    expect(document.activeElement).toBe(serverUrl);
    expect(bridgeMock.cloudLoginStart).not.toHaveBeenCalled();
  });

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

  it("ignores a login poll that completes after a retry address re-scoped the panel", async () => {
    vi.useFakeTimers();
    const poll = deferred<{ status: "complete"; email: string }>();
    const onConnected = vi.fn();
    bridgeMock.cloudLoginPoll.mockImplementationOnce(() => poll.promise);
    bridgeMock.cloudStatus.mockResolvedValue({
      connected: false,
      serverUrl: "https://dohc.example.test",
    });

    const panel = (initialServerUrl: string) => (
      <CloudLogin
        onConnected={onConnected}
        onConnectionError={() => undefined}
        initialServerUrl={initialServerUrl}
      />
    );
    const { rerender } = render(panel(""));
    await act(async () => {});
    fireEvent.click(screen.getByTestId("cloud-connect-start"));
    await act(async () => {});
    expect(screen.getByTestId("cloud-login-pending")).toBeTruthy();
    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    await act(async () => {
      rerender(panel("https://other.example.test"));
    });
    await act(async () => {
      poll.resolve({ status: "complete", email: "old@dohc.dev" });
    });

    expect(screen.getByTestId("cloud-connect-start")).toBeTruthy();
    expect(screen.queryByText("old@dohc.dev")).toBeNull();
    expect(onConnected).not.toHaveBeenCalled();
  });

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
