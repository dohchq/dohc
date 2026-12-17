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
  chosenView,
  filterChoices,
  filterRecords,
  phoneViews,
  sampleNotice,
  sortRecords,
  sortViewRecords,
  splitRelation,
  viewReadsAll,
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
  it("adds List, a Board by the first select and a Calendar by the first date field without saved views", () => {
    expect(phoneViews(collection([{ name: "Name", type: "text" }]))).toEqual([
      { name: "List", sort: [], kind: "list" },
    ]);
    expect(phoneViews(collection([due, status, { name: "Later", type: "date" }]))).toEqual([
      { name: "List", sort: [], kind: "list" },
      { name: "Board", sort: [], kind: "board", field: status },
      { name: "Calendar", sort: [], kind: "calendar", field: "Due" },
    ]);
  });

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

  it("shows a saved Board without its grouping field as a list, as the desktop shows it as a Table", () => {
    const views = phoneViews(
      collection(
        [status, due],
        [{ name: "Lanes", kind: "board", groupBy: null, dateField: null, sort: [] }],
      ),
    );
    expect(views.map((view) => [view.name, view.kind])).toEqual([
      ["Lanes", "list"],
      ["Calendar", "calendar"],
    ]);
  });

  it("falls back as the desktop does: a board without its field to a list, a calendar to the first date field, else drops it", () => {
    const views = phoneViews(
      collection(
        [
          { name: "Name", type: "text" },
          { name: "Go", type: "button" },
        ],
        [
          { name: "Lanes", kind: "board", groupBy: "Go", dateField: null, sort: [] },
          { name: "Days", kind: "calendar", groupBy: null, dateField: "Gone", sort: [] },
        ],
      ),
    );
    expect(views).toEqual([{ name: "Lanes", sort: [], kind: "list" }]);
    expect(
      phoneViews(
        collection(
          [status, due],
          [{ name: "Days", kind: "calendar", groupBy: null, dateField: "Gone", sort: [] }],
        ),
      ).map((view) => [view.name, view.kind, view.kind === "calendar" ? view.field : null]),
    ).toEqual([
      ["List", "list", null],
      ["Days", "calendar", "Due"],
      ["Board", "board", null],
    ]);
  });
});

describe("chosenView and viewReadsAll", () => {
  it("keeps the chosen view by kind and name, else the first, and reads every record for all but an unsorted list", () => {
    const views = phoneViews(
      collection(
        [status, due],
        [
          {
            name: "Recent",
            kind: "table",
            groupBy: null,
            dateField: null,
            sort: [{ field: "Due", direction: "desc" }],
          },
        ],
      ),
    );
    expect(chosenView(views, null)?.name).toBe("Recent");
    expect(chosenView(views, "calendar:Calendar")?.kind).toBe("calendar");
    expect(chosenView(views, "board:Gone")?.name).toBe("Recent");
    expect(chosenView([], null)).toBeNull();
    expect(views.map(viewReadsAll)).toEqual([true, true, true]);
    expect(viewReadsAll(phoneViews(collection([status]))[0] ?? null)).toBe(false);
    expect(viewReadsAll(null)).toBe(false);
  });
});

