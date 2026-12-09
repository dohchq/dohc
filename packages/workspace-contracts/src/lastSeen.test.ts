import { describe, expect, it } from "vitest";
import {
  LAST_SEEN_MAX_KEY_CHARS,
  LAST_SEEN_MAX_OBJECTS,
  LAST_SEEN_MAX_SERIALIZED_BYTES,
  compactLastSeenCursor,
  cursorsEqual,
  effectiveSeenAt,
  isValidLastSeenKey,
  lastSeenAppKey,
  lastSeenCollectionKey,
  lastSeenDatasetKey,
  lastSeenFileKey,
  markObjectSeen,
  markWorkspaceSeen,
  mergeLastSeenCursors,
  parseWorkspaceLastSeenCursor,
  serializedCursorBytes,
} from "./lastSeen";

describe("workspace last-seen cursor contract", () => {
  it("validates canonical prefixes and rejects control chars or prototype keys", () => {
    expect(isValidLastSeenKey(lastSeenFileKey("notes/plan.md"))).toBe(true);
    expect(isValidLastSeenKey(lastSeenAppKey("apps/budget"))).toBe(true);
    expect(isValidLastSeenKey(lastSeenCollectionKey("tasks"))).toBe(true);
    expect(isValidLastSeenKey(lastSeenDatasetKey("11111111-1111-4111-8111-111111111111"))).toBe(
      true,
    );

    expect(isValidLastSeenKey("")).toBe(false);
    expect(isValidLastSeenKey("file:")).toBe(false);
    expect(isValidLastSeenKey("unknown:foo")).toBe(false);
    expect(isValidLastSeenKey("__proto__")).toBe(false);
    expect(isValidLastSeenKey("constructor")).toBe(false);
    expect(isValidLastSeenKey("file:bad\npath.md")).toBe(false);
    expect(isValidLastSeenKey(lastSeenFileKey("a".repeat(1_024)))).toBe(true);
    expect(isValidLastSeenKey(lastSeenFileKey("a".repeat(4_096)))).toBe(true);
    expect(isValidLastSeenKey(`file:${"a".repeat(LAST_SEEN_MAX_KEY_CHARS)}`)).toBe(false);
  });

  it("merges monotonically, compacts entries <= workspaceSeenAtMs, and clamps future skew", () => {
    const left = compactLastSeenCursor(1_000, [
      ["file:a.md", 1_500],
      ["file:b.md", 1_200],
    ]);
    const right = compactLastSeenCursor(1_300, [
      ["file:a.md", 1_400],
      ["file:c.md", 9_999_999],
    ]);
    const merged = mergeLastSeenCursors(left, right, 2_000)!;
    expect(merged.workspaceSeenAtMs).toBe(1_300);
    expect(merged.objects).toEqual({
      "file:a.md": 1_500,
      "file:c.md": 2_000,
    });
    expect(effectiveSeenAt(merged, "file:b.md")).toBe(1_300);
    expect(effectiveSeenAt(merged, "file:a.md")).toBe(1_500);
    expect(effectiveSeenAt(merged, "toString")).toBe(1_300);
  });

  it("raises workspaceSeenAtMs on count eviction so effectiveSeenAt stays monotonic", () => {
    const entries: [string, number][] = [];
    for (let i = 1; i <= LAST_SEEN_MAX_OBJECTS + 10; i += 1) {
      entries.push([`file:doc-${String(i).padStart(3, "0")}.md`, 1_000 + i]);
    }
    const compacted = compactLastSeenCursor(1_000, entries);
    expect(Object.keys(compacted.objects).length).toBeLessThanOrEqual(LAST_SEEN_MAX_OBJECTS);
    expect(compacted.workspaceSeenAtMs).toBe(1_010);
    for (const [key, ts] of entries) {
      expect(effectiveSeenAt(compacted, key)).toBeGreaterThanOrEqual(ts);
    }
  });

  it("raises workspaceSeenAtMs on serialized byte overflow so merged cursors stay <= 32 KiB", () => {
    const entries: [string, number][] = [];
    for (let i = 1; i <= LAST_SEEN_MAX_OBJECTS; i += 1) {
      const longPath = `${"folder/".repeat(60)}file-${i}.md`;
      entries.push([`file:${longPath}`, 5_000 + i]);
    }
    const compacted = compactLastSeenCursor(1_000, entries);
    expect(serializedCursorBytes(compacted)).toBeLessThanOrEqual(LAST_SEEN_MAX_SERIALIZED_BYTES);
    expect(compacted.workspaceSeenAtMs).toBeGreaterThan(1_000);
    for (const [key, ts] of entries) {
      expect(effectiveSeenAt(compacted, key)).toBeGreaterThanOrEqual(ts);
    }
  });

  it("advances workspace and object cursors cleanly and compares equality", () => {
    const initial = markWorkspaceSeen(null, 2_000);
    const withFile = markObjectSeen(initial, "file:notes.md", 2_500);
    expect(withFile.objects).toEqual({ "file:notes.md": 2_500 });
    const cleared = markWorkspaceSeen(withFile, 3_000);
    expect(cleared).toEqual({ version: 1, workspaceSeenAtMs: 3_000, objects: {} });
    expect(cursorsEqual(cleared, mergeLastSeenCursors(cleared, null, 3_000))).toBe(true);
    expect(cursorsEqual(initial, withFile)).toBe(false);
  });

  it("parses valid payloads and names limit, unit, and actual usage on rejection", () => {
    const valid = parseWorkspaceLastSeenCursor({
      version: 1,
      workspaceSeenAtMs: 1_000,
      objects: { "file:a.md": 1_500, "file:old.md": 900 },
    });
    expect(valid).toEqual({
      ok: true,
      cursor: { version: 1, workspaceSeenAtMs: 1_000, objects: { "file:a.md": 1_500 } },
    });

    const tooMany: Record<string, number> = {};
    for (let i = 0; i <= LAST_SEEN_MAX_OBJECTS; i += 1) tooMany[`file:${i}.md`] = 2_000 + i;
    const overCount = parseWorkspaceLastSeenCursor({
      version: 1,
      workspaceSeenAtMs: 1_000,
      objects: tooMany,
    });
    expect(overCount.ok).toBe(false);
    if (!overCount.ok) {
      expect(overCount.reason).toContain(`${LAST_SEEN_MAX_OBJECTS} object limit`);
      expect(overCount.reason).toContain(`${LAST_SEEN_MAX_OBJECTS + 1} objects`);
    }

    const overBytesObj: Record<string, number> = {};
    for (let i = 0; i < 90; i += 1) {
      overBytesObj[`file:${"x".repeat(450)}-${i}.md`] = 2_000 + i;
    }
    const overBytes = parseWorkspaceLastSeenCursor({
      version: 1,
      workspaceSeenAtMs: 1_000,
      objects: overBytesObj,
    });
    expect(overBytes.ok).toBe(false);
    if (!overBytes.ok) {
      expect(overBytes.reason).toContain(`${LAST_SEEN_MAX_SERIALIZED_BYTES} byte limit`);
      expect(overBytes.reason).toContain("bytes");
    }
  });
});
