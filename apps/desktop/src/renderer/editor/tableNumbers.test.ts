import { describe, expect, it } from "vitest";
import { isNumberText, numberColumns, OBJECT } from "./tableNumbers";

describe("isNumberText", () => {
  it.each([
    "42",
    "¥42,000",
    "-3.5%",
    "(1,200)",
    "$ 9.99",
    "−4",
    "12k",
    "1 000",
    " 7 ",
    "1.234.567,5",
    ".5",
    "1,200.75",
    "-$5",
    "$-5",
    "(-12%)",
  ])("reads %j as a number", (text) => {
    expect(isNumberText(text)).toBe(true);
  });

  it.each([
    "",
    "Kyoto",
    "2026-11-30",
    "v2",
    "12 nights",
    "#3",
    "1/2",
    "1.2.3",
    "2026.11.30",
    "+44 20 7946 0958",
    "12:30",
    "1.234.5",
    "1,234,5",
    "13)",
    "(12",
    "--12",
    OBJECT,
  ])("does not read %j as a number", (text) => {
    expect(isNumberText(text)).toBe(false);
  });
});

describe("numberColumns", () => {
  const rows = [
    ["Item", "Cost", "Nights", "Note"],
    ["Hotel", "¥42,000", "3", "booked"],
    ["Train", "¥14,170", "", "2026-12-01"],
  ];

  it("finds columns whose body is all numbers, ignoring the header and empty cells", () => {
    expect([...numberColumns(rows, () => false)]).toEqual([1, 2]);
  });
});
