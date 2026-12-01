import { describe, expect, it } from "vitest";
import { format } from "date-fns/format";
import { DATE_VALUE_FORMAT, formatDatePreview, parseDateInput } from "./dates";

const WED_DEC_2 = new Date(2026, 11, 2, 15, 45);
const iso = (input: string, ref = WED_DEC_2, options?: { allowRelative?: boolean }) => {
  const parsed = parseDateInput(input, ref, options);
  return parsed ? format(parsed, DATE_VALUE_FORMAT) : null;
};

describe("parseDateInput", () => {
  it("parses strict ISO dates and rejects invalid calendar dates", () => {
    expect(iso("2026-12-05")).toBe("2026-12-05");
    expect(iso("2024-02-29")).toBe("2024-02-29");
    expect(iso("2026-02-29")).toBeNull();
    expect(iso("2026-04-31")).toBeNull();
    expect(iso("2026-13-01")).toBeNull();
    expect(iso("2026-1-5")).toBeNull();
  });

  it("parses today, tomorrow, yesterday, and next week", () => {
    expect(iso("today")).toBe("2026-12-02");
    expect(iso("Tomorrow")).toBe("2026-12-03");
    expect(iso("YESTERDAY")).toBe("2026-12-01");
    expect(iso("next week")).toBe("2026-12-09");
  });

  it("parses weekday names and next-week weekdays", () => {
    expect(iso("friday")).toBe("2026-12-04");
    expect(iso("fri")).toBe("2026-12-04");
    expect(iso("mon")).toBe("2026-12-07");
    expect(iso("wednesday")).toBe("2026-12-09");
    expect(iso("next friday")).toBe("2026-12-11");
    expect(iso("next tue")).toBe("2026-12-08");
    expect(iso("next tues")).toBe("2026-12-08");
    expect(iso("next thurs")).toBe("2026-12-10");
  });

  it("parses month-day and numeric slash phrases, rolling omitted years forward when past", () => {
    expect(iso("Dec 5")).toBe("2026-12-05");
    expect(iso("dec 5 2026")).toBe("2026-12-05");
    expect(iso("Dec 5, 2026")).toBe("2026-12-05");
    expect(iso("5 dec")).toBe("2026-12-05");
    expect(iso("5 December 2026")).toBe("2026-12-05");
    expect(iso("12/5")).toBe("2026-12-05");
    expect(iso("12/05/2026")).toBe("2026-12-05");
    expect(iso("Dec 2")).toBe("2026-12-02");
    expect(iso("Jan 5")).toBe("2027-01-05");
    expect(iso("1/5")).toBe("2027-01-05");
    expect(iso("Jan 5 2026")).toBe("2026-01-05");
    expect(iso("Feb 29")).toBe("2028-02-29");
    expect(iso("2/29")).toBe("2028-02-29");
    expect(iso("Feb 29 2026")).toBeNull();
    expect(iso("2/30")).toBeNull();
    expect(iso("13/5")).toBeNull();
  });

  it("parses day and week offsets and rejects out-of-range or malformed phrases", () => {
    expect(iso("in 3 days")).toBe("2026-12-05");
    expect(iso("in 1 day")).toBe("2026-12-03");
    expect(iso("+3d")).toBe("2026-12-05");
    expect(iso("-2d")).toBe("2026-11-30");
    expect(iso("in 2 weeks")).toBe("2026-12-16");
    expect(iso("in 1 week")).toBe("2026-12-09");
    expect(iso("+2w")).toBe("2026-12-16");
    expect(iso("-1w")).toBe("2026-11-25");
    expect(iso("+9999999d")).toBeNull();
    expect(iso("someday")).toBeNull();
    expect(iso("")).toBeNull();
  });

  it("rejects relative phrases when allowRelative is false", () => {
    expect(iso("today", WED_DEC_2, { allowRelative: false })).toBeNull();
    expect(iso("tomorrow", WED_DEC_2, { allowRelative: false })).toBeNull();
    expect(iso("friday", WED_DEC_2, { allowRelative: false })).toBeNull();
    expect(iso("+3d", WED_DEC_2, { allowRelative: false })).toBeNull();
    expect(iso("2026-12-05", WED_DEC_2, { allowRelative: false })).toBe("2026-12-05");
    expect(iso("Dec 5", WED_DEC_2, { allowRelative: false })).toBe("2026-12-05");
    expect(iso("12/5", WED_DEC_2, { allowRelative: false })).toBe("2026-12-05");
  });

  it("formats resolved date previews with the year when it differs from the reference year", () => {
    expect(formatDatePreview(new Date(2026, 11, 4), WED_DEC_2)).toBe("Fri, Dec 4");
    expect(formatDatePreview(new Date(2027, 0, 5), WED_DEC_2)).toBe("Tue, Jan 5, 2027");
  });
});
