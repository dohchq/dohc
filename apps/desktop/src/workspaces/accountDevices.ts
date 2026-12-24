import { RelayUnauthorizedError, type SyncRelayConnection } from "@dohc/workspace-contracts/relay";
import { z } from "zod";
import {
  AccountDevice,
  type AccountDeviceRemoveRequest,
  type AccountDeviceRemoveResult,
  type AccountDevicesRequest,
  type AccountDevicesResult,
} from "../ipc/bridgeContract";
import { relayRequest } from "./relayRequest";

export interface AccountDevicesSession {
  relay: SyncRelayConnection;
  sessionKey: string | null;
  unauthorized(): Promise<void>;
}

export interface AccountDevices {
  list(input: AccountDevicesRequest): Promise<AccountDevicesResult>;
  remove(input: AccountDeviceRemoveRequest): Promise<AccountDeviceRemoveResult>;
}

const Listed = z.object({ ok: z.literal(true), sessions: z.array(AccountDevice) });
const Removed = z.object({ ok: z.literal(true), sessionId: z.string() });

/**
 * Where the signed-in account is signed in, and ending one of those sign-ins.
 * The server decides whose they are from this computer's own session.
 */
export function createAccountDevices(
  session: () => Promise<AccountDevicesSession | null>,
): AccountDevices {
  // The window may still show an account this computer has just left.
  const sessionFor = async (sessionKey: string) => {
    const current = await session();
    return current?.sessionKey === sessionKey ? current : null;
  };
  const read = async ({ relay }: AccountDevicesSession) => {
    const response = await relayRequest({
      relay,
      path: "/sync/account/sessions",
      label: "Signed-in devices",
    });
    return Listed.parse(await response.json()).sessions;
  };
  return {
    async list({ sessionKey }) {
      const current = await sessionFor(sessionKey);
      if (!current) return { status: "signed-out" };
      try {
        return { status: "available", devices: await read(current) };
      } catch (error) {
        if (!(error instanceof RelayUnauthorizedError)) return { status: "unavailable" };
        await current.unauthorized();
        return { status: "signed-out" };
      }
    },
    async remove({ sessionKey, sessionId }) {
      const current = await sessionFor(sessionKey);
      if (!current) return { status: "signed-out" };
      try {
        try {
          const response = await relayRequest({
            relay: current.relay,
            path: `/sync/account/sessions/${encodeURIComponent(sessionId)}/revoke`,
            init: { method: "POST" },
            label: "Removing a device",
          });
          if (Removed.parse(await response.json()).sessionId !== sessionId)
            throw new Error("The server answered for another sign-in.");
          return { status: "removed" };
        } catch (error) {
          if (error instanceof RelayUnauthorizedError) throw error;
          // The server may have removed it even if its answer was lost or unreadable. Only a fresh list can say so.
          const devices = await read(current);
          return devices.some((device) => device.sessionId === sessionId)
            ? { status: "not-removed", devices }
            : { status: "removed" };
        }
      } catch (error) {
        if (!(error instanceof RelayUnauthorizedError))
          return { status: "not-removed", devices: null };
        await current.unauthorized();
        return { status: "signed-out" };
      }
    },
  };
}
