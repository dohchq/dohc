import {
  isAndroidPushEndpoint,
  isApnsDeviceToken,
  isPushAuthSecret,
  isPushDevicePreferencesStatus,
  isPushP256Point,
  PUSH_ANDROID_DEVICES_PATH,
  PUSH_DEVICE_PREFERENCES_PATH,
  PUSH_DEVICES_PATH,
  type ApnsEnvironment,
  type PushDevicePreferencesStatus,
  type PushDeviceStatus,
  type PushNotificationPreferencesPatch,
} from "@dohc/workspace-contracts/push-subscriptions";
import { okAnswer } from "./api";
import { ServerError, type ServerClient } from "./client";

const PATH = `/sync${PUSH_DEVICES_PATH}`;
const ANDROID_PATH = `/sync${PUSH_ANDROID_DEVICES_PATH}`;
const PREFERENCES_PATH = `/sync${PUSH_DEVICE_PREFERENCES_PATH}`;

/** What the server holds for this sign-in. An Android phone's answer also names the server key to register with. */
export type PhoneStatus =
  | {
      readonly available: false;
      /** Set when it is this phone that can't have alerts, not the server that sends none. */
      readonly needsPlayServices?: true;
    }
  | {
      readonly available: true;
      readonly enabled: boolean;
      readonly generation: number | null;
      readonly serverKey?: string;
    };

/** One kind of phone's registration with the server. `token` is all the server needs to alert this phone, as text. */
export interface PushDevices {
  read(client: ServerClient, signal: AbortSignal): Promise<PhoneStatus>;
  /** Whether the server would take it: for Android, one made with the server's current key. */
  valid(token: string, serverKey: string | undefined): boolean;
  bind(client: ServerClient, token: string, signal: AbortSignal): Promise<PhoneStatus>;
  remove(client: ServerClient, generation: number, signal: AbortSignal): Promise<PhoneStatus>;
}

function readStatus(body: unknown): PushDeviceStatus | null {
  const answer = okAnswer(body);
  if (answer?.available === false) return { ok: true, available: false };
  if (answer?.available !== true) return null;
  const { enabled, generation } = answer;
  if (enabled === false && generation === null)
    return { ok: true, available: true, enabled, generation };
  return enabled === true && typeof generation === "number" && Number.isSafeInteger(generation)
    ? { ok: true, available: true, enabled, generation }
    : null;
}

function readPreferencesStatus(body: unknown): PushDevicePreferencesStatus | null {
  return isPushDevicePreferencesStatus(body) ? body : null;
}

export const appleDevices = (environment: ApnsEnvironment): PushDevices => ({
  read: (client, signal) => client.send("GET", PATH, readStatus, undefined, { signal }),
  valid: isApnsDeviceToken,
  bind: (client, token, signal) =>
    client.send("PUT", PATH, readStatus, { token, environment }, { signal }),
  remove: (client, generation, signal) =>
    client.send("DELETE", PATH, readStatus, { generation }, { signal }),
});

function readAndroidStatus(body: unknown): PhoneStatus | null {
  const status = readStatus(body);
  if (!status?.available) return status;
  const serverKey = okAnswer(body)?.vapidPublicKey;
  return isPushP256Point(serverKey) ? { ...status, serverKey } : null;
}

interface AndroidPushDevice {
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
  /** The server key the phone made this address with. Google refuses alerts signed by any other. */
  readonly vapidPublicKey: string;
}

function androidDevice(token: string): AndroidPushDevice | null {
  try {
    const { endpoint, p256dh, auth, vapidPublicKey } = JSON.parse(token) as Record<string, unknown>;
    return isAndroidPushEndpoint(endpoint) &&
      isPushP256Point(p256dh) &&
      isPushAuthSecret(auth) &&
      isPushP256Point(vapidPublicKey)
      ? { endpoint, p256dh, auth, vapidPublicKey }
      : null;
  } catch {
    return null;
  }
}

export const androidDevices = (hasPlayServices: () => boolean): PushDevices => ({
  async read(client, signal) {
    if (!hasPlayServices()) return { available: false, needsPlayServices: true };
    try {
      return await client.send("GET", ANDROID_PATH, readAndroidStatus, undefined, { signal });
    } catch (error) {
      // A server from before Android alerts doesn't have the route.
      if (error instanceof ServerError && error.problem === "not-found")
        return { available: false };
      throw error;
    }
  },
  valid: (token, serverKey) =>
    serverKey !== undefined && androidDevice(token)?.vapidPublicKey === serverKey,
  bind: (client, token, signal) =>
    client.send("PUT", ANDROID_PATH, readAndroidStatus, androidDevice(token), { signal }),
  remove: (client, generation, signal) =>
    client.send("DELETE", ANDROID_PATH, readAndroidStatus, { generation }, { signal }),
});

export const readPushPreferences = (client: ServerClient, signal: AbortSignal) =>
  client.send("GET", PREFERENCES_PATH, readPreferencesStatus, undefined, { signal });

export const patchPushPreferences = (
  client: ServerClient,
  patch: PushNotificationPreferencesPatch,
  signal: AbortSignal,
) => client.send("PATCH", PREFERENCES_PATH, readPreferencesStatus, patch, { signal });
