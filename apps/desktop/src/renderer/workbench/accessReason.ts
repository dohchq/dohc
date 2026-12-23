import { serverDisplayName } from "../../workspaces/cloudConfiguration";

// What explains an Access answer that covers nothing. `checking` waits for
// the workspace's server connection to be read; it claims nothing.
export type AccessReason =
  | "checking"
  | "not-synced"
  | "signed-out"
  | "other-account"
  | "unexplained";

// What this computer knows about the workspace's server connection, from the
// shell's cloud status: "checking" while it is read, and "unreadable" once
// reading it failed, which the shell reports on its own.
export type AccessFacts = {
  cloud:
    | { connected: boolean; workspaceSynced: boolean; workspaceSyncConnected: boolean }
    | "checking"
    | "unreadable";
  shareView: boolean;
};
export type AccessContext = {
  facts: AccessFacts;
  server?: string | null;
  openSyncSettings: () => void;
  connect: () => void;
  // Signs in without syncing this home, for shares sent to you.
  signIn: () => void;
  // Opens the Share dialog for a file this workspace owns.
  share?: (path: string) => void;
  openSharing?: (target: { lane: "granted"; shareId: string }) => void;
  // The Share dialog is open. Access reads again when it closes.
  sharing?: boolean;
  // Counts sync reaching the server again after failing, to check again on.
  reconnects?: number;
  // A joined workspace's level as the relay last named it. The membership's
  // row shows it before main lists the change.
  membershipLevel?: "view" | "comment" | "edit";
  // The joined workspace's membership ended.
  membershipEnded?: boolean;
  // A joined workspace while another account than the one that joined is
  // signed in, with that account's email when dohc knows it.
  otherAccount?: { email: string | null };
  // Your display name, for your avatar's letter where a row reads "You".
  ownName?: string;
};

// Drive by its name, and any other server by its host.
export function serverName(server: string): string {
  try {
    return serverDisplayName(server) ?? new URL(server).host;
  } catch {
    return server;
  }
}

// The cause for a whole list: the workspace's own shares, or the account's
// received ones. Share asks it for the workspace's own.
export function accessReasonForLane(
  facts: AccessFacts,
  lane: "granted" | "received",
): AccessReason {
  const { cloud } = facts;
  if (cloud === "checking") return "checking";
  if (cloud === "unreadable") return "unexplained";
  if (lane === "received") return cloud.connected ? "unexplained" : "signed-out";
  if (!cloud.connected) return "signed-out";
  if (!cloud.workspaceSynced) return "not-synced";
  if (!cloud.workspaceSyncConnected) return "other-account";
  return "unexplained";
}
