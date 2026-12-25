import { chatWords } from "@dohc/interface-words/notices";
import * as Notifications from "expo-notifications";
import { alertReplies } from "../../modules/alert-reply";
import type { Account, AccountState } from "../server/account";
import { appleDevices } from "../server/pushDevices";
import type { NativeAlerts, Permission } from "./alerts";

export const pushDevices = appleDevices(__DEV__ ? "sandbox" : "production");

const permission = (status: Notifications.NotificationPermissionsStatus): Permission =>
  status.status === Notifications.PermissionStatus.GRANTED
    ? "granted"
    : status.status === Notifications.PermissionStatus.DENIED
      ? "denied"
      : "undetermined";

const hex = (token: Notifications.DevicePushToken) => String(token.data).toLowerCase();

export const nativeAlerts: NativeAlerts = {
  permission: async () => permission(await Notifications.getPermissionsAsync()),
  ask: async () =>
    permission(
      await Notifications.requestPermissionsAsync({
        ios: { allowAlert: true, allowSound: true, allowBadge: false },
      }),
    ),
  token: async () => hex(await Notifications.getDevicePushTokenAsync()),
  onToken(listener) {
    const subscription = Notifications.addPushTokenListener((token) => listener(hex(token)));
    return () => subscription.remove();
  },
};

// A phone that can't read its sign-in, or whether a Sign out is pending, still counts as in: its alerts, and the replies
// typed in them, stay until it reads that or the sign-in is given up. Nothing is sent or shown meanwhile.
const phase = (state: AccountState) =>
  state.status === "signed-in" || state.status === "unreadable"
    ? "in"
    : state.status === "signed-out" && state.pendingSignOut
      ? "pending"
      : "out";

export function clearAlertsAtSignOut(account: Pick<Account, "state" | "subscribe">): () => void {
  let was: ReturnType<typeof phase> = "out";
  const check = () => {
    const state = account.state();
    const now = phase(state);
    if (now !== "in" && (was === "in" || (now === "pending" && was !== "pending"))) {
      // Every alert goes with its account, and so do the replies typed in them. The outbox keeps one it has through a
      // session the server ended, so the person hears that a reply may not have been sent.
      const ended = state.status === "signed-out" && state.ended;
      const told = ended ? { title: chatWords.replyEnded, body: chatWords.replyEndedBody } : null;
      void alertReplies()
        .clear(told)
        .catch(() => undefined);
      Notifications.clearLastNotificationResponse();
      void Notifications.unregisterForNotificationsAsync().catch(() => undefined);
    }
    was = now;
  };
  check();
  return account.subscribe(check);
}
