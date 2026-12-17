import { describe, expect, it } from "vitest";
import { parseTypedNumber, typedNumberRefusal, typedNumberText } from "./typedNumber";

const english = { group: ",", decimal: "." };
const german = { group: ".", decimal: "," };
const french = { group: "\u202f", decimal: "," };

describe("parseTypedNumber", () => {
  it("reads typed numbers in each locale", () => {
    for (const [marks, typed, value] of [
      [english, "1,234", 1234],
      [english, "1,234.5", 1234.5],
      [english, "12,5", 12.5],
      [english, "12.5", 12.5],
      [english, "1.234", 1.234],
      [english, "-0.5", -0.5],
      [english, "1e3", 1000],
      [english, "  12.5\t", 12.5],
      [english, "1\u00a0234", 1234],
      [english, "0,125", 0.125],
      [german, "1.234", 1234],
      [german, "1.234,5", 1234.5],
      [german, "12,5", 12.5],
      [german, "1,234", 1.234],
      [french, "1\u202f234,5", 1234.5],
      [french, "1\u00a0234", 1234],
    ] as const) {
      expect(parseTypedNumber(typed, marks)).toBe(value);
    }
  });

  it("refuses text that is not one number", () => {
    for (const [marks, typed] of [
      [english, "1,2,3"],
      [english, "1,23,456"],
      [english, "1,234,5"],
      [english, "0x10"],
      [english, "Infinity"],
      [english, "1e999"],
      [english, "12a"],
      [english, ""],
      [german, "1,234.5"],
    ] as const) {
      expect(parseTypedNumber(typed, marks)).toBeNull();
    }
  });

  it("refuses numbers a stored number would round, and names the limit", () => {
    for (const [typed, digits] of [
      ["9007199254740993", 16],
      ["0.1234567890123456789", 19],
    ] as const) {
      expect(parseTypedNumber(typed, english)).toBeNull();
      expect(typedNumberRefusal(typed, english)).toBe(
        `This number has ${digits} significant digits. dohc stores numbers exactly up to 15 significant digits, so round it or use a text field.`,
      );
    }
  });

  it("keeps numbers a stored number holds exactly", () => {
    for (const [typed, value] of [
      ["9007199254740991", 9007199254740991],
      ["1e21", 1e21],
      ["0.1", 0.1],
      ["-0", -0],
      ["0.30000000000000004", 0.30000000000000004],
    ] as const) {
      expect(parseTypedNumber(typed, english)).toBe(value);
    }
  });

  it("says why it refuses other text", () => {
    expect(typedNumberRefusal("abc", english)).toBe("Enter a number.");
    expect(typedNumberRefusal("1e309", english)).toBe("Enter a number.");
    expect(typedNumberRefusal("1e-400", english)).toBe(
      "This number is too close to zero for dohc to store exactly.",
    );
  });

  // An editor opens on a stored value, so what it shows must read back as the same number.
  it("reads back the text an editor starts from in every locale", () => {
    for (const marks of [english, german, french]) {
      for (const value of [1.234, 12.345, 0.125, -1.5, 1234567.5, 1e-7])
        expect(parseTypedNumber(typedNumberText(value, marks), marks)).toBe(value);
    }
  });
});
