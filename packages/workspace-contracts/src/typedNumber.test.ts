import { describe, expect, it } from "vitest";
import { parseTypedNumber } from "./typedNumber";

const english = { group: ",", decimal: "." };
const german = { group: ".", decimal: "," };
const french = { group: "\u202f", decimal: "," };

describe("parseTypedNumber", () => {
  it.each([
    [english, "1,234", 1234],
    [english, "1,234.5", 1234.5],
    [english, "1,234,567", 1234567],
    [english, "12,5", 12.5],
    [english, "12.5", 12.5],
    [english, "1.234", 1.234],
    [english, ".5", 0.5],
    [english, "-0.5", -0.5],
    [english, "+3", 3],
    [english, "1e3", 1000],
    [english, "  12.5\t", 12.5],
    [english, "1\u00a0234", 1234],
    [english, "1 234.5", 1234.5],
    [german, "1.234", 1234],
    [german, "1.234,5", 1234.5],
    [german, "12,5", 12.5],
    [german, "12.5", 12.5],
    [german, "1,234", 1.234],
    [french, "1\u202f234,5", 1234.5],
    [french, "1\u00a0234", 1234],
  ])("reads %j %j as %d", (marks, typed, value) => {
    expect(parseTypedNumber(typed, marks)).toBe(value);
  });

  it.each([
    [english, "1,2,3"],
    [english, "1.2.3"],
    [english, "1,23,456"],
    [english, "1,234,5"],
    [english, "0x10"],
    [english, "0b11"],
    [english, "Infinity"],
    [english, "1e999"],
    [english, "12a"],
    [english, "-"],
    [english, ""],
    [english, "   "],
    [german, "1,234.5"],
  ])("refuses %j %j", (marks, typed) => {
    expect(parseTypedNumber(typed, marks)).toBeNull();
  });
});
