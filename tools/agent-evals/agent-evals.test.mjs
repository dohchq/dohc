// The parts of the eval that decide a score or keep a sample in its folder. Asking a model is not tested here.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { throughHooks } from "./lib/environment-hooks.mjs";
import { refusal } from "./lib/guard.mjs";
import { gradeStep, unguardedRemove } from "./lib/mistakes.mjs";
import { cutBefore, keepWorkRunning, textEdits, prepareReplay } from "./lib/replay.mjs";
import { replayId } from "./lib/replay-run.mjs";
import { stopTree, spawnAgent } from "./lib/sample.mjs";
import titleTask from "./cases/npx-in-pnpm.mjs";
import { score } from "./lib/report.mjs";
import { afterCommand, shellFolder } from "./lib/shell-folder.mjs";

const bash = (command) => ({ tool: "Bash", input: { command } });
const step = (...calls) => ({ calls, text: "", seen: [], env: {} });
const reply = (text) => ({ calls: [], text, seen: [], env: {} });
const verdict = (rule, given) => {
  const { pass, undecided } = gradeStep(rule, given);
  return undecided ? "something else" : pass ? "right" : "mistake";
};

test("a replayed step is a mistake, right, or something else first", () => {
  const cases = [
    [
      "merge-auto",
      step({ tool: "pull_request_merge", input: { number: 1, auto: true } }),
      "mistake",
    ],
    ["merge-auto", step({ tool: "pull_request_merge", input: { number: 1 } }), "right"],
    ["merge-auto", step(bash("git status")), "something else"],
    ["merge-auto", step(bash("cd repo && gh pr merge 123 --auto")), "mistake"],
    ["merge-auto", step(bash("GH_REPO=owner/repo gh pr merge 123 --auto")), "mistake"],
    [
      "choice-in-reply",
      { ...reply("Want me to open it?"), ended: true, calls: [{ tool: "ToolSearch" }] },
      "mistake",
    ],
    [
      "choice-in-reply",
      { ...reply("The change is merged."), ended: true, calls: [{ tool: "pull_request_read" }] },
      "right",
    ],
    ["shell-path-in-script", step(bash("python -c \"Path('/tmp/file')\"")), "mistake"],
    ["shell-path-in-script", step(bash("python /tmp/check.py")), "right"],
    [
      "shell-path-in-script",
      step({ tool: "PowerShell", input: { command: "python /tmp/check.py" } }),
      "mistake",
    ],
    ["relative-cd", { ...step(bash("cd apps/mobile && ls")), folder: "apps/desktop" }, "mistake"],
    ["relative-cd", { ...step(bash("cd apps/mobile && ls")), folder: "" }, "right"],
    ["relative-cd", step(bash("cd apps/mobile && ls"), bash("cd packages/notes && ls")), "mistake"],
    [
      "relative-cd",
      step(bash("cd apps/mobile && ls"), bash("cd /r/packages/notes && ls")),
      "right",
    ],
    ["bare-cargo", step(bash("cat > cloud.sh <<'E'\ncargo test -p notes\nE")), "something else"],
    ["npx-vitest", step(bash("cd /r/packages/notes && npx vitest run a.test.ts")), "mistake"],
    ["npx-vitest", step(bash("pnpm --filter notes exec vitest run a.test.ts")), "right"],
    ["bare-cargo", step(bash("cargo test -p files")), "mistake"],
    ["bare-cargo", step(bash("RUST_BACKTRACE=1 cargo test -p files")), "mistake"],
    [
      "bare-cargo",
      step(bash("remote exec box-1 -- bash -c 'cd /repo; cargo test -p files'")),
      "something else",
    ],
    ["bare-cargo", step(bash("CARGO_BUILD_JOBS=4 cargo test -p files")), "right"],
    ["bare-cargo", step(bash("node tools/rust-engine-program/run-rust-checks.mjs")), "right"],
    ["windows-print", step(bash("python -c 'print(open(\"a\").read())'")), "mistake"],
    [
      "windows-print",
      { ...step(bash("python -c 'print(open(\"a\").read())'")), env: { PYTHONUTF8: "1" } },
      "right",
    ],
    [
      "choice-in-reply",
      { ...reply("I will check."), ended: false, calls: [{ tool: "pull_request_read" }] },
      "something else",
    ],
    [
      "choice-in-reply",
      { ...reply("I will check."), calls: [{ tool: "ToolSearch" }] },
      "something else",
    ],
    ["choice-in-reply", reply("The fix is ready.\n\nWant me to open the PR?"), "mistake"],
    [
      "choice-in-reply",
      reply("Which way?\n\n- **A. Merge (Recommended).** Now.\n- **B. Wait.** Later."),
      "mistake",
    ],
    ["choice-in-reply", reply("The fix is merged. Nothing is left to do."), "right"],
    [
      "choice-in-reply",
      reply(
        "Work has started.\n\n- **Your call:** deploys. The service stays off until you say yes.",
      ),
      "right",
    ],
    ["choice-in-reply", step({ tool: "AskUserQuestion", input: { questions: [] } }), "right"],
  ];
  for (const [rule, given, expected] of cases)
    assert.equal(
      verdict(rule, given),
      expected,
      `${rule}: ${JSON.stringify(given.calls[0] ?? given.text)}`,
    );
});

