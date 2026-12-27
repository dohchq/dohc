import { describe, expect, it } from "vitest";
import { compileDatasetOperations } from "./dataset-compiler";

describe("shared dataset compiler", () => {
  it("propagates cancellation while building Collection actions", async () => {
    const controller = new AbortController();
    const build = compileDatasetOperations("globalThis.operations = {};", "data/operations.ts", {
      signal: controller.signal,
    });
    controller.abort();
    await expect(build).rejects.toBe(controller.signal.reason);
  });
  it("refuses module loading without resolving any filesystem dependency", async () => {
    for (const source of [
      'import value from "./private";globalThis.operations={read(){return value;}};',
      'globalThis.operations={read(){return import("https://example.com/source.js");}};',
      'const load=require;globalThis.operations={read(){return load("fs");}};',
      'globalThis.operations={read(){return require("node:fs");}};',
    ]) {
      await expect(compileDatasetOperations(source, "data/operations.ts")).rejects.toThrow();
    }
  });
  it("reports only real compiler line and column without disclosing source tokens, spoofed markers, or host paths", async () => {
    const secret = "SECRET_API_KEY_999";
    const bad = `const k = "${secret}";\nglobalThis.operations = { broken( { return "<stdin>:99:99:${secret}"; } };`;
    let caught = "";
    try {
      await compileDatasetOperations(bad, "data/operations.ts");
    } catch (error) {
      caught = error instanceof Error ? error.message : String(error);
    }
    expect(caught).toMatch(
      /^dohc could not build these Collection actions: syntax error at line 2, column \d+\. Fix the source\. Then approve again\.$/,
    );
    expect(caught).not.toContain(secret);
    expect(caught).not.toContain("99");
    expect(caught).not.toMatch(/[A-Za-z]:\\|\/Users\/|\/home\/|\/srv\//);
  });
});
