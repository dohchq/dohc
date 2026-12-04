import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { checkEffectBoundary } from "./check-effect-boundary.mjs";

const root = join(import.meta.dirname, "..");

function fixture(t, sources) {
  const dir = mkdtempSync(join(tmpdir(), "dohc-effect-boundary-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [path, source] of Object.entries(sources)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), source);
  }
  return dir;
}

const failures = (t, sources) => checkEffectBoundary(fixture(t, sources)).failures;

test("rejects direct and subpath Effect runtime imports from renderer, preload, collection-views, and mobile", (t) => {
  for (const [entry, statement] of [
    [
      "apps/desktop/src/renderer/View.tsx",
      'import { Effect } from "effect"; export const x = Effect;',
    ],
    [
      "apps/desktop/src/preload.ts",
      'import { Schedule } from "effect/Schedule"; export const s = Schedule;',
    ],
    [
      "packages/collection-views/src/Table.tsx",
      'import { Schema } from "@effect/schema"; export const s = Schema;',
    ],
    ["apps/mobile/src/Home.tsx", 'const e = require("effect"); export const x = e;'],
    ["apps/desktop/src/renderer/Lazy.tsx", 'export const load = () => import("effect/Stream");'],
  ]) {
    const [failure, ...rest] = failures(t, { [entry]: statement });
    assert.deepEqual(rest, [], entry);
    assert.match(
      failure,
      new RegExp(`^${entry.replaceAll("/", "\\/")} loads .*effect.* at run time\\.`),
      entry,
    );
  }
});

test("rejects transitive Effect runtime imports through relative modules and workspace packages", (t) => {
  const [failure, ...rest] = failures(t, {
    "packages/workspace-core/package.json": JSON.stringify({
      name: "@dohc/workspace-core",
      exports: { "./helper": "./src/helper.ts" },
    }),
    "packages/workspace-core/src/helper.ts":
      'import { Effect } from "effect"; export const run = () => Effect.void;',
    "apps/desktop/src/ipc/shared.ts": 'export { run } from "@dohc/workspace-core/helper";',
    "apps/desktop/src/preload.ts": 'import { run } from "./ipc/shared"; export const go = run;',
  });
  assert.deepEqual(rest, []);
  assert.match(
    failure,
    /^apps\/desktop\/src\/preload\.ts loads effect at run time through apps\/desktop\/src\/ipc\/shared\.ts, packages\/workspace-core\/src\/helper\.ts\./u,
  );

  const [mobileFailure, ...mobileRest] = failures(t, {
    "apps/mobile/index.js": 'require("./src/bootstrap.js");',
    "apps/mobile/src/bootstrap.js":
      'const { Effect } = require("effect"); module.exports = Effect;',
  });
  assert.deepEqual(mobileRest, []);
  assert.match(
    mobileFailure,
    /^apps\/mobile\/index\.js loads effect at run time through apps\/mobile\/src\/bootstrap\.js\./u,
  );
});

test("allows type-only Effect imports and test files", (t) => {
  assert.deepEqual(
    failures(t, {
      "apps/desktop/src/renderer/View.tsx":
        'import type { Effect } from "effect";\n' +
        'import { type Schedule } from "effect/Schedule";\n' +
        "export type Task = Effect.Effect<void> | Schedule.Schedule<void>;\n",
      "apps/desktop/src/renderer/View.test.tsx":
        'import { Effect } from "effect"; export const x = Effect;',
      "apps/mobile/src/Home.test.ts": 'import { Effect } from "effect"; export const x = Effect;',
    }),
    [],
  );
});

test("repository source checks include the Effect boundary guard and its tests", () => {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const source = manifest.scripts["test:repo:source"];
  assert.match(source, /node scripts\/check-effect-boundary\.mjs/u);
  assert.match(source, /scripts\/check-effect-boundary\.test\.mjs/u);
});