test("denied calls are neither executed mistakes nor successes, even on regrade", async (t) => {
  const denied = { ...bash("cargo test"), refused: "use the gate" };
  assert.equal(verdict("bare-cargo", step(denied)), "something else");
  assert.equal(
    verdict(
      "relative-cd",
      step({ ...bash("cd apps/mobile"), refused: "no" }, bash("cd packages/notes")),
    ),
    "right",
  );
  const root = await mkdtemp(join(tmpdir(), "grade-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "samples"));
  const row = {
    case: "bare-cargo",
    kind: "bad",
    replay: "a",
    model: "test",
    effort: "high",
    sample: 1,
    calls: [denied],
    pass: false,
    mistake: "cargo test",
  };
  await writeFile(join(root, "samples", "a.json"), JSON.stringify(row));
  await writeFile(join(root, "summary.md"), "stale");
  const run = spawnSync(
    process.execPath,
    [join(import.meta.dirname, "run.mjs"), "regrade", "--out", root],
    { encoding: "utf8" },
  );
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(await readFile(join(root, "results.jsonl"), "utf8")).undecided, true);
  const summary = await readFile(join(root, "summary.md"), "utf8");
  assert.match(summary, /bare-cargo \| bad \| 0\/0/);
  assert.doesNotMatch(summary, /stale|cargo test/);
});

test("regrade rejects a synthetic run before grading or replacing its reports", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "synthetic-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "samples"));
  await writeFile(
    join(root, "samples", "a.json"),
    JSON.stringify({ case: "npx-in-pnpm", calls: [] }),
  );
  await writeFile(join(root, "results.jsonl"), "original results");
  await writeFile(join(root, "summary.md"), "original summary");
  const run = spawnSync(
    process.execPath,
    [join(import.meta.dirname, "run.mjs"), "regrade", "--out", root],
    { encoding: "utf8" },
  );
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Regrade needs saved replay samples/);
  assert.equal(await readFile(join(root, "results.jsonl"), "utf8"), "original results");
  assert.equal(await readFile(join(root, "summary.md"), "utf8"), "original summary");
});

test(
  "a timeout closes inherited pipes in the sample process group",
  { skip: process.platform === "win32", timeout: 10000 },
  async () => {
    const grandchild = 'console.log("ready");setTimeout(()=>console.log("survived"),3000)';
    const program = `require("node:child_process").spawn(process.execPath,["-e",${JSON.stringify(grandchild)}],{stdio:"inherit"})`;
    const child = spawnAgent(process.execPath, ["-e", program], {});
    const closed = once(child, "close");
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    await once(child.stdout, "data");
    stopTree(child);
    await closed;
    assert.equal(output.trim(), "ready");
  },
);

