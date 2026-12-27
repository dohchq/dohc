import { readBoundedJson } from "@dohc/service-http";
import { asRecord, RESERVED_WORKSPACE_IDS } from "@dohc/workspace-core";
import { SHA256_HEX_PATTERN } from "@dohc/security-contract/wire-patterns";
import {
  MAX_LOG_PAGE_SIZE,
  MAX_SHARE_ID_CHARS,
  MAX_DISCUSSION_ACTIVITY_HOLD_MS,
} from "./wireLimits";
import { badRequest, notFound, relayError } from "./errors";

// A request path's segments as the relay routes them: empty segments
// dropped and each one decoded. Throws a URIError for a malformed escape.
export function relayPathSegments(pathname: string): string[] {
  return pathname.split("/").filter(Boolean).map(decodeURIComponent);
}

/** Service host routes keep empty segments and treat a malformed escape as an unknown path. */
export function decodeServiceHostSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw notFound();
  }
}

export async function readRequestJson(
  request: Request,
  maxBytes: number | undefined,
  invalid = "request body must be valid JSON",
): Promise<unknown> {
  try {
    return maxBytes === undefined
      ? await request.json()
      : await readBoundedJson(request, maxBytes, request.signal);
  } catch (error) {
    if (maxBytes !== undefined && error instanceof RangeError)
      throw relayError("payload_too_large");
    throw badRequest(invalid);
  }
}

export async function readJsonObject(
  request: Request,
  maxBytes?: number,
): Promise<Record<string, unknown>> {
  const value = await readRequestJson(request, maxBytes);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw badRequest("request body must be a JSON object");
  }
  return value as Record<string, unknown>;
}

// C0 controls (including NUL) and DEL. Rejected in every parsed string field:
// the presence scope key joins workspaceId/topic with NUL separators, so an
// embedded NUL in one component could collide with a different workspace's
// scope (workspace "a" + topic "b\0c" vs workspace "a\0b" + topic "c") and
// leak presence across tenants. Refusing control characters at the parse
// boundary makes the composite keys unambiguous.
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u;

export function parseString(value: unknown, name: string, maxChars: number): string {
  if (typeof value !== "string" || !value.trim() || value !== value.trim()) {
    throw badRequest(`${name} must be a non-empty trimmed string`);
  }
  if (value.length > maxChars) throw badRequest(`${name} is too long`);
  if (CONTROL_CHARS.test(value)) {
    throw badRequest(`${name} must not contain control characters`);
  }
  return value;
}

export function parseCursor(value: string | null): number {
  if (value === null || value === "") return 0;
  const cursor = Number(value);
  if (!Number.isInteger(cursor) || cursor < 0)
    throw badRequest("since must be a non-negative integer");
  return cursor;
}

const CURSOR_MAX_CHARS = 1_024;
const MAX_WORKSPACE_ID_CHARS = 256;

type CursorField = "id" | "messageId" | "ms";

// An opaque page cursor: base64url JSON with a version and the named fields,
// nothing more. Ids are share-id shaped, message ids are bounded text, and
// times are non-negative safe integers.
export function cursorCodec<Cursor extends object>(
  fields: { [Key in keyof Cursor]: CursorField },
  label: string,
): {
  encode: (cursor: Cursor) => string;
  decode: (value: string | null) => Cursor | undefined;
} {
  const names = Object.keys(fields).sort();
  const expectedKeys = [...names, "version"].sort().join("\0");
  return {
    encode: (cursor) =>
      Buffer.from(JSON.stringify({ version: 1, ...cursor }), "utf8").toString("base64url"),
    decode: (value) => {
      if (value === null) return undefined;
      const invalid = () => badRequest(`${label} is invalid`);
      if (
        value.length === 0 ||
        value.length > CURSOR_MAX_CHARS ||
        !/^[A-Za-z0-9_-]+$/u.test(value)
      ) {
        throw invalid();
      }
      let decoded: unknown;
      try {
        decoded = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
      } catch {
        throw invalid();
      }
      const row = asRecord(decoded);
      if (!row || Object.keys(row).sort().join("\0") !== expectedKeys || row.version !== 1) {
        throw invalid();
      }
      const cursor: Record<string, string | number> = {};
      for (const name of names) {
        const field = row[name];
        const kind = fields[name as keyof Cursor];
        if (kind === "ms") {
          if (!Number.isSafeInteger(field) || Number(field) < 0) throw invalid();
          cursor[name] = Number(field);
        } else if (kind === "messageId") {
          if (typeof field !== "string" || field.length === 0 || field.length > 512) {
            throw invalid();
          }
          cursor[name] = field;
        } else {
          if (!isShareId(field)) throw invalid();
          cursor[name] = field;
        }
      }
      return cursor as unknown as Cursor;
    },
  };
}

export function parseWorkspaceId(value: unknown): string {
  const workspaceId = parseString(value, "workspaceId", MAX_WORKSPACE_ID_CHARS);
  // The relay's own route namespaces take precedence over workspace routes.
  // Refuse those IDs before accepting a workspace claim.
  if (RESERVED_WORKSPACE_IDS.includes(workspaceId)) throw badRequest("workspaceId is reserved");
  return workspaceId;
}

// Account routes treat an invalid workspace like one the caller does not own.
export function workspaceIdOrNotFound(value: unknown): string {
  try {
    return parseWorkspaceId(value);
  } catch {
    throw notFound();
  }
}

const DEFAULT_LOG_PAGE_SIZE = 100;

export function parseLimit(value: string | null): number {
  if (value === null || value === "") return DEFAULT_LOG_PAGE_SIZE;
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1) throw badRequest("limit must be a positive integer");
  return Math.min(limit, MAX_LOG_PAGE_SIZE);
}

export function assertSha256(value: string): void {
  if (!SHA256_HEX_PATTERN.test(value))
    throw badRequest("sha256 must be 64 lowercase hex characters");
}

export function isShareId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= MAX_SHARE_ID_CHARS &&
    /^[a-z0-9][a-z0-9-]*$/u.test(value)
  );
}

export function parseShareId(value: string | undefined): string {
  if (!isShareId(value)) throw notFound();
  return value;
}

export function parseLinkLogHold(value: string | null): number {
  if (value === null) return 0;
  if (!/^(?:0|[1-9]\d*)$/u.test(value)) {
    throw badRequest("hold must be a non-negative integer");
  }
  const hold = Number(value);
  if (!Number.isSafeInteger(hold) || hold < 0 || hold > MAX_DISCUSSION_ACTIVITY_HOLD_MS) {
    throw badRequest(
      `hold must be a non-negative integer no greater than ${String(MAX_DISCUSSION_ACTIVITY_HOLD_MS)}`,
    );
  }
  return hold;
}
