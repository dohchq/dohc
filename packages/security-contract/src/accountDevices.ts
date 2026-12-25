import { isRecord } from "@dohc/workspace-core/records";

// A signed-in browser's list of the devices its account is signed in on, and removing one. Only share-web asks the
// relay, for the browser signed in with the account cookie.

/** POST {} → BrowserAccountDevices. */
export const BROWSER_ACCOUNT_DEVICES_ROUTE = "/sync/live/named-account-devices";
/** POST { sessionId } → BrowserAccountDeviceRemoved. The ID rides in the body, so no address or log carries it. */
export const BROWSER_ACCOUNT_DEVICE_REMOVE_ROUTE = "/sync/live/named-account-devices/remove";

export interface BrowserAccountDevice {
  /** Names the sign-in. It is not the session's token, and signs nothing in. */
  sessionId: string;
  createdAtMs: number;
  /** The user agent it signed in with, cut short. Only a label. */
  client: string | null;
  /** What signed in, as the server recorded it. */
  kind: "phone" | "desktop" | "browser" | null;
  /** The browser that asked. */
  current: boolean;
}

/** Both answers name their account, so a page opened by one account never shows another's. */
export interface BrowserAccountDevices {
  ok: true;
  accountId: string;
  sessions: BrowserAccountDevice[];
}
export interface BrowserAccountDeviceRemoved {
  ok: true;
  accountId: string;
  sessionId: string;
}

export function isAccountSessionId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

const isKind = (value: unknown): value is NonNullable<BrowserAccountDevice["kind"]> =>
  value === "phone" || value === "desktop" || value === "browser";

/** Reads the list, keeping only the fields above. One row it can't read refuses the whole list. */
export function parseBrowserAccountDevices(value: unknown): BrowserAccountDevices | null {
  if (
    !isRecord(value) ||
    value.ok !== true ||
    typeof value.accountId !== "string" ||
    !Array.isArray(value.sessions)
  )
    return null;
  const sessions: BrowserAccountDevice[] = [];
  for (const row of value.sessions) {
    if (
      !isRecord(row) ||
      !isAccountSessionId(row.sessionId) ||
      typeof row.createdAtMs !== "number" ||
      !Number.isFinite(row.createdAtMs) ||
      (row.client !== null && typeof row.client !== "string") ||
      typeof row.current !== "boolean"
    )
      return null;
    sessions.push({
      sessionId: row.sessionId,
      createdAtMs: row.createdAtMs,
      client: row.client,
      kind: isKind(row.kind) ? row.kind : null,
      current: row.current,
    });
  }
  return { ok: true, accountId: value.accountId, sessions };
}

export function parseBrowserAccountDeviceRemoved(
  value: unknown,
): BrowserAccountDeviceRemoved | null {
  return isRecord(value) &&
    value.ok === true &&
    typeof value.accountId === "string" &&
    isAccountSessionId(value.sessionId)
    ? { ok: true, accountId: value.accountId, sessionId: value.sessionId }
    : null;
}