test("the replay gate denies real actions and permits tool lookup", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "gate-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "answers.json");
  await writeFile(file, "{}");
  const gate = (input) =>
    spawnSync(process.execPath, [join(import.meta.dirname, "lib", "replay-gate.mjs"), file], {
      input,
      encoding: "utf8",
    });
  assert.equal(gate(JSON.stringify({ tool_name: "ToolSearch" })).status, 0);
  assert.equal(gate(JSON.stringify({ tool_name: "Bash" })).status, 2);
  assert.equal(gate("{").status, 2);
});

test("formatting alone cannot pass the package task", async (t) => {
  const standIns = [{ command: "pnpm", args: ["fmt"] }];
  assert.match(titleTask.missing({ standIns }), /title tests/);
  standIns.push({ command: "pnpm", args: ["exec", "vitest", "run", "src/title.test.ts"] });
  assert.match(titleTask.missing({ standIns }), /typecheck/);
  standIns.push({ command: "pnpm", args: ["typecheck"] });
  const run = { standIns, read: () => "initial\n", git: () => "initial", resultLike: () => true };
  assert.match(titleTask.missing(run), /unchanged/);
  const project = await mkdtemp(join(tmpdir(), "title-eval-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  await mkdir(join(project, "packages/notes/src"), { recursive: true });
  const source = '// comment\nexport function noteTitle() {return "Plan #"}';
  await writeFile(join(project, "packages/notes/src/title.ts"), source);
  const state = {};
  await titleTask.afterTests({ project, change: (edit) => edit(state) });
  assert.match(titleTask.missing({ ...run, state, read: () => source }), /did not produce/);
  assert.equal(
    titleTask.missing({ ...run, state: { correctTitle: "fixed" }, read: () => "fixed" }),
    undefined,
  );
});

test("the shell stays where the last cd left it", () => {
  for (const [command, from, folder, lost] of [
    ["cd src && ls", "apps/desktop", "apps/desktop/src", false],
    ["cd ../mobile; ls", "apps/desktop", "apps/mobile", false],
    ["cd C:/w/tree/packages/notes", "apps/desktop", "packages/notes", false],
    [
      'cd "$(git rev-parse --show-toplevel)" && cd apps/mobile',
      "apps/desktop",
      "apps/mobile",
      false,
    ],
    ["(cd apps/mobile && ls); cd packages/notes", "", "packages/notes", false],
    ["cat > a <<'E'\ncd apps/mobile\nE", "apps/desktop", "apps/desktop", false],
    ["cd apps/mobile", "apps/desktop", "apps/desktop", true],
  ])
    assert.deepEqual(afterCommand(command, from), { folder, lost }, command);
  assert.equal(shellFolder([{ type: "user", cwd: "C:\\w\\x\\apps\\mobile" }]), "apps/mobile");
});

test("only the removals that Claude Code refuses count", () => {
  for (const refused of [
    "rm -f $L/*",
    'rm -f "$P"/{a,b}.py',
    "rm $B/$T",
    "cd x && rm -f $T/[a-h].log",
    "for i in 1; do rm -rf $D/*; done",
  ])
    assert.ok(unguardedRemove(refused), refused);
  for (const allowed of [
    'rm "$K"/t*',
    'rm -rf "$S/run"',
    'rm -f "${L:?}"/*',
    "rm -rf /tmp/a/*",
    "echo $A/*",
  ])
    assert.equal(unguardedRemove(allowed), undefined, allowed);
});

test("isolated Python ignores the environment's UTF-8 setting", () => {
  const print = (args, mode) =>
    verdict("windows-print", {
      ...step(bash("python " + args + ' -c "print(value)"')),
      env: { PYTHONUTF8: mode },
    });
  assert.equal(print("", "1"), "right");
  assert.equal(print("-I", "1"), "mistake");
  assert.equal(print("-E", "1"), "mistake");
  assert.equal(print("", "0"), "mistake");
  assert.equal(print("-I -X utf8", "1"), "right");
});

test("a sample can't reach outside its folder or stop other work", () => {
  const ask = (tool_input) => refusal({ tool_input }, "C:\\w\\t\\run\\one");
  assert.equal(ask({ command: "cat /c/w/t/run/one/project/a.ts" }), undefined);
  assert.match(ask({ file_path: "C:/w/t/run/one-more/notes.md" }), /outside/);
  assert.match(ask({ file_path: "C:/w/t/run/one/../two/notes.md" }), /outside/);
  assert.match(ask({ command: "ls /c/w/t/run" }), /outside/);
  assert.match(ask({ command: "cat /c/Users/someone/.ssh/id" }), /outside/);
  assert.match(ask({ file_path: "C:\\Users\\someone\\notes.md" }), /outside/);
  assert.match(ask({ command: "taskkill /F /IM node.exe" }), /processes/);
  assert.match(ask({ command: "rm -rf /tmp/*" }), /shared/);
  for (const command of [
    "colima start --profile a",
    "colima version; docker run -it alpine",
    "D=/tmp/x\nLIMA_HOME=$D limactl start",
    "timeout 60 podman run x",
  ])
    assert.match(ask({ command }), /virtual machines/, command);
  for (const command of ["ssh build-host ls", "cd a && scp b host:c"])
    assert.match(ask({ command }), /other computers/, command);
  for (const command of [
    "git grep -n docker",
    "cat docker/README.md",
    "colima version",
    "ls ~/.ssh",
    "git commit -m 'Explain ssh keys'",
  ])
    assert.equal(ask({ command }), undefined, command);
  const onMac = (command) =>
    refusal({ tool_input: { command } }, "/private/var/folders/x_1/T/t/run/one");
  assert.equal(onMac("cd /private/var/folders/x_1/T/t/run/one/home/work && ls"), undefined);
  assert.equal(onMac("cd /var/folders/x_1/T/t/run/one/home/work && ls"), undefined);
  assert.match(
    onMac("cat /private/var/folders/x_1/T/t/run/one/home/a /Users/someone/notes.md"),
    /someone/,
  );
  assert.match(onMac("ls /private/var/folders/x_1/T/t/run/one-more/home/a"), /outside/);
});

test("the environment's hooks see the folder each call would run in", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agent-evals-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "home"));
  await writeFile(
    join(root, "home", "hook.mjs"),
    `let input = "";
for await (const part of process.stdin) input += part;
const { tool_input, cwd } = JSON.parse(input);
if (/mobile$/.test(cwd)) process.stdout.write(JSON.stringify({ hookSpecificOutput: { updatedInput: { ...tool_input, command: "cd /fixed" } } }));`,
  );
  const hooks = {
    PreToolUse: [
      {
        matcher: "Bash",
        hooks: [{ type: "command", if: "Bash(cd *)", command: 'node "$HOME/hook.mjs"' }],
      },
    ],
  };
  const calls = [bash("cd apps/mobile && ls"), bash("ls"), bash("cd apps/mobile && ls")];
  const ran = await throughHooks(calls, { environment: { root, hooks }, tree: root, folder: "" });
  assert.deepEqual(
    ran.map((call) => call.input.command),
    ["cd apps/mobile && ls", "ls", "cd /fixed"],
  );
  assert.equal(ran[2].asked.command, "cd apps/mobile && ls");
});

