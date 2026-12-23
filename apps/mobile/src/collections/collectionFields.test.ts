import { collectionWords } from "@dohc/interface-words/collections";
import { afterEach, describe, expect, it } from "vitest";
import type { DatasetColumnFieldType } from "@dohc/security-contract/dataset";
import {
  dateOf,
  dayOf,
  draftProblem,
  draftText,
  editorKind,
  heldInstead,
  materialPickerDate,
  seeConflict,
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

  it("says what the record holds now when that isn't what the editor starts from", () => {
    const of = (type: DatasetColumnFieldType) => ({ name: "Finish", type });
    expect(heldInstead(of("text"), "Maya", "Zoe", {}, {})).toBe("Zoe");
    expect(heldInstead(of("text"), "Maya", null, {}, {})).toBe(collectionWords.emptyValue);
    expect(heldInstead(of("checkbox"), true, false, {}, {})).toBe(collectionWords.notChecked);
    expect(heldInstead(of("attachment"), null, "f1", { f1: "plan.pdf" }, {})).toBe("plan.pdf");
    expect(heldInstead(of("relation"), [], ["r1"], {}, { '"r1"': "Bakery" })).toBe("Bakery");
    expect(heldInstead(of("text"), "Maya", "Maya", {}, {})).toBeNull();
  });

  it("keeps every kind of entered value as text to copy", () => {
    const of = (type: DatasetColumnFieldType, options: string[] = []) => ({
      name: "Finish",
      type,
      options,
    });
    expect(draftText(of("text"), "Glossy paper")).toBe("Glossy paper");
    expect(draftText(of("number"), "not a number")).toBe("not a number");
    expect(draftText(of("select", ["Matte", "Gloss"]), ["Gloss"])).toBe("Gloss");
    expect(draftText(of("multi-select", ["Matte", "Gloss"]), ["Matte", "Gloss"])).toBe(
      "Matte, Gloss",
    );
    expect(draftText(of("checkbox"), true)).toBe(collectionWords.checked);
    expect(draftText(of("text"), "")).toBeNull();
    expect(draftText(of("select", ["Matte"]), [])).toBeNull();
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
