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

export type DeviceKind = "phone" | "tablet" | "computer" | "unknown";

const first = <T extends readonly [RegExp, ...unknown[]]>(
  agent: string,
  rules: readonly T[],
): T | undefined => rules.find(([pattern]) => pattern.test(agent));

/** A browser's user agent as a short name, such as "Edge on Windows", or null when it names neither. */
export function deviceName(userAgent: string): string | null {
  const browser = first(userAgent, BROWSERS)?.[1] ?? null;
  const system = first(userAgent, SYSTEMS)?.[1] ?? null;
  if (browser && system) return `${browser} on ${system}`;
  return browser ?? system;
}

export function deviceKind(userAgent: string | null): DeviceKind {
  if (!userAgent) return "unknown";
  return first(userAgent, SYSTEMS)?.[2] ?? "unknown";
}
