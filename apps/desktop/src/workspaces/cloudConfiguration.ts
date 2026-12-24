export const MAX_CLOUD_ORIGIN_LENGTH = 2048;

export const DRIVE_SERVER_ORIGIN = "https://drive.dohc.computer";

// Drive goes by its name. Any other server goes by its address, so null.
export function serverDisplayName(origin: string): string | null {
  return origin === DRIVE_SERVER_ORIGIN ? "dohc Drive" : null;
}

// How a message names the server this sign-in syncs with.
export function signedInServerName(credentials: { serverUrl: string; relayUrl?: string }): string {
  return (
    serverDisplayName(new URL(credentials.serverUrl).origin) ??
    new URL(credentials.relayUrl ?? credentials.serverUrl).host
  );
}

export const DRIVE_CONNECTION_FAILED = "Could not connect to dohc Drive.";

// The sign-in is saved, but main failed while changing over to it.
export const SIGN_IN_UNFINISHED =
  "You signed in, but dohc couldn't finish switching to this sign-in. Try again.";

// Copy details can name the step and status without an address, body or device code.
export function driveConnectionError(
  stage: "discovery" | "code" | "token" | "session",
  status?: number,
) {
  const code = `drive-${stage}-${status === undefined ? "network" : `http-${status}`}`;
  return Object.assign(new Error(DRIVE_CONNECTION_FAILED), { code });
}

// The e2e switch that lets a debug engine sync with a plain http server on
// this machine. Without it, every server must use https.
export const INSECURE_LOOPBACK_RELAY_TEST_ENV = "DOHC_E2E_ALLOW_INSECURE_LOOPBACK_RELAY";

export function insecureLoopbackServersForTests(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  return env[INSECURE_LOOPBACK_RELAY_TEST_ENV] === "1";
}

export function isServerDisplayName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 100 &&
    !/[\u0000-\u001f\u007f]/u.test(value)
  );
}

export function canonicalCloudOrigin(
  value: string,
  allowInsecureLoopbackForTests = false,
): string | null {
  const raw = value.trim();
  if (raw.length === 0 || raw.length > MAX_CLOUD_ORIGIN_LENGTH) return null;

  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (
      url.protocol === "http:" &&
      !(allowInsecureLoopbackForTests && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    )
      return null;
    if (!url.hostname) return null;
    if (url.username || url.password || url.search || url.hash) return null;
    if (url.pathname !== "/") return null;
    return url.origin;
  } catch {
    return null;
  }
}
