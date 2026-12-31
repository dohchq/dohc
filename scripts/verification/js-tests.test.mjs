import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { assertNativeProof, runJavascript } from "./cloud.mjs";
import { runBounded } from "./js-tests.mjs";
import { simulateJavascript } from "./shards.mjs";
import { affectedPackages } from "./selection.mjs";
import { copyFlakyFixture } from "./flaky-fixture.mjs";

test("a native file task passes only when every test in its file ran and passed", () => {
  // Shapes from vitest's JSON reporter: an empty file, one failure, and a skipped test.
  const report = (success, tests) => ({
    success,
    numPassedTests: tests.filter(([, status]) => status === "passed").length,
    numFailedTests: tests.filter(([, status]) => status === "failed").length,
    testResults: [{ assertionResults: tests.map(([fullName, status]) => ({ fullName, status })) }],
  });
  const file = { file: "services/share-web/src/a.integration.ts" };
  assertNativeProof(
    file,
    report(true, [
      ["a", "passed"],
      ["b", "passed"],
    ]),
  );
  for (const result of [
    report(false, []),
    report(false, [
      ["a", "passed"],
      ["b", "failed"],
    ]),
    report(true, [
      ["a", "passed"],
      ["b", "skipped"],
    ]),
    { ...report(true, []), testResults: [] },
  ])
    assert.throws(() => assertNativeProof(file, result), /did not pass: services/);
  // A named task runs one test; the file's others show as skipped.
  const named = { ...file, name: "b" };
  assertNativeProof(
    named,
    report(true, [
      ["a", "skipped"],
      ["b", "passed"],
    ]),
  );
  assert.throws(() =>
    assertNativeProof(
      named,
      report(true, [
        ["a", "passed"],
        ["b", "skipped"],
      ]),
    ),
  );
});

for (const [limit, slots] of [
  [3, 2],
  [2, 2],
  [2, 4],
]) {
  test(`slot reservations at limit ${limit} keep a ${slots}-slot task within its capacity`, async () => {
    const hold = Promise.withResolvers(),
      started = [],
      active = new Set(),
      snapshots = [];
    const tasks = [{ name: "wide", slots }, { name: "one" }, { name: "two" }];
    const run = runBounded(
      tasks,
      async (task) => {
        started.push(task.name);
        active.add(task);
        snapshots.push([...active]);
        await hold.promise;
        active.delete(task);
      },
      limit,
    );
    try {
      await new Promise(setImmediate);
      assert.deepEqual(started, limit === 3 ? ["wide", "one"] : ["wide"]);
    } finally {
      hold.resolve();
      await run;
    }
    assert.equal(started.length, tasks.length);
    for (const snapshot of snapshots) {
      assert.ok(
        snapshot.length === 1 || snapshot.reduce((n, task) => n + (task.slots ?? 1), 0) <= limit,
      );
    }
  });
}

test("a ready browser proof gets the next two slots before smaller tasks refill them", async () => {
  const prepared = Promise.withResolvers(),
    slow = Promise.withResolvers(),
    fast = Promise.withResolvers();
  const groups = [
    { id: "browser", weight: 12, native: true, slots: 2 },
    { id: "slow", weight: 10 },
    { id: "fast", weight: 6 },
    { id: "small", weight: 4 },
  ];
  const started = [];
  let ready = false;
  const run = runBounded(
    groups,
    async ({ id }) => {
      started.push(id);
      if (id === "slow") await slow.promise;
      if (id === "fast") await fast.promise;
    },
    2,
    prepared.promise,
    { changed: prepared.promise, canRun: (group) => ready || !group.native },
  );
  try {
    await new Promise(setImmediate);
    ready = true;
    prepared.resolve();
    await new Promise(setImmediate);
    assert.deepEqual(started, ["slow", "fast"]);
    fast.resolve();
    await new Promise(setImmediate);
    assert.deepEqual(started, ["slow", "fast", "browser", "small"]);
  } finally {
    prepared.resolve();
    fast.resolve();
    slow.resolve();
    await run;
  }
  const plan = simulateJavascript(groups, { inventory: 0, postgres: 0, nativeReady: 2 });
  assert.equal(plan.steps.find((step) => step.id === "browser").startedAt, 6);
});

test("tasks start as the database and shared preparation each become ready", async () => {
  const database = Promise.withResolvers(),
    prepared = Promise.withResolvers();
  const ready = new Set(),
    started = [];
  const run = runBounded(
    [
      { id: "native", needs: ["database", "prepared"] },
      { id: "database", needs: ["database"] },
      { id: "plain", needs: [] },
    ],
    async ({ id }) => void started.push(id),
    2,
    undefined,
    {
      changed: [prepared.promise, database.promise],
      canRun: (task) => task.needs.every((need) => ready.has(need)),
    },
  );
  await new Promise(setImmediate);
  assert.deepEqual(started, ["plain"]);
  ready.add("database");
  database.resolve();
  await new Promise(setImmediate);
  assert.deepEqual(started, ["plain", "database"]);
  ready.add("prepared");
  prepared.resolve();
  await run;
  assert.deepEqual(started, ["plain", "database", "native"]);
});

