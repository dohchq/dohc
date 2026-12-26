// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AccountDevice,
  AccountDeviceRemoveRequest,
  AccountDeviceRemoveResult,
  AccountDevicesResult,
} from "../../ipc/bridgeContract";
import { deferred } from "../../testing/deferred";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { AccountDevicesRow } from "./AccountDevicesRow";

const bridgeMock = {
  listAccountDevices: vi.fn<(input: { sessionKey: string }) => Promise<AccountDevicesResult>>(),
  removeAccountDevice:
    vi.fn<(input: AccountDeviceRemoveRequest) => Promise<AccountDeviceRemoveResult>>(),
};
vi.mock("../bridge", () => ({ bridge: () => bridgeMock }));

const device = (sessionId: string, more: Partial<AccountDevice>): AccountDevice => ({
  sessionId,
  createdAtMs: Date.UTC(2026, 11, 3, 1, 12),
  client: null,
  kind: "phone",
  current: false,
  ...more,
});
const PHONE = device("lost-phone", { client: "dohc-phone (iPhone)" });
const BROWSER = device("browser", { kind: "browser" });
const COMPUTER = device("computer", { kind: "desktop", current: true });
const available = (...devices: AccountDevice[]): AccountDevicesResult => ({
  status: "available",
  devices,
});

const row = (sessionKey = "relay|sam", serverUrl = "https://dohc.example.test") => (
  <WorkspaceSessionProvider workspaceId="ws-1">
    <AccountDevicesRow sessionKey={sessionKey} serverUrl={serverUrl} />
  </WorkspaceSessionProvider>
);
const names = () => screen.queryAllByTestId("account-device").map((item) => item.textContent);

