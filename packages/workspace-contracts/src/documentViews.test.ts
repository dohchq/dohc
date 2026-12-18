import { describe, expect, it } from "vitest";
import viewCasesJson from "../../../crates/dohc-engine-domain/tests/fixtures/collection-view-cases.json";
import type { FieldDefinition, ViewSort } from "./collection";
import { parseCollectionSchema } from "./collectionValues";
import {
  compareDocumentRecords,
  clampDocumentSearch,
  compareDocumentValues,
  DOCUMENT_SEARCH_MAX_LENGTH,
  documentRecordMatchesSearch,
  documentSearchTooLong,
  documentSearchText,
  documentViewShape,
  type DocumentViewRecord,
  type DocumentViewValue,
} from "./documentViews";

interface ViewCases {
  version: number;
  schemaYaml: string;
  records: Array<DocumentViewRecord & { name: string }>;
  sorts: Array<{ name: string; sort: ViewSort[]; expectedPaths: string[] }>;
  searches: Array<{ name: string; search: string; expectedPaths: string[] }>;
}

const cases = viewCasesJson as unknown as ViewCases;
const { fields } = parseCollectionSchema(cases.schemaYaml).schema;
const paths = (records: readonly DocumentViewRecord[]) => records.map((record) => record.path);

describe("the shared View cases", () => {
  it("reads its own version", () => expect(cases.version).toBe(1));

  for (const { name, sort, expectedPaths } of cases.sorts)
    it(`sorts: ${name}`, () => {
      // Path order hides nothing, so start from the reverse.
      const records = [...cases.records].reverse();
      expect(paths(records.sort((a, b) => compareDocumentRecords(a, b, sort)))).toEqual(
        expectedPaths,
      );
    });

  for (const { name, search, expectedPaths } of cases.searches)
    it(`searches: ${name}`, () => {
      const words = documentSearchText(search);
      expect(
        paths(
          cases.records.filter((record) =>
            documentRecordMatchesSearch(record, record.name, fields, words),
          ),
        ),
      ).toEqual(expectedPaths);
    });
});

describe("compareDocumentValues", () => {
  it("orders exact integers against floats as the engine does", () => {
    const values: DocumentViewValue[] = [
      9_007_199_254_740_993n,
      2.5,
      2n,
      -1,
      9_007_199_254_740_992,
    ];
    expect(values.sort(compareDocumentValues)).toEqual([
      -1,
      2n,
      2.5,
      9_007_199_254_740_992,
      9_007_199_254_740_993n,
    ]);
    expect(compareDocumentValues(3n, 3)).toBe(0);
  });

  it("puts a missing value before null and null before every other kind", () => {
    const values: Array<DocumentViewValue | undefined> = [
      { a: 1 },
      ["a"],
      "a",
      1,
      true,
      null,
      undefined,
    ];
    // Array.prototype.sort moves undefined to the end without comparing it, so sort boxed values.
    const boxed = values.map((value) => ({ value }));
    boxed.sort((a, b) => compareDocumentValues(a.value, b.value));
    expect(boxed.map((each) => each.value)).toEqual([
      undefined,
      null,
      true,
      1,
      "a",
      ["a"],
      { a: 1 },
    ]);
  });

  it("reads only a record's own values", () => {
    const record = { path: "a.md", values: {} };
    expect(
      compareDocumentRecords(record, { path: "b.md", values: { toString: "x" } }, [
        { field: "toString", direction: "asc" },
      ]),
    ).toBeLessThan(0);
  });
});

describe("documentViewShape", () => {
  const field = (name: string, type: "select" | "date" | "text" | "button"): FieldDefinition =>
    (type === "select" ? { name, type, options: ["A"] } : { name, type }) as FieldDefinition;
  const shown = [field("Status", "select"), field("Due", "date"), field("Start", "date")];

  it("shows a Board by the field it names", () =>
    expect(documentViewShape({ kind: "board", groupBy: "Status", dateField: null }, shown)).toEqual(
      {
        kind: "board",
        field: shown[0],
      },
    ));

  it("shows a Board with no grouping field as a table", () => {
    expect(documentViewShape({ kind: "board", groupBy: null, dateField: null }, shown)).toEqual({
      kind: "table",
    });
    expect(
      documentViewShape({ kind: "board", groupBy: "Press", dateField: null }, [
        field("Press", "button"),
      ]),
    ).toEqual({ kind: "table" });
  });

  it("dates a Calendar by its field, else the first date field, else none", () => {
    expect(
      documentViewShape({ kind: "calendar", groupBy: null, dateField: "Start" }, shown),
    ).toEqual({
      kind: "calendar",
      field: shown[2],
    });
    expect(
      documentViewShape({ kind: "calendar", groupBy: null, dateField: "Gone" }, shown),
    ).toEqual({
      kind: "calendar",
      field: shown[1],
    });
    expect(
      documentViewShape({ kind: "calendar", groupBy: null, dateField: null }, [
        field("Note", "text"),
      ]),
    ).toEqual({ kind: "calendar", field: null });
  });
});

describe("the search limit", () => {
  // The engine counts characters as Unicode code points; an emoji is one character and two UTF-16 units.
  const emoji = (count: number) => "😀".repeat(count);

  it("counts characters as the engine does", () => {
    expect(documentSearchTooLong(emoji(DOCUMENT_SEARCH_MAX_LENGTH))).toBeUndefined();
    expect(documentSearchTooLong(emoji(DOCUMENT_SEARCH_MAX_LENGTH + 1))).toBe(
      "Search is 201 characters; the limit is 200 characters.",
    );
  });

  it("cuts a search to the limit without splitting a character", () => {
    const cut = clampDocumentSearch(`a${emoji(DOCUMENT_SEARCH_MAX_LENGTH)}`);
    expect(cut).toBe(`a${emoji(DOCUMENT_SEARCH_MAX_LENGTH - 1)}`);
    expect(cut.isWellFormed()).toBe(true);
  });
});
