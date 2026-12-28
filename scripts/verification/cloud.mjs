import {
  copyFileSync,
  createWriteStream,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { assertPrepared, enginePath, hashFile, prepare, stagedEnginePath } from "./build.mjs";
import {
  desktopProofCommand,
  electronBinary,
  firstDesktopLaunchCommand,
  passedSpecTitles,
  postgres,
  readSelfHostDeliveryProof,
} from "./verify.mjs";
import { selectsRepositoryTests } from "./selection.mjs";
import {
  BROWSER_TEST_FILES,
  JS_LINT_TASK_ID,
  JS_SHARDS,
  SELF_HOST_BROWSER_FILES,
  assertTaskCoverage,
  javascriptGroups,
  javascriptTasks,
  needsPostgres,
  partitionJavascript,
  replacesRuntime,
} from "./shards.mjs";
import { runBounded } from "./js-tests.mjs";
import { plannedTask } from "./slow-tasks.mjs";
import { waitForPreparation } from "./wait-preparation.mjs";
import { receivePostgresImage } from "./postgres-image.mjs";
import { git, pnpm, readJson, repoRoot, run } from "./process.mjs";
import {
  nodeTestFailures,
  playwrightFailures,
  playwrightFlaky,
  readLog,
  reportFlaky,
} from "./flaky.mjs";
import { startTiming, timed } from "./timing.mjs";
import { readGit } from "../../tools/rust-engine-program/git-read.mjs";

export { JS_SHARDS };
const output = resolve(
  repoRoot,
  ".agent-artifacts/verification/cloud",
  process.argv[2] ?? "unknown",
  process.argv[3] ?? "0",
);

export function cloudChangedFiles(env = process.env, root = repoRoot) {
  if (env.GITHUB_EVENT_NAME !== "pull_request") return null;
  if (git(["rev-list", "--parents", "-n", "1", "HEAD"], root).split(/\s+/u).length < 3) {
    throw new Error(
      "Pull request selection requires HEAD to be a merge commit with both parents available (checkout fetch-depth: 2).",
    );
  }
  return readGit(["diff", "--no-renames", "--name-only", "-z", "HEAD^1", "HEAD"], root)
    .split("\0")
    .filter(Boolean);
}

export async function cloudPlan() {
  const changed = cloudChangedFiles();
  const workflow = readFileSync(join(repoRoot, ".github/workflows/pr-checks.yml"), "utf8");
  const repositoryTests =
    changed && !selectsRepositoryTests(changed, workflow) ? "test:repo:tree" : "test:repo";
  return javascriptTasks({ changed, repositoryTests });
}

function passingBrowserReport(path) {
  const report = JSON.parse(readFileSync(path, "utf8"));
  if (
    !(report.stats?.expected + (report.stats?.flaky ?? 0)) ||
    report.stats.unexpected ||
    report.stats.skipped ||
    playwrightFailures(report.suites).length
  )
    throw new Error(`Browser proof failed or skipped: ${path}`);
  return report;
}

/** A named task passes its one test. A file task passes every test in its file, at least one. */
export function assertNativeProof(task, result) {
  const cases = result.testResults
    .flatMap((module) => module.assertionResults)
    .filter((test) => !task.name || test.fullName === task.name);
  if (
    !result.success ||
    !cases.length ||
    cases.some((test) => test.status !== "passed") ||
    result.numFailedTests ||
    (task.name && (cases.length !== 1 || result.numPassedTests !== 1))
  )
    throw new Error(`Native proof did not pass: ${task.name ?? task.file}.`);
}

async function firstDesktopLaunch(output) {
  const userData = mkdtempSync(join(tmpdir(), "dohc-first-launch-"));
  try {
    await run(...firstDesktopLaunchCommand(userData), {
      log: join(output, "first-desktop-launch.log"),
      // A launch that never paints ends here with its output, not at the job's limit.
      timeoutMs: 120_000,
    });
  } finally {
    rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

export async function runJavascript(
  groups,
  record,
  save,
  availability,
  { executeCommand = run, directory = output } = {},
) {
  record.flaky ??= [];
  const tasks = groups.flatMap((group) => group.tasks);
  const selected = new Map(tasks.map((task) => [task.id, task]));
  groups = [...groups];
  groups.sort((a, b) => b.weight - a.weight || a.id.localeCompare(b.id));
  const step = async (name, action) => {
    const row = { name };
    record.steps.push(row);
    return timed(row, action, save);
  };
  const command = (task, command, args, options = {}) =>
    step(task.id, async () => {
      const log = join(directory, `${record.steps.length}.log`);
      const execute = (log) => executeCommand(command, args, { log, ...options });
      try {
        return await execute(log);
      } catch (error) {
        const failed =
          task.command === "node" && task.args.includes("--test") && error.commandExitFailure
            ? nodeTestFailures(readLog(log))
            : [];
        if (!failed.length) throw error;
        const result = await execute(log + ".retry.log");
        record.flaky.push(...failed.map((test) => ({ id: task.id, test, retries: 1 })));
        return result;
      }
    });
  async function execute(group) {
    if (group.kind === "vitest") {
      if (group.pkg === "@dohc/mobile") {
        await step(`${group.pkg} build:editor`, () =>
          executeCommand(...pnpm(["--filter", group.pkg, "build:editor"]), {
            log: join(directory, `${record.steps.length}.log`),
          }),
        );
      }
      const prefix = join(
        directory,
        `${record.steps.length}-${group.pkg.replaceAll(/[^\w-]/gu, "_")}`,
      );
      const input = `${prefix}-tasks.json`,
        resultPath = `${prefix}-vitest.json`;
      writeFileSync(input, JSON.stringify(group.tasks) + "\n");
      let failure;
      try {
        await step(group.pkg, () =>
          executeCommand(
            process.execPath,
            [resolve(import.meta.dirname, "vitest-group.mjs"), input, resultPath],
            {
              cwd: resolve(repoRoot, group.tasks[0].cwd),
              log: `${prefix}.log`,
              env: { ...process.env, NODE_ENV: process.env.NODE_ENV ?? "test" },
            },
          ),
        );
      } catch (error) {
        failure = error;
      }
      const result = readJson(resultPath);
      if (result) {
        record.tests.push(...result.tests);
        record.flaky.push(
          ...result.tests.flatMap((file) =>
            (file.flakyTests ?? []).map(({ name, ...details }) => ({
              id: file.id,
              test: name,
              ...details,
            })),
          ),
        );
        record.completed.push(...result.completed);
        if (result.testRunErrors?.length)
          (record.testRunErrors ??= []).push(...result.testRunErrors);
        save();
      }
      if (failure) throw failure;
      if (result?.verdict !== "PASS") throw new Error(`Incomplete test run: ${group.pkg}.`);
      assertTaskCoverage(group.tasks, [result]);
      return;
    }
    const [task] = group.tasks;
    if (task.id === JS_LINT_TASK_ID) {
      const cwd = resolve(repoRoot, task.cwd);
      const env = { ...process.env, GOMEMLIMIT: "4GiB" };
      const renderer = "apps/desktop/src/renderer";
      await step(task.id, async () => {
        for (const [scope, selector] of [
          ["renderer", renderer],
          ["rest", `--ignore-pattern=${renderer}/**`],
        ]) {
          await executeCommand(...pnpm([...task.args, selector]), {
            cwd,
            env,
            log: join(directory, `lint-${scope}.log`),
          });
        }
      });
    } else if (task.kind === "command") {
      const [executable, args] =
        task.command === "pnpm"
          ? pnpm(task.args)
          : [task.command === "node" ? process.execPath : task.command, task.args];
      await command(task, executable, args, { cwd: resolve(repoRoot, task.cwd) });
    } else if (task.kind === "self-host-native") {
      const evidenceDirectory = join(directory, `self-host-${record.steps.length}`);
      mkdirSync(evidenceDirectory, { recursive: true });
      const proofDirectory = mkdtempSync(join(tmpdir(), "dohc-self-host-proof-"));
      try {
        const sha256 = hashFile(stagedEnginePath);
        const escaped = task.name?.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
        const vitestReport = join(evidenceDirectory, "vitest.json");
        await command(
          task,
          ...pnpm([
            "--filter",
            "@dohc/share-web",
            "exec",
            "vitest",
            "run",
            "--config",
            "vitest.self-host-native.config.ts",
            // Vitest matches a filter against the path from its root.
            relative(resolve(repoRoot, "services/share-web"), resolve(repoRoot, task.file)),
            ...(escaped ? ["--testNamePattern", `^${escaped}$`] : []),
            "--reporter=default",
            "--reporter=json",
            `--outputFile.json=${vitestReport}`,
          ]),
          {
            env: {
              ...process.env,
              DOHC_SERVICE_HOST_PROOF_BINARY: stagedEnginePath,
              DOHC_SERVICE_HOST_PROOF_SHA256: sha256,
              DOHC_SERVICE_HOST_PROOF_OUTPUT: proofDirectory,
            },
          },
        );
        assertNativeProof(task, JSON.parse(readFileSync(vitestReport, "utf8")));
        if (task.name?.startsWith("enrolls a self-hosted document,")) {
          const deliveryDirectories = readdirSync(proofDirectory, { withFileTypes: true }).filter(
            (entry) => entry.isDirectory() && entry.name.startsWith("self-host-live-"),
          );
          if (deliveryDirectories.length !== 1)
            throw new Error("The self-host native proof did not produce one evidence record.");
          const retainedDeliveryDir = join(evidenceDirectory, deliveryDirectories[0].name);
          mkdirSync(retainedDeliveryDir, { recursive: true });
          copyFileSync(
            join(proofDirectory, deliveryDirectories[0].name, "result.json"),
            join(retainedDeliveryDir, "result.json"),
          );
          // The canonical reader also checks the complete saved delivery record.
          record.selfHostNative = readSelfHostDeliveryProof(
            evidenceDirectory,
            stagedEnginePath,
            sha256,
          );
        }
      } finally {
        rmSync(proofDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    } else if (task.kind === "desktop" || task.kind === "accounts") {
      const path = join(directory, `${record.steps.length}-playwright.json`);
      const args = [
        "--config",
        task.kind === "accounts"
          ? "services/workspace-api/playwright.config.ts"
          : "apps/desktop/playwright.config.ts",
        "--output",
        join(directory, `browser-${record.steps.length}`),
        "--retries=1",
        "--reporter=list,json",
        ...(task.tag ? ["--grep", task.tag] : []),
        ...(task.file ? [task.file] : []),
      ];
      const executable =
        task.kind === "accounts"
          ? [process.execPath, ["apps/desktop/scripts/run-playwright.mjs", ...args]]
          : desktopProofCommand(args);
      try {
        await command(task, ...executable, {
          env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_NAME: path, DOHC_QA_OUTPUT: directory },
        });
      } finally {
        try {
          record.flaky.push(
            ...playwrightFlaky(readJson(path)?.suites).map((test) => ({ id: task.id, test })),
          );
        } catch {}
        save();
      }
      const result = passingBrowserReport(path);
      if (
        task.tag &&
        !passedSpecTitles(result.suites).some((title) => title.split(/\s+/u).includes(task.tag))
      )
        throw new Error(`Missing desktop proof ${task.tag}.`);
    } else throw new Error(`Unknown task kind ${task.kind}.`);
    record.completed.push(task.id);
  }
  const runtime = groups.filter(replacesRuntime);
  await runBounded(
    groups.filter((group) => !runtime.includes(group)),
    execute,
    2,
    // A third command can run once shared preparation has ended.
    availability?.prepared,
    availability,
  );
  for (const group of runtime) await execute(group);
  assertTaskCoverage([...selected.values()], [{ ...record, verdict: "PASS" }]);
}

async function restoreNativePreparation(artifact = "javascript-prepared") {
  const temporary = mkdtempSync(join(tmpdir(), "dohc-js-prepared-"));
  const zip = join(temporary, "artifact.zip"),
    archive = join(temporary, artifact + ".tar.zst");
  try {
    await waitForPreparation("js", {
      artifact,
      download: (response) => pipeline(Readable.fromWeb(response.body), createWriteStream(zip)),
    });
    await run("unzip", ["-o", "-j", zip, artifact + ".tar.zst", "-d", temporary], {
      log: join(output, "artifact-unzip.log"),
    });
    if (artifact === "linux-engine") {
      // Extract the receipt separately so the desktop can finish writing its own.
      await run("tar", ["-I", "zstd", "-xf", archive, "target/debug/dohc-workspace-engine"], {
        cwd: repoRoot,
        log: join(output, "engine-restore.log"),
      });
      const { stdout } = await run(
        "tar",
        ["-I", "zstd", "-xOf", archive, ".dohc-dev/verification/build.json"],
        { cwd: repoRoot, log: join(output, "engine-receipt.log"), quietStdout: true },
      );
      return JSON.parse(stdout);
    }
    await run("tar", ["-I", "zstd", "-xf", archive], {
      cwd: repoRoot,
      log: join(output, "artifact-restore.log"),
    });
    mkdirSync(dirname(stagedEnginePath), { recursive: true });
    copyFileSync(enginePath, stagedEnginePath);
    return assertPrepared();
  } finally {
    rmSync(zip, { force: true });
    rmSync(archive, { force: true });
    rmdirSync(temporary);
  }
}

export async function cloudJavascript(part, index = 0) {
  if (!process.env.GITHUB_ACTIONS)
    throw new Error(
      "Distributed gates run on GitHub Actions. Use pnpm verify:pr on a development host.",
    );
  mkdirSync(output, { recursive: true });
  const record = {
    version: 1,
    scope: "js",
    part: `${part}-${index}`,
    commit: git(["rev-parse", "HEAD"]),
    steps: [],
    tests: [],
    completed: [],
    verdict: "RUNNING",
  };
  const finish = startTiming(record);
  const save = () =>
    writeFileSync(join(output, "result.json"), JSON.stringify(record, null, 2) + "\n");
  const step = (name, action) => {
    const row = { name };
    record.steps.push(row);
    return timed(row, action, save);
  };
  save();
  let database;
  try {
    if (part === "prepare") {
      await prepare({
        install: false,
        output,
        restoreEngine: () => restoreNativePreparation("linux-engine"),
      });
      record.build = assertPrepared();
    } else {
      if (part !== "worker" || !Number.isSafeInteger(index) || index < 0 || index >= JS_SHARDS)
        throw new Error("Use worker with a valid shard index.");
      process.env.DOHC_REQUIRE_ENGINE_E2E = "1";
      process.env.DOHC_REQUIRE_POSTGRES = "1";
      process.env.DOHC_TEST_ENGINE_BINARY = stagedEnginePath;
      process.env.DOHC_TEST_RELAY_MAIN = resolve(repoRoot, "services/sync-relay/dist/main.js");
      // Loading the image overlaps the inventory. It never rejects: a worker that gets no image
      // pulls it when PostgreSQL starts, and one without PostgreSQL tests just waits for it below.
      const postgresImage = receivePostgresImage(output, { wait: waitForPreparation });
      const tasks = await step("test inventory", cloudPlan);
      record.planned = tasks.map((task) => task.id);
      const shard = partitionJavascript(javascriptGroups(tasks))[index];
      record.assigned = shard.flatMap((group) => group.tasks.map((task) => task.id));
      // The gate's report compares these planned times with the measured ones.
      record.plan = shard.flatMap((group) => group.tasks.map((task) => plannedTask(task, group)));
      save();
      process.env.DOHC_QA_OUTPUT = output;
      // The desktop's unit tests ask for the binary too, in their own process.
      if (shard.some((group) => group.kind === "desktop" || group.pkg === "@dohc/desktop"))
        await step("electron binary", async () => {
          try {
            electronBinary();
          } catch (error) {
            if (
              !(error instanceof Error) ||
              !error.message.startsWith("Electron failed to install correctly.")
            )
              throw error;
            console.log("Retrying the Electron binary download after the installer failed.");
            await delay(2_000);
            electronBinary();
          }
        });
      let nativeReady = !shard.some((group) => group.native);
      const preparation = nativeReady
        ? Promise.resolve()
        : step("native preparation", async () => {
            const actions = [
              restoreNativePreparation().then((build) => {
                record.build = build;
              }),
            ];
            if (
              shard.some(
                (group) =>
                  ["desktop", "accounts"].includes(group.kind) ||
                  group.tasks.some(
                    (task) =>
                      task.requiresChromium ||
                      BROWSER_TEST_FILES.has(task.file) ||
                      SELF_HOST_BROWSER_FILES.has(task.file),
                  ),
              )
            )
              actions.push(
                step("browser installation", () =>
                  run(...pnpm(["exec", "playwright", "install", "chromium"]), {
                    log: join(output, "browser-install.log"),
                  }),
                ),
              );
            // The desktop tests start only once this has ended, so none of them makes the first launch.
            if (shard.some((group) => group.kind === "desktop"))
              actions.push(step("first desktop launch", () => firstDesktopLaunch(output)));
            const results = await Promise.allSettled(actions);
            const failure = results.find((result) => result.status === "rejected");
            if (failure) throw failure.reason;
            nativeReady = true;
          });
      // Observe preparation failure immediately.
      preparation.catch(() => {});
      // Groups that need no database run while it starts.
      const databaseStart = shard.some(needsPostgres)
        ? step("postgres", async () => {
            await postgresImage;
            database = await postgres(output);
            process.env.POSTGRES_URL = database.url;
          })
        : Promise.resolve();
      databaseStart.catch(() => {});
      let workFailure;
      try {
        await runJavascript(shard, record, save, {
          prepared: preparation,
          changed: [preparation, databaseStart],
          canRun: (group) =>
            (!group.native || nativeReady) && (!needsPostgres(group) || database !== undefined),
        });
      } catch (error) {
        workFailure = error;
      }
      // Wait for the database even after a failure, so the cleanup below can stop it.
      const [prepared] = await Promise.allSettled([preparation, databaseStart, postgresImage]);
      if (workFailure) throw workFailure;
      if (prepared.status === "rejected") throw prepared.reason;
    }
    record.verdict = "PASS";
  } catch (error) {
    record.verdict = "FAIL";
    record.error = error.stack;
    throw error;
  } finally {
    try {
      await database?.stop();
    } catch (error) {
      record.verdict = "FAIL";
      record.cleanupError = error.message;
      process.exitCode = 1;
    }
    finish();
    save();
    reportFlaky(record.flaky);
    console.log(
      `[verification] ${record.verdict} (js ${record.part}): ${join(output, "result.json")}`,
    );
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  cloudJavascript(process.argv[2], Number(process.argv[3] ?? 0)).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
