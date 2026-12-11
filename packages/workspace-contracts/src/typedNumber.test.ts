import { describe, expect, it } from "vitest";
import { parseTypedNumber, typedNumberRefusal, typedNumberText } from "./typedNumber";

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
    [english, "0,125", 0.125],
    [english, "-0,125", -0.125],
    [german, "1.234", 1234],
    [german, "1.234,5", 1234.5],
    [german, "12,5", 12.5],
    [german, "12.5", 12.5],
    [german, "1,234", 1.234],
    [german, "0.125", 0.125],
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

  it.each([
    ["9007199254740993", 16],
    ["12345678901234567890", 19],
    ["12,345,678,901,234,567,890", 19],
    ["0.1234567890123456789", 19],
  ])("refuses %j, which a stored number would round, and names the limit", (typed, digits) => {
    expect(parseTypedNumber(typed, english)).toBeNull();
    expect(typedNumberRefusal(typed, english)).toBe(
      `This number has ${digits} significant digits. dohc stores numbers exactly up to 15 significant digits, so round it or use a text field.`,
    );
  });

  it.each([
    ["9007199254740991", 9007199254740991],
    ["123456789012345", 123456789012345],
    ["1e21", 1e21],
    ["0.1", 0.1],
    ["1200", 1200],
    ["-0", -0],
    ["1.50", 1.5],
    ["0.30000000000000004", 0.30000000000000004],
  ])("keeps %j, which a stored number holds exactly", (typed, value) => {
    expect(parseTypedNumber(typed, english)).toBe(value);
  });

  it("says why it refuses other text", () => {
    expect(typedNumberRefusal("abc", english)).toBe("Enter a number.");
    expect(typedNumberRefusal("1e309", english)).toBe("Enter a number.");
    expect(typedNumberRefusal("1e-400", english)).toBe(
      "This number is too close to zero for dohc to store exactly.",
    );
  });

  // An editor opens on a stored value, so what it shows must read back as the same number.
  it.each([english, german, french])("reads back the text an editor starts from in %j", (marks) => {
    for (const value of [1.234, 12.345, 0.125, -1.5, 1234567.5, 1e-7])
      expect(parseTypedNumber(typedNumberText(value, marks), marks)).toBe(value);
  });
});
