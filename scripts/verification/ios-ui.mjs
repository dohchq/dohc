// The iOS sample UI tests workflow: which sample UI tests it runs, and how it reads their results and the built bundle.
// Usage, from the repository root:
//   node scripts/verification/ios-ui.mjs classes
//   node scripts/verification/ios-ui.mjs exclusions
//   node scripts/verification/ios-ui.mjs run <light|dark> <simulator UDID> <group>   (on a Mac, after build-for-testing)
//   node scripts/verification/ios-ui.mjs flag <plain JS bundle> <name> <on|off>
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, closeSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const IOS_UI_TARGET = "dohcUITests";

// The classes each test job runs, in groups that take about as long as each other: 16 minutes each in light in December
// 2026. PageAccessibilityTests needs VoiceOver and ServerRoundTests needs a development server.
export const IOS_UI_SHARDS = [
  [
    "ConversationComposerTests",
    "ConversationOutboxTests",
    "ConversationActionsTests",
    "ConversationWakeTests",
    "NoticesScrollTests",
    "PageEditingTests",
  ],
  [
    "CaptureTests",
    "ConversationDecisionTests",
    "NoticesAnswerTests",
    "NeedsYouTests",
    "AgentCardTests",
    "AgentStatesTests",
    "NoticesActionsTests",
    "NoticesAccessibilityTests",
    "PageLinkTests",
    "PageMissingTests",
    "SharingBandTests",
    "CanvasChangesTests",
  ],
];

export const IOS_UI_CLASSES = IOS_UI_SHARDS.flat();

// Tests that need the Mac, skipped by name so they report no result.
export const IOS_UI_EXCLUSIONS = {
  "NoticesAccessibilityTests/testVoiceOverSpeaksEachRowOnce": "needs VoiceOver",
  "PageEditingTests/testSwitchingToTheEmojiKeyboardKeepsTheLineAboveIt":
    "the emoji keyboard crashes the simulator, so the test skips itself",
  "SharingBandTests/testAtTheLargestTextSizesTheBandStaysUnderTheBarAndALaneShows":
    "Dynamic Type runs in the Mac rounds",
};

