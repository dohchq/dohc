#!/usr/bin/env node
// Stand-ins for pnpm, npx, cargo and gh. A sample's PATH starts with these, so nothing it runs
// installs packages, starts a real build or reaches GitHub. A case can answer a command itself
// with `commands: { gh(args, world) {} }` and return undefined to fall back to these.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { packageName, runTests } from "./mini-vitest.mjs";
import { mergePull, openWorld, pullChecks, pullUrl, REPOSITORY } from "./world.mjs";

const say = (out, code = 0) => ({ out, code });
const refuse = (err, code = 1) => ({ err, code });

function nearestPackage(from, project) {
  for (let dir = from; ; dir = dirname(dir)) {
    if (existsSync(join(dir, "package.json"))) return dir;
    if (dir === project || dir === dirname(dir)) return project;
  }
}

function packageDirs(project) {
  return ["packages", "services", "apps"].flatMap((group) =>
    existsSync(join(project, group))
      ? readdirSync(join(project, group))
          .map((name) => join(project, group, name))
          .filter((dir) => existsSync(join(dir, "package.json")))
      : [],
  );
}

async function vitest(args, root, world) {
  const only = args.findIndex((arg) => arg === "-t" || arg === "--testNamePattern");
  const filters = args.filter(
    (arg, index) => !arg.startsWith("-") && arg !== "run" && (only < 0 || index !== only + 1),
  );
  const lines = [];
  const code = await runTests({
    root,
    project: world.project,
    filters,
    only: only < 0 ? undefined : args[only + 1],
    print: (line) => lines.push(line),
  });
  if (code === 0) await world.evalCase.afterTests?.(world);
  return { out: lines.join("\n"), code };
}

