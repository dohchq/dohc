import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { load } from "js-yaml";
import { redact } from "../../apps/desktop/e2e/release-sync/redact.ts";
import { checkSyncedPackages } from "../../scripts/check-synced-packages.mjs";

const source = (name) =>
  readFile(new URL(`../../.github/workflows/${name}`, import.meta.url), "utf8");
const release = load(await source("desktop-release.yml"));
const gates = {
  "packaged-sync": "packaged-sync.yml",
  "packaged-sync-mac": "packaged-sync-mac.yml",
};

// Which jobs of a published release run when some end with another result than success.
// GitHub starts a job only after every job it needs succeeded, unless its `if` calls a status
// function such as always(), so no job here may call one.
function releaseRun(results = {}, { dryRun = "false", ref = "refs/heads/main" } = {}) {
  const outcome = {};
  const finish = (id) => {
    if (outcome[id]) return outcome[id];
    const job = release.jobs[id];
    const ready = [job.needs ?? []].flat().map(finish);
    const condition = String(job.if ?? "true").replace(/^\$\{\{|\}\}$/gu, "");
    assert.doesNotMatch(condition, /\b(?:always|cancelled|failure|success)\s*\(/u, id);
    const starts =
      ready.every((result) => result === "success") &&
      Function(
        "github",
        "needs",
        `return (${condition});`,
      )({ ref }, { preflight: { outputs: { dry_run: dryRun } } });
    return (outcome[id] = starts ? (results[id] ?? "success") : "skipped");
  };
  Object.keys(release.jobs).forEach(finish);
  return outcome;
}

test("a job that fails, is cancelled or is skipped stops Publish, whichever job it is", () => {
  const others = Object.keys(release.jobs).filter((id) => id !== "publish");
  assert.ok(others.includes("desktop-tests") && others.includes("build"));
  assert.equal(releaseRun().publish, "success");
  assert.equal(releaseRun({}, { dryRun: "true" }).publish, "skipped");
  for (const id of others)
    for (const result of ["failure", "cancelled", "skipped"])
      assert.equal(releaseRun({ [id]: result }).publish, "skipped", `${id}: ${result}`);
  // A tolerated failure counts as a success, in a job or in one of its steps.
  for (const [id, job] of Object.entries(release.jobs))
    for (const part of [job, ...(job.steps ?? [])])
      assert.equal(part["continue-on-error"], undefined, id);
});

test("nothing starts for another ref, or after Preflight fails", () => {
  const others = Object.keys(release.jobs).filter((id) => id !== "preflight");
  for (const outcome of [
    releaseRun({}, { ref: "refs/heads/feature" }),
    releaseRun({ preflight: "failure" }),
  ])
    for (const id of others) assert.equal(outcome[id], "skipped", id);
});

test("only Publish changes a release", () => {
  for (const [id, job] of Object.entries(release.jobs)) {
    if (id === "publish") continue;
    const steps = JSON.stringify(job.steps ?? []);
    assert.doesNotMatch(
      steps,
      /action-gh-release|gh release (?:create|upload|edit|delete)|--method|git push/u,
      id,
    );
  }
});

test("the desktop tests hold no secret, release environment or write access, and skip no check", () => {
  const job = release.jobs["desktop-tests"];
  for (const key of ["if", "environment", "permissions"]) assert.equal(job[key], undefined);
  assert.doesNotMatch(JSON.stringify(job), /secrets\./u);
  // A skipped step would leave the job green.
  assert.deepEqual(
    job.steps.filter((step) => step.if !== undefined).map((step) => step.name),
    ["Use the runner's temp folder"],
  );
  const commands = job.steps.map((step) => step.run);
  for (const check of [
    "pnpm test:release:desktop",
    "pnpm smoke:release:desktop",
    "pnpm --filter @dohc/desktop typecheck",
    "node scripts/verification/js-tests.mjs --prepared --package @dohc/desktop",
  ])
    assert.ok(commands.includes(check), check);
});

test("nothing publishes unless every packaged sync check passed", () => {
  const { publish } = release.jobs;
  for (const [job, file] of Object.entries(gates)) {
    assert.ok(publish.needs.includes(job), `publish waits for ${job}`);
    assert.equal(release.jobs[job].uses, `./.github/workflows/${file}`);
    // A skipped or tolerated failure would let a release through.
    assert.equal(release.jobs[job].if, undefined);
    assert.equal(release.jobs[job]["continue-on-error"], undefined);
  }
  const steps = publish.steps.map((step) => step.name);
  const compare = steps.indexOf("Compare with what the sync check tested");
  assert.ok(compare >= 0 && compare < steps.indexOf("Create draft GitHub release"));
  assert.match(publish.steps[compare].run, /^node scripts\/check-synced-packages\.mjs /);
  for (const key of ["if", "continue-on-error"])
    assert.equal(publish.steps[compare][key], undefined);
  // always() or !cancelled() would run it after a failed check.
  assert.equal(publish.if, "${{ needs.preflight.outputs.dry_run != 'true' }}");
  assert.equal(
    release.jobs["packaged-sync"].strategy.matrix.include,
    release.jobs.build.strategy.matrix.include,
    "every package that is built is checked",
  );
});

test("the packaged sync checks hold no secret, release environment or write access, and tolerate no failure", async () => {
  for (const job of Object.keys(gates))
    for (const key of ["secrets", "environment", "permissions"])
      assert.equal(release.jobs[job][key], undefined);
  for (const file of Object.values(gates)) {
    const text = await source(file);
    const workflow = load(text);
    assert.deepEqual(Object.keys(workflow.on), ["workflow_call"]);
    assert.deepEqual(workflow.permissions, { contents: "read" });
    assert.doesNotMatch(text, /secrets\.|^\s*environment:|: write/mu);
    assert.doesNotMatch(text, /continue-on-error/u);
    for (const job of Object.values(workflow.jobs)) {
      assert.equal(job.permissions, undefined);
      for (const step of job.steps ?? [])
        if (step.uses?.startsWith("actions/checkout@"))
          assert.equal(step.with["persist-credentials"], false);
        else if (step.run?.includes("electron-builder")) assert.match(step.run, /--publish never/);
    }
  }
});

test("installing dohc-dev from npm can't reach the installers, a secret or the file Publish takes", () => {
  const { publish, "dohc-dev": job } = release.jobs;
  assert.ok(publish.needs.includes("dohc-dev"));
  for (const key of ["environment", "permissions", "if", "continue-on-error"])
    assert.equal(job[key], undefined);
  assert.doesNotMatch(JSON.stringify(job), /secrets\./);
  assert.equal(job.steps[0].with["persist-credentials"], false);
  const at = (matches) => job.steps.findIndex(matches);
  const upload = at((step) => step.uses?.startsWith("actions/upload-artifact@"));
  const install = at((step) =>
    /\bnpm (?:install|ci|exec)\b|\bnpx\b/.test(step.run?.replaceAll("pnpm", "")),
  );
  assert.ok(upload >= 0 && upload < install, "the upload comes before the install");
  assert.equal(job.steps[upload].with.name, "desktop-dohc-dev");
  for (const name of ["build", "publish"])
    for (const { run = "" } of release.jobs[name].steps)
      assert.doesNotMatch(run.replaceAll("pnpm", ""), /\bnpm (?:install|ci|exec)\b|\bnpx\b/);
});

test("the check uploads only hashes and screenshots, and publish reads only release packages", async () => {
  const uploads = load(await source("packaged-sync.yml")).jobs.sync.steps.filter((step) =>
    step.uses?.startsWith("actions/upload-artifact@"),
  );
  assert.deepEqual(
    uploads.map((step) => step.with.path),
    ["${{ runner.temp }}/tested/*.sha256", "${{ runner.temp }}/release-sync/evidence/*.png"],
  );
  const mac = load(await source("packaged-sync-mac.yml")).jobs.package.steps.find((step) =>
    step.uses?.startsWith("actions/upload-artifact@"),
  );
  assert.equal(mac.with.name, "unsigned-macos-package");
  const patterns = release.jobs.publish.steps
    .filter((step) => step.uses?.startsWith("actions/download-artifact@"))
    .map((step) => step.with.pattern);
  assert.deepEqual(patterns, ["desktop-*", "tested-desktop-*"]);
});

test("publish refuses a package that the sync check did not test, or that changed since", async () => {
  const folder = await mkdtemp(join(tmpdir(), "dohc-synced-"));
  const upload = join(folder, "upload");
  const tested = join(folder, "tested");
  const name = "dohc-1.0.0-win-x64.exe";
  const record = (text) =>
    writeFile(
      join(tested, `${name}.sha256`),
      `${createHash("sha256").update(text).digest("hex")}  ${name}\n`,
    );
  try {
    await mkdir(upload);
    await mkdir(tested);
    await assert.rejects(checkSyncedPackages({ upload, tested }), /holds no package/);
    await writeFile(join(upload, name), "package");
    await writeFile(join(upload, "latest.yml"), "not checked");
    await assert.rejects(checkSyncedPackages({ upload, tested }), /did not test/);
    await record("another package");
    await assert.rejects(checkSyncedPackages({ upload, tested }), /is not the file/);
    await record("package");
    assert.deepEqual(await checkSyncedPackages({ upload, tested }), [name]);
    await writeFile(join(tested, "other.sha256"), `${"0".repeat(64)}  dohc-1.0.0.AppImage\n`);
    await assert.rejects(checkSyncedPackages({ upload, tested }), /which .* lacks/);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("the public log keeps no part of a credential", () => {
  const secret = "q7Zk2mXw9Lr4Tb8Vn1Hs6Yc3";
  const long = `${secret}${secret}`;
  for (const line of [
    `    - cookie: __Secure-better-auth.session_token=${long}.${secret}%2B${secret}%3D`,
    `set-cookie: a=${secret}; Path=/`,
    `authorization: Bearer ${secret}`,
    `Bearer ${secret}`,
    `session ${long}.${secret}%2B${secret}%3D ended`,
    `https://release-sync.test:18443/i/${secret}#k=${secret}`,
    `/device?user_code=${secret}`,
    `/account/sign-in?next=%2Fdevice%3Fuser_code%3D${secret}`,
    `  - fill("${secret}")`,
    `Error: locator.fill("a \\"quoted\\" ${secret}"): Timeout`,
  ])
    assert.ok(!redact(line).includes(secret.slice(0, 8)), redact(line));
  for (const code of ["ABCD-EFGH", "ABCDEFGH", "K7QM2XRT"])
    for (const line of [
      `unexpected value "${code}"`,
      `/device?user_code=${code}&next=1`,
      `next=%2Fdevice%3Fuser_code%3D${code}`,
    ])
      assert.ok(!redact(line).includes(code), redact(line));
  assert.equal(redact("22 lists on both: 1.0 s"), "22 lists on both: 1.0 s");
});
