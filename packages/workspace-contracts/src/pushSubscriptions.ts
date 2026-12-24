import { canonicalTimeZoneName, isTimeZoneShape, localMinuteInTimeZone } from "./timeZone";

export const PUSH_MAX_REQUEST_BYTES = 4096;

// An uncompressed P-256 point, 65 bytes in base64url, as a VAPID public key is written.
const P256_POINT = /^[A-Za-z0-9_-]{87}$/u;

export function isPushP256Point(value: unknown): value is string {
  return typeof value === "string" && P256_POINT.test(value) && value.startsWith("B");
}

// Native alerts for the phone. Each phone sign-in holds at most one binding,
// so the session is the only key: status (GET), upsert (PUT `{token,
// environment}`), and removal (DELETE `{generation}`).
export const PUSH_DEVICES_PATH = "/push/devices";
export const PUSH_DEVICE_PREFERENCES_PATH = "/push/devices/preferences";
export const PUSH_PAUSE_MIN_MS = 60_000;
export const PUSH_PAUSE_MAX_MS = 31 * 86_400_000;

export const PUSH_NOTIFICATION_CATEGORIES = ["mention", "dm", "reply", "agent"] as const;
export type PushNotificationCategory = (typeof PUSH_NOTIFICATION_CATEGORIES)[number];

interface PushNotificationCategories {
  readonly mention: boolean;
  readonly dm: boolean;
  readonly reply: boolean;
  readonly agent: boolean;
}

export interface PushQuietHours {
  readonly startMinute: number;
  readonly endMinute: number;
  readonly timeZone: string;
}

export interface PushNotificationPreferences {
  readonly categories: PushNotificationCategories;
  readonly showPreviews: boolean;
  readonly sound: boolean;
  readonly pausedUntilMs: number | null;
  readonly quietHours: PushQuietHours | null;
  readonly mutedWorkspaceIds: readonly string[];
}

interface PushWorkspaceMutePatch {
  readonly workspaceId: string;
  readonly muted: boolean;
}

export interface PushNotificationPreferencesPatch {
  readonly categories?: Partial<PushNotificationCategories>;
  readonly showPreviews?: boolean;
  readonly sound?: boolean;
  readonly pauseForMs?: number | null;
  readonly quietHours?: PushQuietHours | null;
  readonly workspaceMute?: PushWorkspaceMutePatch;
}

export const DEFAULT_PUSH_NOTIFICATION_PREFERENCES: PushNotificationPreferences = {
  categories: { mention: true, dm: true, reply: true, agent: true },
  showPreviews: true,
  sound: true,
  pausedUntilMs: null,
  quietHours: null,
  mutedWorkspaceIds: [],
};

export type PushDevicePreferencesStatus =
  | { readonly ok: true; readonly available: false }
  | {
      readonly ok: true;
      readonly available: true;
      readonly preferences: PushNotificationPreferences;
      readonly serverNowMs: number;
    };

export { canonicalTimeZoneName, isTimeZoneShape };

const isMinuteOfDay = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 1439;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function isPushQuietHours(value: unknown): value is PushQuietHours {
  if (!isRecord(value)) return false;
  if (Object.keys(value).sort().join() !== "endMinute,startMinute,timeZone") return false;
  return (
    isMinuteOfDay(value.startMinute) &&
    isMinuteOfDay(value.endMinute) &&
    value.startMinute !== value.endMinute &&
    isTimeZoneShape(value.timeZone)
  );
}

function isPushNotificationPreferences(value: unknown): value is PushNotificationPreferences {
  if (!isRecord(value)) return false;
  if (
    Object.keys(value).sort().join() !==
    "categories,mutedWorkspaceIds,pausedUntilMs,quietHours,showPreviews,sound"
  )
    return false;
  if (!isRecord(value.categories)) return false;
  if (Object.keys(value.categories).sort().join() !== "agent,dm,mention,reply") return false;
  for (const key of PUSH_NOTIFICATION_CATEGORIES) {
    if (typeof value.categories[key] !== "boolean") return false;
  }
  if (typeof value.showPreviews !== "boolean" || typeof value.sound !== "boolean") return false;
  if (
    value.pausedUntilMs !== null &&
    (typeof value.pausedUntilMs !== "number" ||
      !Number.isSafeInteger(value.pausedUntilMs) ||
      value.pausedUntilMs < 0)
  )
    return false;
  if (value.quietHours !== null && !isPushQuietHours(value.quietHours)) return false;
  if (!Array.isArray(value.mutedWorkspaceIds)) return false;
  return value.mutedWorkspaceIds.every(
    (id) => typeof id === "string" && id.length > 0 && id.length <= 256,
  );
}

