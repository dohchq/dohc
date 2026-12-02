import { canonicalTimeZoneName, isTimeZoneShape, localMinuteInTimeZone } from "./timeZone";

// Web push subscriptions for the browser chat page. A browser installation
// keeps one subscription per server, bound to the signed-in account and the
// browser session that turned it on.

export const PUSH_STATUS_PATH = "/push/status";
export const PUSH_SUBSCRIBE_PATH = "/push/subscribe";
const PUSH_UNSUBSCRIBE_PATH = "/push/unsubscribe";
export const PUSH_PATHS = [PUSH_STATUS_PATH, PUSH_SUBSCRIBE_PATH, PUSH_UNSUBSCRIBE_PATH] as const;

export const PUSH_MAX_REQUEST_BYTES = 4096;
export const PUSH_MAX_RESPONSE_BYTES = 1024;
const PUSH_ENDPOINT_MAX_CHARS = 2048;

const base64url = (length: number) => new RegExp(`^[A-Za-z0-9_-]{${length}}$`, "u");
// 16 random bytes the browser mints once and keeps.
const INSTALLATION_ID = base64url(22);
// An uncompressed P-256 point: 65 bytes.
const P256_POINT = base64url(87);
// The 16-byte authentication secret.
const AUTH_SECRET = base64url(22);
const SHA256_HEX = /^[0-9a-f]{64}$/u;

export function isPushInstallationId(value: unknown): value is string {
  return typeof value === "string" && INSTALLATION_ID.test(value);
}

export function isPushKeyId(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX.test(value);
}

export function isPushP256Point(value: unknown): value is string {
  return typeof value === "string" && P256_POINT.test(value) && value.startsWith("B");
}

export function isPushAuthSecret(value: unknown): value is string {
  return typeof value === "string" && AUTH_SECRET.test(value);
}

/** An HTTPS endpoint in its canonical spelling, without credentials or fragment. */
export function isPushEndpoint(value: unknown): value is string {
  if (typeof value !== "string" || value.length > PUSH_ENDPOINT_MAX_CHARS) return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" && !url.username && !url.password && !url.hash && url.href === value
    );
  } catch {
    return false;
  }
}

/**
 * What the server holds for this installation. `fingerprint` is the
 * lowercase hex SHA-256 of the endpoint's UTF-8 bytes, so the page can match
 * it against its own browser subscription without the server sending one back.
 */
export type PushStatus =
  | { ok: true; available: false }
  | {
      ok: true;
      available: true;
      vapidPublicKey: string;
      vapidKeyId: string;
      enabled: false;
      generation: null;
      fingerprint: null;
    }
  | {
      ok: true;
      available: true;
      vapidPublicKey: string;
      vapidKeyId: string;
      enabled: true;
      generation: number;
      fingerprint: string;
    };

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

/** What the server holds for the calling phone sign-in. It never returns the token. */
export type PushDeviceStatus =
  | { ok: true; available: false }
  | { ok: true; available: true; enabled: false; generation: null }
  | { ok: true; available: true; enabled: true; generation: number };

const STATUS_KEYS = "available,enabled,fingerprint,generation,ok,vapidKeyId,vapidPublicKey";

/** A status exactly as the server sends it; anything else is not one. */
export function isPushStatus(value: unknown): value is PushStatus {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const status = value as Record<string, unknown>;
  const keys = Object.keys(status).sort().join();
  if (status.ok !== true) return false;
  if (status.available === false) return keys === "available,ok";
  if (status.available !== true || keys !== STATUS_KEYS) return false;
  if (!isPushP256Point(status.vapidPublicKey) || !isPushKeyId(status.vapidKeyId)) return false;
  if (status.enabled === false) return status.generation === null && status.fingerprint === null;
  return (
    status.enabled === true &&
    isPushKeyId(status.fingerprint) &&
    Number.isSafeInteger(status.generation) &&
    Number(status.generation) > 0
  );
}