async function removePhone() {
  const item = (await screen.findAllByTestId("account-device")).find((entry) =>
    entry.textContent?.includes("dohc on iPhone"),
  )!;
  fireEvent.click(within(item).getByTestId("account-device-remove"));
}

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe("the account's signed-in devices", () => {
  it("names Drive in the device dialog as in account settings", async () => {
    bridgeMock.listAccountDevices.mockResolvedValue(available(PHONE, COMPUTER));
    render(row("drive", "https://drive.dohc.computer"));
    await removePhone();
    expect(screen.getByTestId("account-device-dialog").textContent).toContain("dohc Drive");
  });
  it("puts this computer first, with no Remove", async () => {
    bridgeMock.listAccountDevices.mockResolvedValue(available(PHONE, COMPUTER, BROWSER));
    render(row());
    const items = await screen.findAllByTestId("account-device");
    expect(items[0]!.textContent).toContain("This computer");
    expect(within(items[0]!).queryByTestId("account-device-remove")).toBeNull();
    expect(items[1]!.textContent).toContain("dohc on iPhone");
    expect(items[2]!.textContent).toContain("Web browser");
  });

  it("says what removing does first, and removes only once confirmed", async () => {
    bridgeMock.listAccountDevices
      .mockResolvedValueOnce(available(COMPUTER, PHONE))
      .mockResolvedValue(available(COMPUTER));
    bridgeMock.removeAccountDevice.mockResolvedValue({ status: "removed" });
    render(row());
    await removePhone();
    const dialog = screen.getByTestId("account-device-dialog");
    expect(dialog.textContent).toContain("Remove dohc on iPhone?");
    expect(dialog.textContent).toContain("dohc.example.test");
    expect(dialog.textContent).toContain("Its browser may still be signed in");
    fireEvent.click(screen.getByTestId("account-device-cancel"));
    expect(bridgeMock.removeAccountDevice).not.toHaveBeenCalled();
    await removePhone();
    await act(async () => fireEvent.click(screen.getByTestId("account-device-confirm")));
    expect(bridgeMock.removeAccountDevice).toHaveBeenCalledExactlyOnceWith({
      sessionKey: "relay|sam",
      sessionId: "lost-phone",
    });
    expect(names()).toHaveLength(1);
    expect(screen.getByText("No other devices are signed in.")).toBeTruthy();
  });

  it("keeps the device and says so when the removal can't be confirmed, even offline", async () => {
    bridgeMock.listAccountDevices
      .mockResolvedValueOnce(available(COMPUTER, PHONE))
      .mockResolvedValue({ status: "unavailable" });
    bridgeMock.removeAccountDevice.mockResolvedValue({ status: "not-removed", devices: null });
    render(row());
    await removePhone();
    await act(async () => fireEvent.click(screen.getByTestId("account-device-confirm")));
    expect(names()).toHaveLength(2);
    expect(screen.getByTestId("account-device-error").textContent).toContain("dohc on iPhone");
  });

  it("drops the failure once a fresh list no longer has the device", async () => {
    bridgeMock.listAccountDevices
      .mockResolvedValueOnce(available(COMPUTER, PHONE, BROWSER))
      .mockResolvedValue(available(COMPUTER));
    bridgeMock.removeAccountDevice
      .mockResolvedValueOnce({ status: "not-removed", devices: null })
      .mockResolvedValue({ status: "removed" });
    render(row());
    await removePhone();
    await act(async () => fireEvent.click(screen.getByTestId("account-device-confirm")));
    expect(screen.getByTestId("account-device-error")).toBeTruthy();
    await removePhone();
    await act(async () => fireEvent.click(screen.getByTestId("account-device-confirm")));
    expect(names()).toHaveLength(1);
    expect(screen.queryByTestId("account-device-error")).toBeNull();
  });

  it("shows the list a failed removal read, with a device that signed in meanwhile", async () => {
    bridgeMock.listAccountDevices.mockResolvedValue(available(COMPUTER, PHONE));
    const answer = deferred<AccountDeviceRemoveResult>();
    bridgeMock.removeAccountDevice.mockReturnValueOnce(answer.promise);
    render(row());
    await removePhone();
    await act(async () => fireEvent.click(screen.getByTestId("account-device-confirm")));
    for (const button of screen.getAllByTestId<HTMLButtonElement>("account-device-remove"))
      expect(button.disabled).toBe(true);
    await act(async () =>
      answer.resolve({ status: "not-removed", devices: [COMPUTER, PHONE, BROWSER] }),
    );
    expect(names()).toHaveLength(3);
    expect(screen.getByTestId("account-device-error")).toBeTruthy();
  });

  it("shows a device the fresh list still has, whatever the removal answered", async () => {
    bridgeMock.listAccountDevices.mockResolvedValue(available(COMPUTER, PHONE));
    bridgeMock.removeAccountDevice.mockResolvedValue({ status: "removed" });
    render(row());
    await removePhone();
    await act(async () => fireEvent.click(screen.getByTestId("account-device-confirm")));
    expect(names()).toHaveLength(2);
  });

  it("offers another try when the server can't list them", async () => {
    bridgeMock.listAccountDevices
      .mockResolvedValueOnce({ status: "unavailable" })
      .mockResolvedValue(available(COMPUTER));
    render(row());
    fireEvent.click(await screen.findByTestId("account-devices-retry"));
    expect((await screen.findAllByTestId("account-device")).length).toBe(1);
  });

  it("drops the previous account's open question and late list when the account changes", async () => {
    bridgeMock.listAccountDevices.mockResolvedValueOnce(available(COMPUTER, PHONE));
    const { rerender } = render(row());
    await removePhone();
    const late = deferred<AccountDevicesResult>();
    bridgeMock.listAccountDevices.mockReturnValueOnce(late.promise);
    rerender(row("relay|ana"));
    expect(screen.queryByTestId("account-device-dialog")).toBeNull();
    bridgeMock.listAccountDevices.mockResolvedValueOnce(available(COMPUTER));
    rerender(row("relay|kim"));
    await screen.findAllByTestId("account-device");
    await act(async () => late.resolve(available(COMPUTER, PHONE)));
    expect(names()).toHaveLength(1);
  });
});
