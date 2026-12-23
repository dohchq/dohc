// Prints only test names, results and durations.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
let bad = 0;
const walk = (suite) => {
  for (const spec of suite.specs ?? []) for (const t of spec.tests) for (const r of t.results) {
    console.log(`${r.status.padEnd(9)} ${(r.duration / 1000).toFixed(0).padStart(4)} s  ${spec.title}`);
    for (const step of r.steps ?? []) console.log(`            ${step.error ? "failed" : "passed"}  ${step.title}`);
    if (!["passed", "skipped"].includes(r.status)) bad += 1;
  }
  for (const inner of suite.suites ?? []) walk(inner);
};
for (const name of readdirSync(process.argv[2]).filter((name) => /^report-.*\.json$/u.test(name)))
  for (const suite of JSON.parse(readFileSync(join(process.argv[2], name), "utf8")).suites) walk(suite);
process.exit(bad ? 1 : 0);
