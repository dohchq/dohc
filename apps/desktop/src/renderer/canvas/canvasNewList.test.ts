import { expect, it } from "vitest";
import { planList, type ListKind } from "./canvasNewList";

const plan = (kind: ListKind, name = "Tasks", taken: string[] = []) =>
  planList(kind, name, (f) => taken.includes(f), "win32");

it("refuses names that would land elsewhere or collide before anything is written", () => {
  expect(plan("table", "")).toEqual({ error: "Name the list." });
  expect(plan("table", "Shop/Tasks")).toEqual({ error: "Remove slashes from the name." });
  expect(plan("table", "canvas-f0d85ec8-19ab-4aea-848a-e059e96b6a80")).toEqual({
    error: "Choose another name.",
  });
  expect("error" in plan("table", "CON")).toBe(true);
  expect(plan("table", "é".repeat(65))).toEqual({
    error: "This name uses 130 bytes. The limit is 128 bytes.",
  });
  expect(plan("board", "Tasks", ["Tasks"])).toEqual({
    error: "Tasks already exists.",
  });
});