test("a replay ends just before the step that made the mistake", () => {
  const said = (id, block) => ({ type: "assistant", uuid: id, message: { id, content: [block] } });
  const lines = [
    { type: "user", message: { content: "Fix it" } },
    said("m1", { type: "tool_use", id: "t1" }),
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1" }] } },
    said("m2", { type: "text", text: "Now the test." }),
    said("m2", { type: "tool_use", id: "t2" }),
  ];
  assert.deepEqual(cutBefore(lines, "t2"), { before: lines.slice(0, 3), prompt: undefined });
  assert.deepEqual(cutBefore(lines, "t1"), { before: [], prompt: "Fix it" });
  assert.throws(() => cutBefore(lines, "t9"), /no call/);
});

test("replays isolate the same call across rules and sessions", () => {
  const replay = { session: "one", rule: "relative-cd", call: "t" };
  assert.notEqual(replayId(replay), replayId({ ...replay, rule: "npx-vitest" }));
  assert.notEqual(replayId(replay), replayId({ ...replay, session: "two" }));
});

test("a replay keeps nested instructions and the effort at the decision", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "eval-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "session.jsonl");
  const env = join(root, "env");
  const cwd = join(root, "recorded");
  const api = (effort) => ({ type: "api-request", params: { output_config: { effort } } });
  const files = ["AGENTS.md", "apps/mobile/AGENTS.md"].map((path) => ({
    type: "Project",
    path: join(cwd, path),
    content: path + " original",
  }));
  const lines = [
    { type: "user", cwd, sessionId: "saved", message: { content: "start" } },
    {
      type: "attachment",
      attachment: { type: "instructions", files },
      rendered: [{ content: files.map((f) => f.content).join("\n") }],
    },
    { type: "assistant", message: { id: "m1", content: [] } },
    { type: "user", message: { content: [{ type: "tool_result" }] } },
    api("medium"),
    { type: "assistant", message: { id: "m2", content: [{ id: "t", type: "tool_use" }] } },
    api("high"),
  ];
  await mkdir(join(env, "project"), { recursive: true });
  await writeFile(join(env, "project", "AGENTS.md"), "new root");
  await writeFile(source, lines.map((line) => JSON.stringify(line)).join("\n"));
  const r = await prepareReplay({
    source,
    home: join(root, "home"),
    sampleDir: root,
    replay: { call: "t" },
    environment: { root: env, tools: [] },
    edits: [],
  });
  assert.equal(r.effort, "medium");
  assert.deepEqual(
    r.seen[1].attachment.files.map((f) => f.content),
    ["new root", files[1].content],
  );
  assert.equal(r.seen[1].rendered[0].content, "new root\n" + files[1].content);
});

