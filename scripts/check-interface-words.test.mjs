import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { checkInterfaceWords, scanInterfaceWordsSource } from "./check-interface-words.mjs";

const root = join(import.meta.dirname, "..");
const sample = "packages/interface-words/src/sample.ts";
const confirmations = "packages/interface-words/src/confirmations.ts";

test("rejects forbidden UI copy patterns in string and template literals", () => {
  const rules = (source, file = sample) =>
    scanInterfaceWordsSource(file, source).map((f) => f.rule);
  assert.deepEqual(
    rules('export const w = { ok: "OK", yes: "Yes", c: "Confirm" };', confirmations),
    ["generic-confirm", "generic-confirm", "generic-confirm"],
  );
  assert.deepEqual(
    rules(
      'export const w = { confirmButton: "Yes", OKButton: "OK", buttons: { delete: "Yes" }, transactionSuccessful: "Yes", booleanTrue: "Yes" }; export const buttons = { remove: "Yes" };',
    ),
    ["generic-confirm", "generic-confirm", "generic-confirm", "generic-confirm"],
  );
  assert.deepEqual(rules('export const w = { ask: "Are you sure?" };'), ["are-you-sure"]);
  assert.deepEqual(rules("export const w = { err: (x: string) => `dohc couldn't open ${x}.` };"), [
    "couldnt",
  ]);
  assert.deepEqual(rules('export const w = { a: "one — two", b: "1–2" };'), ["dash", "dash"]);
  assert.deepEqual(rules('export const w = { ok: "Saved!" };'), ["exclamation"]);
  assert.deepEqual(rules('export const w = { a: "Please try again.", b: "Seamless sync" };'), [
    "hype-or-filler",
    "hype-or-filler",
  ]);
  assert.deepEqual(rules('export const w = { a: "Dohc could not save." };'), ["brand-case"]);
});

test("ignores comments, property keys, switch cases, and type literals", () => {
  const source = `
    // Couldn't save — please check!
    export type Kind = "OK" | "Dohc";
    export const w = {
      couldnTKey: "dohc could not save.",
      refused: (reason: string) => {
        switch (reason) {
          case "Couldn't save!":
            return "dohc could not save this file.";
          default:
            return "dohc could not save.";
        }
      },
    };
  `;
  assert.deepEqual(scanInterfaceWordsSource(sample, source), []);
});

test("checks directory fixtures and repository wiring", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dohc-interface-words-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, sample);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, 'export const w = { msg: "Please confirm!" };');
  const { failures } = checkInterfaceWords(dir);
  assert.equal(failures.length, 2);
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.match(manifest.scripts["test:repo:source"], /node scripts\/check-interface-words\.mjs/u);
  assert.match(manifest.scripts["test:repo:source"], /scripts\/check-interface-words\.test\.mjs/u);
});
