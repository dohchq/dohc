#!/usr/bin/env node
// Runs the checks listed in package.json's `test:repo:source:run` in two lanes,
// side by side. None of them writes to the tree or reads another's result, so
// their order doesn't matter. Every check runs even after one fails, and each
// prints its output in one block. CI runs the same list as separate tasks.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

// Lint peaks near 10 GB of memory and the unused export check near 7 GB, so they
// share a lane and never run at the same time. Everything else is small.
const HEAVY = new Set(["pnpm lint", "pnpm check:exports"]);

export function sourceCheckLanes(
  { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")),
) {
  const commands = scripts["test:repo:source:run"].split("&&").map((command) => command.trim());
  const lanes = [
    commands.filter((command) => HEAVY.has(command)),
    commands.filter((command) => !HEAVY.has(command)),
  ];
  return lanes.map((lane) => lane.map((command) => ({ name: command, command })));
}

function runCheck({ command }) {
  return new Promise((resolve) => {
    const started = performance.now();
    const chunks = [];
    const child = spawn(command, { cwd: root, shell: true, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.stderr.on("data", (chunk) => chunks.push(chunk));
    const done = (passed, note = "") =>
      resolve({
        passed,
        output: Buffer.concat(chunks).toString("utf8") + note,
        seconds: (performance.now() - started) / 1000,
      });
    child.once("error", (error) => done(false, `${error.message}\n`));
    child.once("close", (code, signal) =>
      done(code === 0, signal ? `Stopped by ${signal}.\n` : ""),
    );
  });
}

/** Runs every lane at once and returns the names of the checks that failed. */
export async function runLanes(lanes, { run = runCheck, write }) {
  const failed = await Promise.all(
    lanes.map(async (checks) => {
      const names = [];
      for (const check of checks) {
        const { passed, output, seconds } = await run(check);
        if (!passed) names.push(check.name);
        const end = output && !output.endsWith("\n") ? "\n" : "";
        write(
          `== ${check.name}: ${passed ? "passed" : "FAILED"} in ${seconds.toFixed(1)} s\n${output}${end}`,
        );
      }
      return names;
    }),
  );
  return failed.flat();
}

if (import.meta.main) {
  const lanes = sourceCheckLanes();
  const failed = await runLanes(lanes, { write: (text) => process.stdout.write(text) });
  const total = lanes.flat().length;
  console.log(
    failed.length
      ? `\n${failed.length} of ${total} source checks failed: ${failed.join(", ")}`
      : `\nAll ${total} source checks passed.`,
  );
  process.exitCode = failed.length ? 1 : 0;
}
