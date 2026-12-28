import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
const [out, parts] = process.argv.slice(2);
const expected = parts && JSON.parse(parts);
const reports = readdirSync(out).filter((name) => /^report-.*\.json$/u.test(name));
let bad = 0;
function check(ok, message) {
  if (!ok) {
    console.error(message);
    bad++;
  }
}
function walk(suite) {
  let count = 0;
  for (const spec of suite.specs ?? []) {
    for (const t of spec.tests) {
      count++;
      check(t.results.length > 0, "No result for " + spec.title);
      for (const r of t.results) {
        console.log(r.status.padEnd(9), Math.round(r.duration / 1000), "s", spec.title);
        for (const step of r.steps ?? []) console.log("  ", step.error ? "failed" : "passed", step.title);
        check(r.status === "passed", "Incomplete journey: " + spec.title);
      }
    }
  }
  for (const inner of suite.suites ?? []) count += walk(inner);
  return count;
}
check(reports.length > 0, "No Playwright reports");
if (expected) {
  check(expected.length > 0 && new Set(expected).size === expected.length, "Empty or duplicate test selection");
  for (const part of expected) {
    check(reports.includes("report-" + part + ".json"), "Missing report for " + part);
    check(readFileSync(join(out, part + ".exit"), "utf8").trim() === "0", "Runner failed for " + part);
  }
}
for (const name of reports) {
  const report = JSON.parse(readFileSync(join(out, name), "utf8"));
  check(!report.errors?.length, "Runner error in " + name);
  check(walk(report) > 0, "No tests in " + name);
}
process.exitCode = bad ? 1 : 0;
