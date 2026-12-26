import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import {
  affectedPackages,
  packageReferences,
  readWorkspacePackages,
  scriptCommand,
} from "./selection.mjs";
import { repoRoot } from "./process.mjs";
import { desktopProofTags } from "./verify.mjs";

const slash = (path) => path.replaceAll("\\", "/");
const fileId = (path) => slash(relative(repoRoot, path));
// With ten, forecasts for a rebuilt engine came within 20 s of the gate's limit.
export const JS_SHARDS = 12;
// A worker runs two slots of tasks until the prepared build arrives. Then desktop proofs, which take
// two slots each and mostly wait on the app, can run in pairs: with three slots, workers used about
// 55% of their four CPUs and the longest proofs ran last, alone.
export const JS_WAITING_SLOTS = 2;
export const JS_PREPARED_SLOTS = 4;
export const JS_NATIVE_READY_SECONDS = 90;
export const JS_LINT_TASK_ID = "repository:pnpm lint";
const splitNativeFile = "services/share-web/src/selfHostedLiveNative.integration.ts";
export const BROWSER_TEST_FILES = new Set(["examples/hex-tactics/hex-tactics.test.mts"]);
export const SELF_HOST_BROWSER_FILES = new Set([
  "services/share-web/src/namedRecipientAuthenticatedNative.integration.ts",
]);

const databasePackages = new Set([
  "@dohc/workspace-postgres",
  "@dohc/workspace-auth",
  "@dohc/workspace-api",
  "@dohc/share-web",
  "@dohc/sync-relay",
]);

// Partition the same execution units that the runner schedules. A large file
// stays whole; small files share their package and project initialization.
/** A vitest group's simulated seconds: two files at a time, one for app-backend-runtime. */
export const vitestGroupWeight = (tasks, pkg) =>
  Math.max(
    ...tasks.map((task) => task.weight),
    tasks.reduce((sum, task) => sum + task.weight, 0) /
      (pkg === "@dohc/app-backend-runtime" ? 1 : 2),
  ) + 4;

export function javascriptGroups(tasks) {
  const packages = Map.groupBy(
    tasks.filter((task) => task.kind === "vitest"),
    (task) => JSON.stringify([task.package, task.project, Boolean(task.native)]),
  );
  const groups = [];
  for (const [key, files] of [...packages].sort(([a], [b]) => a.localeCompare(b))) {
    const chunks = [];
    for (const task of files.toSorted((a, b) => b.weight - a.weight || a.id.localeCompare(b.id))) {
      const weight = task.weight;
      const chunk = chunks
        .filter((chunk) => chunk.weight + weight <= (files[0].native ? 60 : 120))
        .sort((a, b) => b.weight - a.weight)[0];
      if (chunk) {
        chunk.tasks.push(task);
        chunk.weight += weight;
      } else chunks.push({ tasks: [task], weight });
    }
    groups.push(
      ...chunks.map((chunk, index) => ({
        ...chunk,
        id: `vitest-group:${key}:${index}`,
        kind: "vitest",
        pkg: files[0].package,
        native: Boolean(files[0].native),
        // Vitest runs two workers per group (one for app-backend-runtime), and projection or
        // desktop suites contend more heavily. The simulator counts those as 2.5 of four CPUs.
        cpu:
          files[0].package === "@dohc/ydoc-projection" ||
          (files[0].package === "@dohc/desktop" && files[0].project === "desktop")
            ? 2.5
            : files[0].package === "@dohc/app-backend-runtime"
              ? 1
              : 2,
        resource: databasePackages.has(files[0].package)
          ? "postgres"
          : files[0].package === "@dohc/mobile"
            ? "mobile-editor"
            : null,
        weight: vitestGroupWeight(chunk.tasks, files[0].package),
      })),
    );
  }
  groups.push(
    ...tasks
      .filter((task) => task.kind !== "vitest")
      .map((task) => {
        const lint = task.id === JS_LINT_TASK_ID;
        const browser = task.kind === "desktop" || task.kind === "accounts";
        return {
          id: task.id,
          kind: task.kind,
          tasks: [task],
          native: Boolean(task.native),
          resource: task.resource,
          cpu: lint || task.id === "typecheck:@dohc/desktop" ? 2.5 : browser ? 2 : 1,
          slots: lint ? JS_PREPARED_SLOTS : browser ? 2 : undefined,
          weight: task.weight,
        };
      }),
  );
  return groups;
}