export function isPushDevicePreferencesStatus(
  value: unknown,
): value is PushDevicePreferencesStatus {
  if (!isRecord(value) || value.ok !== true) return false;
  const keys = Object.keys(value).sort().join();
  if (value.available === false) return keys === "available,ok";
  return (
    value.available === true &&
    keys === "available,ok,preferences,serverNowMs" &&
    typeof value.serverNowMs === "number" &&
    Number.isSafeInteger(value.serverNowMs) &&
    value.serverNowMs >= 0 &&
    isPushNotificationPreferences(value.preferences)
  );
}

export function isInQuietHours(quietHours: PushQuietHours | null, nowMs: number): boolean {
  if (!quietHours) return false;
  const minute = localMinuteInTimeZone(quietHours.timeZone, nowMs);
  if (minute === null) return false;
  return quietHours.startMinute < quietHours.endMinute
    ? minute >= quietHours.startMinute && minute < quietHours.endMinute
    : minute >= quietHours.startMinute || minute < quietHours.endMinute;
}

export function isPushAlertMuted(
  preferences: Pick<PushNotificationPreferences, "pausedUntilMs" | "quietHours">,
  nowMs: number,
): boolean {
  if (preferences.pausedUntilMs !== null && preferences.pausedUntilMs > nowMs) return true;
  return isInQuietHours(preferences.quietHours, nowMs);
}

export function nextQuietHoursChangeMs(
  quietHours: PushQuietHours | null,
  nowMs: number,
): number | null {
  if (!quietHours || !Number.isFinite(nowMs)) return null;
  return Math.floor(nowMs / 60_000) * 60_000 + 60_000;
}

const APNS_ENVIRONMENTS = ["sandbox", "production"] as const;
export type ApnsEnvironment = (typeof APNS_ENVIRONMENTS)[number];

export function isApnsEnvironment(value: unknown): value is ApnsEnvironment {
  return typeof value === "string" && (APNS_ENVIRONMENTS as readonly string[]).includes(value);
}

// An APNs device token in lowercase hex: 32 to 100 bytes.
const APNS_TOKEN = /^(?:[0-9a-f]{2}){32,100}$/u;

export function isApnsDeviceToken(value: unknown): value is string {
  return typeof value === "string" && APNS_TOKEN.test(value);
}

// Alerts for the Android app, which Google's push service carries as Web Push. The routes are the iPhone's, with the
// push address and its keys in place of a token: PUT `{endpoint, p256dh, auth, vapidPublicKey}`.
export const PUSH_ANDROID_DEVICES_PATH = "/push/android-devices";

// The only place the server sends an Android alert, whatever address a phone names.
const ANDROID_PUSH_ENDPOINT =
  /^https:\/\/fcm\.googleapis\.com\/fcm\/send\/[A-Za-z0-9:_-]{20,1024}$/u;
// 16 bytes in base64url, whose last character holds only two bits.
const PUSH_AUTH_SECRET = /^[A-Za-z0-9_-]{21}[AQgw]$/u;

export interface AndroidPushDevice {
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
  /** The server key the phone made this address with. Google refuses alerts signed by any other. */
  readonly vapidPublicKey: string;
}

export function isAndroidPushEndpoint(value: unknown): value is string {
  return typeof value === "string" && ANDROID_PUSH_ENDPOINT.test(value);
}

export function isPushAuthSecret(value: unknown): value is string {
  return typeof value === "string" && PUSH_AUTH_SECRET.test(value);
}

/** What the server holds for the calling Android sign-in, and the key to register with. It never returns the address. */
export type AndroidPushDeviceStatus =
  | { ok: true; available: false }
  | {
      ok: true;
      available: true;
      enabled: false;
      generation: null;
      vapidPublicKey: string;
    }
  | {
      ok: true;
      available: true;
      enabled: true;
      generation: number;
      vapidPublicKey: string;
    };

/** What the server holds for the calling phone sign-in. It never returns the token. */
export type PushDeviceStatus =
  | { ok: true; available: false }
  | { ok: true; available: true; enabled: false; generation: null }
  | { ok: true; available: true; enabled: true; generation: number };
