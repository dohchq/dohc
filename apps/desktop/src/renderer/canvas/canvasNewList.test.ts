import { datasetBaseFolder } from "@dohc/security-contract/dataset";
import { expect, it } from "vitest";
import { listDefaults } from "../collections/datasetDefinitionFromDrafts";
import { planList, type ListKind } from "./canvasNewList";

const plan = (kind: ListKind, name = "Tasks", taken: string[] = []) =>
  planList(kind, { ...listDefaults[kind], name }, (f) => taken.includes(f), "win32");

it("gives each view the least it needs and keeps the list outside canvas folders", () => {
  const shapes = (["table", "board", "calendar"] as const).map((kind) => {
    const result = plan(kind);
    if ("error" in result) throw Error(result.error);
    const [table] = result.definition.tables;
    expect(datasetBaseFolder(result.definition)).toBe("Tasks");
    expect(result.definition.operations.map((op) => op.kind)).toEqual([
      "read",
      "create",
      "edit",
      "delete",
    ]);
    expect(result.field).toBe(table!.fields[2]?.fieldId);
    return table!.fields.slice(1).map((f) => ({
      name: f.name,
      type: f.type,
      options: "options" in f ? f.options : undefined,
    }));
  });
  expect(shapes).toEqual([
    [{ name: "Name", type: "text", options: undefined }],
    [
      { name: "Name", type: "text", options: undefined },
      { name: "Status", type: "select", options: ["To do", "Doing", "Done"] },
    ],
    [
      { name: "Name", type: "text", options: undefined },
      { name: "Date", type: "date", options: undefined },
    ],
  ]);
});

it("refuses names that would land elsewhere or collide before anything is written", () => {
  expect(plan("table", "")).toEqual({ error: "Name the list." });
  expect(plan("table", "Shop/Tasks")).toEqual({ error: "Use a name without slashes." });
  expect(plan("table", "canvas-f0d85ec8-19ab-4aea-848a-e059e96b6a80")).toEqual({
    error: "Choose another name.",
  });
  expect("error" in plan("table", "CON")).toBe(true);
  expect(plan("table", "é".repeat(65))).toEqual({
    error: "This name uses 130 bytes. Shorten it to 128 bytes or less.",
  });
  expect(
    planList(
      "board",
      { ...listDefaults.board, name: "Tasks", options: "é".repeat(101) },
      () => false,
      "win32",
    ),
  ).toEqual({
    error: "This column uses 202 bytes. Shorten it to 200 bytes or less.",
  });
  expect(plan("board", "Tasks", ["Tasks"])).toEqual({
    error: "Tasks is already in this home. Choose another name.",
  });
  const same = planList(
    "calendar",
    { name: "Trips", first: "Date", field: "date", options: "" },
    () => false,
    "win32",
  );
  expect(same).toEqual({ error: "Give each field its own name." });
  const columns = planList(
    "board",
    { name: "Trips", first: "Name", field: "Stage", options: " , " },
    () => false,
    "win32",
  );
  expect(columns).toEqual({ error: "Add at least one column." });
});
