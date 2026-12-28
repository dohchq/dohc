// Asks a pull request that adds many tests to say which mistake each group catches.
// CI runs it on the merge commit and reads the description when it runs, so
// re-running the job is enough after an edit.
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

// From December 25 to 28, 2026, 8% of commits added more than this many, and 70% of all new tests.
export const NEW_TEST_LIMIT = 10;

const TEST_FILES = /\.(?:test|spec|vitest)\.[cm]?[jt]sx?$|\.rs$|Tests\.swift$/u;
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
  let file = null;
  let inHunk = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      file = null;
      inHunk = false;
    } else if (line.startsWith("@@ ")) inHunk = true;
    else if (!inHunk) {
      const path = line.match(/^(?:---|\+\+\+) [ab]\/(.+?)\t?$/u)?.[1];
      if (path) file = TEST_FILES.test(path) ? path : null;
    } else if (file && /^[+-]/u.test(line) && DECLARATIONS.some((test) => test.test(line.slice(1))))
      files.set(file, (files.get(file) ?? 0) + (line[0] === "+" ? 1 : -1));
  }
  return files;
}

/** Whether the description has a "New tests" section with something in it. */
export function explainsNewTests(body) {
  const text = (body ?? "").replace(/<!--[\s\S]*?-->/gu, "");
  const section = text
    .split(/^##[ \t]+New tests[ \t]*\r?$/imu)[1]
    ?.split(/^##?[ \t]/mu)[0]
    .trim();
  return Boolean(section) && !/^(?:none|n\/a)\.?$/iu.test(section);
}

async function main() {
  const { GITHUB_REPOSITORY, GITHUB_TOKEN, PR_NUMBER } = process.env;
  const diff = execFileSync(
    "git",
    ["diff", "--unified=0", "--no-renames", "--no-color", "--no-ext-diff", "HEAD^1", "HEAD"],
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
    `::error title=Explain the new tests::This pull request adds ${total} tests. Above ${NEW_TEST_LIMIT}, its description needs a "## New tests" section. For each group of tests, name the realistic mistake it catches that no existing test or type does. Delete the tests you can't answer for. When this run finishes, choose Re-run failed jobs.`,
  );
  process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) await main();
