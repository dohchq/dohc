#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "../..");
const dependencyError = /could not resolve (?:yjs|tsx\/esm\/api) from any base:/;

// Every committed fixture set that a live TypeScript oracle regenerates. A
// fixture set missing from this list is frozen output nothing can regenerate,
// which is the exact rot this check exists to prevent — add new sets here.
const fixtureSets = [
  {
    dir: "crates/dohc-engine-collab/tests/lossless-fixtures",
    oracle: "yjs 13.6.30",
    dependencyOverrideEnv: "DOHC_YJS_BASE",
    // Fixed client identity and edits make the retained and collected states
    // byte-stable. Their deleted content must remain part of the drift check.
    volatileFields: [],
  },
  {
    dir: "crates/dohc-engine-collab/tests/fixtures",
    oracle: "packages/ydoc-projection",
    // The base override its generator reads when this checkout has no
    // node_modules. Named per set: pointing a reader at the other set's
    // variable is a remedy that does nothing.
    dependencyOverrideEnv: "DOHC_YJS_BASE",
    // Y.Doc client IDs are randomly generated, so the encoded lineage changes
    // on every run even when its content is identical. The oracle-owned
    // projections, coverage, metadata, and expectations remain byte-stable and
    // are the drift signal this gate must protect.
    volatileFields: ["baseUpdateB64", "mergedUpdateB64", "stateVectorB64", "updates"],
  },
  {
    dir: "crates/dohc-engine-sync/tests/fixtures",
    oracle: "packages/security-contract",
    dependencyOverrideEnv: "DOHC_TSX_BASE",
    // The path-floor oracle classifies a fixed input list, so its whole output
    // is byte-stable. Nothing here may be excluded from the drift signal: this
    // is a cross-process security contract with a deliberate Rust twin.
    volatileFields: [],
  },
  {
    dir: "crates/dohc-engine-files/tests/fixtures",
    oracle: "packages/security-contract",
    dependencyOverrideEnv: "DOHC_TSX_BASE",
    // `effectivePolicy.ts`: glob validation and matching, TOML rule parsing,
    // and effective-policy resolution, all classified from fixed inputs, so the
    // whole output is byte-stable. Same cross-process security contract, same
    // deliberate Rust twin (`search_policy.rs`), same rule: nothing excluded.
    volatileFields: [],
  },
  {
    dir: "crates/dohc-engine-domain/tests/fixtures",
    oracle: "packages/workspace-contracts",
    dependencyOverrideEnv: "DOHC_TSX_BASE",
    // Collection schema, Field value, and Record id outcomes are deterministic.
    // Every byte remains part of the TypeScript-to-Rust drift signal.
    volatileFields: [],
  },
];

function fixtureNames(directory) {
  return readdirSync(directory)
    .filter((name) => name.endsWith(".json"))
    .sort();
}

function printList(label, names) {
  console.error(`${label}:`);
  if (names.length === 0) {
    console.error("  (none)");
    return;
  }
  for (const name of names) console.error(`  - ${name}`);
}

function comparableFixture(path, volatileFields) {
  const fixture = JSON.parse(readFileSync(path, "utf8"));
  for (const field of volatileFields) delete fixture[field];
  return Buffer.from(JSON.stringify(fixture, null, 1));
}

function shortLine(line) {
  const maxLength = 240;
  const excerpt = line.length <= maxLength ? line : `${line.slice(0, maxLength - 1)}…`;
  return JSON.stringify(excerpt);
}

function printDiffExcerpt(name, committed, generated) {
  const committedLines = committed.toString("utf8").split("\n");
  const generatedLines = generated.toString("utf8").split("\n");
  const lineCount = Math.max(committedLines.length, generatedLines.length);
  let firstDifference = 0;
  while (
    firstDifference < lineCount &&
    committedLines[firstDifference] === generatedLines[firstDifference]
  ) {
    firstDifference += 1;
  }

  const start = Math.max(0, firstDifference - 1);
  const end = Math.min(lineCount, firstDifference + 2);
  console.error(`\nDiff excerpt for ${name}:`);
  for (let index = start; index < end; index += 1) {
    const lineNumber = String(index + 1).padStart(4);
    const committedLine = committedLines[index];
    const generatedLine = generatedLines[index];
    if (committedLine === generatedLine) {
      console.error(`  ${lineNumber}  ${shortLine(committedLine ?? "")}`);
    } else {
      console.error(`- ${lineNumber} committed ${shortLine(committedLine ?? "<missing>")}`);
      console.error(`+ ${lineNumber} generated ${shortLine(generatedLine ?? "<missing>")}`);
    }
  }
}

function conciseGeneratorError(output) {
  const lines = output.trimEnd().split(/\r?\n/);
  const errorLine = lines.findLastIndex((line) => line.startsWith("Error:"));
  return lines.slice(errorLine >= 0 ? errorLine : Math.max(0, lines.length - 12)).join("\n");
}

