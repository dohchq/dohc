import { expect, it } from "vitest";
import { checkReaderBundle } from "../scripts/build-engine-reader.mjs";

it.each(["net"])("rejects direct, node and subpath imports of %s", (name) => {
  for (const specifier of [name, `node:${name}`, `node:${name}/promises`]) {
    expect(() => checkReaderBundle(`import ${JSON.stringify(specifier)}`)).toThrow(
      "Reader import refused",
    );
    expect(() => checkReaderBundle(`require(${JSON.stringify(specifier)})`)).toThrow(
      "Reader import refused",
    );
    expect(() => checkReaderBundle(`import(${JSON.stringify(specifier)})`)).toThrow(
      "Reader import refused",
    );
  }
});

it.each([
  'const load = require; load("node:crypto")',
  'process.getBuiltinModule("crypto")',
  'process.binding("tcp_wrap")',
  "__require(variable)",
])("rejects loader escape: %s", (code) => {
  expect(() => checkReaderBundle(code)).toThrow();
});
