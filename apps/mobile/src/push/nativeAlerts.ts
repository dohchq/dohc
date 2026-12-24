import { PermissionsAndroid, Platform } from "react-native";
import { androidAlerts } from "../../modules/android-alerts";
import type { Account, AccountState } from "../server/account";
import { androidDevices } from "../server/pushDevices";
import { NotRegisteredError, type NativeAlerts, type Permission } from "./alerts";

// Android's alerts (nativeAlerts.ios.ts has the iPhone's). Google's push service carries them to a module of dohc's
// own, and expo-notifications, which needs a Firebase project here, stays unloaded.
export const pushDevices = androidDevices(() => androidAlerts().hasPlayServices());

/** Google Play services can fail the first registration after a start and take the next. */
const TRIES = 3;
const TRY_AGAIN_MS = 2_000;

const permission = (sound: boolean | null): Permission =>
  androidAlerts().allowed(sound) ? "granted" : "denied";

export const nativeAlerts: NativeAlerts = {
  permission: async (sound) => permission(sound),
  async ask(sound) {
    // Before Android 13 an app may alert until the person says otherwise.
    if (Number(Platform.Version) >= 33)
      await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
    return permission(sound);
  },
  async token({ owner, serverKey, reuse, live }) {
    if (serverKey === undefined) throw new NotRegisteredError();
    for (let tries = 1; ; tries++) {
      try {
        const alerts = androidAlerts();
        return await alerts.register(alerts.ticket(), owner, serverKey, reuse);
      } catch {
        if (tries === TRIES || !live()) throw new NotRegisteredError();
      }
      await new Promise((resolve) => setTimeout(resolve, TRY_AGAIN_MS));
      // Ended while it waited, and cleared: another registration would outlive the sign-in.
      if (!live()) throw new NotRegisteredError();
    }
  },
  onToken(listener) {
    const subscription = androidAlerts().addListener("onAddress", (event) =>
      listener(event.address),
    );
    return () => subscription.remove();
  },
  release: () => androidAlerts().clear(),
};

// A sign-in the keychain refused still counts as in, as on iPhone.
const phase = (state: AccountState) =>
  state.status === "loading"
    ? "loading"
    : state.status === "signed-in" || (state.status === "unreadable" && state.what === "sign-in")
      ? "in"
      : "out";

/**
 * Ends this phone's alerts whenever nobody is signed in, also at a launch that finds an earlier Sign out unfinished.
 * It is done before the sign-out is shown: the key that reads alerts is deleted, so one on its way shows nothing.
 */
export function clearAlertsAtSignOut(account: Pick<Account, "state" | "subscribe">): () => void {
  let was: ReturnType<typeof phase> = "loading";
  const check = () => {
    const now = phase(account.state());
    if (now === "out" && was !== "out") androidAlerts().clear();
    was = now;
  };
  check();
  return account.subscribe(check);
}
