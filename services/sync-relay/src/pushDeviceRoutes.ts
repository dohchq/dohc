import { readBoundedJson } from "@dohc/service-http";
import { UnauthorizedError, type ResolveAccountSession } from "@dohc/workspace-auth/session";
import {
  isAndroidPushEndpoint,
  isApnsDeviceToken,
  isApnsEnvironment,
  isPushAuthSecret,
  isPushQuietHours,
  PUSH_ANDROID_DEVICES_PATH,
  PUSH_DEVICE_PREFERENCES_PATH,
  PUSH_MAX_REQUEST_BYTES,
  PUSH_NOTIFICATION_CATEGORIES,
  PUSH_PAUSE_MAX_MS,
  PUSH_PAUSE_MIN_MS,
  type AndroidPushDeviceStatus,
  type PushDevicePreferencesStatus,
  type PushDeviceStatus,
  type PushNotificationCategory,
  type PushNotificationPreferencesPatch,
} from "@dohc/workspace-contracts/push-subscriptions";
import { bearerAccountSession } from "./accountWorkspaceRoutes";
import { badRequest, notFound, relayError, RelayError } from "./errors";
import { isP256PublicKey, type AndroidPushConfig, type ApnsConfig } from "./pushConfig";
import { parseWorkspaceId } from "./requestInputs";
import type { SyncRelayStorage } from "./storage";

const cacheHeaders = { "cache-control": "private, no-store" };
const DEVICE_BODY_KEYS = new Map<string, string | null>([
  ["GET", null],
  ["PUT", "environment,token"],
  ["DELETE", "generation"],
]);
const ANDROID_BODY_KEYS = new Map(DEVICE_BODY_KEYS).set(
  "PUT",
  "auth,endpoint,p256dh,vapidPublicKey",
);
const PREFERENCES_PATCH_KEYS: ReadonlySet<string> = new Set([
  "categories",
  "showPreviews",
  "sound",
  "pauseForMs",
  "quietHours",
  "workspaceMute",
]);
const CATEGORY_KEYS: ReadonlySet<string> = new Set(PUSH_NOTIFICATION_CATEGORIES);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

function parsePreferencesPatch(body: Record<string, unknown>): PushNotificationPreferencesPatch {
  const keys = Object.keys(body);
  if (keys.length === 0 || keys.some((key) => !PREFERENCES_PATCH_KEYS.has(key)))
    throw badRequest("invalid request");
  const patch: Mutable<PushNotificationPreferencesPatch> = {};
  if ("categories" in body) {
    if (!isPlainObject(body.categories)) throw badRequest("categories is invalid");
    const catKeys = Object.keys(body.categories);
    if (catKeys.length === 0 || catKeys.some((key) => !CATEGORY_KEYS.has(key)))
      throw badRequest("categories is invalid");
    const categories: Partial<Record<PushNotificationCategory, boolean>> = {};
    for (const key of catKeys) {
      const value = body.categories[key];
      if (typeof value !== "boolean") throw badRequest("categories is invalid");
      categories[key as PushNotificationCategory] = value;
    }
    patch.categories = categories;
  }
  if ("showPreviews" in body) {
    if (typeof body.showPreviews !== "boolean") throw badRequest("showPreviews is invalid");
    patch.showPreviews = body.showPreviews;
  }
  if ("sound" in body) {
    if (typeof body.sound !== "boolean") throw badRequest("sound is invalid");
    patch.sound = body.sound;
  }
  if ("pauseForMs" in body) {
    const value = body.pauseForMs;
    if (
      value !== null &&
      (typeof value !== "number" ||
        !Number.isSafeInteger(value) ||
        value < PUSH_PAUSE_MIN_MS ||
        value > PUSH_PAUSE_MAX_MS)
    )
      throw badRequest("pauseForMs is invalid");
    patch.pauseForMs = value;
  }
  if ("quietHours" in body) {
    const value = body.quietHours;
    if (value !== null && !isPushQuietHours(value)) throw badRequest("quietHours is invalid");
    patch.quietHours = value;
  }
  if ("workspaceMute" in body) {
    const value = body.workspaceMute;
    if (
      !isPlainObject(value) ||
      Object.keys(value).sort().join() !== "muted,workspaceId" ||
      typeof value.workspaceId !== "string" ||
      value.workspaceId.length === 0 ||
      value.workspaceId.length > 256 ||
      typeof value.muted !== "boolean"
    )
      throw badRequest("workspaceMute is invalid");
    patch.workspaceMute = { workspaceId: value.workspaceId, muted: value.muted };
  }
  return patch;
}

