import { describe, expect, it } from "vitest";
import {
  canonicalTimeZoneName,
  DEFAULT_PUSH_NOTIFICATION_PREFERENCES,
  isInQuietHours,
  isPushAlertMuted,
  isPushDevicePreferencesStatus,
  isPushQuietHours,
  nextQuietHoursChangeMs,
} from "./pushSubscriptions";

describe("push notification preferences contract", () => {
  it("canonicalizes IANA time zones and refuses offsets or unknown names", () => {
    expect(canonicalTimeZoneName("Asia/Singapore")).toBe("Asia/Singapore");
    expect(canonicalTimeZoneName("Utc")).toBe("UTC");
    expect(canonicalTimeZoneName("europe/london")).toBe("Europe/London");
    expect(canonicalTimeZoneName("asia/kolkata")).toMatch(/^Asia\/(Kolkata|Calcutta)$/);
    expect(canonicalTimeZoneName("+08:00")).toBeNull();
    expect(canonicalTimeZoneName("-05:00")).toBeNull();
    expect(canonicalTimeZoneName("UTC+8")).toBeNull();
    expect(canonicalTimeZoneName("Mars/Olympus")).toBeNull();
    expect(canonicalTimeZoneName("")).toBeNull();
    expect(canonicalTimeZoneName("A".repeat(65))).toBeNull();
  });

  it("evaluates overnight and same-day quiet hours across time zones and DST", () => {
    const overnight = { startMinute: 22 * 60, endMinute: 8 * 60, timeZone: "Asia/Singapore" };
    // 2026-06-15 13:59Z = 21:59 SGT, 14:00Z = 22:00 SGT, 16:00Z = 00:00 SGT, 23:59Z = 07:59 SGT, next 00:00Z = 08:00 SGT
    expect(isInQuietHours(overnight, Date.UTC(2026, 5, 15, 13, 59))).toBe(false);
    expect(isInQuietHours(overnight, Date.UTC(2026, 5, 15, 14, 0))).toBe(true);
    expect(isInQuietHours(overnight, Date.UTC(2026, 5, 15, 16, 0))).toBe(true);
    expect(isInQuietHours(overnight, Date.UTC(2026, 5, 15, 23, 59))).toBe(true);
    expect(isInQuietHours(overnight, Date.UTC(2026, 5, 16, 0, 0))).toBe(false);

    const sameDay = { startMinute: 9 * 60, endMinute: 17 * 60, timeZone: "Asia/Kolkata" };
    // 03:29Z = 08:59 IST, 03:30Z = 09:00 IST, 11:29Z = 16:59 IST, 11:30Z = 17:00 IST
    expect(isInQuietHours(sameDay, Date.UTC(2026, 5, 15, 3, 29))).toBe(false);
    expect(isInQuietHours(sameDay, Date.UTC(2026, 5, 15, 3, 30))).toBe(true);
    expect(isInQuietHours(sameDay, Date.UTC(2026, 5, 15, 11, 29))).toBe(true);
    expect(isInQuietHours(sameDay, Date.UTC(2026, 5, 15, 11, 30))).toBe(false);

    // America/New_York springs forward on 2026-03-08 (EST UTC-5 -> EDT UTC-4 at 07:00Z).
    const ny = { startMinute: 22 * 60, endMinute: 8 * 60, timeZone: "America/New_York" };
    expect(isInQuietHours(ny, Date.UTC(2026, 2, 8, 6, 59))).toBe(true); // 01:59 EST
    expect(isInQuietHours(ny, Date.UTC(2026, 2, 8, 7, 0))).toBe(true); // 03:00 EDT
    expect(isInQuietHours(ny, Date.UTC(2026, 2, 8, 11, 59))).toBe(true); // 07:59 EDT
    expect(isInQuietHours(ny, Date.UTC(2026, 2, 8, 12, 0))).toBe(false); // 08:00 EDT

    // Fall back on 2026-11-01 (EDT UTC-4 -> EST UTC-5 at 06:00Z).
    expect(isInQuietHours(ny, Date.UTC(2026, 10, 1, 5, 30))).toBe(true); // 01:30 EDT
    expect(isInQuietHours(ny, Date.UTC(2026, 10, 1, 6, 30))).toBe(true); // 01:30 EST
    expect(isInQuietHours(ny, Date.UTC(2026, 10, 1, 12, 59))).toBe(true); // 07:59 EST
    expect(isInQuietHours(ny, Date.UTC(2026, 10, 1, 13, 0))).toBe(false); // 08:00 EST

    // Unknown time zone fails safe without throwing.
    expect(
      isInQuietHours(
        { startMinute: 0, endMinute: 1439, timeZone: "Mars/Olympus" },
        Date.UTC(2026, 5, 15, 12, 0),
      ),
    ).toBe(false);
  });

  it("checks pause and quiet hours mute state and next quiet boundary", () => {
    expect(isPushAlertMuted({ pausedUntilMs: 5000, quietHours: null }, 4999)).toBe(true);
    expect(isPushAlertMuted({ pausedUntilMs: 5000, quietHours: null }, 5000)).toBe(false);
    expect(isPushAlertMuted({ pausedUntilMs: null, quietHours: null }, 5000)).toBe(false);

    const quiet = { startMinute: 22 * 60, endMinute: 8 * 60, timeZone: "UTC" };
    expect(nextQuietHoursChangeMs(quiet, Date.UTC(2026, 5, 15, 21, 50, 12))).toBe(
      Date.UTC(2026, 5, 15, 21, 51, 0),
    );
    // A 15-minute quiet window starting right at New York's spring-forward jump (01:59 EST -> 03:00 EDT) is never skipped.
    const springWindow = {
      startMinute: 3 * 60,
      endMinute: 3 * 60 + 15,
      timeZone: "America/New_York",
    };
    const beforeJump = Date.UTC(2026, 2, 8, 6, 59, 30); // 01:59:30 EST
    const nextTick = nextQuietHoursChangeMs(springWindow, beforeJump)!;
    expect(nextTick).toBe(Date.UTC(2026, 2, 8, 7, 0, 0)); // 03:00:00 EDT
    expect(isInQuietHours(springWindow, beforeJump)).toBe(false);
    expect(isInQuietHours(springWindow, nextTick)).toBe(true);
    expect(isInQuietHours(springWindow, Date.UTC(2026, 2, 8, 7, 15, 0))).toBe(false);
    expect(isInQuietHours(springWindow, 1e20)).toBe(false);
  });

  it("validates PushDevicePreferencesStatus strictly while allowing structural timeZone names", () => {
    expect(isPushDevicePreferencesStatus({ ok: true, available: false })).toBe(true);
    expect(
      isPushDevicePreferencesStatus({
        ok: true,
        available: true,
        preferences: DEFAULT_PUSH_NOTIFICATION_PREFERENCES,
        serverNowMs: 1_700_000_000_000,
      }),
    ).toBe(true);
    expect(
      isPushDevicePreferencesStatus({
        ok: true,
        available: true,
        preferences: {
          ...DEFAULT_PUSH_NOTIFICATION_PREFERENCES,
          quietHours: { startMinute: 1320, endMinute: 480, timeZone: "Future/Zone" },
        },
        serverNowMs: 1_700_000_000_000,
      }),
    ).toBe(true);
    expect(isPushQuietHours({ startMinute: 480, endMinute: 480, timeZone: "UTC" })).toBe(false);
    expect(isPushQuietHours({ startMinute: 1320, endMinute: 480, timeZone: "+08:00" })).toBe(false);
    expect(
      isPushDevicePreferencesStatus({
        ok: true,
        available: true,
        preferences: { ...DEFAULT_PUSH_NOTIFICATION_PREFERENCES, extra: true },
        serverNowMs: 1_700_000_000_000,
      }),
    ).toBe(false);
    expect(
      isPushDevicePreferencesStatus({
        ok: true,
        available: true,
        preferences: DEFAULT_PUSH_NOTIFICATION_PREFERENCES,
      }),
    ).toBe(false);
  });
});