export const testMethods = (source) =>
  [...source.matchAll(/func (test\w+)\(/gu)].map((match) => match[1]);

/** The methods a class must pass, and any exclusion that no longer names one of its tests. */
export function expectedTests(name, source) {
  const methods = testMethods(source);
  const excluded = Object.keys(IOS_UI_EXCLUSIONS)
    .filter((test) => test.startsWith(`${name}/`))
    .map((test) => test.slice(name.length + 1));
  const problems = excluded
    .filter((method) => !methods.includes(method))
    .map((method) => `${name}/${method} is excluded but is not a test`);
  if (!methods.length) problems.push(`${name} has no tests`);
  return { expected: methods.filter((method) => !excluded.includes(method)), problems };
}

/** The test cases in `xcrun xcresulttool get test-results tests --compact` output. */
export function resultRows(data) {
  const rows = [];
  const walk = (node, suite) => {
    if (Array.isArray(node)) return node.forEach((child) => walk(child, suite));
    if (!node || typeof node !== "object") return;
    if (node.nodeType === "Test Suite") suite = node.name;
    if (node.nodeType === "Test Case") {
      rows.push({
        suite,
        name: String(node.name ?? "").replace(/\(\)$/u, ""),
        result: node.result,
        seconds: node.durationInSeconds ?? node.duration,
      });
      return;
    }
    walk(node.children ?? [], suite);
  };
  walk(data?.testNodes ?? data, undefined);
  return rows;
}

/** A class passes only if every expected test passed once, as an ordinary test. `rows` are the class's own results. */
export function checkClass({ name, source, rows }) {
  const { expected, problems } = expectedTests(name, source);
  let passed = 0;
  for (const method of expected) {
    const found = rows.filter((row) => row.name === method);
    if (!found.length) problems.push(`${name}/${method}: no result`);
    else if (found.length > 1) problems.push(`${name}/${method}: ${found.length} results`);
    else if (found[0].result !== "Passed") problems.push(`${name}/${method}: ${found[0].result}`);
    else passed++;
  }
  for (const row of rows)
    if (!expected.includes(row.name))
      problems.push(`${name}/${row.name}: not selected, reported ${row.result}`);
  return { name, expected, passed, rows, problems };
}

// What xcodebuild prints when the shared runner's simulator loses the app at launch.
const LOST_APP =
  /does not have a process ID|Failed to get background assertion|Failed to terminate app\.dohc\.mobile|has not loaded accessibility/u;

/** The lines each class printed in one xcodebuild log, and the lines outside every class under "". */
export function logByClass(log, names) {
  const lines = new Map(["", ...names].map((name) => [name, []]));
  let current = "";
  for (const line of log.split("\n")) {
    const suite = line.match(/^Test Suite '(\w+)' (started|passed|failed)/u);
    if (suite?.[2] === "started" && lines.has(suite[1])) current = suite[1];
    const named = line.match(/-\[\w+\.(\w+) \w+\]/u)?.[1];
    lines.get(lines.has(named) ? named : current).push(line);
    if (suite?.[1] === current && suite[2] !== "started") current = "";
  }
  return lines;
}

// What it prints when the simulator never started the test runner, so the classes left have no result at all.
const NO_RUNNER = /failed to launch app\.dohc\.mobile\.uitests\.xctrunner/u;

const unfinished = ({ expected, rows }) =>
  expected.some((method) => !rows.some((row) => row.name === method));

/** Whether a failed class failed only because of the simulator. `outside` holds the lines of no class. */
export function lostApp({ expected, rows, own, outside }) {
  if (own.some((line) => /error: -\[/u.test(line) && !LOST_APP.test(line))) return false;
  if (!rows.length && outside.some((line) => NO_RUNNER.test(line))) return true;
  return [...own, ...(unfinished({ expected, rows }) ? outside : [])].some((line) =>
    LOST_APP.test(line),
  );
}

/**
 * Judges one xcodebuild run of several classes, each by its own results. `problems` are the run's own: a result from a
 * class nobody selected, or a failing exit that no class explains. A failure of the runner itself, reported under
 * "System Failures", is one of them only when every class still finished: otherwise the unfinished classes fail.
 */
export function checkRun({ names, sources, results, log, status }) {
  const rows = resultRows(results);
  const lines = logByClass(log, names);
  const classes = names.map((name) => {
    const verdict = checkClass({
      name,
      source: sources[name],
      rows: rows.filter((row) => row.suite === name),
    });
    const lost =
      verdict.problems.length > 0 &&
      lostApp({ ...verdict, own: lines.get(name), outside: lines.get("") });
    return { ...verdict, lost };
  });
  const problems = rows
    .filter((row) => !names.includes(row.suite))
    .filter((row) => row.suite !== "System Failures" || !classes.some(unfinished))
    .map((row) => `${row.suite}/${row.name}: not selected, reported ${row.result}`);
  if (status !== 0 && classes.every((one) => !one.problems.length))
    problems.push(`xcodebuild exited ${status}, though every class passed`);
  return { classes, problems };
}

/** One xcodebuild for all the classes: starting it for each class cost about 20 seconds every time. */
export const xcodebuildArguments = ({ names, udid, xctestrun, derivedData, bundle }) => [
  "test-without-building",
  "-xctestrun",
  xctestrun,
  "-destination",
  `id=${udid}`,
  "-derivedDataPath",
  derivedData,
  ...names.map((name) => `-only-testing:${IOS_UI_TARGET}/${name}`),
  ...Object.keys(IOS_UI_EXCLUSIONS)
    .filter((test) => names.includes(test.split("/")[0]))
    .map((test) => `-skip-testing:${IOS_UI_TARGET}/${test}`),
  "-parallel-testing-enabled",
  "NO",
  "-test-timeouts-enabled",
  "YES",
  "-maximum-test-execution-time-allowance",
  "300",
  "-resultBundlePath",
  bundle,
];

function xcodebuild(args, logPath) {
  const log = openSync(logPath, "w");
  return new Promise((resolve, reject) => {
    const child = spawn("xcodebuild", args, { stdio: ["ignore", log, log] });
    child.on("error", reject);
    child.on("close", (code, signal) => resolve(code ?? signal));
  }).finally(() => closeSync(log));
}

/** Runs one group's classes in one appearance, and once more those that failed because of the simulator. */
async function runShard(appearance, udid, group) {
  const { DD: derivedData, OUT: out, RUNNER_TEMP: temp, XCTESTRUN: xctestrun } = process.env;
  const say = (line) => {
    console.log(line);
    appendFileSync(join(out, "summary.txt"), `${line}\n`);
  };
  const simctl = (...args) => execFileSync("xcrun", ["simctl", ...args], { encoding: "utf8" });
  const wear = () => {
    simctl("ui", udid, "appearance", appearance);
    const worn = simctl("ui", udid, "appearance").trim();
    if (worn !== appearance)
      throw new Error(`The simulator did not switch to ${appearance}: ${worn}`);
  };
  const sources = Object.fromEntries(
    group.map((name) => [name, readFileSync(`apps/mobile/uitests/${name}.swift`, "utf8")]),
  );
  const once = async (names, label) => {
    const bundle = join(temp, "dohc-results", `${label}.xcresult`);
    const logPath = join(out, "logs", `${label}.log`);
    const status = await xcodebuild(
      xcodebuildArguments({ names, udid, xctestrun, derivedData, bundle }),
      logPath,
    );
    let results = null;
    try {
      const json = execFileSync(
        "xcrun",
        ["xcresulttool", "get", "test-results", "tests", "--path", bundle, "--compact"],
        { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
      );
      writeFileSync(join(out, "results", `${label}.json`), json);
      results = JSON.parse(json);
    } catch (error) {
      say(`${label}: the result bundle could not be read (${error.message})`);
    }
    rmSync(bundle, { recursive: true, force: true });
    return checkRun({ names, sources, results, log: readFileSync(logPath, "utf8"), status });
  };

  const started = Date.now();
  wear();
  let { classes, problems } = await once(group, appearance);
  const lost = classes.filter((one) => one.lost).map((one) => one.name);
  if (lost.length) {
    say(
      `${lost.join(", ")} ${appearance}: the simulator lost the app or the test runner at launch; restarting it and running them again`,
    );
    try {
      simctl("shutdown", udid);
    } catch {
      // It may have shut down by itself already. The next line fails if it cannot start again.
    }
    simctl("bootstatus", udid, "-b");
    wear();
    const again = await once(lost, `${appearance}-retry`);
    classes = [...classes.filter((one) => !one.lost), ...again.classes];
    problems = [...problems, ...again.problems];
  }
  for (const one of classes) {
    for (const row of one.rows) say(`  ${one.name}/${row.name}: ${row.result} (${row.seconds}s)`);
    for (const problem of one.problems) say(`  FAILED ${problem}`);
    say(
      `${one.name} ${appearance}: ${one.problems.length ? "FAIL" : "PASS"}, ${one.passed} of ${one.expected.length} passed`,
    );
  }
  for (const problem of problems) say(`FAILED ${problem}`);
  say(`${appearance}: ${Math.round((Date.now() - started) / 1000)} s`);
  const failed = classes.filter((one) => one.problems.length).length;
  if (failed || problems.length)
    console.log(
      `::error::${failed} of ${classes.length} classes failed in ${appearance}. The job summary names each test.`,
    );
  return failed || problems.length ? 1 : 0;
}

/** How the plain JS bundle sets an exported build flag: `on`, `off`, or `undetermined`. */
export function flagReading(text, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  // The assignment ends at a semicolon, a comma, or the module wrapper's closing brace or parenthesis.
  const hits = [...text.matchAll(new RegExp(`${escaped}\\s*=(?!=)[^;,})\\n]{0,120}`, "gu"))].map(
    ([hit]) => hit.trim(),
  );
  const on = hits.filter((hit) => /["']1["']\s*===\s*["']1["']|=\s*(?:true|!0)\s*$/u.test(hit));
  const off = hits.filter((hit) =>
    /(?:undefined|void 0)\s*===\s*["']1["']|=\s*(?:false|!1)\s*$/u.test(hit),
  );
  if (on.length && !off.length) return { state: "on", hit: on[0] };
  if (off.length && !on.length) return { state: "off", hit: off[0] };
  return { state: "undetermined", hit: hits.slice(0, 3).join(" | ") };
}

async function main([command, ...args]) {
  if (command === "classes") {
    console.log(IOS_UI_CLASSES.join("\n"));
    return 0;
  }
  if (command === "exclusions") {
    for (const [test, reason] of Object.entries(IOS_UI_EXCLUSIONS))
      console.log(`${test}: ${reason}`);
    console.log("PageAccessibilityTests: needs VoiceOver");
    console.log("ServerRoundTests: needs the development server round");
    return 0;
  }
  if (command === "run" && ["light", "dark"].includes(args[0]) && args.length === 3) {
    const group = IOS_UI_SHARDS[Number(args[2]) - 1];
    if (group) return runShard(args[0], args[1], group);
  }
  if (command === "flag") {
    const [path, name, wanted] = args;
    const { state, hit } = flagReading(readFileSync(path, "utf8"), name);
    console.log(`${name}: ${state} (${hit || "no assignment found"})`);
    return state === wanted ? 0 : 1;
  }
  console.error(
    "Usage: ios-ui.mjs classes | exclusions | run <light|dark> <simulator UDID> <group> | flag <bundle> <name> <on|off>",
  );
  return 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
  process.exitCode = await main(process.argv.slice(2));