/**
 * Status, upsert, and removal of the calling phone sign-in's native binding,
 * plus account-wide phone alert preferences. Only a phone's Bearer session
 * reaches them: a cookie, a computer, or a browser gets 404.
 */
export function createPushDeviceRoutes(options: {
  storage: SyncRelayStorage;
  resolveAccountSession: ResolveAccountSession;
  apns: ApnsConfig | undefined;
  android: AndroidPushConfig | undefined;
  nowMs: () => number;
}) {
  const { storage, apns, android } = options;
  const sendsPhoneAlerts = Boolean(apns || android);

  const readJsonBody = async (request: Request): Promise<Record<string, unknown>> => {
    if (
      request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
      "application/json"
    )
      throw badRequest("invalid request");
    let value: unknown;
    try {
      value = await readBoundedJson(request, PUSH_MAX_REQUEST_BYTES, request.signal);
    } catch (error) {
      if (request.signal.aborted) throw error;
      throw error instanceof RangeError
        ? relayError("payload_too_large")
        : badRequest("invalid request");
    }
    if (!isPlainObject(value)) throw badRequest("invalid request");
    return value;
  };

  const statusFor = (userId: string, sessionId: string, nowMs: number): PushDeviceStatus => {
    if (!apns) return { ok: true, available: false };
    const row = storage.readPushDevice({ userId, sessionId, nowMs });
    return row
      ? { ok: true, available: true, enabled: true, generation: row.generation }
      : { ok: true, available: true, enabled: false, generation: null };
  };

  const androidStatusFor = (
    userId: string,
    sessionId: string,
    nowMs: number,
  ): AndroidPushDeviceStatus => {
    if (!android) return { ok: true, available: false };
    const { keyId, publicKey: vapidPublicKey } = android;
    const row = storage.readAndroidPushDevice({ userId, sessionId, vapidKeyId: keyId, nowMs });
    return row
      ? { ok: true, available: true, enabled: true, generation: row.generation, vapidPublicKey }
      : { ok: true, available: true, enabled: false, generation: null, vapidPublicKey };
  };

  const preferencesFor = (userId: string, nowMs: number): PushDevicePreferencesStatus => {
    if (!sendsPhoneAlerts) return { ok: true, available: false };
    return {
      ok: true,
      available: true,
      preferences: storage.readPushNotificationPreferences(userId, nowMs),
      serverNowMs: nowMs,
    };
  };

  const respondToPreferences = async (request: Request): Promise<Response> => {
    if (request.method !== "GET" && request.method !== "PATCH")
      throw relayError("method_not_allowed");
    const patch =
      request.method === "PATCH" ? parsePreferencesPatch(await readJsonBody(request)) : null;
    const session = await bearerAccountSession(storage, options.resolveAccountSession, request);
    if (session.clientKind !== "phone") throw notFound();
    const nowMs = options.nowMs();
    if (session.expiresAtMs <= nowMs) throw new UnauthorizedError();
    if (patch !== null) {
      if (!sendsPhoneAlerts)
        throw new RelayError("conflict", "alerts are not set up on this server");
      let validatedPatch = patch;
      if (patch.workspaceMute !== undefined) {
        let workspaceId: string;
        try {
          workspaceId = parseWorkspaceId(patch.workspaceMute.workspaceId);
        } catch {
          throw notFound();
        }
        validatedPatch = {
          ...patch,
          workspaceMute: { workspaceId, muted: patch.workspaceMute.muted },
        };
      }
      const preferences = storage.updatePushNotificationPreferences({
        userId: session.userId,
        sessionId: session.sessionId,
        patch: validatedPatch,
        nowMs,
      });
      return Response.json(
        {
          ok: true,
          available: true,
          preferences,
          serverNowMs: nowMs,
        } satisfies PushDevicePreferencesStatus,
        { headers: cacheHeaders },
      );
    }
    return Response.json(preferencesFor(session.userId, nowMs), { headers: cacheHeaders });
  };

  return async function respondToPushDevices(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.search) throw badRequest("invalid request");
    if (url.pathname === `/sync${PUSH_DEVICE_PREFERENCES_PATH}`)
      return await respondToPreferences(request);
    const forAndroid = url.pathname === `/sync${PUSH_ANDROID_DEVICES_PATH}`;
    const keys = (forAndroid ? ANDROID_BODY_KEYS : DEVICE_BODY_KEYS).get(request.method);
    if (keys === undefined) throw relayError("method_not_allowed");
    const input: Record<string, unknown> =
      keys === null
        ? {}
        : await readJsonBody(request).then((body) => {
            if (Object.keys(body).sort().join() !== keys) throw badRequest("invalid request");
            return body;
          });
    const session = await bearerAccountSession(storage, options.resolveAccountSession, request);
    if (session.clientKind !== "phone") throw notFound();
    const nowMs = options.nowMs();
    if (session.expiresAtMs <= nowMs) throw new UnauthorizedError();
    const { userId, sessionId } = session;
    if (request.method === "PUT" && forAndroid) {
      if (!android) throw new RelayError("conflict", "alerts are not set up on this server");
      const { endpoint, p256dh, auth, vapidPublicKey } = input;
      if (!isAndroidPushEndpoint(endpoint)) throw badRequest("endpoint is invalid");
      if (!isP256PublicKey(p256dh)) throw badRequest("p256dh is invalid");
      if (!isPushAuthSecret(auth)) throw badRequest("auth is invalid");
      // The phone reads the key again and registers with the new one.
      if (vapidPublicKey !== android.publicKey)
        throw new RelayError("conflict", "this server's push key has changed");
      storage.bindAndroidPushDevice({
        userId,
        sessionId,
        sessionExpiresAtMs: session.expiresAtMs,
        endpoint,
        p256dh,
        auth,
        vapidKeyId: android.keyId,
        ...(session.displayName === undefined ? {} : { accountName: session.displayName }),
        nowMs,
      });
    } else if (request.method === "PUT") {
      if (!apns) throw new RelayError("conflict", "alerts are not set up on this server");
      const { token, environment } = input;
      if (!isApnsEnvironment(environment) || !apns.environments.has(environment))
        throw badRequest("environment is invalid");
      if (!isApnsDeviceToken(token)) throw badRequest("token is invalid");
      storage.bindPushDevice({
        userId: session.userId,
        sessionId: session.sessionId,
        sessionExpiresAtMs: session.expiresAtMs,
        token,
        environment,
        topic: apns.topic,
        ...(session.displayName === undefined ? {} : { accountName: session.displayName }),
        nowMs,
      });
    } else if (request.method === "DELETE") {
      const { generation } = input;
      if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1)
        throw badRequest("generation is invalid");
      if (forAndroid) storage.removeAndroidPushDevice({ userId, sessionId, generation });
      else storage.removePushDevice({ userId, sessionId, generation });
    }
    return Response.json((forAndroid ? androidStatusFor : statusFor)(userId, sessionId, nowMs), {
      headers: cacheHeaders,
    });
  };
}