/** Groups that wait for the worker's PostgreSQL. The others start without it. */
export const needsPostgres = (group) =>
  group.resource === "postgres" || ["desktop", "accounts", "self-host-native"].includes(group.kind);

/** The order one worker starts its groups in: lint, which runs alone, and then the longest first. */
export const startOrder = (groups) =>
  groups.toSorted(
    (a, b) =>
      Number(b.id === JS_LINT_TASK_ID) - Number(a.id === JS_LINT_TASK_ID) ||
      b.weight - a.weight ||
      a.id.localeCompare(b.id),
  );

// Starting Vitest and importing the split proof file, however many of its tests then run.
export const NATIVE_PROOF_START_SECONDS = 10;

/**
 * One worker's groups as it runs them. Its tests from the split proof file share one Vitest
 * process, as they do in the local gate, because starting one takes longer than most of the tests.
 */
export function workerGroups(groups) {
  const proofs = groups.filter((group) => group.kind === "self-host-native" && group.tasks[0].name);
  if (!proofs.length) return groups;
  return [
    ...groups.filter((group) => !proofs.includes(group)),
    {
      ...proofs[0],
      id: `self-host-native:${splitNativeFile}`,
      tasks: proofs.flatMap((group) => group.tasks),
      weight: proofs.reduce((sum, group) => sum + group.weight, NATIVE_PROOF_START_SECONDS),
    },
  ];
}

export function simulateJavascript(
  groups,
  {
    nativeReady = JS_NATIVE_READY_SECONDS,
    // Rounded medians from the same worker records as nativeReady.
    inventory = 8,
    postgres = 14,
  } = {},
) {
  if (!groups.length) return { seconds: 0, steps: [] };
  if (!groups.some((group) => group.native)) nativeReady = 0;
  const ordered = startOrder(workerGroups(groups));
  const runtime = ordered.filter((group) =>
    group.tasks?.some((task) => task.id.includes("stage-app-backend-runtime.test.mjs")),
  );
  const pending = ordered.filter((group) => !runtime.includes(group));
  const active = [],
    steps = [];
  let seconds = inventory;
  const postgresReady = groups.some(needsPostgres) ? inventory + postgres : 0;
  while (pending.length || active.length) {
    // cloud.mjs opens the other slots when preparation ends.
    const limit = seconds >= nativeReady ? JS_PREPARED_SLOTS : JS_WAITING_SLOTS;
    let slots = active.reduce((sum, work) => sum + (work.group.slots ?? 1), 0);
    while (slots < limit) {
      const index = pending.findIndex(
        (group) =>
          (!group.native || seconds >= nativeReady) &&
          (!needsPostgres(group) || seconds >= postgresReady) &&
          (!group.resource || !active.some((work) => work.group.resource === group.resource)) &&
          (!active.length || slots + (group.slots ?? 1) <= limit),
      );
      if (index < 0) break;
      const [group] = pending.splice(index, 1);
      const step = { id: group.id, startedAt: seconds };
      steps.push(step);
      active.push({ group, step, remaining: group.weight });
      slots += group.slots ?? 1;
    }
    if (!active.length && !pending.length) break;
    const slowdown = Math.max(1, active.reduce((sum, work) => sum + (work.group.cpu ?? 1), 0) / 4);
    for (const work of active) work.finishedAt = seconds + work.remaining * slowdown;
    const next = Math.min(
      ...active.map((work) => work.finishedAt),
      ...[nativeReady, postgresReady].filter((ready) => seconds < ready),
    );
    for (let index = active.length - 1; index >= 0; index--) {
      const work = active[index];
      if (work.finishedAt <= next) {
        work.step.finishedAt = next;
        active.splice(index, 1);
      } else work.remaining -= (next - seconds) / slowdown;
    }
    seconds = next;
  }
  for (const group of runtime) {
    const finish = seconds + group.weight;
    steps.push({ id: group.id, startedAt: seconds, finishedAt: finish });
    seconds = finish;
  }
  if (groups.some((group) => group.native)) seconds = Math.max(seconds, nativeReady);
  return { seconds, steps };
}

