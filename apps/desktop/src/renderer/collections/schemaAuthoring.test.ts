import { describe, expect, it } from "vitest";
import { parseCollectionSchema, type CollectionSchema } from "@dohc/workspace-contracts";
import {
  addView,
  deleteView,
  renameView,
  serializeCollectionSchema,
  setFieldOptions,
  setOptionColor,
} from "./schemaAuthoring";

const FULL: CollectionSchema = {
  name: "Tasks",
  description: "Team tasks",
  fields: [
    { name: "Name", type: "text" },
    { name: "Estimate", type: "number" },
    { name: "Done", type: "checkbox" },
    { name: "Due", type: "date" },
    {
      name: "Status",
      type: "select",
      options: ["Todo", "Doing", "Done"],
      colors: { Doing: "amber", Done: "teal" },
    },
    { name: "Tags", type: "multi-select", options: ["a", "b"] },
    { name: "Owner", type: "person" },
    { name: "Blocks", type: "relation", collection: "projects/tasks", many: true },
    { name: "Link", type: "url" },
    { name: "Mark paid", type: "button" },
  ],
  views: [
    {
      name: "Board",
      kind: "board",
      groupBy: "Status",
      sort: [{ field: "Due", direction: "asc" }],
      visibleFields: ["Name", "Status", "Mark paid"],
      dateField: null,
    },
    {
      name: "Calendar",
      kind: "calendar",
      groupBy: null,
      sort: [],
      visibleFields: null,
      dateField: "Due",
    },
  ],
};

describe("serializeCollectionSchema", () => {
  it("round-trips every field type and view shape as a valid schema", () => {
    expect(serializeCollectionSchema(FULL)).toMatch(/^version: 1\n/);
    const parsed = parseCollectionSchema(serializeCollectionSchema(FULL));
    expect(parsed.status).toBe("valid");
    expect(parsed.reasons).toEqual([]);
    expect(parsed.schema).toEqual(FULL);
  });
});

describe("schema mutations", () => {
  it("setOptionColor recolors one option and ignores an unknown one", () => {
    const next = setOptionColor(FULL, "Status", "Done", "rose");
    expect(next.fields[4]).toEqual({
      name: "Status",
      type: "select",
      options: ["Todo", "Doing", "Done"],
      colors: { Doing: "amber", Done: "rose" },
    });
    expect(setOptionColor(FULL, "Status", "Gone", "rose")).toEqual(FULL);
    const odd = setFieldOptions(FULL, "Status", ["constructor"]);
    expect(odd.fields[4]).toEqual({ name: "Status", type: "select", options: ["constructor"] });
    expect(
      parseCollectionSchema(
        serializeCollectionSchema(setOptionColor(odd, "Status", "constructor", "plum")),
      ).schema.fields[4],
    ).toEqual({
      name: "Status",
      type: "select",
      options: ["constructor"],
      colors: { constructor: "plum" },
    });
  });

  it("addView, renameView, and deleteView round-trip", () => {
    const table = {
      name: "All",
      kind: "table" as const,
      groupBy: null,
      sort: [],
      visibleFields: null,
      dateField: null,
    };
    const added = addView(FULL, table);
    expect(added.views.map((view) => view.name)).toEqual(["Board", "Calendar", "All"]);
    const renamed = renameView(added, "All", "Everything");
    expect(renamed.views.at(-1)?.name).toBe("Everything");
    const deleted = deleteView(renamed, "Everything");
    expect(deleted.views).toEqual(FULL.views);
    expect(parseCollectionSchema(serializeCollectionSchema(renamed)).schema.views).toEqual(
      renamed.views,
    );
  });
});
