// Names for an account's signed-in devices, the same on every surface.

/** What signed in, as the server recorded it. */
export type SignInKind = "phone" | "desktop" | "browser";
export type DeviceKind = "phone" | "tablet" | "computer" | "unknown";

/** One sign-in as the server lists it. */
export interface SignedInDevice {
  /** The user agent it signed in with, or null when it sent none. Only a label: anyone can send any. */
  readonly client: string | null;
  /** Null from a server older than this field. */
  readonly kind: SignInKind | null;
}

// The time tells two sign-ins of one kind of device apart.
export const signedInAt = (ms: number) =>
  new Date(ms).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

const BROWSERS: readonly (readonly [RegExp, string])[] = [
  [/\bEdg(?:A|iOS)?\//, "Edge"],
  [/\b(?:OPR|Opera)\//, "Opera"],
  [/\b(?:Firefox|FxiOS)\//, "Firefox"],
  [/\b(?:Chrome|CriOS)\//, "Chrome"],
  [/\bVersion\/[\d.]+.*\bSafari\//, "Safari"],
];

const SYSTEMS: readonly (readonly [RegExp, string, DeviceKind])[] = [
  [/\biPhone\b/, "iPhone", "phone"],
  [/\biPad\b/, "iPad", "tablet"],
  [/\bAndroid\b/, "Android", "phone"],
  [/\bCrOS\b/, "ChromeOS", "computer"],
  [/\bWindows\b/, "Windows", "computer"],
  [/\bMac OS X\b|\bMacintosh\b|\bMac\b/, "macOS", "computer"],
  [/\bLinux\b/, "Linux", "computer"],
];

const first = <T extends readonly [RegExp, ...unknown[]]>(
  agent: string | null,
  rules: readonly T[],
): T | undefined => (agent ? rules.find(([pattern]) => pattern.test(agent)) : undefined);

// The user agent only fills in what the recorded kind leaves open, so a phone's sign-in never reads as a computer.
function systemOf({ client, kind }: SignedInDevice) {
  const system = first(client, SYSTEMS);
  if (!system || kind === null || kind === "browser") return system;
  return (system[2] === "computer") === (kind === "desktop") ? system : undefined;
}

/** Such as "dohc on iPhone" or "Edge on Windows". */
export function deviceName(device: SignedInDevice): string {
  const system = systemOf(device)?.[1];
  if (device.kind === "phone") return `dohc on ${system ?? "a phone"}`;
  if (device.kind === "desktop") return `dohc on ${system ?? "a computer"}`;
  const browser = first(device.client, BROWSERS)?.[1];
  if (device.kind === "browser" || browser) {
    const name = browser ?? "Web browser";
    return system ? `${name} on ${system}` : name;
  }
  return system ?? "Unknown device";
}

export function deviceKind(device: SignedInDevice): DeviceKind {
  const system = systemOf(device);
  if (system) return system[2];
  if (device.kind === "phone") return "phone";
  return device.kind === "desktop" ? "computer" : "unknown";
}

/** The user agent dohc's own apps sign in with: the app and its system, and nothing that names a person or device. */
export function signInUserAgent(
  app: "dohc-phone" | "dohc-desktop",
  system: "iPhone" | "iPad" | "Android" | "Windows" | "Mac" | "Linux" | null,
): string {
  return system ? `${app} (${system})` : app;
}
