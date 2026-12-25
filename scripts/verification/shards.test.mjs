import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { load } from "js-yaml";
import {
  JS_LINT_TASK_ID,
  assertTaskCoverage,
  desktopProofFiles,
  javascriptGroups,
  javascriptTasks,
  partitionJavascript,
  simulateJavascript,
  workerGroups,
} from "./shards.mjs";
import { readWorkspacePackages } from "./selection.mjs";
import { desktopProofTags } from "./verify.mjs";
import { aggregateJavascript, aggregateRust } from "./cloud-aggregate.mjs";
import {
  DOCTEST_ARGS,
  doctestPackages,
  possibleDoctests,
} from "../../tools/rust-engine-program/doctests.mjs";
import { JS_SHARDS } from "./cloud.mjs";
import {
  RUST_ARCHIVE_PROOFS,
  RUST_POLICY_STEPS,
  RUST_READER_SHARD,
  RUST_SHARDS,
  RUST_TEST_PROOFS,
} from "./cloud-rust.mjs";

// Planning opens Vitest over every proof, so the tests that only read this plan share one.
let documentationTasks;
const documentationPlan = () =>
  (documentationTasks ??= javascriptTasks({ changed: ["docs/guide.md"], proofs: true }));

test("shards cover every task once, including uneven and small workloads", () => {
  for (const count of [1, 3, 8])
    for (const size of [1, 3, 31]) {
      const tasks = Array.from({ length: size }, (_, index) => ({
        id: `task-${index}`,
        weight: index + 1,
      }));
      const shards = partitionJavascript(tasks, count);
      assert.deepEqual(shards, partitionJavascript(tasks.toReversed(), count));
      const records = shards.map((tasks, part) => ({
        part,
        verdict: "PASS",
        completed: tasks.map((task) => task.id),
      }));
      assertTaskCoverage(tasks, records);
      assert.throws(
        () =>
          assertTaskCoverage(
            tasks,
            records.map((row) => ({ ...row, completed: [] })),
          ),
        /did not finish/u,
      );
      assert.throws(
        () => assertTaskCoverage(tasks, [...records, records.find((row) => row.completed.length)]),
        /repeated/u,
      );
      assert.throws(
        () =>
          assertTaskCoverage(
            tasks,
            records.map((row) => ({ ...row, verdict: "FAIL" })),
          ),
        /did not pass/u,
      );
    }
});

test("package typechecks and native proofs stay complete when changed files select no package tests", async () => {
  const packages = readWorkspacePackages(process.cwd()).filter(
    (pkg) => pkg.manifest.scripts?.typecheck,
  );
  const tasks = await documentationPlan();
  // The long proof runs one task per test. Every other native file runs as one task.
  const native = Map.groupBy(
    tasks.filter((task) => task.kind === "self-host-native"),
    (task) => task.file,
  );
  const split = native.get("services/share-web/src/selfHostedLiveNative.integration.ts") ?? [];
  assert.ok(split.length > 1);
  assert.deepEqual(
    split.filter((task) => task.requiresChromium).map((task) => task.name),
    ["opens an agent-written file in two Chromium Edit shares with the desktop offline"],
  );
  const shards = partitionJavascript(javascriptGroups(tasks));
  assert.equal(shards.length, JS_SHARDS);
  // One worker's tests from the split file share a process. Every other group runs as planned.
  for (const shard of shards) {
    const run = workerGroups(shard);
    assert.deepEqual(
      run.flatMap((group) => group.tasks.map((task) => task.id)).sort(),
      shard.flatMap((group) => group.tasks.map((task) => task.id)).sort(),
    );
    assert.ok(run.filter((group) => group.tasks[0].name).length <= 1);
    for (const group of run)
      if (group.kind === "self-host-native" && !group.tasks[0].name)
        assert.equal(group.tasks.length, 1);
  }
  for (const task of split) assert.equal(task.id, `self-host-native:${task.name}`);
  for (const file of [
    "services/share-web/src/namedRecipientAuthenticatedNative.integration.ts",
    "services/share-web/src/remoteMcpNative.integration.ts",
  ])
    assert.deepEqual(
      native.get(file)?.map(({ id, name }) => ({ id, name })),
      [{ id: `self-host-native:${file}`, name: undefined }],
    );
  for (const file of native.keys()) assert.ok(existsSync(resolve(file)), file);
  const typechecks = tasks.filter((task) => task.id.startsWith("typecheck:"));
  assert.deepEqual(
    typechecks.map((task) => task.id).sort(),
    packages.map((pkg) => `typecheck:${pkg.name}`).sort(),
  );
  assert.ok(!tasks.some((task) => task.id === "typecheck"));
  for (const pkg of packages) {
    const task = typechecks.find((task) => task.id === `typecheck:${pkg.name}`);
    assert.equal(task.cwd, pkg.path);
    assert.equal(task.command, "pnpm");
    assert.deepEqual(task.args, ["run", "typecheck"]);
    assert.ok(!task.native);
  }
  const mobile = typechecks.find((task) => task.id === "typecheck:@dohc/mobile");
  const groups = javascriptGroups([
    mobile,
    { id: "mobile-test", kind: "vitest", package: "@dohc/mobile", weight: 1 },
  ]);
  assert.ok(groups[0].resource);
  assert.equal(groups[0].resource, groups[1].resource);
});

