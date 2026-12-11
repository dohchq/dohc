import { expect, it } from "vitest";
import {
  datasetNumberText,
  losslessDatasetNumber,
  migratedDatasetNumber,
} from "./datasetConversion";

it.each([
  "0",
  "-0",
  "0.1",
  "12.5",
  "-12.5",
  "1.25e2",
  "12.5000",
  " 12.5 ",
  "1e-5",
  "9007199254740992",
  "1.2345678901234567",
])("converts a round-trip decimal: %s", (value) => {
  expect(losslessDatasetNumber(value)).toBe(Number(value));
});
it.each([
  "pay later",
  "",
  "true",
  "01",
  "9007199254740993",
  "1e-999",
  "1e999",
  "0.10000000000000001",
  "1.234567890123456789",
  "1e9999999999999",
])("refuses invalid or lossy decimals: %s", (value) => {
  expect(losslessDatasetNumber(value)).toBeNull();
});
it("bounds input size and renders finite doubles without losing significant digits", () => {
  expect(losslessDatasetNumber("1".repeat(65537))).toBeNull();
  for (const value of [0.1, -12.5, 1.2345678901234567, Number.MIN_VALUE, Number.MAX_VALUE])
    expect(Number(datasetNumberText(value))).toBe(value);
  expect(() => datasetNumberText(Infinity)).toThrow(/finite/);
});
it.each([
  ["1,000", 1000],
  ["-12,345.5", -12345.5],
  ["1 234", 1234],
  ["12", 12],
  ["3.5", 3.5],
])("converts text a field change reads as a number, grouped in threes: %s", (value, number) => {
  expect(migratedDatasetNumber(value)).toBe(number);
});
it.each([
  "abc",
  "1,00",
  "1,2345",
  "01,000",
  "1,000,5",
  "9,007,199,254,740,993",
  "1.000.000",
  "1 234,5",
])("refuses text a field change cannot read as a number exactly: %s", (value) => {
  expect(migratedDatasetNumber(value)).toBeNull();
});
const german = { group: ".", decimal: "," };
it.each([
  ["1.234", 1234],
  ["-1.234,5", -1234.5],
  ["1 234,5", 1234.5],
  ["1.5", 1.5],
])("converts German text with German marks: %s", (value, number) => {
  expect(migratedDatasetNumber(value, german)).toBe(number);
});
it.each(["1,234", "1,234.5"])(
  "refuses German text a German Number cell would read another way: %s",
  (value) => {
    expect(migratedDatasetNumber(value, german)).toBeNull();
  },
);
