export const MAX_DISCUSSION_ACTIVITY_HOLD_MS = 30_000;
export const MAX_NAMED_CHAT_FOLLOW_REQUESTS = 4_096;

export const SHARE_DISCUSSION_BODY_CODE_POINT_LIMIT = 2_000;
export const SHARE_DISCUSSION_BODY_INPUT_BYTE_LIMIT = 8_000;
export const SHARE_DISCUSSION_NAME_CODE_POINT_LIMIT = 40;
export const SHARE_DISCUSSION_NAME_BYTE_LIMIT = 160;

type ShareDiscussionDisplayNameNormalization =
  | { ok: true; value: string }
  | { ok: false; reason: "too-long" | "empty" };

const SHARE_DISCUSSION_NAME_REMOVALS = /[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

function exceedsCodePoints(value: string, limit: number): boolean {
  let count = 0;
  for (const _point of value) if (++count > limit) return true;
  return false;
}

export function normalizeShareDiscussionBody(value: unknown): string | null {
  if (
    typeof value !== "string" ||
    value.includes("\u0000") ||
    value.length > SHARE_DISCUSSION_BODY_INPUT_BYTE_LIMIT ||
    new TextEncoder().encode(value).length > SHARE_DISCUSSION_BODY_INPUT_BYTE_LIMIT
  ) {
    return null;
  }

  const normalized = value.normalize("NFC");
  if (
    normalized.length === 0 ||
    exceedsCodePoints(normalized, SHARE_DISCUSSION_BODY_CODE_POINT_LIMIT)
  ) {
    return null;
  }
  return normalized;
}

export function normalizeShareDiscussionDisplayName(
  value: unknown,
): ShareDiscussionDisplayNameNormalization {
  if (typeof value !== "string") return { ok: false, reason: "empty" };

  const normalized = value
    .normalize("NFC")
    .replace(SHARE_DISCUSSION_NAME_REMOVALS, "")
    .trim()
    .replace(/\s+/gu, " ");
  if (normalized.length === 0) return { ok: false, reason: "empty" };
  if (exceedsCodePoints(normalized, SHARE_DISCUSSION_NAME_CODE_POINT_LIMIT)) {
    return { ok: false, reason: "too-long" };
  }
  return { ok: true, value: normalized };
}

/** An account's name as a server shows it, normalized, or null when it has none to show. */
export function accountDisplayNameOf(value: unknown): string | null {
  const normalized = normalizeShareDiscussionDisplayName(value);
  return normalized.ok ? normalized.value : null;
}
