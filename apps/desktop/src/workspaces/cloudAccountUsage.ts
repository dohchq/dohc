import { RelayUnauthorizedError, type SyncRelayConnection } from "@dohc/workspace-contracts/relay";
import { CloudAccountUsage, type CloudAccountUsageResult } from "../ipc/bridgeContract";
import { relayRequest } from "./relayRequest";

export interface CloudAccountUsageSession {
  relay: SyncRelayConnection;
  unauthorized(): Promise<void>;
}

/**
 * The signed-in account's usage and limits, read from its server. A server
 * that can't say (an older one, or one that is down) is "unavailable", and
 * Settings shows nothing rather than a guess.
 */
export async function readCloudAccountUsage(
  session: () => Promise<CloudAccountUsageSession | null>,
): Promise<CloudAccountUsageResult> {
  const current = await session();
  if (!current) return { status: "signed-out" };
  try {
    const response = await relayRequest({
      relay: current.relay,
      path: "/sync/account/usage",
      label: "Account usage",
    });
    return { status: "available", usage: CloudAccountUsage.parse(await response.json()) };
  } catch (error) {
    if (!(error instanceof RelayUnauthorizedError)) return { status: "unavailable" };
    await current.unauthorized();
    return { status: "signed-out" };
  }
}