test("lint, which can take most of a worker's memory, runs alone even once every slot is open", () => {
  const exportsTask = "repository:pnpm check:exports";
  const { steps } = simulateJavascript(
    javascriptGroups([
      { id: JS_LINT_TASK_ID, kind: "command", weight: 30 },
      { id: exportsTask, kind: "command", weight: 20 },
    ]),
    { inventory: 8, nativeReady: 0 },
  );
  assert.deepEqual(
    steps.map(({ id, startedAt }) => [id, startedAt]),
    [
      [JS_LINT_TASK_ID, 8],
      [exportsTask, 38],
    ],
  );
});

test("a planned worker starts lint and tasks without a database before PostgreSQL and the engine are ready", () => {
  const group = (id, weight, extra) => ({ id, weight, tasks: [{ id }], ...extra });
  const { seconds, steps } = simulateJavascript(
    [
      group("database", 50, { resource: "postgres" }),
      group("plain", 20),
      group("repository:pnpm lint", 30, { slots: 3 }),
      group("proof", 10, { kind: "self-host-native", native: true }),
    ],
    { inventory: 8, postgres: 14, nativeReady: 100 },
  );
  const startedAt = Object.fromEntries(steps.map((step) => [step.id, step.startedAt]));
  assert.deepEqual(startedAt, { "repository:pnpm lint": 8, database: 38, plain: 38, proof: 100 });
  assert.equal(seconds, 110);
  const early = simulateJavascript(
    [group("database", 50, { resource: "postgres" }), group("plain", 20)],
    {
      inventory: 8,
      postgres: 14,
    },
  );
  assert.deepEqual(
    early.steps.map(({ id, startedAt }) => [id, startedAt]),
    [
      ["plain", 8],
      ["database", 22],
    ],
  );
});