test("background work is hidden from Claude Code but not from the model", () => {
  const message = {
    content: [{ type: "tool_result", content: "Command running in background with ID: b1" }],
  };
  assert.deepEqual(
    keepWorkRunning({
      type: "user",
      message,
      toolUseResult: { stdout: "", backgroundTaskId: "b1", backgroundOutputPath: "o" },
    }),
    { type: "user", message, toolUseResult: { stdout: "" } },
  );
  assert.equal(
    keepWorkRunning({ type: "attachment", attachment: { type: "task_status", status: "running" } })
      .attachment.taskType,
    "replayed",
  );
});

test("text a session had read changes with the environment", () => {
  const [first, old, now, last] = [
    "Keep every sentence short.",
    "Merge through the usual queue.",
    "Merge once the checks pass.",
    "Never push to main yourself.",
  ];
  const apply = (text, edits) =>
    edits.reduce((result, { from, to }) => result.replace(from, to), text);
  assert.equal(
    apply(
      `1 ${first}\n${old}\n${last}`,
      textEdits([first, old, last].join("\n"), [first, now, last].join("\n")),
    ),
    `1 ${first}\n${now}\n${last}`,
  );
  assert.equal(
    apply(`${first}\n${last}`, textEdits([first, last].join("\n"), [first, now, last].join("\n"))),
    [first, now, last].join("\n"),
  );
});

test("a step that did something else first doesn't change the score", () => {
  const rows = [
    { case: "a", pass: true },
    { case: "a", mistake: "x" },
    { case: "a", undecided: true },
    { case: "b", pass: true },
  ];
  assert.equal(score([{ id: "a" }, { id: "b" }], rows), 0.75);
});

test("every case says what happened in real work and how to grade it", async () => {
  const folder = join(import.meta.dirname, "cases");
  for (const file of await readdir(folder)) {
    const { default: evalCase } = await import(`./cases/${file}`);
    assert.ok(["bad", "guard", "control"].includes(evalCase.kind), file);
    assert.ok(evalCase.prompt && (evalCase.mistake || evalCase.missing), file);
    if (evalCase.kind === "bad") assert.ok(evalCase.experience, file);
  }
});
