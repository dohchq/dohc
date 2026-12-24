import { useCallback, useEffect, useRef, useState } from "react";
import { accountWords } from "@dohc/interface-words/account";
import { deviceName } from "@dohc/interface-words/devices";
import {
  type BrowserAccountDevice,
  parseBrowserAccountDeviceRemoved,
  parseBrowserAccountDevices,
} from "@dohc/security-contract/account-devices";
import { ConfirmDialog } from "./ConfirmDialog";
import { accountUser, namedRequest } from "./namedRecipient";
import { LaunchFailure } from "./OpenSharedApp";
import { CopyMessage } from "./Toast";
import { ACCOUNT_DEVICE_REMOVE_API, ACCOUNT_DEVICES_API, DEVICES_HASH } from "./workspacesWire";

// A server from before this list refuses it the same way each time.
const LIST_FAILED =
  "dohc could not load your signed-in devices. Check your connection. If that doesn't help, this server may need an update.";

// The time tells two sign-ins of one kind of device apart.
const signedInAt = (ms: number) =>
  new Date(ms).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

class OtherAccountError extends Error {}

/** Where the account is signed in, so a lost device can be removed from this browser. */
export function SignedInDevices({
  accountId,
  settled,
  onSessionEnded,
  onOtherAccount,
}: {
  accountId: string;
  /** What the page shows above this has loaded, so it no longer moves. */
  settled: boolean;
  onSessionEnded(): void;
  onOtherAccount(): void;
}) {
  const [devices, setDevices] = useState<BrowserAccountDevice[] | "loading" | "failed">("loading");
  const [attempt, setAttempt] = useState(0);
  const [asking, setAsking] = useState<BrowserAccountDevice | null>(null);
  // One at a time, so an earlier removal's list can't replace a later one's.
  const [removing, setRemoving] = useState<string | null>(null);
  const [unconfirmed, setUnconfirmed] = useState<BrowserAccountDevice | null>(null);
  const page = useRef<AbortController | null>(null);
  const section = useRef<HTMLElement>(null);

  const read = useCallback(
    async (signal: AbortSignal) => {
      const answer = parseBrowserAccountDevices(await namedRequest(ACCOUNT_DEVICES_API, signal));
      if (!answer) throw Error("Invalid devices");
      if (answer.accountId !== accountId) throw new OtherAccountError();
      return answer.sessions.sort((a, b) => Number(b.current) - Number(a.current));
    },
    [accountId],
  );
  /** What a failed read means. The page takes over once this account isn't the one signed in. */
  const settle = useCallback(
    async (error: unknown, signal: AbortSignal): Promise<"failed" | null> => {
      if (error instanceof OtherAccountError) {
        onOtherAccount();
        return null;
      }
      // A refused list may only mean the session ended.
      const user = await namedRequest("/api/account/session", signal)
        .then(accountUser)
        .catch(() => undefined);
      if (signal.aborted) return null;
      if (user === null) {
        onSessionEnded();
        return null;
      }
      if (user && user.id !== accountId) {
        onOtherAccount();
        return null;
      }
      return "failed";
    },
    [accountId, onSessionEnded, onOtherAccount],
  );

  useEffect(() => {
    const controller = new AbortController(),
      { signal } = controller;
    page.current = controller;
    setDevices("loading");
    void read(signal)
      .catch((error: unknown) => (signal.aborted ? null : settle(error, signal)))
      .then((value) => {
        if (value && !signal.aborted) setDevices(value);
      });
    return () => controller.abort();
  }, [read, settle, attempt]);

  const placed = settled && devices !== "loading";
  const shown = useRef(false);
  useEffect(() => {
    // The browser looked for this section before it was there.
    if (!placed || shown.current) return;
    shown.current = true;
    if (location.hash === DEVICES_HASH) section.current?.scrollIntoView?.();
  }, [placed]);

  const remove = async (device: BrowserAccountDevice) => {
    const signal = page.current!.signal,
      { sessionId } = device;
    setAsking(null);
    setUnconfirmed(null);
    setRemoving(sessionId);
    // Leaving the page doesn't stop a removal on its way.
    const removed = await namedRequest(ACCOUNT_DEVICE_REMOVE_API, new AbortController().signal, {
      sessionId,
    })
      .then(parseBrowserAccountDeviceRemoved)
      .then((answer) => answer?.accountId === accountId && answer.sessionId === sessionId)
      .catch(() => false);
    if (signal.aborted) return;
    try {
      const list = await read(signal);
      if (signal.aborted) return;
      setDevices(list);
      if (list.some((row) => row.sessionId === sessionId)) setUnconfirmed(device);
    } catch (error) {
      if (signal.aborted) return;
      const failure = await settle(error, signal);
      if (signal.aborted || !failure) return;
      // The list on screen stays, without the device only if the server said it is gone.
      if (removed)
        setDevices((listed) =>
          Array.isArray(listed) ? listed.filter((row) => row.sessionId !== sessionId) : listed,
        );
      else setUnconfirmed(device);
    }
    setRemoving(null);
  };

  return (
    <section ref={section} id={DEVICES_HASH.slice(1)} aria-labelledby="devices-heading">
      <h2 id="devices-heading">{accountWords.signedInDevices}</h2>
      {devices === "loading" ? (
        <p className="workspaces-empty" aria-busy="true">
          Loading your signed-in devices
        </p>
      ) : devices === "failed" ? (
        <div className="load-failed" role="alert">
          <p>{LIST_FAILED}</p>
          <CopyMessage text={LIST_FAILED} />
          <button type="button" onClick={() => setAttempt((value) => value + 1)}>
            Try again
          </button>
        </div>
      ) : (
        <>
          <p className="workspaces-empty">{accountWords.lostDevice}</p>
          <ul>
            {devices.map((device) => {
              const name = deviceName(device),
                when = signedInAt(device.createdAtMs);
              return (
                <li key={device.sessionId} className="device-row">
                  <span className="device-row-text">
                    <span className="device-row-name">
                      {device.current ? accountWords.thisBrowser : name}
                    </span>
                    <span className="device-row-when">{accountWords.signedInOn(when)}</span>
                  </span>
                  {!device.current && (
                    <button
                      type="button"
                      className="handoff-button secondary"
                      aria-label={`${accountWords.removeDevice} ${name}, signed in ${when}`}
                      disabled={removing !== null}
                      onClick={() => setAsking(device)}
                    >
                      {removing === device.sessionId ? "Removing…" : accountWords.removeDevice}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
          {devices.every((device) => device.current) && (
            <p className="workspaces-empty">{accountWords.noOtherDevices}</p>
          )}
          {unconfirmed && (
            <LaunchFailure
              role="alert"
              message={accountWords.removeDeviceUnconfirmed(deviceName(unconfirmed))}
            />
          )}
        </>
      )}
      {asking && (
        <ConfirmDialog
          words={{
            title: accountWords.removeDeviceTitle(deviceName(asking)),
            body: [
              accountWords.removeDeviceBody({
                kind: asking.kind,
                when: signedInAt(asking.createdAtMs),
                server: location.host,
              }),
            ],
            keep: "Cancel",
            discard: accountWords.removeDevice,
          }}
          cancel={() => setAsking(null)}
          confirm={() => void remove(asking)}
        />
      )}
    </section>
  );
}
