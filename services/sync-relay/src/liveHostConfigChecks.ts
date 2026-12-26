import { realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

const MAX_INT32 = 2_147_483_647;

export function isConfigInteger(value: unknown, minimum = 1, maximum = MAX_INT32): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    !(value < minimum || value > maximum)
  );
}

export function liveHostConfigChecks(host: "device delivery" | "service host") {
  const maxLimit = host === "device delivery" ? MAX_INT32 : Number.MAX_SAFE_INTEGER;

  function record(
    value: unknown,
    keys: string[],
    optional: string[] = [],
  ): Record<string, unknown> {
    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      keys.some((key) => !Object.hasOwn(value, key)) ||
      Object.keys(value).some((key) => !keys.includes(key) && !optional.includes(key))
    )
      throw new TypeError(`Invalid ${host} configuration.`);
    return value as Record<string, unknown>;
  }

  function integer(value: unknown, minimum = 1, maximum = maxLimit): number {
    if (!isConfigInteger(value, minimum, maximum)) throw new TypeError(`Invalid ${host} limit.`);
    return value;
  }

  function path(value: unknown, directory: boolean): string {
    if (typeof value !== "string" || !isAbsolute(value) || resolve(value) !== value)
      throw new TypeError(
        host === "device delivery"
          ? "Device delivery paths must be canonical and absolute."
          : "Service host paths must be absolute and canonical.",
      );
    const actual = realpathSync(value);
    if (
      (process.platform === "win32"
        ? actual.toLowerCase() !== value.toLowerCase()
        : actual !== value) ||
      (directory ? !statSync(value).isDirectory() : !statSync(value).isFile())
    )
      throw new TypeError(`Invalid ${host} path.`);
    return value;
  }

  return { record, integer, path };
}
