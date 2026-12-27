import { afterEach, describe, expect, it } from "vitest";
import type { DatasetColumnFieldType } from "@dohc/security-contract/dataset";
import {
  dateOf,
  dayOf,
  materialPickerDate,
  seeConflict,
  shownValue,
  selectOptions,
  utcDayOf,
  valueOf,
} from "./collectionFields";

describe("a field's value", () => {
  it("leaves impossible dates alone and keeps years below 100", () => {
    const shown = (raw: string) => shownValue({ type: "date" }, raw, {});
    expect(shown("2025-02-29")).toEqual({ kind: "text", text: "2025-02-29" });
    expect(shown("0099-01-02")).not.toEqual(shown("1999-01-02"));
  });

  it("aligns local calendar dates to UTC midnight for Android MaterialDatePicker", () => {
    const local = dateOf("2026-08-15");
    expect(local).not.toBeNull();
    const utc = materialPickerDate(local!);
    expect(utc.getUTCFullYear()).toBe(2026);
    expect(utc.getUTCMonth()).toBe(7);
    expect(utc.getUTCDate()).toBe(15);
    expect(utc.getUTCHours()).toBe(0);
    expect(utcDayOf(utc)).toBe("2026-08-15");

    const dstDay = dateOf("2026-03-28");
    expect(dstDay).not.toBeNull();
    expect(utcDayOf(materialPickerDate(dstDay!))).toBe("2026-03-28");

    const early = dateOf("0099-01-02");
    expect(early).not.toBeNull();
    const earlyUtc = materialPickerDate(early!);
    expect(earlyUtc.getUTCFullYear()).toBe(99);
    expect(earlyUtc.getUTCMonth()).toBe(0);
    expect(earlyUtc.getUTCDate()).toBe(2);
    expect(utcDayOf(earlyUtc)).toBe("0099-01-02");
  });
});

describe("a field's editor", () => {
  const field = (type: DatasetColumnFieldType, options: string[] = []) => ({ type, options });

  it("keeps selected options available when the schema changes", () => {
    expect(selectOptions(["A", "B"], ["Archived", "A"])).toEqual(["A", "B", "Archived"]);
    expect(valueOf(field("multi-select", ["A", "B"]), ["Archived", "A", "B"])).toEqual({
      value: ["A", "B", "Archived"],
    });
  });

  it("saves a number as typed, with a decimal point or comma, and nothing for text that isn't one", () => {
    expect(valueOf(field("number"), " 12.5 ")).toEqual({ value: 12.5 });
    expect(valueOf(field("number"), "-3")).toEqual({ value: -3 });
    expect(valueOf(field("number"), "2,5")).toEqual({ value: 2.5 });
    expect(valueOf(field("number"), "1e3")).toEqual({ value: 1000 });
    // A thousand as the Collection shows it ("1,234" in English) saves as a thousand.
    expect(valueOf(field("number"), new Intl.NumberFormat().format(1234))).toEqual({ value: 1234 });
    expect(valueOf(field("number"), "")).toEqual({ value: null });
    // Never NaN, Infinity, or the null either would send as.
    for (const typed of ["12a", "1.2.3", "Infinity", "NaN", "0x10", "1e999", "-"])
      expect(valueOf(field("number"), typed), typed).toBeNull();
  });
});

describe("a change someone else got to first", () => {
  const price = { fieldId: "price", name: "Price", type: "number" as const };
  const row = (version: number | null, value: number) => ({ version, values: { price: value } });

  it("saves over the value shown, never one that arrived after it", () => {
    const refused = { refused: 1 };
    expect(seeConflict(refused, undefined, price, {})).toBe(refused);
    expect(seeConflict(refused, row(null, 5), price, {})).toBe(refused);
    // The list as it was before the refusal says nothing new.
    expect(seeConflict(refused, row(1, 5), price, {})).toBe(refused);

    const seen = seeConflict(refused, row(2, 7), price, {});
    expect(seen).toEqual({ refused: 1, seen: { version: 2, text: "7" } });
    expect(seeConflict(seen, row(3, 9), price, {})).toBe(seen);
    // Saving over version 2 is then refused, and the third value is shown in its turn.
    expect(seeConflict({ refused: 2 }, row(3, 9), price, {}).seen).toEqual({
      version: 3,
      text: "9",
    });
  });
});

describe("a date field's day", () => {
  const zone = process.env.TZ;
  afterEach(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });

  // UTC+14 and UTC-11: a local midnight read or written through UTC lands on the day before or after.
  for (const tz of ["Pacific/Kiritimati", "Pacific/Pago_Pago"])
    it(`keeps the calendar day both ways in ${tz}`, () => {
      process.env.TZ = tz;
      const picked = dateOf("2026-11-14");
      expect(picked?.getFullYear()).toBe(2026);
      expect(picked?.getMonth()).toBe(10);
      expect(picked?.getDate()).toBe(14);
      expect(dayOf(picked!)).toBe("2026-11-14");
      // A pick late on the 14th, local time, is still the 14th.
      expect(dayOf(new Date(2026, 10, 14, 23, 59))).toBe("2026-11-14");
      expect(dayOf(new Date(2026, 10, 14, 0, 0))).toBe("2026-11-14");
    });
});