export function partitionJavascript(groups, count = JS_SHARDS) {
  if (!Number.isSafeInteger(count) || count < 1)
    throw new Error("A shard count must be a positive integer.");
  if (new Set(groups.map((group) => group.id)).size !== groups.length)
    throw new Error("Duplicate verification task IDs.");
  // The simulator never finishes with a NaN weight, so every worker would hang until timeout.
  if (groups.some((group) => !Number.isFinite(group.weight) || group.weight < 0))
    throw new Error("Verification task weights must be finite, non-negative numbers.");
  const shards = Array.from({ length: count }, () => []);
  const finishes = shards.map(() => 0);
  for (const group of groups.toSorted((a, b) => b.weight - a.weight || a.id.localeCompare(b.id))) {
    let best;
    for (let index = 0; index < shards.length; index++) {
      const finish = simulateJavascript([...shards[index], group]).seconds;
      const latest = Math.max(finish, ...finishes.filter((_, other) => other !== index));
      if (!best || latest < best.latest || (latest === best.latest && finish < best.finish))
        best = { index, finish, latest };
    }
    shards[best.index].push(group);
    finishes[best.index] = best.finish;
  }
  return shards;
}

export function assertTaskCoverage(expected, records) {
  const remaining = new Set(expected.map((task) => task.id));
  if (remaining.size !== expected.length) throw new Error("Duplicate planned verification tasks.");
  for (const record of records) {
    if (record.verdict !== "PASS")
      throw new Error(`Verification part ${record.part} did not pass.`);
    for (const id of record.completed ?? []) {
      if (!remaining.delete(id)) throw new Error(`Unexpected or repeated verification task: ${id}`);
    }
  }
  if (remaining.size)
    throw new Error(`Verification tasks did not finish: ${[...remaining].join(", ")}`);
}

