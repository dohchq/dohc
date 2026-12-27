import type { FieldDefinition } from "@dohc/workspace-contracts/collection";
import { describe, expect, it } from "vitest";
import type { RecordValue } from "../server/phoneCollections";
import type {
  DocumentCollectionRecord,
  DocumentCollectionSummary,
} from "../server/phoneDocumentCollections";
import {
  boardSections,
  calendarSections,
  filterRecords,
  phoneViews,
  recordsChanged,
  sortRecords,
  sortViewRecords,
  pageAtEnd,
} from "./documentViews";

const status: FieldDefinition = {
  name: "Status",
  type: "select",
  options: ["Todo", "Doing", "Done"],
};
const tags: FieldDefinition = { name: "Tags", type: "multi-select", options: ["A", "B"] };
const due: FieldDefinition = { name: "Due", type: "date" };
const done: FieldDefinition = { name: "Done", type: "checkbox" };
const project: FieldDefinition = {
  name: "Project",
  type: "relation",
  collection: "Projects",
  many: true,
};

const collection = (
  fields: FieldDefinition[],
  views?: DocumentCollectionSummary["views"],
): DocumentCollectionSummary => ({
  path: "Tasks",
  name: "Tasks",
  description: null,
  status: "valid",
  fields,
  ...(views ? { views } : {}),
});

let seq = 0;
const record = (
  title: string,
  values: Record<string, RecordValue> = {},
): DocumentCollectionRecord => ({
  path: `Tasks/${title}.md`,
  objectId: `obj-${(seq += 1)}`,
  recordId: null,
  title,
  values,
});
const titles = (records: readonly DocumentCollectionRecord[]) => records.map((r) => r.title);

describe("phoneViews", () => {
  it("keeps saved views in order with their saved sort, and adds only the kinds none of them is", () => {
    const views = phoneViews(
      collection(
        [status, due, done],
        [
          {
            name: "Inbox",
            kind: "table",
            groupBy: null,
            dateField: null,
            sort: [{ field: "Due", direction: "desc" }],
          },
          { name: "By done", kind: "board", groupBy: "Done", dateField: null, sort: [] },
          null,
        ],
      ),
    );
    expect(views).toEqual([
      { name: "Inbox", sort: [{ field: "Due", direction: "desc" }], kind: "list" },
      { name: "By done", sort: [], kind: "board", field: done },
      { name: "Calendar", sort: [], kind: "calendar", field: "Due" },
    ]);
  });
});

describe("sortRecords", () => {
  it("uses the current locale for titles and preserves the order of ties in both directions", () => {
    const names = ["Task 10", "task 2", "Task 02", "Café", "CAFE", "Ä", "Z"];
    const records = names.map((name) => record(name));
    for (const ascending of [true, false]) {
      const expected = [...names].sort((a, b) => {
        const order = a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
        return ascending ? order : -order;
      });
      expect(titles(sortRecords(records, { field: null, ascending }))).toEqual(expected);
    }
  });

  it("compares numbers by value and keeps empty fields last descending", () => {
    const records = [
      record("missing"),
      record("low", { Score: -10 }),
      record("high", { Score: -2 }),
      record("empty", { Score: null }),
    ];
    expect(titles(sortRecords(records, { field: "Score", ascending: false }))).toEqual([
      "high",
      "low",
      "missing",
      "empty",
    ]);
  });

  it("orders missing and stored values like the desktop query, with text in code point order", () => {
    const records = [
      record("two", { Key: "item2" }),
      record("ten", { Key: "item10" }),
      record("upper", { Key: "Z" }),
      record("empty", { Key: "" }),
      record("null", { Key: null }),
      record("missing"),
      record("emoji", { Key: "😀" }),
      record("wide", { Key: "～" }),
    ];
    const order = ["missing", "null", "empty", "upper", "ten", "two", "wide", "emoji"];
    expect(titles(sortViewRecords(records, [{ field: "Key", direction: "asc" }]))).toEqual(order);
    expect(titles(sortViewRecords(records, [{ field: "Key", direction: "desc" }]))).toEqual(
      order.reverse(),
    );
    expect(titles(sortRecords(records.slice(0, 2), { field: "Key", ascending: true }))).toEqual([
      "two",
      "ten",
    ]);
  });
});