test("package scheduling bounds concurrency and serializes shared database consumers", async () => {
  const tasks = [
    { name: "db-one", resource: "postgres" },
    { name: "db-two", resource: "postgres" },
    { name: "disk" },
    { name: "last" },
  ];
  const controls = new Map(tasks.map((task) => [task.name, Promise.withResolvers()]));
  const started = [],
    active = new Set();
  const arrivals = new Map(tasks.map((task) => [task.name, Promise.withResolvers()]));
  const run = runBounded(tasks, async (task) => {
    started.push(task.name);
    active.add(task.name);
    arrivals.get(task.name).resolve();
    assert.ok(active.size <= 2);
    assert.ok(!(active.has("db-one") && active.has("db-two")));
    await controls.get(task.name).promise;
    active.delete(task.name);
  });
  await arrivals.get("disk").promise;
  assert.deepEqual(started, ["db-one", "disk"]);
  controls.get("db-one").resolve();
  await arrivals.get("db-two").promise;
  assert.deepEqual(started, ["db-one", "disk", "db-two"]);
  controls.get("disk").resolve();
  await arrivals.get("last").promise;
  controls.get("db-two").resolve();
  controls.get("last").resolve();
  await run;
  assert.equal(active.size, 0);
});

function copyJsTestFixture(root) {
  copyFlakyFixture(root);
  for (const file of ["js-tests.mjs", "timing.mjs", "cancellation.mjs", "selection.mjs"])
    copyFileSync(new URL(file, import.meta.url), join(root, "scripts/verification", file));
}

test("pnpm test runs one requested file and never widens a bad filter to a workspace run", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dohc-focused-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  copyJsTestFixture(root);
  writeFileSync(
    join(root, "scripts/verification/heavy-check.mjs"),
    "export function runHeld(args) { console.log(JSON.stringify(args)); return 0; }",
  );
  // Resolve js-yaml from the installed checkout, but discover packages in the fixture.
  writeFileSync(
    join(root, "scripts/verification/selection.mjs"),
    `export * from ${JSON.stringify(new URL("./selection.mjs", import.meta.url).href)};`,
  );
  writeFileSync(
    join(root, "scripts/verification/process.mjs"),
    `export const repoRoot = ${JSON.stringify(root)};
     export const pnpm = args => ["pnpm", args];
     export async function run(command, args) { console.log(JSON.stringify([command, ...args])); }`,
  );
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages: ['packages/*']");
  const file = "packages/core/src/a.test.ts";
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, "packages/core/package.json"), '{"name":"@example/core"}');
  writeFileSync(join(root, file), "");
  const invoke = (...args) =>
    spawnSync(process.execPath, ["scripts/verification/js-tests.mjs", "--supervise", ...args], {
      cwd: root,
      encoding: "utf8",
      timeout: 10_000,
    });
  const suite = invoke("--", "--package", "@example/core");
  assert.equal(suite.status, 0, suite.stderr);
  assert.deepEqual(JSON.parse(suite.stdout), [
    "node",
    join(root, "scripts/verification/js-tests.mjs"),
    "--package",
    "@example/core",
  ]);
  const focused = invoke(file);
  assert.equal(focused.status, 0, focused.stdout + focused.stderr);
  const command = [
    "pnpm",
    "--filter",
    "@example/core",
    "exec",
    "vitest",
    "run",
    join(root, file),
    "--exclude",
    "**/*.test.tsx",
  ];
  assert.deepEqual(JSON.parse(focused.stdout), command);
  mkdirSync(join(root, "packages/runtime"));
  writeFileSync(
    join(root, "packages/runtime/package.json"),
    '{"name":"@dohc/app-backend-runtime"}',
  );
  writeFileSync(
    join(root, "packages/core/package.json"),
    '{"name":"@example/core","dependencies":{"@dohc/app-backend-runtime":"workspace:*"}}',
  );
  const dependent = invoke("--", file);
  assert.equal(dependent.status, 0, dependent.stderr);
  assert.deepEqual(dependent.stdout.trim().split("\n").map(JSON.parse), [
    ["pnpm", "--filter", "@dohc/app-backend-runtime", "build"],
    command,
  ]);
  for (const args of [
    ["--filter", "core"],
    ["--package"],
    ["--output", "--prepared"],
    [file, "--prepared"],
    [file + "x"],
    [file, file],
  ]) {
    const invalid = invoke(...args);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /pnpm test/);
    assert.equal(invalid.stdout, "");
  }
  const help = invoke("--", "--help");
  assert.equal(help.status, 0);
  assert.match(help.stdout, /pnpm test/);
  assert.equal(existsSync(join(root, ".agent-artifacts")), false);
});

