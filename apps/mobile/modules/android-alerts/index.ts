import { requireNativeModule } from "expo";

// Besides alerts, this module sets how many of the app's requests run at once on Android, as the app starts, with
// nothing to call from here (RequestsPackage.kt). It shares this module because both are only for Android.

interface AndroidAlerts {
  /** Whether Google Play services, which carries the alerts, is on this phone. */
  hasPlayServices(): boolean;
  /** Whether Android lets dohc show alerts, with or without sound, or at all while the choice isn't known. */
  allowed(sound: boolean | null): boolean;
  /** Take one just before `register`, which a `clear` in between then refuses. */
  ticket(): number;
  /**
   * The push address and keys the server needs, as JSON, made with the server's key. `reuse` answers with the saved
   * ones while `owner` and the key are the same.
   */
  register(ticket: number, owner: string, serverKey: string, reuse: boolean): Promise<string>;
  /** Ends the registration, deletes its keys and takes its alerts down, all before it returns. */
  clear(): void;
  /** What the last tapped alert opens, as JSON, until `forgetTap`. */
  tap(): string | null;
  forgetTap(tap: string): void;
  addListener(event: "onAddress", listener: (event: { address: string }) => void): Listener;
  addListener(event: "onTap", listener: () => void): Listener;
}

interface Listener {
  remove(): void;
}

let native: AndroidAlerts | null = null;

/** The Android module (android/src/main/java/app/dohc/androidalerts). iOS has none. */
export const androidAlerts = (): AndroidAlerts =>
  (native ??= requireNativeModule<AndroidAlerts>("AndroidAlerts"));