test("a desktop proof whose tests sit in several spec files runs one task per file", async () => {
  const tasks = await documentationPlan();
  const desktop = tasks.filter((task) => task.kind === "desktop");
  // The share proofs sit in several files; one of them alone takes over two minutes.
  const shares = desktopProofFiles("@canvas-cutover-shares");
  assert.ok(shares.length > 1);
  assert.ok(shares.includes("apps/desktop/e2e/canvas-share-cli.spec.ts"));
  for (const tag of desktopProofTags().required) {
    const files = desktopProofFiles(tag);
    assert.ok(files.length, tag);
    assert.deepEqual(
      desktop.filter((task) => task.tag === tag).map(({ id, file }) => ({ id, file })),
      files.length === 1
        ? [{ id: `desktop:${tag}`, file: undefined }]
        : files.map((file) => ({ id: `desktop:${tag}:${file}`, file })),
    );
  }
  assert.equal(
    desktop.length,
    desktopProofTags().required.flatMap((tag) => desktopProofFiles(tag)).length,
  );
  // The files are the ones Playwright itself finds each proof's tests in, so a split drops none.
  const listing = spawnSync(
    process.execPath,
    [
      "apps/desktop/scripts/run-playwright.mjs",
      "--config",
      "apps/desktop/playwright.config.ts",
      "--list",
      "--reporter=json",
      "--grep",
      desktopProofTags().required.join("|"),
    ],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  assert.equal(listing.status, 0, listing.stderr);
  const listed = JSON.parse(listing.stdout).suites.flatMap((suite) => {
    const titles = [];
    const walk = (node, path) => {
      for (const spec of node.specs ?? [])
        titles.push([...path, spec.title, ...spec.tags.map((tag) => `@${tag}`)].join(" "));
      for (const child of node.suites ?? []) walk(child, [...path, child.title]);
    };
    walk(suite, []);
    const file = `apps/desktop/e2e/${suite.file.replaceAll("\\", "/")}`;
    return titles.map((title) => ({ file, title }));
  });
  for (const tag of desktopProofTags().required)
    assert.deepEqual(
      [
        ...new Set(listed.filter(({ title }) => title.includes(tag)).map(({ file }) => file)),
      ].sort(),
      desktopProofFiles(tag),
      tag,
    );
});

test("JavaScript receipts reject missing, failed, duplicated, or different-head work", () => {
  const records = [{ part: "prepare-0", commit: "head", verdict: "PASS" }];
  for (let index = 0; index < JS_SHARDS; index++)
    records.push({
      part: `worker-${index}`,
      commit: "head",
      verdict: "PASS",
      planned: Array.from({ length: JS_SHARDS }, (_, id) => `task-${id}`),
      assigned: [`task-${index}`],
      completed: [`task-${index}`],
      tests: [],
      ...(!index ? { selfHostNative: {} } : {}),
    });
  assert.equal(aggregateJavascript(records).tasks, JS_SHARDS);
  assert.throws(() => aggregateJavascript(records.slice(1)), {
    message:
      "The JavaScript preparation receipt is missing, duplicated, or unsuccessful; check preparation and worker jobs.",
  });
  for (const mutate of [
    (rows) => rows.pop(),
    (rows) => {
      rows[1].completed = [];
    },
    (rows) => {
      rows[1].verdict = "FAIL";
    },
    (rows) => {
      rows[1].commit = "other";
    },
    (rows) => {
      rows[1].planned.push("forgotten");
    },
    (rows) => rows.push(rows[1]),
    (rows) => rows.push({ part: "unexpected", commit: "head", verdict: "FAIL" }),
  ]) {
    const broken = structuredClone(records);
    mutate(broken);
    assert.throws(() => aggregateJavascript(broken));
  }
});

test("the doctest step finds every form of doctest that rustdoc runs", () => {
  const runs = {
    "a block with no language": "/// ```\n/// a();\n/// ```",
    "a Rust block": "//! ```rust\n//! a();\n//! ```",
    "a tilde fence": "/// ~~~\n/// a();\n/// ~~~",
    "a block that only compiles": "/// ```no_run\n/// a();\n/// ```",
    "a block that must not compile": "/// ```compile_fail,E0277\n/// a();\n/// ```",
    "a block ignored on one target": "/// ```ignore-windows\n/// a();\n/// ```",
    "a block after one that never runs": "/// ```text\n/// a\n/// ```\n/// ```\n/// a();\n/// ```",
    "a block inside a list": "/// - ```\n///   a();\n///   ```",
    "an indented block": "/// Example:\n///\n///     a();",
    "an indented block with no space after the slashes": "///Example:\n///\n///    a();",
    "an indented block under a heading": "/// # Example\n///     a();",
    "a block comment": "/** ```\na();\n``` */\nfn a() {}",
    "a block comment after code": "struct A { /** ``` */ b: u8 }",
    "an included document": '#![doc = include_str!("../README.md")]',
    "a conditional document": '#[cfg_attr(\n  doctest,\n  doc = include_str!("../README.md")\n)]',
    "a condition with a bracket": '#[cfg_attr(not(feature = "[a]"), doc = "```\na();\n```")]',
    "a block comment after an attribute": "#[inline]/** ```\na();\n``` */\nfn a() {}",
    "an indented block after an HTML comment": "/// <!-- a -->\n///     a();",
    "an indented fence": "/// Example:\n///\n///     ```text",
    "a block after an HTML comment that holds a fence":
      "/// <!--\n///\n/// ```text\n/// -->\n/// ```\n/// a();",
    "an indented block of the next item": "//! Text\n///     a();\n/// more",
    "a block after an HTML comment that goes on past an attribute":
      "/// <!--\n#[inline]\n/// ```text\n/// -->\n///\n///     a();",
    "a block after an HTML comment that goes on past a blank line":
      "/// <!--\n\n// {}\n/// ```text\n/// -->\n///\n///     a();",
    "a block after an HTML comment that goes on past an ordinary comment":
      "/// <!--\n/*\nlet a = 1;\n*/\n/// ~~~text\n/// -->\n///\n///     a();",
    "a block after an HTML comment that goes on past an attribute's text":
      '/// <!--\n#[deprecated(note = "a;\nb")]\n/// ```text\n/// -->\n///\n///     a();',
    "an attribute with a comment in it": '#[doc /* a */ = "```\na();\n```"]',
    "an attribute with a long comment in it": '#[doc /* a\n  b */ = "```\na();\n```"]',
    "an attribute with a line comment in it": '#[doc // a\n  = "```\na();\n```"]',
  };
  for (const [name, source] of Object.entries(runs))
    assert.notDeepEqual(possibleDoctests(source), [], name);
  const never = {
    "a text block": "/// ```text\n/// a\n/// ```",
    "an ignored block": "/// ```ignore\n/// a();\n/// ```",
    "an indented line of a paragraph": "/// - one item that\n///     goes on here",
    "an indented line in a text block": "/// ```text\n///     a\n/// ```\n/// b",
    "a third-level list": "/// - a\n///   1. b\n///      - c",
    "a path pattern": 'let a = "docs/**"; // skips .git/**',
    "a variable named doc": "let doc = open();",
    "a hidden item": "#[doc(hidden)]\npub fn a() {}",
    "an ordinary comment": "// ```\n// a();\n// ```\n//// ```",
    "a comment about a doc": "// This reads the doc\n// again.",
  };
  for (const [name, source] of Object.entries(never))
    assert.deepEqual(possibleDoctests(source), [], name);
});

test("the doctest step finds code inside quotes and lists", () => {
  const runs = {
    "an indented block in a quote": "/// >\n/// >     a();",
    "an indented block in a quote in a quote": "/// > >     a();",
    "an indented block in a quote in a list": "/// - > a\n///   >\n///   >     a();",
    "an indented block that opens an item": "/// -     a();",
    "an indented block in a numbered item": "/// 1. a\n///\n///        a();",
    "an indented block after a tab": "/// >\t\ta();",
    "an indented block after a heading in a quote": "/// > # a\n///     a();",
    "an indented block after an item that holds HTML": "/// -    <div>\n///     a();",
    "a fence in a quote in a list": "/// - > ```\n///   > a();\n///   > ```",
    "a block after a quote that ended in a text block": "/// > ```text\n/// > a\n/// ```\n/// a();",
    "a block after an item that ended in a text block":
      "/// - ```text\n///   a\n///\n/// ```\n/// a();",
  };
  for (const [name, source] of Object.entries(runs))
    assert.notDeepEqual(possibleDoctests(source), [], name);
});

const doctest = "/// ```\n/// a();\n/// ```\npub fn a() {}\n";

function doctestWorkspace(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dohc-doctests-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  return { root, write };
}

test("the doctest step reads every workspace member, however the list is written", (t) => {
  const { root, write } = doctestWorkspace(t);
  for (const name of ["one", "two"]) {
    write(`${name}/Cargo.toml`, `[package]\nname = "${name}"\nedition = "2024"\n`);
    write(`${name}/src/lib.rs`, name === "two" ? doctest : "pub fn a() {}\n");
  }
  for (const members of ['["one", "two"]', '[\n  "one", "two",\n]', '["*"]', "['one', 'two']"]) {
    write("Cargo.toml", `[workspace]\nresolver = "3"\nmembers = ${members}\n`);
    assert.deepEqual(
      doctestPackages(root),
      [{ name: "two", places: ["two/src/lib.rs:1", "two/src/lib.rs:3"] }],
      members,
    );
  }
  write("Cargo.toml", '[workspace]\nresolver = "3"\nmembers = ["one", "missing"]\n');
  assert.throws(() => doctestPackages(root), /cargo metadata failed/u);
});

test("the doctest step names exactly the libraries that may hold a doctest", (t) => {
  const { root, write } = doctestWorkspace(t);
  write(
    "Cargo.toml",
    '[workspace]\nresolver = "3"\nmembers = [\n  "crates/one",\n  "crates/two",\n  "other/bin",\n]\n',
  );
  write("crates/one/Cargo.toml", '[package]\nname = "one"\nedition = "2024"\n');
  write("crates/one/src/lib.rs", "pub mod deep;\n");
  write("crates/one/src/deep/mod.rs", "pub fn a() {}\n");
  write("crates/two/Cargo.toml", '[package]\nedition = "2024"\nname = "package-two"\n');
  write("crates/two/src/lib.rs", "pub fn a() {}\n");
  write("other/bin/Cargo.toml", '[package]\nname = "other"\nedition = "2024"\n');
  write("other/bin/src/main.rs", doctest);
  assert.deepEqual(doctestPackages(root), []);
  write("crates/two/src/lib.rs", doctest);
  assert.deepEqual(doctestPackages(root), [
    { name: "package-two", places: ["crates/two/src/lib.rs:1", "crates/two/src/lib.rs:3"] },
  ]);
  write("crates/one/src/deep/mod.rs", doctest);
  assert.deepEqual(
    doctestPackages(root).map(({ name }) => name),
    ["one", "package-two"],
  );
});

test("the doctest step builds the whole workspace, so a doctest behind a feature that another package turns on runs", () => {
  assert.deepEqual(DOCTEST_ARGS, ["test", "--locked", "--workspace", "--doc"]);
});

test("the doctest step counts a source that it does not read", (t) => {
  const { root, write } = doctestWorkspace(t);
  write("Cargo.toml", '[workspace]\nresolver = "3"\nmembers = ["one"]\n');
  write("one/Cargo.toml", '[package]\nname = "one"\nedition = "2024"\n');
  write("one/src/deep.rs", "pub fn a() {}\n");
  const places = (source) => {
    write("one/src/lib.rs", source);
    return doctestPackages(root).flatMap((found) => found.places);
  };
  for (const source of ['#[path = "deep.rs"]\nmod a;', 'include!("deep.rs");'])
    assert.deepEqual(places(source), [], source);
  for (const source of [
    '#[path = "../../shared/a.rs"]\nmod a;',
    '#[cfg_attr(unix, path = "deep.inc")]\nmod a;',
    'include!("../../shared/a.rs");',
    'include!(concat!(env!("OUT_DIR"), "/a.rs"));',
  ])
    assert.deepEqual(places(source), ["one/src/lib.rs:1"], source);
});

test("Rust receipts require every policy row and exactly the full passing test inventory", () => {
  const steps = RUST_POLICY_STEPS.map((name) => ({ name, status: "PASS" }));
  const all = Array.from({ length: RUST_SHARDS }, (_, index) => `crate test${index}`);
  const row = (part, extra = {}) => ({
    part,
    commit: "head",
    verdict: "PASS",
    provenance: { status: "PASS" },
    ...extra,
  });
  const archiveSteps = RUST_ARCHIVE_PROOFS.map((name) => ({ name, verdict: "PASS" }));
  const records = [
    row("policy", { steps }),
    row("archive-0", { planned: all, steps: archiveSteps, scratch: { status: "PASS" } }),
    ...all.map((id, index) =>
      row(`tests-${index}`, {
        planned: all,
        assigned: [id],
        completed: [id],
        scratch: { status: "PASS" },
        steps:
          index === RUST_READER_SHARD
            ? RUST_TEST_PROOFS.map((name) => ({ name, verdict: "PASS" }))
            : [],
      }),
    ),
  ];
  assert.equal(aggregateRust(records).tasks, RUST_SHARDS);
  for (const mutate of [
    (rows) => {
      rows[0].steps.pop();
    },
    (rows) => {
      rows[0].steps[0].status = "SKIP";
    },
    (rows) => {
      rows[2].completed = [];
    },
    (rows) => {
      rows[2].completed.push(rows[3].completed[0]);
    },
    (rows) => {
      rows[2].scratch.status = "FAIL";
    },
    (rows) => {
      rows[2].provenance.status = "FAIL";
    },
    (rows) => {
      rows[1].planned.push("unrun");
    },
    (rows) => {
      rows[1].commit = "other";
    },
    (rows) => rows.pop(),
    (rows) => {
      rows[1].steps.pop();
    },
    (rows) => {
      rows[1].steps[0].verdict = "FAIL";
    },
    (rows) => {
      rows[1].scratch.status = "FAIL";
    },
    (rows) => {
      rows[RUST_READER_SHARD + 2].steps = [];
    },
    (rows) => {
      rows[RUST_READER_SHARD + 2].steps[0].verdict = "FAIL";
    },
    (rows) => {
      rows[2].steps = structuredClone(rows[RUST_READER_SHARD + 2].steps);
    },
    (rows) => {
      rows[1].steps.push(...structuredClone(rows[RUST_READER_SHARD + 2].steps));
    },
    (rows) => {
      rows[2].steps = rows[RUST_READER_SHARD + 2].steps;
      rows[RUST_READER_SHARD + 2].steps = [];
    },
  ]) {
    const broken = structuredClone(records);
    mutate(broken);
    assert.throws(() => aggregateRust(broken));
  }
});

test("the Rust test jobs are the planner's shards, and the reader shard installs what its tests need", () => {
  const workflow = new URL("../../.github/workflows/pr-checks.yml", import.meta.url);
  const job = load(readFileSync(workflow, "utf8")).jobs["rust-tests"];
  assert.deepEqual(
    job.strategy.matrix.shard,
    Array.from({ length: RUST_SHARDS }, (_, index) => index),
  );
  const install = job.steps.find((step) => step.name === "Install dependencies");
  assert.equal(install.if, `matrix.shard == ${RUST_READER_SHARD}`);
});