describe("filterRecords and filterChoices", () => {
  const records = [
    record("one", { Status: "Done", Tags: ["A", "B"], Done: true, Project: ["rec_p1"] }),
    record("two", { Status: "Todo", Tags: [], Done: false }),
    record("three", { Status: "", Project: ["rec_p2", "rec_p1"] }),
  ];

  it("matches a select, a multi-select's item, Empty for missing and [] values, and an unchecked box as missing too", () => {
    const by = (field: FieldDefinition, value: string | boolean | null) =>
      titles(filterRecords(records, { field, value, label: "" }));
    expect(by(status, "Done")).toEqual(["one"]);
    expect(by(status, null)).toEqual(["three"]);
    expect(by(tags, "B")).toEqual(["one"]);
    expect(by(tags, null)).toEqual(["two", "three"]);
    expect(by(done, true)).toEqual(["one"]);
    expect(by(done, false)).toEqual(["two", "three"]);
    expect(by(project, "rec_p1")).toEqual(["one", "three"]);
    expect(by({ ...project, many: false }, null)).toEqual(["two"]);
    expect(filterRecords(records, null)).toBe(records);
  });
});

describe("boardSections", () => {
  it("orders a select's lanes as the desktop does: no value first, options, then unknown values; empty lanes left out", () => {
    const records = [
      record("a", { Status: "Done" }),
      record("b", { Status: "Archived" }),
      record("c", {}),
      record("d", { Status: "Todo" }),
      record("e", { Status: "Done" }),
      record("f", { Status: "null" }),
    ];
    expect(boardSections(records, status, {}).map((s) => [s.key, s.title, titles(s.data)])).toEqual(
      [
        ["", "No Status", ["c"]],
        ['"Todo"', "Todo", ["d"]],
        ['"Done"', "Done", ["a", "e"]],
        ['"Archived"', "Archived", ["b"]],
        ['"null"', "null", ["f"]],
      ],
    );
  });
});

describe("calendarSections", () => {
  const today = new Date(2026, 11, 11, 15, 30);

  it("groups by day earliest first, puts missing and impossible dates under No date, and points at today", () => {
    const { sections, todayIndex } = calendarSections(
      [
        record("later", { Due: "2026-12-20" }),
        record("bad", { Due: "2026-02-30" }),
        record("past", { Due: "2026-01-02" }),
        record("now", { Due: "2026-12-11" }),
        record("none", {}),
        record("now2", { Due: "2026-12-11" }),
        record("time", { Due: "2026-12-11T09:00" }),
      ],
      "Due",
      today,
    );
    expect(sections.map((s) => [s.key, titles(s.data)])).toEqual([
      ["2026-01-02", ["past"]],
      ["2026-12-11", ["now", "now2"]],
      ["2026-12-20", ["later"]],
      ["", ["bad", "none", "time"]],
    ]);
    expect(todayIndex).toBe(1);
    expect(sections[1]?.title.startsWith("Today, ")).toBe(true);
    expect(sections[3]?.title).toBe("No date");
  });
});

describe("recordsChanged", () => {
  const listing = [
    { path: "tasks/a.md", objectId: "object-a", page: true },
    { path: "tasks/notes.txt", objectId: "object-t", page: false },
    { path: "tasks/older/c.md", objectId: "object-c", page: true },
    { path: "notes/d.md", objectId: "object-d", page: true },
    { path: "tasks/collection.yaml", objectId: "object-s", page: false },
  ];
  it("reads the records again when the feed names one or the settings, or can't say what changed", () => {
    // A field edited elsewhere keeps the record's path and object, so only the feed tells.
    expect(recordsChanged({ files: ["object-a"] }, listing, "tasks")).toBe(true);
    expect(recordsChanged({ files: ["object-s"] }, listing, "tasks")).toBe(true);
    expect(recordsChanged({ files: [] }, listing, "tasks")).toBe(true);
    expect(recordsChanged(null, listing, "tasks")).toBe(true);
    expect(recordsChanged({ files: ["object-a"] }, null, "tasks")).toBe(true);
    // Not a record of this Collection: another folder, a folder inside it, a file that isn't Markdown, a chat.
    expect(recordsChanged({ files: ["object-d"] }, listing, "tasks")).toBe(false);
    expect(recordsChanged({ files: ["object-c"] }, listing, "tasks")).toBe(false);
    expect(recordsChanged({ files: ["object-t"] }, listing, "tasks")).toBe(false);
    expect(recordsChanged({ chats: ["thread-1"] }, listing, "tasks")).toBe(false);
    expect(recordsChanged({ chats: ["thread-1"] }, null, "tasks")).toBe(false);
  });
});

describe("the end of the records", () => {
  const next = "Stops/Stop 050.md";

  it("reads the next page of a sort, a filter, a board or a calendar once someone scrolls to it", () => {
    expect(pageAtEnd({ nextPath: next, reading: null, readsAll: true, scrolled: true })).toBe(next);
    // A filter that matches few records shows its end without scrolling, and reads no more by itself.
    expect(
      pageAtEnd({ nextPath: next, reading: null, readsAll: true, scrolled: false }),
    ).toBeNull();
  });
});
