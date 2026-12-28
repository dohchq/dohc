// @vitest-environment node
import { expect, it } from "vitest";
import { DEFAULT_LIMITS } from "../../../packages/app-backend-runtime/src/protocol.ts";
import { attempt, MEMORY_BYTES, TIME_MS } from "./sandbox.ts";

it("uses the limits an app gets", () => {
  expect(MEMORY_BYTES).toBe(DEFAULT_LIMITS.memoryBytes);
  expect(TIME_MS).toBe(DEFAULT_LIMITS.evaluationMs);
});

it.each([
  ["files", `require("node:fs").readFileSync("a")`, "ReferenceError: 'require' is not defined"],
  ["online", `fetch("https://example.com")`, "ReferenceError: 'fetch' is not defined"],
  ["time", "while (true) {}", "InternalError: interrupted"],
  ["time", "({ toJSON() { while (true) {} } })", "InternalError: interrupted"],
  ["memory", "new Uint8Array(2 ** 28)", "InternalError: out of memory"],
  [
    "memory",
    "const all = []; while (true) all.push('x'.repeat(1 << 20) + all.length)",
    "InternalError: out of memory",
  ],
])("stops code at the %s limit: %s", async (reason, code, text) => {
  expect(await attempt(code)).toEqual({ ok: false, reason, text });
});

it("offers nothing from the page", async () => {
  const code = `[typeof process, typeof window, typeof document, typeof XMLHttpRequest, typeof WebSocket, typeof WebAssembly]`;
  expect(await attempt(code)).toEqual({
    ok: true,
    text: JSON.stringify(Array(6).fill("undefined")),
  });
  // An import needs a module, which an action's code is not.
  expect(await attempt("import('node:fs').constructor.name")).toMatchObject({ ok: true });
});

it("shows what other code gives", async () => {
  expect(await attempt("1 + 1")).toEqual({ ok: true, text: "2" });
  expect(await attempt("undefined")).toEqual({ ok: true, text: "undefined" });
  expect(await attempt("10n ** 20n")).toEqual({ ok: true, text: "100000000000000000000n" });
  expect(await attempt("'x'.repeat(1000)")).toMatchObject({
    ok: true,
    text: "x".repeat(160) + "…",
  });
  expect(await attempt("const a = {}; a.a = a; a")).toMatchObject({ ok: true });
  expect(await attempt("let =")).toMatchObject({
    ok: false,
    text: expect.stringMatching(/^SyntaxError/),
  });
  expect(await attempt("throw null")).toEqual({ ok: false, text: "null" });
  // One run leaves nothing for the next.
  await attempt("globalThis.left = 1");
  expect(await attempt("typeof left")).toEqual({ ok: true, text: "undefined" });
});
