// Asks a pull request that adds many tests to say which mistake each group catches.
// CI runs it on the merge commit and reads the description when it runs, so
// re-running the job is enough after an edit.
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

// From December 25 to 28, 2026, 8% of commits added more than this many, and 70% of all new tests.
export const NEW_TEST_LIMIT = 10;

const TEST_FILES = ["*.test.*", "*.spec.*", "*.vitest.*", "*.rs", "*Tests.swift", ":!vendor"];
const DECLARATIONS = [
  // it(…), test.each(…), it.skipIf(…)(…), but not describe, hooks, test.step or test.skip(condition).
  /^\s*(?:it|test)(?:\.(?:each|for|only|concurrent|sequential|fails|skipIf|runIf))*\s*(?:<.*)?[(`]/u,
  /^\s*(?:it|test)\.(?:skip|todo|fixme)\(\s*["'`]/u,
  /^\s*#\[(?:\w+::)*test\b/u,
  /^\s*(?:@MainActor\s+)?func test\w*\(/u,
];

/** Tests added minus tests removed in each file, from `git diff --unified=0 --no-renames`. */
export function newTests(diff) {
  const files = new Map();
  let file = "";
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) file = line.slice(line.lastIndexOf(" b/") + 3);
    else if (/^[+-]/u.test(line) && DECLARATIONS.some((test) => test.test(line.slice(1))))
      files.set(file, (files.get(file) ?? 0) + (line[0] === "+" ? 1 : -1));
  }
  return files;
}

/** Whether the description has a "New tests" section with something in it. */
export function explainsNewTests(body) {
  const text = (body ?? "").replace(/<!--[\s\S]*?-->/gu, "");
  const [, level, rest] = text.match(/^(###?)[ \t]+New tests:?[ \t]*\r?$([\s\S]*)/imu) ?? [];
  // It ends at the next heading of the same or a higher level.
  const section = rest?.split(new RegExp(`^#{1,${level.length}}[ \\t]`, "mu"))[0].trim();
  return Boolean(section) && !/^(?:none|n\/a)\.?$/iu.test(section);
}

async function main() {
  const { GITHUB_REPOSITORY, GITHUB_TOKEN, PR_NUMBER } = process.env;
  const options = ["--unified=0", "--no-renames", "--no-color", "--no-ext-diff"];
  const diff = execFileSync(
    "git",
    ["-c", "core.quotePath=false", "diff", ...options, "HEAD^1", "HEAD", "--", ...TEST_FILES],
    { encoding: "utf8", maxBuffer: 2 ** 30 },
  );
  const files = [...newTests(diff)].filter(([, count]) => count).sort((a, b) => b[1] - a[1]);
  const total = files.reduce((sum, [, count]) => sum + count, 0);
  console.log(
    `Tests added minus tests removed: ${total}. Limit without a reason: ${NEW_TEST_LIMIT}.`,
  );
  for (const [file, count] of files) console.log(`${count > 0 ? "+" : ""}${count}\t${file}`);
  if (total <= NEW_TEST_LIMIT) return;

  const response = await fetch(
    `https://api.github.com/repos/${GITHUB_REPOSITORY}/pulls/${PR_NUMBER}`,
    { headers: { authorization: `Bearer ${GITHUB_TOKEN}` } },
  );
  if (!response.ok) throw new Error(`Could not read the description: HTTP ${response.status}.`);
  if (explainsNewTests((await response.json()).body)) return;
  console.log(
    `::error title=Explain the new tests::This pull request adds ${total} more tests than it removes. Above ${NEW_TEST_LIMIT}, its description needs a "## New tests" section. For each group of tests, name the realistic mistake it catches that no existing test or type does. Delete the tests you can't answer for and push. If you only edit the description, choose Re-run failed jobs when this run finishes.`,
  );
  process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) await main();
