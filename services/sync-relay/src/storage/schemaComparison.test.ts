import { expect, it } from "vitest";
import { matchesSchema } from "./schemaComparison";

it("requires every schema object by name and definition, allowing SQL formatting differences", () => {
  const schema = {
    tasks: "CREATE TABLE tasks(id INTEGER)",
    by_id: "CREATE INDEX by_id ON tasks(id)",
  };
  const index = { name: "by_id", sql: schema.by_id };
  const table = { name: "tasks", sql: " CREATE TABLE tasks(id\n  INTEGER); " };

  expect(matchesSchema([index, table], schema)).toBe(true);
  expect(matchesSchema([index], schema)).toBe(false);
  expect(
    matchesSchema([index, table, { name: "users", sql: "CREATE TABLE users(id)" }], schema),
  ).toBe(false);
  expect(matchesSchema([{ ...index, name: "old_id" }, table], schema)).toBe(false);
  expect(matchesSchema([index, { ...table, sql: "CREATE TABLE tasks(id TEXT)" }], schema)).toBe(
    false,
  );
  expect(matchesSchema([index, { ...table, sql: null }], schema)).toBe(false);
});
