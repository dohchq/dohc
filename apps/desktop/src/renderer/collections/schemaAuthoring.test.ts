import { describe, expect, it } from "vitest";
import { parseCollectionSchema, type CollectionSchema } from "@dohc/workspace-contracts";
import { serializeCollectionSchema } from "./schemaAuthoring";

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
