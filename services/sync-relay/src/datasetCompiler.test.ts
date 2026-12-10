import { describe, expect, it } from "vitest";
import { initializeAppDatabase, evaluateAppOperation } from "@dohc/app-backend-runtime";
import { compileDatasetOperations } from "./datasetCompiler";

describe("the relay dataset compiler", () => {
  it("compiles typed source for the real isolated operation runtime", async () => {
    const source = await compileDatasetOperations(
      `type Input={value:string};globalThis.operations={read(_ctx:unknown,input:Input){return {value:input.value};}};`,
      "data/operations.ts",
    );
    const database = await initializeAppDatabase({
      schemaSql: "CREATE TABLE records(id TEXT PRIMARY KEY NOT NULL);",
      tables: ["records"],
    });
    const evaluated = await evaluateAppOperation({
      source,
      database,
      tables: ["records"],
      operation: "read",
      caller: { kind: "owner" },
      input: { value: "typed" },
      readOnly: true,
      nowMs: 1,
      requestId: "compiler-test",
    });
    expect(evaluated.result).toEqual({ value: "typed" });
  });
  it("refuses invalid syntax and oversized source before approval", async () => {
    await expect(compileDatasetOperations("function {", "data/operations.ts")).rejects.toThrow(
      "could not build these Collection actions",
    );
    await expect(
      compileDatasetOperations(" ".repeat(256 * 1024 + 1), "data/operations.ts"),
    ).rejects.toThrow("256 KiB");
  });
});
