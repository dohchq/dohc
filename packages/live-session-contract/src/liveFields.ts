export const LIVE_UPDATE_IDENTIFIER_MAX_BYTES = 512;

export function exactRecord(
  value: unknown,
  name: string,
  fields: readonly string[],
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object.`);
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== fields.length || keys.some((key) => !fields.includes(key))) {
    throw new TypeError(`${name} must contain exactly its defined fields.`);
  }
  return record;
}

export function parseLiveUpdateIdentifier(value: unknown, name = "live-update identifier"): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`${name} must be a non-empty string.`);
  }
  if (/[\ud800-\udfff]/u.test(value)) {
    throw new TypeError(`${name} must contain well-formed UTF-16.`);
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new TypeError(`${name} must not contain ASCII control characters.`);
  }
  if (new TextEncoder().encode(value).byteLength > LIVE_UPDATE_IDENTIFIER_MAX_BYTES) {
    throw new TypeError(`${name} must be at most 512 UTF-8 bytes.`);
  }
  return value;
}
