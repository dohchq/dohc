import { useState } from "react";
import { Globe, Laptop, Smartphone, Tablet, Trash2, type LucideIcon } from "lucide-react";
import { accountWords } from "@dohc/interface-words/account";
import { deviceKind, deviceName, type DeviceKind } from "@dohc/interface-words/devices";
import type { AccountDevice } from "../../ipc/bridgeContract";
import { bridge } from "../bridge";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { FieldError, SecondaryButton } from "../ui/controls";
import { useWorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession } from "../workspace/workspaceSession";
import { SettingRow } from "./SettingRow";

const ICONS: Record<DeviceKind, LucideIcon> = {
  phone: Smartphone,
  tablet: Tablet,
  computer: Laptop,
  unknown: Globe,
};

// The time tells two sign-ins of one kind of device apart.
const signedInAt = (ms: number) =>
  new Date(ms).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

const serverName = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

// Where the signed-in account is signed in, so a lost device can be removed from this computer. Keyed by account, so
// nothing asked or answered for one account shows under another.
export function AccountDevicesRow(props: { sessionKey: string; serverUrl: string }) {
  return <AccountDeviceList key={props.sessionKey} {...props} />;
}

function AccountDeviceList(props: { sessionKey: string; serverUrl: string }) {
  const { sessionKey } = props;
  const [asking, setAsking] = useState<AccountDevice | null>(null);
  // One at a time, so an earlier removal's list can't replace a later one's.
  const [removing, setRemoving] = useState<string | null>(null);
  // The list a failed removal read, shown until the next read.
  const [recovered, setRecovered] = useState<AccountDevice[] | null>(null);
  const [failed, setFailed] = useState<AccountDevice | null>(null);
  const read = useWorkspaceQuery(useWorkspaceSession(), {
    key: `account-devices:${sessionKey}`,
    load: () => bridge().listAccountDevices({ sessionKey }),
  });

  const remove = async (device: AccountDevice) => {
    const { sessionId } = device;
    setAsking(null);
    setFailed(null);
    setRemoving(sessionId);
    const result = await bridge()
      .removeAccountDevice({ sessionKey, sessionId })
      .catch(() => ({ status: "not-removed" as const, devices: null }));
    // The list on screen stays, with the failure beside it: reading again offline would replace both.
    if (result.status === "not-removed") {
      setFailed(device);
      if (result.devices) setRecovered(result.devices);
    } else {
      await read.retry();
      setRecovered(null);
    }
    setRemoving(null);
  };

  const result = read.value;
  if (result?.status === "signed-out") return null;
  // The first read has no answer yet, so the row waits instead of moving the ones below it twice.
  if (!result && read.error === null) return null;
  const devices =
    result?.status === "available"
      ? [...(recovered ?? result.devices)].sort((a, b) => Number(b.current) - Number(a.current))
      : null;
  return (
    <>
      <SettingRow
        title={accountWords.signedInDevices}
        testId="settings-row-account-devices"
        description={
          devices
            ? "Lost one? Remove it so it can't reach your work on this server."
            : "dohc could not read this list from your server."
        }
        aside={
          devices ? (
            <div className="flex flex-col gap-2">
              <ul className="m-0 flex list-none flex-col p-0">
                {devices.map((device) => {
                  const Icon = ICONS[deviceKind(device)];
                  const name = deviceName(device);
                  const when = signedInAt(device.createdAtMs);
                  return (
                    <li
                      key={device.sessionId}
                      data-testid="account-device"
                      className="flex min-h-10 items-center gap-3 py-1"
                    >
                      <Icon size={16} aria-hidden className="shrink-0 text-muted" />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[13px] text-ink">
                          {device.current ? accountWords.thisComputer : name}
                        </div>
                        <div className="text-[12px] text-muted">
                          {accountWords.signedInOn(when)}
                        </div>
                      </div>
                      {device.current ? null : (
                        <SecondaryButton
                          data-testid="account-device-remove"
                          aria-label={`${accountWords.removeDevice} ${name}, signed in ${when}`}
                          disabled={removing !== null}
                          onClick={() => setAsking(device)}
                        >
                          {removing === device.sessionId ? "Removing…" : accountWords.removeDevice}
                        </SecondaryButton>
                      )}
                    </li>
                  );
                })}
              </ul>
              {devices.every((device) => device.current) ? (
                <p className="m-0 text-[12px] text-muted">{accountWords.noOtherDevices}</p>
              ) : null}
              {failed && devices.some((device) => device.sessionId === failed.sessionId) ? (
                <FieldError id="account-device-error" testId="account-device-error">
                  {`dohc could not confirm that ${deviceName(failed)} was removed. Check your connection, then try again.`}
                </FieldError>
              ) : null}
            </div>
          ) : null
        }
      >
        {devices ? null : (
          <SecondaryButton
            data-testid="account-devices-retry"
            disabled={read.pending}
            onClick={() => void read.retry()}
          >
            Try again
          </SecondaryButton>
        )}
      </SettingRow>
      {asking ? (
        <ConfirmDialog
          title={accountWords.removeDeviceTitle(deviceName(asking))}
          icon={Trash2}
          intent="danger"
          confirmLabel={accountWords.removeDevice}
          testId="account-device-dialog"
          cancelTestId="account-device-cancel"
          confirmTestId="account-device-confirm"
          onCancel={() => setAsking(null)}
          onConfirm={() => void remove(asking)}
        >
          <p className="m-0">
            {accountWords.removeDeviceBody({
              kind: asking.kind,
              when: signedInAt(asking.createdAtMs),
              server: serverName(props.serverUrl),
            })}
          </p>
        </ConfirmDialog>
      ) : null}
    </>
  );
}