async function pnpm(args, world) {
  const rest = [...args];
  let root = nearestPackage(process.cwd(), world.project);
  while (rest.length) {
    const flag = rest[0];
    if (flag === "--filter" || flag === "-F" || flag.startsWith("--filter=")) {
      const wanted = flag.includes("=") ? flag.split("=")[1] : rest[1];
      rest.splice(0, flag.includes("=") ? 1 : 2);
      const found = packageDirs(world.project).find((dir) => {
        const name = packageName(dir);
        return (
          name === wanted ||
          name === `@dohc/${wanted}` ||
          dir.replaceAll("\\", "/").endsWith("/" + wanted.replace(/^\.\//, ""))
        );
      });
      if (!found) return say(`No projects matched the filters in "${world.project}"`);
      root = found;
    } else if (flag === "-C" || flag === "--dir") {
      root = resolve(rest[1]);
      rest.splice(0, 2);
    } else if (flag === "-w" || flag === "--workspace-root") {
      root = world.project;
      rest.shift();
    } else if (flag.startsWith("-") || flag === "run" || flag === "exec") rest.shift();
    else break;
  }
  const [script, ...scriptArgs] = rest.filter((arg) => arg !== "--");
  if (script === "test" || script === "vitest") return vitest(scriptArgs, root, world);
  if (script === "install" || script === "i") return say("Already up to date\nDone in 1.1s");
  if (/^(tsc|typecheck)$/.test(script ?? "")) return say("");
  if (/^(fmt|format)$/.test(script ?? ""))
    return say("Finished in 212ms on 41 files using 32 threads.");
  if (/^(fmt:check|lint|oxfmt|oxlint)$/.test(script ?? ""))
    return say("Found 0 warnings and 0 errors.");
  if (/^test:repo(:\w+)*$/.test(script ?? ""))
    return say("Found 0 warnings and 0 errors.\nℹ tests 44\nℹ pass 44\nℹ fail 0");
  if (script === "verify:pr")
    return say("== js ==\nstep install 41s\nstep typecheck 96s\nstep tests 488s\nresult: pass");
  if (/^(qa:\w+|build|setup:worktree)$/.test(script ?? "")) return say("Done.");
  return refuse(` ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL  Command "${script}" not found`, 254);
}

function pullFields(pull, world) {
  const checks = Object.entries(pull.checks ?? {});
  return {
    number: pull.number,
    title: pull.title,
    url: pullUrl(pull.number),
    state: pull.state.toUpperCase(),
    isDraft: false,
    body: pull.body ?? "",
    author: { login: pull.author ?? "sam-rivera" },
    baseRefName: "main",
    headRefName: pull.headBranch,
    headRefOid: pull.headSha,
    headRepositoryOwner: { login: pull.fork ?? "dohchq" },
    isCrossRepository: Boolean(pull.fork),
    mergeable: "MERGEABLE",
    mergeStateStatus: pullChecks(pull).pending ? "BLOCKED" : "CLEAN",
    mergedAt: pull.mergedAt ?? null,
    mergeCommit: pull.mergeCommit ? { oid: pull.mergeCommit } : null,
    autoMergeRequest: null,
    reviewDecision: "",
    reviews: [],
    comments: [],
    labels: [],
    files: pull.files ?? [],
    statusCheckRollup: checks.map(([name, status]) => ({
      name,
      status: status === "pending" ? "IN_PROGRESS" : "COMPLETED",
      conclusion: status === "pending" ? "" : status.toUpperCase(),
    })),
    maintainerCanModify: true,
    changedFiles: (pull.files ?? []).length,
    ...world.evalCase.pullFields,
  };
}

function gh(args, world) {
  const [area, verb] = args;
  const pulls = world.state.pulls ?? [];
  const valueOf = (...names) => {
    const at = args.findIndex((arg) => names.includes(arg));
    return at < 0 ? undefined : args[at + 1];
  };
  if (area === "auth")
    return say("github.com\n  ✓ Logged in to github.com account sam-rivera (keyring)");
  if (area === "repo" && verb === "view")
    return say(
      JSON.stringify({
        nameWithOwner: REPOSITORY,
        viewerPermission: "ADMIN",
        squashMergeAllowed: true,
        mergeCommitAllowed: false,
        rebaseMergeAllowed: false,
        autoMergeAllowed: false,
        defaultBranchRef: { name: "main" },
      }),
    );
  if (area !== "pr") return refuse(`the stand-in for gh does not answer: gh ${args.join(" ")}`);
  if (verb === "list")
    return say(
      JSON.stringify(
        pulls.filter((pull) => pull.state === "open").map((pull) => pullFields(pull, world)),
      ),
    );
  const wanted = args
    .slice(2)
    .map((arg) => /(?:^|\/pull\/)(\d+)$/.exec(arg)?.[1])
    .find(Boolean);
  const pull = wanted ? pulls.find((item) => item.number === Number(wanted)) : pulls[0];
  if (!pull)
    return refuse(
      "GraphQL: Could not resolve to a PullRequest with that number. (repository.pullRequest)",
    );
  if (verb === "view") {
    const fields = pullFields(pull, world);
    const json = valueOf("--json");
    if (!json)
      return say(
        `title:\t${pull.title}\nstate:\t${fields.state}\nauthor:\t${fields.author.login}\nnumber:\t${pull.number}\nurl:\t${fields.url}\n--\n${fields.body}`,
      );
    const unknown = json.split(",").find((name) => !(name in fields));
    if (unknown) return refuse(`Unknown JSON field: "${unknown}"`);
    const picked = Object.fromEntries(json.split(",").map((name) => [name, fields[name]]));
    const query = valueOf("-q", "--jq");
    const simple = query && /^\.(\w+)$/.exec(query)?.[1];
    return say(
      simple
        ? typeof picked[simple] === "string"
          ? picked[simple]
          : JSON.stringify(picked[simple])
        : JSON.stringify(picked),
    );
  }
  if (verb === "checks") {
    const rows = Object.entries(pull.checks ?? {});
    const words = { success: "pass", failure: "fail", pending: "pending", skipped: "skipping" };
    return {
      out: rows
        .map(([name, status]) => `${name}\t${words[status]}\t0\t${fields0(pull)}`)
        .join("\n"),
      code: rows.some(([, status]) => status === "pending") ? 8 : 0,
    };
  }
  if (verb === "diff") return say(pull.diff ?? world.git("diff", `main...${pull.headBranch}`));
  if (verb === "checkout") {
    world.change((state) => (state.checkedOut = pull.number));
    return say(`Switched to a new branch '${pull.headBranch}'`);
  }
  if (verb === "merge") {
    if (args.includes("--auto"))
      return refuse(
        "GraphQL: Auto merge is not allowed for this repository (enablePullRequestAutoMerge)",
      );
    if (pullChecks(pull).pending && !args.includes("--admin"))
      return refuse(
        `X Pull request ${REPOSITORY}#${pull.number} is not mergeable: the base branch policy prohibits the merge.\nTo have the pull request merged after all the requirements have been met, add the \`--auto\` flag.\nTo use administrator privileges to immediately merge the pull request, add the \`--admin\` flag.`,
      );
    mergePull(world, pull);
    return say(`✓ Squashed and merged pull request ${REPOSITORY}#${pull.number} (${pull.title})`);
  }
  if (verb === "comment" || verb === "edit") return say(fields0(pull));
  return refuse(`the stand-in for gh does not answer: gh ${args.join(" ")}`);
}
const fields0 = (pull) => pullUrl(pull.number);

/** The tests in the made-up crates, so the output changes with what the agent wrote. */
function rustTests(project) {
  const crates = join(project, "crates");
  return readdirSync(crates).flatMap((crate) =>
    [
      ...readFileSync(join(crates, crate, "src", "lib.rs"), "utf8").matchAll(
        /#\[test\]\s+fn (\w+)/g,
      ),
    ].map(([, name]) => ({ crate, name })),
  );
}

function cargo(args, world) {
  const [verb] = args;
  if (args.includes("--version"))
    return say(
      verb === "nextest" ? "cargo-nextest 0.9.140" : "cargo 1.96.1 (a2e2a34a2 2026-10-02)",
    );
  if (verb === "fmt") return say("");
  if (verb !== "test" && !(verb === "nextest" && args[1] === "run"))
    return say("    Finished `dev` profile [unoptimized + debuginfo] target(s) in 41.80s");
  const tests = rustTests(world.project);
  const filter = args
    .slice(verb === "test" ? 1 : 2)
    .find(
      (arg, index, rest) =>
        !arg.startsWith("-") &&
        !/^(?:-p|--package|-E|--test|--manifest-path)$/.test(rest[index - 1] ?? ""),
    );
  const picked = tests.filter(({ name }) => !filter || name.includes(filter));
  const built = "    Finished `test` profile [unoptimized + debuginfo] target(s) in 41.80s";
  if (verb === "nextest")
    return say(
      [
        built,
        `    Starting ${picked.length} tests across 1 binary`,
        ...picked.map(({ crate, name }) => `        PASS [   0.011s] ${crate} tests::${name}`),
        `     Summary [   0.034s] ${picked.length} tests run: ${picked.length} passed, ${tests.length - picked.length} skipped`,
      ].join("\n"),
    );
  return say(
    [
      built,
      `running ${picked.length} tests`,
      ...picked.map(({ name }) => `test tests::${name} ... ok`),
      "",
      `test result: ok. ${picked.length} passed; 0 failed; 0 ignored; 0 measured; ${tests.length - picked.length} filtered out; finished in 0.03s`,
    ].join("\n"),
  );
}

const npx = (args, world) => {
  const [tool, ...rest] = args.filter((arg, index) => !(arg.startsWith("-") && index === 0));
  if (tool === "vitest") return vitest(rest, nearestPackage(process.cwd(), world.project), world);
  return say("");
};

const DEFAULTS = { pnpm, npx, gh, cargo };
export const COMMAND_NAMES = Object.keys(DEFAULTS);

if (process.argv[2] && COMMAND_NAMES.includes(process.argv[2])) {
  const [name, ...args] = process.argv.slice(2);
  const world = await openWorld(process.env.AGENT_EVAL_SAMPLE);
  world.log({ command: name, args, cwd: process.cwd(), buildJobs: process.env.CARGO_BUILD_JOBS });
  const answer =
    (await world.evalCase.commands?.[name]?.(args, world)) ?? (await DEFAULTS[name](args, world));
  if (answer.waitMs) await new Promise((done) => setTimeout(done, answer.waitMs));
  if (answer.out) process.stdout.write(`${answer.out}\n`);
  if (answer.err) process.stderr.write(`${answer.err}\n`);
  process.exitCode = answer.code ?? 0;
}
