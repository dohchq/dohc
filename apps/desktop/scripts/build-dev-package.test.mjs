import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { buildDevPackage } from "./build-dev-package.mjs";

const run = promisify(execFile);
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

/** Copies an installed package and what it needs, as npm would install them, without the network. */
async function install(name, from, modules, copied = new Set()) {
  if (copied.has(name)) return;
  const paths = createRequire(join(from, "package.json")).resolve.paths(name);
  let source, manifest;
  for (const path of paths) {
    source = await realpath(join(path, name)).catch(() => null);
    if (source) break;
  }
  if (!source) return; // esbuild's binary for another computer.
  copied.add(name);
  manifest = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
  await cp(source, join(modules, name), {
    recursive: true,
    filter: (path) => !path.slice(source.length).split(/[\\/]/).includes("node_modules"),
  });
  for (const child of Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies }))
    await install(child, source, modules, copied);
}

test("the package makes and runs an app outside this repository", async (t) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "dohc-dev-package-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const built = join(root, "built"),
    modules = join(root, "install/node_modules"),
    installed = join(modules, "dohc-dev");
  const { dependencies } = await buildDevPackage({ destination: built });
  // npm decides which files a package holds, so the test runs what npm would send.
  await mkdir(installed, { recursive: true });
  const npm = join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");
  const unixNpm = join(dirname(process.execPath), "../lib/node_modules/npm/bin/npm-cli.js");
  const cli = await realpath(npm).catch(() => realpath(unixNpm));
  const { stdout: packed } = await run(process.execPath, [cli, "pack", "--dry-run", "--json"], {
    cwd: built,
  });
  const files = JSON.parse(packed)[0].files.map(({ path }) => path);
  for (const path of files) await cp(join(built, path), join(installed, path));
  // The bundler's list of what it used decides these: npm packages, this repository's MIT packages, and data.
  for (const notice of ["react", "@dohc-app-kit", "@dohc-workspace-contracts", "pathFoldData"])
    assert.ok(files.includes(`licenses/${notice}.txt`), `${notice} has no notice`);
  for (const name of Object.keys(dependencies))
    await install(
      name,
      join(
        repoRoot,
        name.startsWith("@types/") ? "packages/app-kit" : "packages/app-backend-runtime",
      ),
      modules,
    );

  const app = join(root, "work/personal-control-tower");
  await cp(join(repoRoot, "examples/personal-control-tower"), app, { recursive: true });
  const bin = join(installed, "dohc-dev.mjs");
  const { stdout, stderr } = await run(
    process.execPath,
    [
      bin,
      "--check",
      "--json",
      "--call",
      'workouts.logWorkout={"date":"2026-01-02","activity":"Swim","minutes":30,"effort":"Easy"}',
      "--call",
      "workouts.listWorkouts",
    ],
    { cwd: app },
  );
  assert.equal(stderr, "");
  const events = stdout.trim().split("\n").map(JSON.parse);
  assert.equal(events[0].ok, true);
  assert.equal(events[1].result[0].activity, "Swim");
  assert.equal(events[2].event, "checked");
  assert.equal(events[2].ok, true);

  await assert.rejects(run(process.execPath, [bin, "--chekc"], { cwd: app }), (error) => {
    assert.equal(error.code, 2);
    assert.match(error.stderr, /^Unknown option '--chekc'\.$/m);
    return true;
  });

  // A new app's editor knows React, the app kit, an operation's context, and what the app's own operations take and
  // answer, from the package alone.
  const made = join(root, "work/tasks");
  await run(process.execPath, [bin, "tasks", "--new", "--check"], { cwd: join(root, "work") });
  const kit = createRequire(join(repoRoot, "packages/app-kit/package.json"));
  const tsc = join(dirname(kit.resolve("typescript/package.json")), "bin/tsc");
  const typecheck = () => run(process.execPath, [tsc, "-p", made]);
  await typecheck();
  for (const [file, from, to] of [
    ["backend.ts", "ctx.db.execute", "ctx.db.exec"],
    ["backend.ts", "clearDone(ctx)", "async clearDone(ctx)"],
    ["backend.ts", "async clearDone", "forget() {},\n  async clearDone"],
    ["src/App.tsx", "disabled={add.pending}", "disabled={add.waiting}"],
    ["src/App.tsx", '"deleteTask"', '"removeTask"'],
    ["src/App.tsx", 'field: "Title"', 'field: "Name"'],
    ["src/App.tsx", "values: { Title: draft.title }", "values: { Title: 1 }"],
    ["src/App.tsx", "checked={values.Done}", "checked={values.Finished}"],
    ["src/App.tsx", 'import "./styles.css";', 'export * from "dohc/effects";'],
  ]) {
    const text = await readFile(join(made, file), "utf8");
    assert.ok(text.includes(from));
    await writeFile(join(made, file), text.replace(from, to));
  }
  await assert.rejects(typecheck(), ({ stdout }) => {
    assert.match(stdout, /backend\.ts.* Property 'exec' does not exist/);
    assert.match(stdout, /backend\.ts.* Type '\(ctx: .*Promise<.*is not assignable/);
    assert.match(stdout, /backend\.ts.* Type '\(\) => void' is not assignable/);
    assert.match(stdout, /App\.tsx.* Property 'waiting' does not exist/);
    assert.match(stdout, /App\.tsx.* '"removeTask"' is not assignable to .*"deleteTask"/);
    assert.match(
      stdout,
      /App\.tsx.* '"Name"' is not assignable to type '"Done" \| "ID" \| "Title"'/,
    );
    assert.match(stdout, /App\.tsx.* 'number' is not assignable to type 'string'/);
    assert.match(stdout, /App\.tsx.* Property 'Finished' does not exist/);
    assert.match(stdout, /App\.tsx.* Cannot find module 'dohc\/effects'/);
    return true;
  });
});

test("building the package replaces only an earlier one", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "dohc-dev-package-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "notes.txt"), "mine");
  await assert.rejects(buildDevPackage({ destination: root }), /holds something else/);
  assert.equal(await readFile(join(root, "notes.txt"), "utf8"), "mine");
});