// Returns this fixture set's exit code: 0 pass, 1 fail, 2 dependency SKIP.
// Starts at 1 so any path that reaches no verdict fails closed.
function checkFixtureSet({ dir, oracle, dependencyOverrideEnv, volatileFields }) {
  const fixturesDir = join(repoRoot, dir);
  const generator = join(fixturesDir, "gen-fixtures.mjs");
  const tempDir = mkdtempSync(join(tmpdir(), "dohc-fixture-drift-"));
  let exitCode = 1;
  console.log(`\n--- ${dir} (oracle: ${oracle}) ---`);
  try {
    const unrelated = join(tempDir, "unrelated.json");
    writeFileSync(unrelated, '{"keep":true}');
    const generated = spawnSync(process.execPath, [generator], {
      cwd: repoRoot,
      env: {
        ...process.env,
        DOHC_FIXTURE_OUT: tempDir,
      },
      encoding: "utf8",
    });
    const generatorOutput = `${generated.stdout ?? ""}${generated.stderr ?? ""}`;

    if (generated.error) {
      console.error(`fixture generator could not start: ${generated.error.message}`);
    } else if (generated.status !== 0) {
      if (dependencyError.test(generatorOutput)) {
        const dependency = generatorOutput.includes("tsx/esm/api") ? "tsx" : "yjs";
        console.warn(
          `SKIP: ${dir} fixture drift was not checked because ${dependency} could not be resolved.`,
        );
        console.warn(
          `Install the JavaScript workspace dependencies or set ${dependencyOverrideEnv}, then rerun the check.`,
        );
        exitCode = 2;
      } else {
        console.error("fixture generator failed:");
        console.error(conciseGeneratorError(generatorOutput));
        console.error(
          "Remediation: fix the generator/oracle error, then re-run the fixture drift check.",
        );
      }
    } else {
      if (generated.stdout) process.stdout.write(generated.stdout);
      if (generated.stderr) process.stderr.write(generated.stderr);

      if (readFileSync(unrelated, "utf8") !== '{"keep":true}')
        throw new Error(`${dir} overwrote an unrelated file in DOHC_FIXTURE_OUT`);
      rmSync(unrelated);
      const committedNames = fixtureNames(fixturesDir);
      const generatedNames = fixtureNames(tempDir);
      const committedSet = new Set(committedNames);
      const generatedSet = new Set(generatedNames);
      const missing = committedNames.filter((name) => !generatedSet.has(name));
      const unexpectedlyNew = generatedNames.filter((name) => !committedSet.has(name));
      const differing = committedNames.filter((name) => {
        if (!generatedSet.has(name)) return false;
        return !comparableFixture(join(fixturesDir, name), volatileFields).equals(
          comparableFixture(join(tempDir, name), volatileFields),
        );
      });

      if (differing.length === 0 && missing.length === 0 && unexpectedlyNew.length === 0) {
        console.log(
          `${dir}: ${committedNames.length} deterministic fixture payloads match byte-for-byte`,
        );
        exitCode = 0;
      } else {
        console.error(`fixture drift detected in ${dir}.`);
        printList("Differing fixtures", differing);
        printList("Missing fixtures (committed but not regenerated)", missing);
        printList("Unexpectedly new fixtures (generated but not committed)", unexpectedlyNew);

        const excerptName = differing.find((name) => name !== "_manifest.json") ?? differing[0];
        if (excerptName) {
          printDiffExcerpt(
            excerptName,
            comparableFixture(join(fixturesDir, excerptName), volatileFields),
            comparableFixture(join(tempDir, excerptName), volatileFields),
          );
        }
        console.error(
          `\nRemediation: re-run ${dir}/gen-fixtures.mjs and review the resulting diff.`,
        );
      }
    }
  } catch (error) {
    // An unreadable or malformed committed fixture would otherwise throw out
    // through the caller's map and skip every later set, reporting a stack
    // trace instead of a verdict.
    console.error(`could not check ${dir}: ${error?.message ?? error}`);
    console.error(
      "Remediation: fix or regenerate the unreadable fixture, then re-run the fixture drift check.",
    );
    exitCode = 1;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
  return exitCode;
}

// Check every set before reporting, so one drifted set does not hide another.
// A real failure outranks a dependency SKIP, which outranks a pass.
const codes = fixtureSets.map((set) => checkFixtureSet(set));
const exitCode = codes.includes(1) ? 1 : codes.includes(2) ? 2 : 0;
if (exitCode === 0) {
  console.log(
    `\nfixture drift check passed: ${fixtureSets.length} fixture sets regenerated from their live oracles`,
  );
}

process.exitCode = exitCode;