function sourceDependencies(file, source = readFileSync(file, "utf8")) {
  const result = [];
  for (const match of source.matchAll(/["'`](\.{1,2}\/[^"'`\s${}]+)["'`]/gu)) {
    const base = resolve(dirname(file), match[1]);
    const stem = base.replace(/\.[cm]?jsx?$/u, "");
    const path = [
      base,
      ...[".ts", ".tsx", ".mts", ".cts", ".js", ".mjs"].map((extension) => stem + extension),
      ...["index.ts", "index.tsx", "index.js", "index.mjs"].map((name) => join(base, name)),
    ].find((path) => /\.[cm]?[jt]sx?$/u.test(path) && existsSync(path));
    if (path && !fileId(path).startsWith("../") && !path.includes(`${join("node_modules", "")}`))
      result.push(path);
  }
  return result;
}

export const preparedArtifactPaths = [
  ".dohc-dev/verification/build.json",
  "target/debug/dohc-workspace-engine",
  "apps/desktop/target/debug/dohc-workspace-engine",
  "apps/desktop/dist",
  "apps/desktop/resources/cli-bin",
  "apps/desktop/resources/app-backend-runtime",
  "apps/desktop/resources/app-compiler",
  "apps/desktop/resources/engine-reader",
  "services/share-web/viewer/dist",
  "services/sync-relay/dist",
];
export const packedPreparedArtifactPaths = preparedArtifactPaths.filter(
  (path) => path !== "apps/desktop/target/debug/dohc-workspace-engine",
);

function referencesPreparedArtifact(file, source) {
  if (/\bDOHC_TEST_(?:ENGINE_BINARY|RELAY_MAIN)\b/u.test(source)) return true;
  // Recognize both a path literal and adjacent literal segments in join/resolve.
  const joined = source.replace(/["'`]\s*,\s*["'`]/gu, "/");
  for (const match of joined.matchAll(/["'`]([^"'`\r\n]+)["'`]/gu)) {
    const path = match[1].replaceAll("\\\\", "/");
    const unrooted = path.replace(/^\$\{[^}]+\}\//u, "").replace(/^(?:\.{1,2}\/)+/u, "");
    if (preparedArtifactPaths.some((root) => unrooted === root || unrooted.startsWith(root + "/")))
      return true;
    if (path.startsWith(".") && /(?:dist|resources|target|build\.json)/u.test(path)) {
      const absolute = resolve(dirname(file), path);
      if (
        preparedArtifactPaths.some((root) => {
          const restored = resolve(repoRoot, root);
          return (
            absolute === restored ||
            absolute.startsWith(restored + sep) ||
            restored.startsWith(absolute + sep)
          );
        })
      )
        return true;
    }
  }
  return false;
}

// Tests that reference prepared paths wait for extraction, including through helpers.
export function nativeTestFiles(
  files,
  {
    dependencies = sourceDependencies,
    roots = [resolve(repoRoot, "apps/desktop/src/testing/engineBinary.ts")],
  } = {},
) {
  const parents = new Map();
  const seen = new Set(),
    native = new Set(roots);
  function visit(file) {
    if (seen.has(file)) return;
    seen.add(file);
    const source = existsSync(file) ? readFileSync(file, "utf8") : "";
    if (referencesPreparedArtifact(file, source)) native.add(file);
    for (const dependency of dependencies(file, source)) {
      const importers = parents.get(dependency) ?? new Set();
      importers.add(file);
      parents.set(dependency, importers);
      visit(dependency);
    }
  }
  files.forEach(visit);
  const pending = [...native];
  while (pending.length)
    for (const file of parents.get(pending.pop()) ?? []) {
      if (!native.has(file)) {
        native.add(file);
        pending.push(file);
      }
    }
  return new Set(files.filter((file) => native.has(file)));
}

/** The desktop spec files that mention a proof tag, as Playwright's --grep would find its tests. */
export function desktopProofFiles(tag, directory = join(repoRoot, "apps/desktop/e2e")) {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() &&
        entry.name.endsWith(".spec.ts") &&
        // apps/desktop/playwright.config.ts ignores these folders.
        !/(?:^|[\\/])(?:profiling|together)(?:[\\/]|$)/u.test(
          relative(directory, entry.parentPath),
        ) &&
        readFileSync(join(entry.parentPath, entry.name), "utf8").includes(tag),
    )
    .map((entry) => fileId(join(entry.parentPath, entry.name)))
    .sort();
}

export function manifestTasks(
  root,
  script,
  { prefix = "repository", manifest = JSON.parse(readFileSync(join(root, "package.json"))) } = {},
) {
  const source = scriptCommand(manifest.scripts, script);
  if (typeof source !== "string") throw new Error(`Missing verification script ${script}.`);
  return source.split(/\s*&&\s*/u).flatMap((command) => {
    const args = command.trim().split(/\s+/u);
    if (args[0] === "pnpm") {
      const nested = args[1] === "run" ? args[2] : args[1];
      if (
        scriptCommand(manifest.scripts, nested)?.includes("&&") &&
        !args.slice(args[1] === "run" ? 3 : 2).length
      )
        return manifestTasks(root, nested, { prefix, manifest });
    }
    if (args[0] === "node" && args.includes("--test")) {
      const files = args.filter((arg) => /\.[cm]?[jt]sx?$/u.test(arg));
      if (!files.length) throw new Error(`No files in ${script}: ${command}`);
      const flags = args
        .slice(1)
        .filter((arg) => !files.includes(arg) && !arg.startsWith("--test-concurrency="));
      return files.map((file) => ({
        id: `node:${fileId(resolve(root, file))}`,
        kind: "command",
        cwd: fileId(root),
        command: "node",
        args: [...flags, "--test-concurrency=1", file],
        weight: 1 + readFileSync(resolve(root, file)).length / 1000,
      }));
    }
    if (!new Set(["node", "pnpm"]).has(args[0]) || /[|;&<>"']/u.test(command))
      throw new Error(`Unsupported verification script: ${command}`);
    return [
      {
        id: `${prefix}:${command}`,
        kind: "command",
        cwd: fileId(root),
        command: args[0],
        args: args.slice(1),
        weight: 20,
      },
    ];
  });
}

export async function javascriptTasks({
  changed = null,
  repositoryTests = "test:repo",
  proofs = true,
} = {}) {
  // Match Vitest's CLI before the first Vite server chooses development mode.
  const nodeEnvironment = process.env.NODE_ENV;
  process.env.NODE_ENV ??= "test";
  try {
    const { createVitest, parseCLI } = await import("vitest/node");
    const packages = readWorkspacePackages(repoRoot);
    const selected =
      changed && affectedPackages(changed, packages, packageReferences(repoRoot, packages));
    const tasks = [];
    const durations = JSON.parse(readFileSync(new URL("./shard-times.json", import.meta.url)));
    for (const pkg of packages.filter((pkg) => !selected || selected.includes(pkg.name))) {
      const script =
        pkg.manifest.scripts?.[
          pkg.name === "@dohc/desktop"
            ? "test:unit"
            : pkg.name === "@dohc/app-backend-runtime"
              ? "test:prepared"
              : "test"
        ];
      if (!script) continue;
      if (!/^vitest run(?: |$)/u.test(script))
        throw new Error(`Declare a verification task for ${pkg.name}: ${script}`);
      const { filter, options } = parseCLI(script);
      const ctx = await createVitest("test", {
        ...options,
        root: resolve(repoRoot, pkg.path),
        watch: false,
        run: true,
      });
      try {
        const specifications = await ctx.getRelevantTestSpecifications(filter);
        if (!specifications.length)
          throw new Error(`No test files in selected package ${pkg.name}.`);
        for (const spec of specifications) {
          const file = fileId(spec.moduleId);
          tasks.push({
            id: `vitest:${pkg.name}:${spec.project.name}:${file}`,
            kind: "vitest",
            package: pkg.name,
            cwd: pkg.path,
            script,
            project: spec.project.name,
            file,
            weight: durations[file] ?? 1,
          });
        }
      } finally {
        await ctx.close();
      }
    }
    const native = nativeTestFiles(tasks.map((task) => resolve(repoRoot, task.file)));
    for (const task of tasks)
      task.native = native.has(resolve(repoRoot, task.file)) || BROWSER_TEST_FILES.has(task.file);
    tasks.push(
      ...manifestTasks(repoRoot, repositoryTests),
      ...packages
        .filter((pkg) => pkg.manifest.scripts?.typecheck)
        .map((pkg) => ({
          id: `typecheck:${pkg.name}`,
          kind: "command",
          command: "pnpm",
          cwd: pkg.path,
          args: ["run", "typecheck"],
          weight: 10,
          ...(pkg.name === "@dohc/mobile" ? { resource: "mobile-editor" } : {}),
        })),
    );
    if (!selected || selected.includes("@dohc/desktop"))
      tasks.push(
        ...manifestTasks(join(repoRoot, "apps/desktop"), "test:scripts:isolated", {
          prefix: "desktop",
        }),
        ...manifestTasks(join(repoRoot, "apps/desktop"), "test:scripts:runtime", {
          prefix: "desktop",
        }),
      );
    if (proofs) {
      const ctx = await createVitest("test", {
        root: resolve(repoRoot, "services/share-web"),
        config: "vitest.self-host-native.config.ts",
        watch: false,
        run: true,
      });
      try {
        // Only the long proof splits into one task per test. Every shard plans, so the
        // other files run whole and are listed without importing them.
        const specifications = await ctx.globTestSpecifications();
        const split = specifications.filter((spec) => fileId(spec.moduleId) === splitNativeFile);
        const result = await ctx.collectTests(split);
        if (
          split.length !== 1 ||
          result.unhandledErrors.length ||
          result.testModules.length !== 1 ||
          result.testModules[0].errors().length
        )
          throw new Error("Cannot collect the self-host native proofs.");
        const cases = [...result.testModules[0].children.allTests()];
        if (!cases.length) throw new Error("No self-host native proofs.");
        for (const test of cases)
          tasks.push({
            id: `self-host-native:${test.fullName}`,
            kind: "self-host-native",
            name: test.fullName,
            file: splitNativeFile,
            requiresChromium: test.tags.includes("chromium"),
            native: true,
            weight: 15,
          });
        for (const spec of specifications) {
          const file = fileId(spec.moduleId);
          if (file !== splitNativeFile)
            tasks.push({
              id: `self-host-native:${file}`,
              kind: "self-host-native",
              file,
              native: true,
              weight: 15,
            });
        }
      } finally {
        await ctx.close();
      }
      for (const tag of desktopProofTags().required) {
        // A proof whose tests sit in several spec files runs one file per task, so its files
        // can go to different workers instead of adding up on one.
        const files = desktopProofFiles(tag);
        if (files.length < 2)
          tasks.push({ id: `desktop:${tag}`, kind: "desktop", tag, native: true, weight: 35 });
        else
          for (const file of files)
            tasks.push({
              id: `desktop:${tag}:${file}`,
              kind: "desktop",
              tag,
              file,
              native: true,
              weight: 35,
            });
      }
      tasks.push({ id: "accounts", kind: "accounts", native: true, weight: 20 });
    }
    for (const task of tasks) task.weight = durations[task.id] ?? task.weight;
    if (new Set(tasks.map((task) => task.id)).size !== tasks.length)
      throw new Error("Duplicate JavaScript verification tasks.");
    return tasks;
  } finally {
    if (nodeEnvironment === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = nodeEnvironment;
  }
}