describe("sortRecords", () => {
  it("uses Due to order records with the same saved Status, under a temporary phone sort", () => {
    const schedule = collection(
      [{ ...status, options: ["Booked", "Todo"] }, due, done],
      [
        {
          name: "Schedule",
          kind: "table",
          groupBy: null,
          dateField: null,
          sort: [
            { field: "Status", direction: "asc" },
            { field: "Due", direction: "asc" },
          ],
        },
      ],
    );
    const view = chosenView(phoneViews(schedule), null);
    const records = [
      record("A", { Status: "Booked", Due: "2026-12-20", Done: true }),
      record("B", { Status: "Booked", Due: "2026-12-14", Done: true }),
      record("C", { Status: "Todo", Due: "2026-12-10", Done: false }),
    ];
    expect(viewReadsAll(view)).toBe(true);
    const saved = sortViewRecords(records, view?.sort ?? []);
    expect(titles(saved)).toEqual(["B", "A", "C"]);
    expect(titles(sortRecords(saved, { field: "Done", ascending: true }))).toEqual(["C", "B", "A"]);
  });

  it("reverses only the descending key and breaks full ties by path", () => {
    const records = [
      record("Z", { Status: "Done", N: 10 }),
      record("B", { Status: "Done", N: 2 }),
      record("A", { Status: "Done", N: 10 }),
      record("C", { Status: "Doing" }),
      record("D", { Status: "Done" }),
    ];
    const saved = sortViewRecords(records, [
      { field: "Status", direction: "asc" },
      { field: "N", direction: "desc" },
    ]);
    expect(titles(saved)).toEqual(["C", "A", "Z", "B", "D"]);
    expect(sortViewRecords(records, [])).toBe(records);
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

  it("sorts by a field or the title, with empty values first ascending and last descending, as the desktop", () => {
    const records = [record("b", { N: 2 }), record("a", {}), record("c", { N: 10 })];
    expect(titles(sortRecords(records, { field: "N", ascending: true }))).toEqual(["a", "b", "c"]);
    expect(titles(sortRecords(records, { field: "N", ascending: false }))).toEqual(["c", "b", "a"]);
    expect(titles(sortViewRecords(records, [{ field: "N", direction: "asc" }]))).toEqual([
      "a",
      "b",
      "c",
    ]);
    expect(titles(sortRecords(records, { field: null, ascending: true }))).toEqual(["a", "b", "c"]);
    expect(sortRecords(records, null)).toBe(records);
  });
});

describe("sampleNotice", () => {
  const read = { truncated: false, readsAll: true, more: true, filtered: false, count: 230 };

  it("says a sorted or grouped view holds only the records read, with the limit and the count", () => {
    expect(sampleNotice(read)).toBe(
      "Showing only the 230 records read, and there are more. The phone reads 200 records to sort or group, or more if you scrolled further.",
    );
    expect(sampleNotice({ ...read, filtered: true })).toContain("only the 230 records read");
    expect(sampleNotice({ ...read, truncated: true })).toBe(
      "Searched only the first 200 records, and there are more.",
    );
  });

  it("says nothing when every record was read or the list pages as it scrolls", () => {
    expect(sampleNotice({ ...read, more: false })).toBeNull();
    expect(sampleNotice({ ...read, readsAll: false })).toBeNull();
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

  it("offers a checkbox's two states, a select's options, and the read records' links by name, each then Empty", () => {
    expect(filterChoices(done, records, {}).map((c) => c.value)).toEqual([true, false]);
    expect(filterChoices(status, records, {})).toEqual([
      { label: "Todo", value: "Todo" },
      { label: "Doing", value: "Doing" },
      { label: "Done", value: "Done" },
      { label: "Empty", value: null },
    ]);
    expect(filterChoices(project, records, { rec_p1: "Zeta", rec_p2: "Alpha" })).toEqual([
      { label: "Alpha", value: "rec_p2" },
      { label: "Zeta", value: "rec_p1" },
      { label: "Empty", value: null },
    ]);
  });

  it("names a value written by hand as itself, even one an object inherits", () => {
    const written = [record("one", { Project: ["toString", "Acme"] })];
    expect(filterChoices(project, written, {})).toEqual([
      { label: "Acme", value: "Acme" },
      { label: "toString", value: "toString" },
      { label: "Empty", value: null },
    ]);
  });
});

describe("splitRelation", () => {
  const paths = { rec_p1: "Projects/Apollo.md" };

  it("links the records the server placed and keeps any other value as text", () => {
    expect(splitRelation(["rec_p1", "Acme", "toString"], paths)).toEqual({
      linked: ["rec_p1"],
      unlinked: ["Acme", "toString"],
    });
    expect(splitRelation("rec_p1", paths)).toEqual({ linked: ["rec_p1"], unlinked: [] });
  });

  it("leaves out an empty value, so a cleared relation shows nothing", () => {
    for (const value of [null, undefined, "", [null], [""], []])
      expect(splitRelation(value, paths)).toEqual({ linked: [], unlinked: [] });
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

  it("puts a checkbox in checked and not-checked lanes, and labels a relation's lane by name", () => {
    expect(
      boardSections([record("a", { Done: true }), record("b", {})], done, {}).map((s) => [
        s.title,
        titles(s.data),
      ]),
    ).toEqual([
      ["Checked", ["a"]],
      ["Not checked", ["b"]],
    ]);
    expect(
      boardSections([record("a", { Project: ["rec_p1"] }), record("b", { Project: [] })], project, {
        rec_p1: "Launch",
      }).map((s) => s.title),
    ).toEqual(["No Project", "Launch"]);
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

  it("points at the next day after today, or the last day when every day is past", () => {
    const records = [record("a", { Due: "2026-12-01" }), record("b", { Due: "2026-12-14" })];
    expect(calendarSections(records, "Due", today).todayIndex).toBe(1);
    expect(calendarSections(records.slice(0, 1), "Due", today).todayIndex).toBe(0);
    expect(
      calendarSections([record("a", { Due: "2026-11-01" }), records[0]!], "Due", today).todayIndex,
    ).toBe(1);
    expect(calendarSections([], "Due", today)).toEqual({ sections: [], todayIndex: 0 });
  });
});