test("a node:test step that failed only in its tests runs once more and records them as flaky, or as failed when the retry fails too", (t) => {
  const root = mkdtempSync(join(tmpdir(), "dohc-js-rerun-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  copyJsTestFixture(root);
  mkdirSync(join(root, "packages/tail"), { recursive: true });
  writeFileSync(
    join(root, "packages/tail/package.json"),
    JSON.stringify({ scripts: { test: "vitest run" } }),
  );
  // The fake repository step fails in a test the first time and passes the second, or fails both times; a check failure always fails.
  // The fake vitest package records what the reporter records for a test that passed on retry and one that failed both tries.
  writeFileSync(
    join(root, "scripts/verification/process.mjs"),
    `
    import {appendFileSync,existsSync,writeFileSync} from 'node:fs';
    import {resolve} from 'node:path';
    export const repoRoot=resolve(import.meta.dirname,'../..');
    export const pnpm=args=>['pnpm',args];
    export const calls=[];
    export async function run(_command,args,{log,env}){
      calls.push(args.join(' '));
      if(args.includes('list'))return {stdout:JSON.stringify([{name:'@dohc/tail',path:resolve('packages/tail')}])};
      if(args.includes('test:repo')&&process.env.SCENARIO==='check'){writeFileSync(log,'check-brand: 2 files use the old name');throw Object.assign(Error('check failed'),{commandExitFailure:true});}
      if(args.includes('test:repo')&&(process.env.SCENARIO==='twice'||process.env.SCENARIO==='flaky'&&!existsSync('ran'))){writeFileSync('ran','');writeFileSync(log,'✖ failing tests:\\n\\n✖ times out under load (30231ms)\\n');throw Object.assign(Error('tests failed'),{commandExitFailure:true});}
      if(args[1]==='@dohc/tail'&&process.env.SCENARIO==='vitest'){
        appendFileSync(env.DOHC_TEST_RECORD,JSON.stringify({test:'src/a.test.ts › settles on retry',flaky:true,failed:false,seconds:0.1})+'\\n'+JSON.stringify({test:'src/a.test.ts › fails both tries',flaky:false,failed:true,seconds:0.1})+'\\n');
        writeFileSync(log,'FAIL src/a.test.ts\\n✖ failing tests:\\n\\n✖ a node:test run a test printed (5ms)\\n');throw Object.assign(Error('tests failed'),{commandExitFailure:true});
      }
      writeFileSync(log,'ok');return {stdout:''};
    }
  `,
  );
  writeFileSync(
    join(root, "driver.mjs"),
    `
    import {readFileSync} from 'node:fs';
    import {testWorkspace} from './scripts/verification/js-tests.mjs';
    import {calls} from './scripts/verification/process.mjs';
    await testWorkspace({prepared:true,output:'evidence'}).catch(error=>console.log('ERROR',error.message));
    const report=JSON.parse(readFileSync('evidence/result.json','utf8'));
    console.log(JSON.stringify({repo:calls.filter(call=>call.includes('test:repo')).length,flaky:report.flaky,failed:report.failed}));
  `,
  );
  const drive = (scenario) => {
    rmSync(join(root, "ran"), { force: true });
    rmSync(join(root, "evidence"), { recursive: true, force: true });
    const result = spawnSync(process.execPath, ["driver.mjs"], {
      cwd: root,
      encoding: "utf8",
      timeout: 20_000,
      env: { ...process.env, SCENARIO: scenario },
    });
    return JSON.parse(result.stdout.trim().split("\n").at(-1));
  };
  assert.deepEqual(drive("flaky"), {
    repo: 2,
    flaky: [{ step: "repository", test: "times out under load" }],
    failed: [],
  });
  assert.deepEqual(
    drive("twice"),
    { repo: 2, flaky: [], failed: [{ step: "repository", test: "times out under load" }] },
    "the retry's report names the failure, with the flaky list's name",
  );
  assert.deepEqual(drive("check"), { repo: 1, flaky: [], failed: [] });
  assert.deepEqual(
    drive("vitest"),
    {
      repo: 1,
      flaky: [{ step: "@dohc/tail", test: "src/a.test.ts › settles on retry" }],
      failed: [{ step: "@dohc/tail", test: "src/a.test.ts › fails both tries" }],
    },
    "a vitest test that failed both tries is failed, not flaky, and node:test output in a vitest log names nothing",
  );
});

test("a change affects its own packages and every package that depends on them", () => {
  const pkg = (name, path, dependencies = {}, devDependencies = {}) => ({
    name,
    path,
    manifest: { dependencies, devDependencies },
  });
  const packages = [
    pkg("@dohc/runtime", "packages/runtime"),
    pkg("@dohc/relay", "services/relay", { "@dohc/runtime": "workspace:*" }),
    pkg("@dohc/desktop", "apps/desktop", {}, { "@dohc/relay": "workspace:*", react: "^19" }),
    pkg("@dohc/site", "apps/site"),
    pkg("@dohc/runtime-tools", "packages/runtime/tools"),
  ];
  assert.deepEqual(affectedPackages(["apps/site/src/index.ts", "docs/notes.md"], packages), [
    "@dohc/site",
  ]);
  assert.deepEqual(
    affectedPackages(["packages/runtime/src/a.ts"], packages),
    ["@dohc/desktop", "@dohc/relay", "@dohc/runtime"],
    "dependents, through a dev dependency too",
  );
  assert.deepEqual(
    affectedPackages(["packages/runtime/tools/build.mjs"], packages),
    ["@dohc/runtime-tools"],
    "the nested package owns its files",
  );
  assert.deepEqual(
    affectedPackages(["README.md", "docs/a.md"], packages),
    [],
    "documentation affects no package",
  );
  assert.deepEqual(
    affectedPackages(
      [
        "docs/README.md",
        "docs/how-to/self-host.md",
        "apps/site/content/examples.md",
        "examples/accounting/README.md",
        "examples/trip/Trip plan.md",
      ],
      packages,
    ),
    ["@dohc/site"],
    "hosted docs, site content, and example READMEs and notes select @dohc/site",
  );
  assert.equal(
    affectedPackages(["docs/reference/cli-mcp-sdk.md"], packages),
    null,
    "a generated reference that tests compare against is not documentation",
  );
  assert.equal(
    affectedPackages(["skills/dohc/SKILL.md"], packages),
    null,
    "the skill that packages/mcp bundles is not documentation",
  );
  assert.equal(
    affectedPackages([], packages),
    null,
    "with nothing to attribute, every package runs",
  );
  const aliased = [
    ...packages,
    pkg("@dohc/consumer", "packages/consumer", { renamed: "workspace:@dohc/site@*" }),
  ];
  assert.deepEqual(
    affectedPackages(["apps/site/src/index.ts"], aliased),
    ["@dohc/consumer", "@dohc/site"],
    "a workspace alias is a dependency",
  );
  assert.deepEqual(
    affectedPackages(["apps/site/src/index.ts"], packages, [["@dohc/site", "@dohc/runtime"]]),
    ["@dohc/desktop", "@dohc/relay", "@dohc/runtime", "@dohc/site"],
    "a package another package's tests import affects it, and its dependents in turn",
  );
});

test("a narrowed run tests only the affected packages, and records the rest as skipped", (t) => {
  const root = mkdtempSync(join(tmpdir(), "dohc-js-only-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  copyJsTestFixture(root);
  for (const name of ["tail", "head"]) {
    mkdirSync(join(root, "packages", name), { recursive: true });
    writeFileSync(
      join(root, "packages", name, "package.json"),
      JSON.stringify({ scripts: { test: "vitest run" } }),
    );
  }
  writeFileSync(
    join(root, "scripts/verification/process.mjs"),
    `
    import {resolve} from 'node:path';
    export const repoRoot=resolve(import.meta.dirname,'../..');
    export const pnpm=args=>['pnpm',args];
    export const calls=[];
    export async function run(_command,args){
      calls.push(args.join(' '));
      if(args.includes('list'))return {stdout:JSON.stringify(['tail','head'].map(name=>({name:'@dohc/'+name,path:resolve('packages',name)})))};
      return {stdout:''};
    }
  `,
  );
  writeFileSync(
    join(root, "driver.mjs"),
    `
    import {readFileSync} from 'node:fs';
    import {testWorkspace} from './scripts/verification/js-tests.mjs';
    import {calls} from './scripts/verification/process.mjs';
    await testWorkspace({prepared:true,output:'evidence',changed:JSON.parse(process.env.CHANGED)});
    const report=JSON.parse(readFileSync('evidence/result.json','utf8'));
    console.log(JSON.stringify({ran:calls.filter(call=>call.startsWith('--filter')).map(call=>call.split(' ')[1]),skipped:report.skippedPackages??null,verdict:report.verdict}));
  `,
  );
  const drive = (changed) =>
    JSON.parse(
      spawnSync(process.execPath, ["driver.mjs"], {
        cwd: root,
        encoding: "utf8",
        timeout: 20_000,
        env: { ...process.env, CHANGED: JSON.stringify(changed) },
      })
        .stdout.trim()
        .split("\n")
        .at(-1),
    );
  assert.deepEqual(drive(["packages/head/src/a.ts"]), {
    ran: ["@dohc/head"],
    skipped: ["@dohc/tail"],
    verdict: "PASS",
  });
  assert.deepEqual(
    drive(["docs/a.md"]),
    { ran: [], skipped: ["@dohc/head", "@dohc/tail"], verdict: "PASS" },
    "a documentation change runs no package tests",
  );
  assert.deepEqual(drive(["pnpm-lock.yaml", "packages/head/src/a.ts"]), {
    ran: ["@dohc/head", "@dohc/tail"],
    skipped: null,
    verdict: "PASS",
  });
  assert.deepEqual(
    drive(null),
    { ran: ["@dohc/head", "@dohc/tail"], skipped: null, verdict: "PASS" },
    "--full runs every package",
  );
});

for (const scenario of [
  "success",
  "lane-reuse",
  "proof-failure",
  "package-failure",
  "repository-failure",
  "cancel",
]) {
  test(`proofs reuse the repository lane and settle every reader: ${scenario}`, () => {
    const root = mkdtempSync(join(tmpdir(), "dohc-proof-lane-"));
    const put = (path, value) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), value);
    };
    try {
      put("package.json", '{"type":"module"}');
      for (const name of ["desktop", "share-web", "workspace-api", "new-package", "tail"]) {
        put(
          `packages/${name}/package.json`,
          JSON.stringify({
            name: `@dohc/${name}`,
            scripts: {
              test: "vitest run",
              ...(name === "desktop" ? { "test:unit": "vitest run" } : {}),
            },
          }),
        );
      }
      copyJsTestFixture(root);
      put(
        "scripts/verification/process.mjs",
        `
        import assert from 'node:assert/strict';
        import {resolve} from 'node:path';
        export const repoRoot=resolve(import.meta.dirname,'../..');
        export const pnpm=args=>['pnpm',args];
        const controls=new Map(), arrivals=new Map();
        function control(map,name){if(!map.has(name))map.set(name,Promise.withResolvers());return map.get(name);}
        export const when=name=>control(arrivals,name).promise;
        export const release=(name,error)=>error?control(controls,name).reject(error):control(controls,name).resolve();
        export const started=new Set(), active=new Set();
        export let peak=0, packagePeak=0, databasePeak=0;
        const database=new Set(['@dohc/share-web','@dohc/workspace-api']);
        const proofs=['proof-native','proof-browser','proof-accounts','proof-desktop'];
        export async function run(_command,args){
          if(args.includes('list'))return {stdout:JSON.stringify(['desktop','share-web','workspace-api','new-package','tail']
            .map(name=>({name:'@dohc/'+name,path:resolve('packages',name)})))};
          const name=args[0]==='proof'?args[1]:args[0]==='run'?'repository':args[3].startsWith('test:scripts:')?args[3]:args[1];
          assert.ok(!started.has(name),'command ran twice: '+name);
          started.add(name);active.add(name);
          peak=Math.max(peak,active.size);
          const packages=[...active].filter(name=>name.startsWith('@dohc/'));
          packagePeak=Math.max(packagePeak,packages.length);
          const databases=[...active].filter(name=>database.has(name));
          databasePeak=Math.max(databasePeak,databases.length);
          assert.ok(active.size<=3);
          // The repository lane runs a waiting package only after its proofs.
          assert.ok(packages.length<=2||proofs.every(name=>started.has(name)&&!active.has(name)));assert.ok(databases.length<=1);
          if(name.startsWith('proof-'))assert.equal(databases.length,0,'proof raced a package database consumer');
          if(databases.length)assert.ok(![...active].some(name=>name.startsWith('proof-')));
          control(arrivals,name).resolve();
          try{await control(controls,name).promise;return {stdout:''};}
          finally{active.delete(name);}
        }
      `,
      );
      put(
        "driver.mjs",
        `
        import assert from 'node:assert/strict';
        import {readFileSync} from 'node:fs';
        import {setImmediate} from 'node:timers/promises';
        import {testWorkspace} from './scripts/verification/js-tests.mjs';
        import {run,when,release,started,active,peak,packagePeak,databasePeak} from './scripts/verification/process.mjs';
        const scenario=${JSON.stringify(scenario)}, rust=Promise.withResolvers(), barrier=Promise.withResolvers();
        const proofs=['proof-native','proof-browser','proof-accounts','proof-desktop'];
        let barrierEntered=false, settled=false;
        const work=testWorkspace({prepared:true,output:'evidence',beforeDesktopScripts:async()=>{barrierEntered=true;barrier.resolve();await rust.promise;},
          runProofs:async checkpoint=>{for(const name of proofs){await checkpoint();await run('fixture',['proof',name]);}}});
        const outcome=work.then(()=>{settled=true;return null;},error=>{settled=true;return error;});
        const drain=async()=>{for(let i=0;i<6;i++)await setImmediate();};
        await when('@dohc/desktop');await when('@dohc/share-web');await when('repository');
        if(scenario==='repository-failure'){
          release('repository',Error('repository blocker'));await drain();
          assert.equal(settled,false);assert.equal(started.has('test:scripts:isolated'),false);
          release('@dohc/desktop');release('@dohc/share-web');
          assert.match((await outcome).message,/repository blocker/);
          assert.equal(started.has('@dohc/workspace-api'),false);
        }else{
          release('repository');await when('test:scripts:isolated');release('test:scripts:isolated');await drain();
          assert.equal(started.has('proof-native'),false,'proof started before all database packages');
          release('@dohc/share-web');await when('@dohc/workspace-api');await drain();
          assert.equal(started.has('proof-native'),false);
          release('@dohc/workspace-api');await when('proof-native');await when('@dohc/new-package');
          assert.ok(active.has('@dohc/desktop')&&active.has('@dohc/new-package'));
          assert.equal(peak,3);assert.equal(packagePeak,2);assert.equal(databasePeak,1);
          if(scenario==='lane-reuse'){
            for(const name of proofs){await when(name);release(name);}
            await when('@dohc/tail');
            assert.ok(active.has('@dohc/desktop')&&active.has('@dohc/new-package'),'the waiting package did not take the repository lane');
            release('@dohc/tail');release('@dohc/new-package');release('@dohc/desktop');
            await barrier.promise;rust.resolve();await when('test:scripts:runtime');release('test:scripts:runtime');
            assert.equal(await outcome,null);
          }else if(scenario==='success'){
            release('@dohc/new-package');await when('@dohc/tail');release('@dohc/tail');release('@dohc/desktop');await drain();
            assert.equal(barrierEntered,false,'packaging barrier started with a proof reader active');
            for(const name of proofs){await when(name);release(name);}
            await barrier.promise;assert.equal(started.has('test:scripts:runtime'),false);
            rust.resolve();await when('test:scripts:runtime');release('test:scripts:runtime');
            assert.equal(await outcome,null);
            assert.ok(proofs.every(name=>started.has(name)));
          }else{
            if(scenario==='package-failure'){
              release('@dohc/new-package',Error('package blocker'));await drain();
              assert.equal(settled,false,'active proof was not settled');release('proof-native');
            }else{
              if(scenario==='cancel')process.emit('SIGTERM');
              release('proof-native',scenario==='proof-failure'?Error('proof blocker'):undefined);await drain();
              assert.equal(settled,false,'active package readers were not settled');release('@dohc/new-package');
            }
            release('@dohc/desktop');const error=await outcome;
            assert.match(error.message,scenario==='package-failure'?/package blocker/:scenario==='proof-failure'?/proof blocker/:/interrupted/);
            assert.equal(started.has('@dohc/tail'),false,'queued package started after failure');
            assert.equal(started.has('proof-browser'),false,'proof command admitted after failure');
            assert.equal(barrierEntered,false);
          }
        }
        assert.equal(active.size,0);
        const report=JSON.parse(readFileSync('evidence/result.json','utf8'));
        assert.equal(report.verdict,['success','lane-reuse'].includes(scenario)?'PASS':'FAIL');
        assert.equal(report.concurrency,2);assert.equal(report.proofs,true);
        assert.equal(started.has('test:scripts:runtime'),['success','lane-reuse'].includes(scenario));
      `,
      );
      const result = spawnSync(process.execPath, ["driver.mjs"], {
        cwd: root,
        encoding: "utf8",
        timeout: 20_000,
      });
      assert.equal(result.error, undefined, result.stderr);
      assert.equal(result.status, scenario === "cancel" ? 143 : 0, result.stderr);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

for (const {
  name,
  cancel = false,
  repoFail = false,
  packageFail = false,
  overlap = false,
  barrier = false,
  barrierCancel = false,
  scriptOverlap = false,
  scriptFail = false,
  scriptCancel = false,
  onlyDesktop = false,
} of [
  {
    name: "desktop preflight finishes unit tests before starting isolated scripts",
    onlyDesktop: true,
  },
  {
    name: "isolated scripts reuse the repository lane while packages continue, before runtime packaging",
    overlap: true,
    scriptOverlap: true,
  },
  {
    name: "cancellation rejects queued packages before launching their commands",
    cancel: true,
    overlap: true,
  },
  { name: "packaging waits for the external runtime reader", barrier: true },
  {
    name: "cancellation while waiting for the runtime reader skips packaging",
    barrier: true,
    barrierCancel: true,
  },
  {
    name: "a repository failure stops new commands and skips the packaging step",
    repoFail: true,
    overlap: true,
  },
  {
    name: "the first failure in time is the one reported",
    repoFail: true,
    packageFail: true,
    overlap: true,
  },
  {
    name: "isolated script failure stops package admission and skips runtime packaging",
    overlap: true,
    scriptOverlap: true,
    scriptFail: true,
  },
  {
    name: "isolated script cancellation settles running packages and skips runtime packaging",
    overlap: true,
    scriptOverlap: true,
    scriptCancel: true,
  },
])
  test(name, () => {
    const expectedPackages = onlyDesktop
      ? ["@dohc/desktop"]
      : ["@dohc/desktop", "@dohc/app-backend-runtime", "@dohc/new-package"];
    const root = mkdtempSync(join(tmpdir(), "dohc-js-schedule-"));
    const put = (path, data) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), data);
    };
    try {
      put(
        "package.json",
        '{"type":"module","scripts":{"test":"node scripts/verification/js-tests.mjs"}}',
      );
      copyJsTestFixture(root);
      put(
        "apps/desktop/package.json",
        JSON.stringify({
          scripts: {
            test: "unused",
            "test:unit": "vitest run",
            "test:scripts": "scripts",
            "test:scripts:isolated": "isolated",
            "test:scripts:runtime": "runtime",
          },
        }),
      );
      put(
        "packages/app-backend-runtime/package.json",
        JSON.stringify({ scripts: { test: "unused", "test:prepared": "vitest run" } }),
      );
      put("packages/new-package/package.json", JSON.stringify({ scripts: { test: "vitest run" } }));
      put("packages/no-tests/package.json", "{}");
      put(
        "scripts/verification/process.mjs",
        `
      import assert from 'node:assert/strict';
      import {appendFileSync,writeFileSync,existsSync} from 'node:fs';
      import {resolve} from 'node:path';
      export const repoRoot=resolve(import.meta.dirname,'../..');
      export const pnpm=args=>['pnpm',args];
      const completed=new Set();
      const waitFor=async file=>{for(let i=0;i<200&&!existsSync(file);i++)await new Promise(r=>setTimeout(r,50));};
      let active=0, peak=0;
      export async function run(command,args) {
        active++;peak=Math.max(peak,active);
        assert.ok(active<=3,'no more than two package commands and the repository/script lane');
        try{return await execute(command,args);}
        finally{active--;writeFileSync('command-counts.json',JSON.stringify({active,peak}));}
      }
      async function execute(command,args) {
        appendFileSync('commands.jsonl',JSON.stringify(args)+'\\n');
        if(args.includes('build')){completed.add(args[1]);return {stdout:''};}
        assert.ok(completed.has('@dohc/app-backend-runtime'));
        if(args[1]==='test:repo'){
          // Held open until a package starts (or fails), so the lanes must overlap.
          if(process.env.FIXTURE_OVERLAP==='1'){
            await waitFor(process.env.FIXTURE_PACKAGE_FAIL==='1'?'package-failed':'package-started');
            if(existsSync('package-started'))writeFileSync('repository-saw-package','yes');
          }
          if(process.env.FIXTURE_REPO_FAIL==='1'){writeFileSync('repository-failed','yes');throw Error('fixture repository failed');}
          writeFileSync('repository-complete','yes');return {stdout:''};
        }
        if(args.includes('list'))return {stdout:JSON.stringify([
          {name:'dohc',path:process.platform==='win32'?repoRoot.toUpperCase():repoRoot}, {name:'@dohc/desktop',path:resolve('apps/desktop')},
          {name:'@dohc/app-backend-runtime',path:resolve('packages/app-backend-runtime')},
          {name:'@dohc/new-package',path:resolve('packages/new-package')},
          {name:'@dohc/no-tests',path:resolve('packages/no-tests')}
        ])};
        if(args.includes('test:scripts:isolated')) {
          if(process.env.FIXTURE_ONLY_DESKTOP==='1')assert.ok(completed.has('test:@dohc/desktop'),'desktop unit tests finished before scripts start');
          else assert.ok(existsSync('repository-complete'));
          writeFileSync('isolated-started','yes');
          if(process.env.FIXTURE_SCRIPT_FAIL==='1'){writeFileSync('isolated-finished','yes');throw Error('fixture isolated script failed');}
          if(process.env.FIXTURE_SCRIPT_CANCEL==='1'){writeFileSync('isolated-finished','yes');process.emit('SIGTERM');throw Error('fixture isolated script interrupted');}
          writeFileSync('isolated-complete','yes');writeFileSync('isolated-finished','yes');return {stdout:''};
        }
        if(args.includes('test:scripts:runtime')) {
          assert.ok(existsSync('isolated-complete') && ${JSON.stringify(expectedPackages)}.every(name=>completed.has('test:'+name)));
          return {stdout:''};
        }
        if(args[2]==='run')writeFileSync('package-started','yes');
        if(args.includes('test:unit') && process.env.FIXTURE_ONLY_DESKTOP==='1')await new Promise(setImmediate);
        // Hold the running packages until the repository fails, so the queued one must not start.
        if(args[2]==='run' && process.env.FIXTURE_REPO_FAIL==='1' && process.env.FIXTURE_PACKAGE_FAIL!=='1')await waitFor('repository-failed');
        if(args[1]==='@dohc/new-package' && process.env.FIXTURE_PACKAGE_FAIL==='1'){writeFileSync('package-failed','yes');throw Error('fixture package failed');}
        if(args.includes('test:unit') && process.env.FIXTURE_CANCEL==='1') {
          process.emit('SIGINT');
          throw Error('fixture command interrupted');
        }
        if(args[2]==='run' && process.env.FIXTURE_SCRIPT_OVERLAP==='1'){
          await waitFor('isolated-finished');
          assert.ok(existsSync('isolated-started'));
          writeFileSync('package-saw-isolated','yes');
        }
        completed.add('test:'+args[1]);
        return {stdout:''};
      }
    `,
      );
      // The standalone CLI runs every case except the packaging barrier, which needs a caller.
      const args = !barrier
        ? [
            "scripts/verification/js-tests.mjs",
            "--output",
            "evidence",
            ...(onlyDesktop ? ["--package", "@dohc/desktop"] : []),
          ]
        : [
            "--input-type=module",
            "-e",
            `
      import {testWorkspace} from './scripts/verification/js-tests.mjs';
      import assert from 'node:assert/strict';
      import {readFileSync,writeFileSync} from 'node:fs';
      import {setImmediate} from 'node:timers/promises';
      const beforeDesktopScripts = async () => {
        writeFileSync('barrier-entered','yes');
        // Drain command admission while the reader remains unresolved.
        for(let i=0;i<4;i++)await setImmediate();
        assert.ok(!readFileSync('commands.jsonl','utf8').includes('test:scripts:runtime'));
        if(${barrierCancel})process.emit('SIGTERM');
      };
      try {await testWorkspace({output:'evidence',beforeDesktopScripts});}
      catch(error){console.error(error.message);process.exitCode ||= 1;}
    `,
          ];
      const result = spawnSync(process.execPath, args, {
        cwd: root,
        encoding: "utf8",
        timeout: 20_000,
        env: {
          ...process.env,
          FIXTURE_CANCEL: cancel ? "1" : "0",
          FIXTURE_REPO_FAIL: repoFail ? "1" : "0",
          FIXTURE_PACKAGE_FAIL: packageFail ? "1" : "0",
          FIXTURE_OVERLAP: overlap ? "1" : "0",
          FIXTURE_SCRIPT_OVERLAP: scriptOverlap ? "1" : "0",
          FIXTURE_SCRIPT_FAIL: scriptFail ? "1" : "0",
          FIXTURE_SCRIPT_CANCEL: scriptCancel ? "1" : "0",
          FIXTURE_ONLY_DESKTOP: onlyDesktop ? "1" : "0",
        },
      });
      assert.equal(result.error, undefined);
      const failed = repoFail || packageFail || scriptFail;
      assert.equal(
        result.status,
        barrierCancel || scriptCancel ? 143 : cancel ? 130 : failed ? 1 : 0,
        result.stderr,
      );
      const report = JSON.parse(readFileSync(join(root, "evidence/result.json"), "utf8"));
      assert.equal(
        report.verdict,
        cancel || barrierCancel || scriptCancel || failed ? "FAIL" : "PASS",
      );
      assert.equal(
        JSON.parse(readFileSync(join(root, "command-counts.json"), "utf8")).active,
        0,
        "all commands must settle before the runner exits",
      );
      if (barrier) assert.ok(existsSync(join(root, "barrier-entered")));
      if (overlap && !cancel)
        assert.ok(
          existsSync(join(root, "repository-saw-package")),
          "the repository lane must still be open when a package starts",
        );
      if (scriptOverlap)
        assert.ok(
          existsSync(join(root, "package-saw-isolated")),
          "isolated scripts must start while package commands remain active",
        );
      const commands = readFileSync(join(root, "commands.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map(JSON.parse);
      assert.equal(
        commands.some((args) => args[0] === "run" && args[1] === "test:repo"),
        !onlyDesktop,
      );
      assert.deepEqual(report.packages.map((pkg) => pkg.name).sort(), expectedPackages.toSorted());
      if (barrierCancel) {
        assert.match(report.error, /interrupted by SIGTERM/);
        assert.equal(
          commands.some((args) => args.includes("test:scripts:runtime")),
          false,
        );
      } else if (cancel) {
        assert.match(report.error, /interrupted/);
        assert.equal(
          commands.some(
            (args) =>
              args.some((arg) => arg.startsWith("test:scripts:")) ||
              args.includes("test:prepared") ||
              args.includes("test"),
          ),
          false,
        );
        assert.equal(report.steps.at(-1).verdict, "FAIL");
      } else if (repoFail) {
        assert.match(
          report.error,
          packageFail ? /fixture package failed/ : /fixture repository failed/,
        );
        if (!packageFail)
          assert.equal(
            commands.filter((args) => args[2] === "run").length,
            2,
            "the queued package must not start after the failure",
          );
        assert.equal(
          commands.some((args) => args.some((arg) => arg.startsWith("test:scripts:"))),
          false,
        );
      } else if (scriptFail || scriptCancel) {
        assert.match(report.error, scriptCancel ? /interrupted/ : /fixture isolated script failed/);
        assert.equal(
          commands.filter((args) => args[2] === "run" && !args[3].startsWith("test:scripts:"))
            .length,
          2,
          "queued packages must not start after an isolated script fails",
        );
        assert.equal(
          commands.some((args) => args.includes("test:scripts:runtime")),
          false,
        );
      } else {
        assert.deepEqual(
          commands
            .filter((args) => args[2] === "run" && !args[3].startsWith("test:scripts:"))
            .map((args) => args[1])
            .sort(),
          expectedPackages.toSorted(),
        );
        assert.ok(commands.some((args) => args.includes("test:scripts:isolated")));
        assert.ok(commands.some((args) => args.includes("test:scripts:runtime")));
        assert.ok(report.steps.every((step) => step.verdict === "PASS"));
      }
      assert.ok(report.steps.every((step) => step.seconds >= 0 && step.finishedAt));
      assert.ok(report.seconds >= Math.max(...report.steps.map((step) => step.seconds)));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

for (const kind of ["desktop", "accounts"]) {
  test(
    "cloud " +
      kind +
      " accepts a flaky proof but rejects failed, skipped, empty, and missing-tag proofs",
    async (t) => {
      const root = mkdtempSync(join(tmpdir(), "cloud-browser-retry-"));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const task = { id: kind + ":proof", kind, tag: "@proof" };
      const group = { ...task, tasks: [task], weight: 1 };
      for (const status of ["flaky", "unexpected", "skipped", "empty", "missing", "mixed"]) {
        const record = { steps: [], tests: [], completed: [], flaky: [] };
        const executeCommand = async (_command, args, options) => {
          assert.ok(args.includes("--retries=1"));
          const passing = ["flaky", "missing", "mixed"].includes(status);
          writeFileSync(
            options.env.PLAYWRIGHT_JSON_OUTPUT_NAME,
            JSON.stringify({
              stats: {
                expected: status === "missing" ? 1 : 0,
                flaky: ["flaky", "mixed"].includes(status) ? 1 : 0,
                unexpected: ["unexpected", "mixed"].includes(status) ? 1 : 0,
                skipped: status === "skipped" ? 1 : 0,
              },
              suites: [
                {
                  specs:
                    status === "empty"
                      ? []
                      : [
                          {
                            file: "proof.spec.ts",
                            title: status === "missing" ? "another proof" : "@proof recovered",
                            ok: passing,
                            tests: [
                              {
                                status:
                                  status === "missing"
                                    ? "expected"
                                    : status === "mixed"
                                      ? "flaky"
                                      : status,
                                results: passing
                                  ? [
                                      { status: "failed", retry: 0 },
                                      { status: "passed", retry: 1 },
                                    ]
                                  : [
                                      { status: "failed", retry: 0 },
                                      { status: "failed", retry: 1 },
                                    ],
                              },
                            ],
                          },
                          ...(status === "mixed"
                            ? [
                                {
                                  file: "proof.spec.ts",
                                  title: "failed proof",
                                  ok: false,
                                  tests: [
                                    {
                                      status: "unexpected",
                                      results: [
                                        { status: "failed", retry: 0 },
                                        { status: "failed", retry: 1 },
                                      ],
                                    },
                                  ],
                                },
                              ]
                            : []),
                        ],
                },
              ],
            }),
          );
          if (status === "mixed") throw new Error("proof command failed");
        };
        const action = () =>
          runJavascript([group], record, () => {}, undefined, { executeCommand, directory: root });
        if (status === "flaky") {
          await action();
          assert.deepEqual(record.completed, [task.id]);
          assert.deepEqual(record.flaky, [
            { id: task.id, test: "proof.spec.ts › @proof recovered" },
          ]);
        } else {
          await assert.rejects(
            action(),
            status === "mixed"
              ? /proof command failed/u
              : status === "missing"
                ? /Missing desktop proof/u
                : /Browser proof failed or skipped/u,
          );
          assert.deepEqual(record.completed, []);
          if (status === "mixed")
            assert.deepEqual(record.flaky, [
              { id: task.id, test: "proof.spec.ts › @proof recovered" },
            ]);
        }
      }
    },
  );
}

test("cloud desktop proof split by file runs the tag's tests in that file only", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "cloud-desktop-file-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = "apps/desktop/e2e/proof.spec.ts";
  const task = { id: `desktop:@proof:${file}`, kind: "desktop", tag: "@proof", file };
  const record = { steps: [], tests: [], completed: [], flaky: [] };
  const commands = [];
  const executeCommand = async (_command, args, options) => {
    commands.push(args);
    writeFileSync(
      options.env.PLAYWRIGHT_JSON_OUTPUT_NAME,
      JSON.stringify({
        stats: { expected: 1, flaky: 0, unexpected: 0, skipped: 0 },
        suites: [
          {
            specs: [
              {
                file: "proof.spec.ts",
                title: "@proof passes",
                ok: true,
                tests: [{ status: "expected", results: [{ status: "passed", retry: 0 }] }],
              },
            ],
          },
        ],
      }),
    );
  };
  await runJavascript([{ ...task, tasks: [task], weight: 1 }], record, () => {}, undefined, {
    executeCommand,
    directory: root,
  });
  assert.equal(commands.length, 1);
  assert.deepEqual(commands[0].slice(commands[0].indexOf("--grep")), ["--grep", "@proof", file]);
  assert.deepEqual(record.completed, [task.id]);
});
