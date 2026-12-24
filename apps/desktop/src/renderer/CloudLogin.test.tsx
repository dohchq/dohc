// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudStatusResult } from "../ipc/bridgeContract";
import { ipcWireError } from "../ipc/errorWords";
import { driveConnectionError, DRIVE_SERVER_ORIGIN } from "../workspaces/cloudConfiguration";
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
    attempt: 7,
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
  it("keeps to Drive while it is paused when the work it opens is on Drive", async () => {
    bridgeMock.cloudLoginStart.mockRejectedValueOnce(
      new Error(String(ipcWireError(driveConnectionError("discovery", 521)))),
    );
    render(<CloudLogin initialServerUrl="https://drive.dohc.computer" onlyThere />);
    const start = await screen.findByTestId("cloud-drive-connect");
    await act(async () => fireEvent.click(start));
    expect(screen.getByText(/paused or unavailable right now/).textContent).not.toContain(
      "your own server",
    );
    expect(screen.getByTestId("cloud-drive-connect").textContent).toBe("Try dohc Drive again");
    expect(screen.queryByTestId("cloud-own-server")).toBeNull();
  });

  it("keeps local work and sign-in available after Drive discovery fails from Share", async () => {
    const wire = String(ipcWireError(driveConnectionError("discovery")));
    bridgeMock.cloudLoginStart.mockRejectedValueOnce(
      new Error(`Error invoking remote method 'desktop:cloud-login-start': ${wire}`),
    );
    render(<CloudLogin />);
    const start = await screen.findByTestId("cloud-drive-connect");
    expect(bridgeMock.cloudLoginStart).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(start));
    expect(screen.getByTestId("workspace-shell-error").textContent).toContain(
      "Could not connect to dohc Drive.",
    );
    expect(screen.getByText(/paused or unavailable right now/)).toBeTruthy();
    // Drive can't help now, so the way that can comes first.
    const choices = within(screen.getByTestId("cloud-drive")).getAllByRole("button");
    expect(choices.map((button) => button.textContent)).toEqual([
      "Use your own server",
      "Try dohc Drive again",
    ]);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Details" }));
    await user.click(screen.getByRole("button", { name: "Copy details" }));
    const details = await navigator.clipboard.readText();
    expect(details).toContain("drive-discovery-network");
    expect(details).not.toContain("http-");
    await act(async () =>
      fireEvent.click(screen.getByRole("button", { name: "About dohc Drive" })),
    );
    expect(bridgeMock.openExternalUrl).toHaveBeenCalledWith({
      url: "https://dohc.computer/#drive",
    });
    expect(bridgeMock.cloudEnableSync).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("cloud-own-server"));
    const address = screen.getByTestId("cloud-server-url") as HTMLInputElement;
    expect(address.value).toBe("");
    expect(document.activeElement).toBe(address);
    fireEvent.change(address, { target: { value: CONNECTED.serverUrl } });
    await act(async () => fireEvent.click(screen.getByTestId("cloud-connect-start")));
    expect(bridgeMock.cloudLoginStart).toHaveBeenLastCalledWith({ serverUrl: CONNECTED.serverUrl });
    expect(screen.getByTestId("cloud-user-code").textContent).toBe("ABCD");
  });

  it("opens the browser by itself and asks for no server address", async () => {
    render(<CloudLogin />);
    const start = await screen.findByTestId("cloud-drive-connect");
    expect(screen.queryByTestId("cloud-server-url")).toBeNull();
    expect(bridgeMock.openExternalUrl).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(start));
    expect(bridgeMock.cloudLoginStart).toHaveBeenCalledWith({ serverUrl: DRIVE_SERVER_ORIGIN });
    expect(bridgeMock.openExternalUrl).toHaveBeenCalledExactlyOnceWith({
      url: "https://cloud.dohc.dev/device",
    });
    expect(screen.getByTestId("cloud-user-code").textContent).toBe("ABCD");
    await act(async () => fireEvent.click(screen.getByTestId("cloud-open-browser")));
    expect(bridgeMock.openExternalUrl).toHaveBeenCalledTimes(2);
  });

  it("never signs in to a server a link named until someone asks", async () => {
    render(<CloudLogin initialServerUrl="https://dohc.example.test" />);
    const address = (await screen.findByTestId("cloud-server-url")) as HTMLInputElement;
    expect(address.value).toBe("https://dohc.example.test");
    expect(screen.queryByTestId("cloud-drive-connect")).toBeNull();
    expect(bridgeMock.cloudLoginStart).not.toHaveBeenCalled();
    expect(bridgeMock.openExternalUrl).not.toHaveBeenCalled();
  });

  it("signs in to a signed-out home's own server at once", async () => {
    render(<CloudLogin renew initialServerUrl="https://dohc.example.test" />);
    expect((await screen.findByTestId("cloud-user-code")).textContent).toBe("ABCD");
    expect(bridgeMock.cloudLoginStart).toHaveBeenCalledExactlyOnceWith({
      serverUrl: "https://dohc.example.test",
    });
  });

  it("shows a session at another server instead of replacing it", async () => {
    bridgeMock.cloudStatus.mockResolvedValue({
      ...CONNECTED,
      serverUrl: "https://other.example.test",
    });
    render(<CloudLogin renew initialServerUrl="https://dohc.example.test" />);
    expect(await screen.findByTestId("settings-row-account")).toBeTruthy();
    expect(bridgeMock.cloudLoginStart).not.toHaveBeenCalled();
  });

  it.each([
    [
      "the server a link named",
      { initialServerUrl: "https://dohc.example.test" },
      "https://dohc.example.test",
    ],
    ["no address when none was named", { ownServer: true }, ""],
  ])("goes back to %s after disconnecting from Drive", async (_name, props, expected) => {
    bridgeMock.cloudStatus.mockResolvedValue({ ...CONNECTED, serverUrl: DRIVE_SERVER_ORIGIN });
    render(<CloudLogin {...props} />);
    fireEvent.click(await screen.findByTestId("cloud-disconnect"));
    const address = (await screen.findByTestId("cloud-server-url")) as HTMLInputElement;
    expect(address.value).toBe(expected);
  });

  it("keeps your own server reachable when an embedded panel opens on Drive", async () => {
    bridgeMock.cloudStatus.mockResolvedValue({ connected: false });
    render(<CloudLogin embedded initialServerUrl={DRIVE_SERVER_ORIGIN} />);
    fireEvent.click(await screen.findByTestId("cloud-own-server"));
    expect((screen.getByTestId("cloud-server-url") as HTMLInputElement).value).toBe("");
  });

  it("keeps renewal pinned to Drive when polling fails", async () => {
    vi.useFakeTimers();
    bridgeMock.cloudStatus.mockResolvedValue({ ...CONNECTED, serverUrl: DRIVE_SERVER_ORIGIN });
    bridgeMock.cloudLoginPoll.mockRejectedValueOnce(new Error("Could not connect to dohc Drive."));
    render(<CloudLogin renew embedded onConnectionError={vi.fn()} />);
    await act(async () => {});
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(screen.getByRole("button", { name: "About dohc Drive" })).toBeTruthy();
    expect(screen.queryByTestId("cloud-server-url")).toBeNull();
    expect(screen.getByTestId("cloud-renew-server").textContent).toBe("dohc Drive");
    await act(async () => fireEvent.click(screen.getByTestId("cloud-renew-start")));
    expect(bridgeMock.cloudLoginStart).toHaveBeenLastCalledWith({ serverUrl: DRIVE_SERVER_ORIGIN });
    expect(bridgeMock.cloudEnableSync).not.toHaveBeenCalled();
  });

  it.each([
    ["off this machine", "http://dohc.example.test", false],
    ["off this machine under the e2e switch", "http://dohc.example.test", true],
  ])(
    "asks for https when the address is plain http %s",
    async (_where, address, insecureLoopback) => {
      bridgeMock.insecureLoopbackServersForTests = insecureLoopback;
      render(<CloudLogin />);
      fireEvent.click(await screen.findByTestId("cloud-own-server"));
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
    // The host still learns which sign-in finished, so it can sync next.
    expect(onConnected).toHaveBeenCalledExactlyOnceWith(7);
  });
});
