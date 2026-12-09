import type { Account } from "../server/account";
import type { NativeAlerts } from "./alerts";

// Alerts are iOS only (nativeAlerts.ios.ts). Elsewhere the phone never loads expo-notifications, and nothing asks
// this for a permission or a token: the account makes no alerts off iOS.
export const nativeAlerts: NativeAlerts = {
  permission: async () => "denied",
  ask: async () => "denied",
  token: async () => {
    throw new Error("Alerts are iOS only");
  },
  onToken: () => () => undefined,
};

export function clearAlertsAtSignOut(_account: Pick<Account, "state" | "subscribe">): () => void {
  return () => undefined;
}
