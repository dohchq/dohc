import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import {
  READER_PHASE,
  readerTestArgs,
  readerTests,
} from "../tools/rust-engine-program/reader-tests.mjs";

const crates = new URL("../crates/", import.meta.url);

function checkConsolidatedTargets(root) {
  for (const crate of readdirSync(root, { withFileTypes: true }).filter((entry) =>
    entry.isDirectory(),
  )) {
    const directory = join(fileURLToPath(root), crate.name);
    const manifest = join(directory, "Cargo.toml");
    if (!existsSync(manifest)) continue;
    const cargo = readFileSync(manifest, "utf8");
    if (
      !/^autotests\s*=\s*false\s*$/mu.test(cargo) ||
      !/^path\s*=\s*"tests\/integration\.rs"\s*$/mu.test(cargo)
    )
      continue;
    const tests = join(directory, "tests");
    const files = readdirSync(tests, { withFileTypes: true })
      .filter(
        (entry) => entry.isFile() && entry.name.endsWith(".rs") && entry.name !== "integration.rs",
      )
      .map((entry) => entry.name)
      .sort();
    const modules = [
      ...readFileSync(join(tests, "integration.rs"), "utf8").matchAll(
        /^(?:#\[path = "([^"]+\.rs)"\]\s*)?mod (\w+);/gmu,
      ),
    ]
      .map((match) => match[1] ?? `${match[2]}.rs`)
      .filter((path) => files.includes(path))
      .sort();
    assert.deepEqual(
      modules,
      files,
      `${crate.name}: register every top-level test file in tests/integration.rs`,
    );
  }
}

test("consolidated Rust targets register every top-level test file", (t) => {
  checkConsolidatedTargets(crates);
  const root = mkdtempSync(join(tmpdir(), "dohc-test-targets-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const crate = join(root, "fixture");
  mkdirSync(join(crate, "tests"), { recursive: true });
  writeFileSync(
    join(crate, "Cargo.toml"),
    '[package]\nautotests = false\n[[test]]\nname = "integration"\npath = "tests/integration.rs"\n',
  );
  writeFileSync(join(crate, "tests", "added.rs"), "#[test]\nfn added() {}\n");
  writeFileSync(join(crate, "tests", "integration.rs"), "");
  const url = pathToFileURL(root + "/");
  assert.throws(() => checkConsolidatedTargets(url), /register every top-level test file/u);
  writeFileSync(join(crate, "tests", "integration.rs"), '#[path = "added.rs"]\nmod added;\n');
  checkConsolidatedTargets(url);
  writeFileSync(join(crate, "tests", "integration.rs"), "mod added;\n");
  checkConsolidatedTargets(url);
});

test("the phase selects a test by its ignore reason, under any attributes, in any folder", (t) => {
  const root = mkdtempSync(join(tmpdir(), "dohc-reader-tests-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "a/src/nested"), { recursive: true });
  writeFileSync(
    join(root, "a/src/lib.rs"),
    `
#[test]
#[ignore = "${READER_PHASE}"]
fn reads_one() {}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "${READER_PHASE}"]
#[should_panic(expected = "a reader")]
async fn reads_two() {}

#[test]
#[ignore = "manual measurement"]
fn measures() {}

#[test]
fn reads_nothing() {}
`,
  );
  writeFileSync(
    join(root, "a/src/nested/tests.rs"),
    `    #[test]\n    #[ignore = "${READER_PHASE}"]\n    fn reads_three() {}\n`,
  );
  writeFileSync(
    join(root, "a/src/nested/notes.md"),
    `#[ignore = "${READER_PHASE}"]\nfn not_rust() {}\n`,
  );
  assert.deepEqual(readerTests(root), ["reads_one", "reads_three", "reads_two"]);
});

test("the phase lists and runs only ignored tests whose last name segment it selects", () => {
  assert.deepEqual(readerTestArgs("run", ["b", "a", "b"]), [
    "nextest",
    "run",
    "--locked",
    "--workspace",
    "--run-ignored",
    "ignored-only",
    "-E",
    "test(/(^|::)b$/) | test(/(^|::)a$/)",
  ]);
  assert.equal(readerTestArgs("list", ["a"])[1], "list");
  const reused = [
    "--cargo-metadata",
    "target/nextest/cargo-metadata.json",
    "--binaries-metadata",
    "target/nextest/binaries-metadata.json",
    "--workspace-remap",
    "/checkout",
    "--target-dir-remap",
    "/checkout/target",
  ];
  for (const command of ["list", "run"])
    assert.deepEqual(readerTestArgs(command, ["a"], reused), [
      "nextest",
      command,
      ...reused,
      "--run-ignored",
      "ignored-only",
      "-E",
      "test(/(^|::)a$/)",
    ]);
  assert.throws(() => readerTestArgs("run", []), /No test has the reader phase's ignore reason/u);
});
