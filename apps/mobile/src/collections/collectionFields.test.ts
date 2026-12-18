import { collectionWords } from "@dohc/interface-words/collections";
import { afterEach, describe, expect, it } from "vitest";
import type { DatasetColumnFieldType } from "@dohc/security-contract/dataset";
import {
  dateOf,
  dayOf,
  draftProblem,
  editorKind,
  materialPickerDate,
  utcDayOf,
  valueOf,
} from "./collectionFields";

describe("a field's value", () => {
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

  it("edits the types the phone has an editor for, including attachments and readable relations, and not unreadable relations", () => {
    for (const type of [
      "text",
      "number",
      "url",
      "checkbox",
      "select",
      "multi-select",
      "date",
      "attachment",
    ] as const)
      expect(editorKind({ type })).toBe(type);
    expect(editorKind({ type: "relation", relation: { many: false } })).toBe("relation");
    expect(editorKind({ type: "relation", relation: { many: true } })).toBe("relation");
    expect(editorKind({ type: "relation" })).toBeNull();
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

  it("checks required fields, numbers, urls, and relation limits in new-record forms", () => {
    expect(draftProblem({ name: "Name", type: "text", required: true, options: [] }, "")).toBe(
      collectionWords.enterField("Name"),
    );
    expect(
      draftProblem(
        { name: "Org", type: "relation", required: true, options: [], relation: { many: false } },
        [],
      ),
    ).toBe(collectionWords.chooseField("Org"));
    expect(
      draftProblem({ name: "Amount", type: "number", required: false, options: [] }, "abc"),
    ).toBe(collectionWords.enterNumber);
    expect(
      draftProblem({ name: "Site", type: "url", required: false, options: [] }, "ftp://x"),
    ).toBe(collectionWords.enterUrl);
    // The Collection's save refuses an address without "//", so the form does too.
    expect(
      draftProblem({ name: "Site", type: "url", required: false, options: [] }, "https:dohc.dev"),
    ).toBe(collectionWords.enterUrl);
    expect(
      draftProblem({ name: "Site", type: "url", required: false, options: [] }, "https://dohc.dev"),
    ).toBeNull();
    expect(
      draftProblem(
        { name: "Tags", type: "relation", required: false, options: [], relation: { many: true } },
        Array.from({ length: 101 }, (_, i) => `t-${i}`),
      ),
    ).toBe(collectionWords.tooManyRelations);
  });
});

describe("a date field's day", () => {
  const zone = process.env.TZ;
  afterEach(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });

  // UTC+14 and UTC-11: a local midnight read or written through UTC lands on the day before or after.
  for (const tz of ["Pacific/Kiritimati", "Pacific/Pago_Pago", "UTC"])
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
