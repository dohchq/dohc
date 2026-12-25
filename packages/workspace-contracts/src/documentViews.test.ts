import { describe, expect, it } from "vitest";
import viewCasesJson from "../../../crates/dohc-engine-domain/tests/fixtures/collection-view-cases.json";
import type { FieldDefinition, ViewSort } from "./collection";
import { parseCollectionSchema } from "./collectionValues";
import {
  compareDocumentRecords,
  documentRecordMatchesSearch,
  documentSearchText,
  documentViewShape,
  type DocumentViewRecord,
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

describe("documentViewShape", () => {
  const field = (name: string, type: "select" | "date" | "text" | "button"): FieldDefinition =>
    (type === "select" ? { name, type, options: ["A"] } : { name, type }) as FieldDefinition;
  const shown = [field("Status", "select"), field("Due", "date"), field("Start", "date")];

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
