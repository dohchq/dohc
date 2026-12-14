import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import {
  mkdir,
  mkdtemp as createTemporaryDirectory,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { load } from "js-yaml";
import { verifyDesktopReleaseArtifacts } from "./verify-desktop-release-artifacts.mjs";
import { nightlyDecision } from "./release-nightly.mjs";

const temporaryDirectories = [];
async function mkdtemp(prefix) {
  const directory = await createTemporaryDirectory(prefix);
  temporaryDirectories.push(directory);
  return directory;
}
after(async () => {
  for (const directory of temporaryDirectories)
    await rm(directory, { recursive: true, force: true });
});

import {
  desktopReleaseTargets,
  nextNightlyBaseVersion,
  resolveDesktopRelease,
} from "./resolve-desktop-release.mjs";
import { checkDesktopReleasePublication } from "./check-desktop-release-publication.mjs";
import { LEGACY_NIGHTLIES, selectUpgradeNightly } from "./select-upgrade-nightly.mjs";
import { createMockUpdateServer, resolveServablePath } from "./mock-update-server.mjs";
import { TAR, uploadSourceMaps } from "./upload-desktop-source-maps.mjs";
import {
  electronBuilderArgs,
  macFileNames,
  parseMacReleaseArgs,
  preflightMacRelease,
  releaseEnvironment,
  signatureChecks,
  signingEnvironment,
  unlockReleaseKeychain,
  withReleaseKeychain,
  releaseMac,
} from "./release-desktop-macos.mjs";

async function fixtureRoot(version = "0.1.0") {
  const root = await mkdtemp(join(tmpdir(), "dohc-release-"));
  await mkdir(join(root, "apps/desktop"), { recursive: true });
  await writeFile(
    join(root, "apps/desktop/package.json"),
    `${JSON.stringify({ name: "@dohc/desktop", version }, null, 2)}\n`,
  );
  return root;
}

test("resolves stable and nightly desktop release metadata", async () => {
  const root = await fixtureRoot("0.1.0");
  assert.equal(nextNightlyBaseVersion("0.1.0"), "0.1.1");

  const stable = await resolveDesktopRelease({
    root,
    channel: "latest",
    version: "v0.1.0",
    sha: "0123456789abcdef",
  });
  assert.equal(stable.version, "0.1.0");
  assert.equal(stable.tag, "v0.1.0");
  assert.equal(stable.is_prerelease, "false");

  const nightly = await resolveDesktopRelease({
    root,
    channel: "nightly",
    date: "20260621",
    runNumber: 12,
    runAttempt: 2,
    sha: "0123456789abcdef",
  });
  assert.equal(nightly.version, "0.1.1-nightly.20260621.12.2");
  assert.equal(nightly.release_channel, "nightly");
  assert.equal(nightly.make_latest, "false");
  assert.deepEqual(
    JSON.parse(nightly.matrix).map((target) => target.os),
    ["Windows", "Linux"],
  );
});

const publishedRelease = (tag_name, names = [], published_at = "2026-10-18T10:00:00Z") => ({
  draft: false,
  tag_name,
  published_at,
  assets: names.map((name) => ({ name })),
});
const draftRelease = (tag_name, names = []) => ({
  draft: true,
  tag_name,
  published_at: null,
  assets: names.map((name) => ({ name })),
});

test("at most one nightly publishes per nightly day, which starts at 18:00 UTC, counted by when it published", () => {
  const now = new Date("2026-10-19T09:00:00Z");
  const check = (releases, at = now) =>
    checkDesktopReleasePublication({
      channel: "nightly",
      platforms: "windows-linux",
      releases,
      now: at,
    });
  const lastNight = publishedRelease(
    "v0.1.1-nightly.20261018.37.1",
    ["nightly.yml"],
    "2026-10-18T20:30:00Z",
  );
  assert.throws(
    () => check([lastNight]),
    (error) =>
      error.message ===
      "v0.1.1-nightly.20261018.37.1 published at 2026-10-18 20:30 UTC, and one nightly publishes per nightly day, which starts at 18:00 UTC. The next nightly can publish from 2026-10-19 18:00 UTC. Before then, use dry_run=true, or extra_nightly=true when the release owner asks for another nightly today.",
  );
  assert.throws(
    () =>
      check([
        publishedRelease(
          "v0.2.1-nightly.20261019.38.2",
          ["nightly.yml"],
          "2026-10-19T08:59:00+00:00",
        ),
      ]),
    /can publish from 2026-10-19 18:00 UTC/,
  );
  const manual = publishedRelease(
    "v0.1.1-nightly.20261019.38.1",
    ["nightly.yml"],
    "2026-10-19T00:30:00Z",
  );
  assert.throws(() => check([manual]), /can publish from 2026-10-19 18:00 UTC/);
  assert.doesNotThrow(() => check([manual], new Date("2026-10-19T20:00:00Z")));
  // The release owner can allow another nightly in the same nightly day. The platform rule still holds.
  const extra = (platforms) =>
    checkDesktopReleasePublication({
      channel: "nightly",
      platforms,
      releases: [lastNight, manual],
      extraNightly: true,
      now,
    });
  assert.doesNotThrow(() => extra("windows-linux"));
  assert.throws(() => extra("windows"), /A nightly publishes every platform/);
  const morning = publishedRelease(
    "v0.1.1-nightly.20261026.152.1",
    ["nightly.yml", "nightly-linux.yml"],
    "2026-10-26T07:00:00Z",
  );
  assert.doesNotThrow(() => check([morning], new Date("2026-10-26T20:00:00Z")));
  const beforeTurn = publishedRelease(
    "v0.1.1-nightly.20261019.39.1",
    ["nightly.yml"],
    "2026-10-19T17:59:00Z",
  );
  assert.throws(
    () => check([beforeTurn], new Date("2026-10-19T17:59:59Z")),
    /can publish from 2026-10-19 18:00 UTC/,
  );
  assert.doesNotThrow(() => check([beforeTurn], new Date("2026-10-19T18:00:00Z")));
  const atTurn = publishedRelease(
    "v0.1.1-nightly.20261019.40.1",
    ["nightly.yml"],
    "2026-10-19T18:00:00Z",
  );
  assert.throws(
    () => check([atTurn], new Date("2026-10-20T17:59:59Z")),
    /can publish from 2026-10-20 18:00 UTC/,
  );
  // A draft never reached an updater, and earlier nightly days and stable releases do not count.
  assert.doesNotThrow(() =>
    check([
      draftRelease("v0.1.1-nightly.20261019.39.1", ["nightly.yml"]),
      publishedRelease(
        "v0.1.1-nightly.20261018.36.1",
        ["nightly.yml", "nightly-linux.yml"],
        "2026-10-18T17:59:59Z",
      ),
      publishedRelease("v0.1.0", ["latest.yml"], "2026-10-19T08:00:00Z"),
    ]),
  );
});

test("publication history fails closed on incomplete input", () => {
  for (const releases of [
    null,
    {},
    [{}],
    [{ draft: false, assets: [] }],
    [{ draft: false, tag_name: "v0.1.0", assets: [] }],
    [{ draft: false, tag_name: "v0.1.0", published_at: "2026-10-18T10:00:00Z", assets: [{}] }],
    [[[]]],
  ]) {
    for (const channel of ["nightly", "latest"]) {
      assert.throws(
        () => checkDesktopReleasePublication({ channel, platforms: "windows-linux", releases }),
        /Release history/,
      );
    }
  }
});

test("release metadata requires a real commit sha", async () => {
  const root = await fixtureRoot("0.1.0");
  const previousSha = process.env.GITHUB_SHA;
  delete process.env.GITHUB_SHA;
  try {
    await assert.rejects(
      () =>
        resolveDesktopRelease({
          root,
          channel: "nightly",
          date: "20260621",
          runNumber: 12,
          runAttempt: 2,
        }),
      /Commit SHA is required/,
    );
  } finally {
    if (previousSha === undefined) delete process.env.GITHUB_SHA;
    else process.env.GITHUB_SHA = previousSha;
  }
});

test("mock update server serves files and blocks traversal/directory-link escapes", async () => {
  const root = await mkdtemp(join(tmpdir(), "dohc-update-server-"));
  const outside = await mkdtemp(join(tmpdir(), "dohc-outside-"));
  await writeFile(join(root, "latest.yml"), "version: 0.1.0\n");
  await writeFile(join(outside, "secret.txt"), "nope");
  await symlink(
    outside,
    join(root, "outside-link"),
    process.platform === "win32" ? "junction" : "dir",
  );

  assert.ok(await resolveServablePath(root, "/latest.yml"));
  assert.equal(await resolveServablePath(root, "/../secret.txt"), null);
  assert.equal(await resolveServablePath(root, "/latest%00.yml"), null);
  assert.equal(await resolveServablePath(root, "/outside-link/secret.txt"), null);

  const server = await createMockUpdateServer({ root });
  try {
    const ok = await fetch(`${server.url}/latest.yml`);
    const escaped = await fetch(`${server.url}/../secret.txt`);
    const linked = await fetch(`${server.url}/outside-link/secret.txt`);
    const nul = await fetch(`${server.url}/latest%00.yml`);
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get("content-type") ?? "", /^text\/yaml/);
    assert.equal(await ok.text(), "version: 0.1.0\n");
    assert.equal(escaped.status, 404);
    assert.equal(linked.status, 404);
    assert.equal(nul.status, 404);
  } finally {
    await server.close();
  }
});

// The release workflow runs these commands from the repository root on every
// runner, Windows included. Run them the same way so a script that exits
// without doing its work fails here.

// Node resolves links in the entry path before it sets import.meta.url, so a
// guard that compares that URL with argv[1] fails in a checkout reached
// through a junction or symlink, such as a runner's work directory or /var on
// macOS.

const releaseWorkflowSource = await readFile(
  new URL("../.github/workflows/desktop-release.yml", import.meta.url),
  "utf8",
);
const releaseWorkflow = load(releaseWorkflowSource);

// A Windows checkout can have CRLF line endings, and an edit can drop the final newline.

function releaseStep(job, command) {
  const step = job.steps.find(
    (candidate) => candidate.run?.includes(command) || candidate.uses?.startsWith(command),
  );
  assert.ok(step, `release job runs ${command}`);
  return step;
}

function workflowValues(value) {
  if (Array.isArray(value)) return value.flatMap(workflowValues);
  if (value && typeof value === "object") return Object.values(value).flatMap(workflowValues);
  return [value];
}

function releaseExpression(expression, needs, secrets = {}, inputs = {}, matrix = {}) {
  // These release guards use string comparisons and operators shared by Actions and JavaScript.
  assert.match(expression, /^\$\{\{[\s\S]*\}\}$/u);
  return Function(
    "needs",
    "secrets",
    "inputs",
    "matrix",
    `return (${expression.slice(3, -2)});`,
  )(needs, secrets, inputs, matrix);
}

test("desktop releases start only by dispatch, use pinned GitHub images, and preserve unsigned package smoke", () => {
  const { jobs } = releaseWorkflow;
  assert.deepEqual(
    Object.keys(releaseWorkflow.on),
    ["workflow_dispatch"],
    "only a dispatch can start a release",
  );
  assert.equal(
    releaseWorkflow.concurrency["cancel-in-progress"],
    false,
    "a publish in progress must finish",
  );
  assert.equal(releaseWorkflow.permissions.contents, "read");
  assert.equal(jobs.preflight.if, "github.ref == 'refs/heads/main'");
  for (const job of [jobs.build, jobs.publish]) assert.equal(job.environment, "desktop-release");

  assert.equal(jobs.build["runs-on"], "${{ matrix.runner }}");
  assert.equal(
    jobs.build.strategy.matrix.include,
    "${{ fromJSON(needs.preflight.outputs.matrix) }}",
  );
  assert.equal(
    jobs.build.strategy["max-parallel"],
    undefined,
    "platform builds can run in parallel",
  );
  const dispatchPlatforms = releaseWorkflow.on.workflow_dispatch.inputs.platforms.options;
  // GitHub's images lack the pinned Rust, and qa:prepare reads rustc without installing it.
  for (const [job, firstRustStep] of [
    [jobs.preflight, "Prepare desktop and native test engine"],
    [jobs.build, "Build workspace engine"],
  ]) {
    const toolchain = job.steps.findIndex((step) => step.name === "Rust toolchain");
    assert.ok(
      toolchain >= 0 && toolchain < job.steps.findIndex((step) => step.name === firstRustStep),
      `${firstRustStep} has the pinned Rust`,
    );
    assert.equal(job.steps[toolchain].if, undefined);
    assert.match(
      job.steps[toolchain].run,
      /rustup show active-toolchain \|\| rustup toolchain install/,
    );
    // GitHub's Windows TEMP is a short 8.3 path; every later step uses the runner's own temp folder.
    const temp = job.steps.findIndex((step) => step.name === "Use the runner's temp folder");
    assert.ok(
      temp >= 0 && temp < job.steps.findIndex((step) => step.name === "Install"),
      "TEMP is set before anything runs",
    );
    assert.equal(job.steps[temp].if, "runner.os == 'Windows'");
    assert.match(job.steps[temp].run, /TEMP=\$RUNNER_TEMP[\s\S]*TMP=\$RUNNER_TEMP/);
  }
  const hostedImage = (platforms) => (platforms === "linux" ? "ubuntu-24.04" : "windows-2025");
  for (const platforms of dispatchPlatforms) {
    assert.deepEqual(
      desktopReleaseTargets(platforms).map((target) => target.runner),
      (platforms === "windows-linux" ? ["windows", "linux"] : [platforms]).map(hostedImage),
    );
  }
  assert.deepEqual(
    dispatchPlatforms.map((platforms) =>
      releaseExpression(jobs.preflight["runs-on"], {}, {}, { platforms }),
    ),
    dispatchPlatforms.map(hostedImage),
    "preflight runs on Linux only for a Linux dispatch",
  );
  for (const job of [jobs["unused-version"], jobs.publish])
    assert.equal(job["runs-on"], "ubuntu-24.04");

  // Desktop tests need the built runtime exports and the PR gate's full
  // preparation, which stages the Markdown reader beside the native engine.
  // The PR gate's runner runs the package's unit and script tests with its retries.
  const preflightOrder = (step) => jobs.preflight.steps.indexOf(step);
  const desktopTests = releaseStep(
    jobs.preflight,
    "node scripts/verification/js-tests.mjs --prepared --package @dohc/desktop",
  );
  for (const prepare of ["pnpm --filter @dohc/app-backend-runtime build", "pnpm qa:prepare"]) {
    assert.ok(
      preflightOrder(releaseStep(jobs.preflight, prepare)) < preflightOrder(desktopTests),
      `desktop tests run after ${prepare}`,
    );
  }
  assert.equal(
    releaseStep(jobs.preflight, "pnpm qa:prepare").run,
    "pnpm qa:prepare",
    "preflight prepares the desktop, not only the engine",
  );
  assert.equal(desktopTests.env.DOHC_REQUIRE_ENGINE_E2E, "1");

  assert.ok([jobs["unused-version"].needs].flat().includes("preflight"));
  assert.equal(jobs["unused-version"].permissions.contents, "write");
  // Publishing checks the release history: a nightly ships every workflow platform at
  // most once a nightly day, and a channel keeps every platform it has published. The check
  // runs before packaging, and again in Publish, because a run can publish after the nightly day turns.
  const rulesBeforePackaging = releaseStep(
    jobs["unused-version"],
    "check-desktop-release-publication.mjs",
  );
  const rulesBeforePublishing = releaseStep(jobs.publish, "check-desktop-release-publication.mjs");
  assert.equal(rulesBeforePackaging.if, "needs.preflight.outputs.dry_run != 'true'");
  for (const publicationRules of [rulesBeforePackaging, rulesBeforePublishing]) {
    assert.match(publicationRules.run, /set -euo pipefail/);
    assert.match(publicationRules.run, /gh api --paginate/);
    assert.match(publicationRules.run, /\{draft, tag_name, published_at, assets: /);
    assert.match(publicationRules.run, /--releases release-history\.jsonl/);
    assert.equal(
      publicationRules.env.RELEASE_CHANNEL,
      "${{ needs.preflight.outputs.release_channel }}",
    );
    assert.equal(publicationRules.env.RELEASE_PLATFORMS, "${{ inputs.platforms }}");
    assert.equal(publicationRules.env.RELEASE_EXTRA_NIGHTLY, "${{ inputs.extra_nightly }}");
    assert.match(publicationRules.run, /--extra-nightly "\$RELEASE_EXTRA_NIGHTLY"/);
  }
  assert.equal(releaseWorkflow.on.workflow_dispatch.inputs.extra_nightly.default, false);
  assert.ok(
    jobs.publish.steps.indexOf(rulesBeforePublishing) <
      jobs.publish.steps.indexOf(releaseStep(jobs.publish, "softprops/action-gh-release@")),
    "Publish checks the rules before it creates the release",
  );
  assert.equal(releaseWorkflow.on.workflow_dispatch.inputs.platforms.default, "windows-linux");
  // Both steps list releases, so the refusal is found by its tag lookup.
  const refuseUsedVersion = releaseStep(jobs["unused-version"], "git/matching-refs/tags/").run;
  assert.match(refuseUsedVersion, /repos\/\$\{GITHUB_REPOSITORY\}\/releases\?per_page=100/);
  assert.match(refuseUsedVersion, /select\(\.tag_name == env\.TAG\)/);
  assert.match(refuseUsedVersion, /git\/matching-refs\/tags\/\$\{TAG\}/);
  for (const found of [/== \*published\*/, /== \*draft\*/, /-n "\$tag"/])
    assert.match(refuseUsedVersion, found);
  assert.ok(
    [jobs.build.needs].flat().includes("unused-version"),
    "packaging waits for the version check",
  );

  const createRelease = releaseStep(jobs.publish, "softprops/action-gh-release@");
  assert.ok([jobs.publish.needs].flat().includes("build"), "publishing waits for packaging");
  assert.equal(createRelease.id, "draft");
  assert.equal(createRelease.with.draft, true);
  assert.equal(createRelease.with.target_commitish, "${{ github.sha }}");
  const lastPublishStep = jobs.publish.steps.at(-1);
  assert.equal(lastPublishStep.env.RELEASE_ID, "${{ steps.draft.outputs.id }}");
  assert.match(lastPublishStep.run, /-F draft=false/);
  for (const dryRun of ["true", "false"]) {
    assert.equal(
      releaseExpression(jobs.publish.if, { preflight: { outputs: { dry_run: dryRun } } }),
      dryRun === "false",
    );
  }

  const packageSteps = Object.values(jobs)
    .flatMap((job) => job.steps)
    .filter((step) => step.run?.includes("electron-builder"));
  assert.equal(packageSteps.length, 1, "every electron-builder path is covered");
  const packageDesktop = releaseStep(jobs.build, "electron-builder");
  assert.equal(packageSteps[0], packageDesktop);
  assert.match(
    packageDesktop.run,
    /builder_args=\(--publish never/,
    "packaging cannot publish directly",
  );
  assert.match(
    packageDesktop.run,
    /builder_args\+=\(-c\.forceCodeSigning=true\)/,
    "required signing must fail without an identity",
  );
  assert.match(
    packageDesktop.run,
    /CSC_IDENTITY_AUTO_DISCOVERY=false/,
    "unsigned runs disable signing discovery",
  );
  releaseStep(jobs.build, "verify-desktop-release-artifacts.mjs");
  const fuseSmoke = releaseStep(jobs.build, "smoke:fuses:desktop");
  assert.equal(fuseSmoke.if, "runner.os == 'Linux'");
  assert.equal(fuseSmoke.env.DOHC_E2E_NO_CHROMIUM_SANDBOX, "1");
  assert.equal(fuseSmoke.run, "xvfb-run -a pnpm smoke:fuses:desktop");
  const windowsSmoke = releaseStep(
    jobs.build,
    "--binary apps/desktop/release/win-unpacked/dohc.exe",
  );
  assert.equal(windowsSmoke.if, "runner.os == 'Windows'");
  assert.match(windowsSmoke.run, /--package-commit '\$\{\{ github\.sha \}\}'/);
  const upload = releaseStep(jobs.build, "actions/upload-artifact@");
  const order = (step) => jobs.build.steps.indexOf(step);
  assert.ok(
    order(packageDesktop) < order(fuseSmoke),
    "the Linux fuse smoke boots the package electron-builder wrote",
  );
  for (const smoke of [fuseSmoke, windowsSmoke])
    assert.ok(order(smoke) < order(upload), "the packaged smoke runs before the upload");
  // Package smoke fails a required-signing Windows run without the certificate packaging uses.
  const packageSmoke = releaseStep(jobs.build, "smoke:package:desktop");
  assert.equal(
    packageSmoke.env.WIN_CSC_LINK,
    packageDesktop.env.WIN_CSC_LINK,
    "Package smoke sees the certificate that packaging uses",
  );

  // The Mac release command builds macOS with this Mac's keychain, so the
  // workflow holds no macOS target, job, or credential.
  assert.doesNotMatch(
    releaseWorkflowSource,
    /secrets\.(MACOS|APPLE)_|== 'macOS'|mac\.identity|mac-arm64/u,
    "the workflow builds no macOS package",
  );
  const secretExpressions = workflowValues(releaseWorkflow).filter(
    (value) => typeof value === "string" && value.includes("secrets."),
  );
  assert.ok(secretExpressions.length > 0, "the workflow still declares release secrets");
  for (const expression of secretExpressions) {
    const secrets = Object.fromEntries(
      [...expression.matchAll(/secrets\.(\w+)/gu)].map(([, name]) => [name, `configured-${name}`]),
    );
    const owner = /secrets\.WIN_/u.test(expression) ? "Windows" : null;
    for (const target of desktopReleaseTargets("windows-linux")) {
      const matrix = { os: target.os };
      assert.equal(
        releaseExpression(
          expression,
          { preflight: { outputs: { dry_run: "true" } } },
          secrets,
          {},
          matrix,
        ),
        "",
        "dry runs receive no release secrets",
      );
      const published = releaseExpression(
        expression,
        { preflight: { outputs: { dry_run: "false" } } },
        secrets,
        {},
        matrix,
      );
      if (owner && target.os !== owner)
        assert.equal(published, "", `${target.label} receives no ${owner} signing secret`);
      else assert.ok(published, `${target.label} publishing can use configured secrets`);
    }
  }
});

test("the upgrade check opens the newest published release across channels, and only legacy releases skip it", () => {
  const release = (
    tag_name,
    published_at,
    names = [`dohc-${tag_name}-linux-x86_64.AppImage`],
    draft = false,
  ) => ({ tag_name, published_at, draft, assets: names.map((name) => ({ name })) });
  const older = release("v0.1.2-nightly.20261017.40.1", "2026-10-17T04:00:00Z");
  const newer = release("v0.1.2-nightly.20261018.41.1", "2026-10-18T04:00:00Z");
  const stable = release("v0.2.0", "2026-10-19T04:00:00Z");
  const draft = release("v0.2.1", "2026-10-19T05:00:00Z", undefined, true);
  assert.deepEqual(
    selectUpgradeNightly([older, newer, stable, draft]),
    { tag: stable.tag_name },
    "drafts are skipped and a newer numbered release beats an older nightly",
  );
  assert.deepEqual(selectUpgradeNightly([older, newer]), { tag: newer.tag_name });
  assert.match(selectUpgradeNightly([draft]).notice, /No release is published yet/u);
  assert.equal(selectUpgradeNightly([]).tag, null);
  assert.deepEqual(LEGACY_NIGHTLIES, ["v0.1.1-nightly.20260622.15.1"]);
  const legacy = release(LEGACY_NIGHTLIES[0], "2026-06-22T09:42:56Z");
  assert.equal(
    selectUpgradeNightly([legacy]).tag,
    null,
    "a release from before the packaged engine skips the check",
  );
  assert.equal(
    selectUpgradeNightly([legacy, older]).tag,
    older.tag_name,
    "a later release replaces the legacy one",
  );
  const windowsOnly = release("v0.2.0", "2026-10-19T06:00:00Z", ["dohc-setup.exe"]);
  assert.throws(
    () => selectUpgradeNightly([older, windowsOnly]),
    /v0\.2\.0, the newest published release, has no Linux AppImage/u,
  );
  assert.throws(
    () => selectUpgradeNightly([{ ...older, published_at: null }]),
    /no publication time/u,
  );
});

test("desktop release defaults to latest and requires Windows signing from 1.0.0 onward", () => {
  assert.equal(releaseWorkflow.on.workflow_dispatch.inputs.channel.default, "latest");
  const signing = releaseWorkflow.jobs.build.steps.find((step) => step.id === "signing");
  assert.ok(signing, "signing resolution step exists");
  assert.equal(signing.env.RELEASE_VERSION, "${{ needs.preflight.outputs.version }}");
  assert.match(
    signing.run,
    /elif \[\[ "\$RELEASE_CHANNEL" == "latest" && "\$RELEASE_VERSION" != 0\.\* \]\]; then\n\s+require=1/u,
    "1.0.0 and later on latest require Windows signing",
  );
  assert.match(
    signing.run,
    /elif \[\[ "\$has_credentials" == "1" \]\]; then\n\s+require=1/u,
    "0.x releases still sign Windows when WIN_CSC_LINK is configured",
  );
});

test("desktop release stages the Rust engine and Collection compiler for the packaged architecture", async () => {
  const root = await mkdtemp(join(tmpdir(), "dohc-engine-cross-build-"));
  const scriptDir = join(root, "apps/desktop/scripts");
  await mkdir(scriptDir, { recursive: true });
  const sourceScript = join(process.cwd(), "apps/desktop/scripts/build-workspace-engine.mjs");
  const copiedScript = join(scriptDir, "build-workspace-engine.mjs");
  await writeFile(copiedScript, await readFile(sourceScript, "utf8"));
  await mkdir(join(root, "scripts/verification"), { recursive: true });
  await writeFile(
    join(root, "scripts/verification/process.mjs"),
    await readFile(join(process.cwd(), "scripts/verification/process.mjs"), "utf8"),
  );
  await mkdir(join(root, "tools/rust-engine-program"), { recursive: true });
  await writeFile(
    join(root, "tools/rust-engine-program/git-read.mjs"),
    await readFile(join(process.cwd(), "tools/rust-engine-program/git-read.mjs"), "utf8"),
  );

  const buildModule = await import(`${pathToFileURL(copiedScript).href}?test=${Date.now()}`);
  assert.equal(typeof buildModule.buildWorkspaceEngine, "function");

  const target =
    process.platform === "darwin" && process.arch === "arm64"
      ? "x86_64-apple-darwin"
      : "aarch64-apple-darwin";
  const cargoCalls = [];
  await buildModule.buildWorkspaceEngine({
    repoRoot: root,
    desktopDir: join(root, "apps/desktop"),
    platform: "darwin",
    target,
    runCargo(command, args, options) {
      cargoCalls.push({ command, args, cwd: options.cwd });
      const output = join(root, "target", target, "release", "dohc-workspace-engine");
      mkdirSync(join(root, "target", target, "release"), { recursive: true });
      writeFileSync(output, "target fixture");
      return { code: 0, stdout: "", stderr: "" };
    },
  });

  assert.deepEqual(cargoCalls, [
    {
      command: "cargo",
      args: ["build", "--release", "--bin", "dohc-workspace-engine", "--target", target],
      cwd: root,
    },
  ]);
  assert.equal(
    await readFile(
      join(root, "apps/desktop/resources/workspace-engine/dohc-workspace-engine"),
      "utf8",
    ),
    "target fixture",
  );

  const mismatchRepoRoot = join(root, "mismatch");
  const mismatchDesktopDir = join(mismatchRepoRoot, "apps/desktop");
  await assert.rejects(
    () =>
      buildModule.buildWorkspaceEngine({
        repoRoot: mismatchRepoRoot,
        desktopDir: mismatchDesktopDir,
        platform: "darwin",
        target,
        runCargo() {
          const hostOutput = join(mismatchRepoRoot, "target", "release", "dohc-workspace-engine");
          mkdirSync(join(mismatchRepoRoot, "target", "release"), {
            recursive: true,
          });
          writeFileSync(hostOutput, "host fixture");
          return { code: 0, stdout: "", stderr: "" };
        },
      }),
    new RegExp(`for target ${target} is missing`),
  );
  assert.equal(
    existsSync(join(mismatchDesktopDir, "resources/workspace-engine/dohc-workspace-engine")),
    false,
  );

  const build = releaseWorkflow.jobs.build;
  assert.equal(
    build.strategy.matrix.include,
    "${{ fromJSON(needs.preflight.outputs.matrix) }}",
    "preflight selects the package matrix",
  );
  assert.deepEqual(
    desktopReleaseTargets("windows-linux")
      .map(({ artifact_platform, arch, target }) => [artifact_platform, arch, target])
      .sort(),
    [
      ["win", "x64", "x86_64-pc-windows-msvc"],
      ["linux", "x64", "x86_64-unknown-linux-gnu"],
    ].sort(),
  );
  const engineCommand = releaseStep(build, "build:engine").run.match(
    /^\s*pnpm --filter @dohc\/desktop run build:engine (.+)$/m,
  );
  assert.ok(engineCommand, "the workflow builds the selected Rust target");
  const engineArgs = engineCommand[1].replace('"${{ matrix.target }}"', target).trim().split(/\s+/);
  assert.equal(buildModule.parseTargetArgument(engineArgs), target);
  // Each target packages on a runner of its own architecture, so the install
  // needs no --cpu and packaging checks the compiler the desktop build staged.
  const installs = build.steps.filter((step) => /\bpnpm (install|i)\b/.test(step.run ?? ""));
  assert.deepEqual(
    installs.map((step) => step.run),
    ["pnpm install --frozen-lockfile"],
  );
  assert.ok(
    !build.steps.some((step) => step.run?.includes("stage-app-compiler.mjs")),
    "the desktop build stages the compiler",
  );
  const order = (step) => build.steps.indexOf(step);
  assert.ok(
    order(releaseStep(build, "pnpm build:desktop")) < order(releaseStep(build, "electron-builder")),
    "packaging checks the staged compiler",
  );
});

const SOURCE_MAP_ENV = {
  DOHC_POSTHOG_KEY: "phc_abcdefghij0123456789",
  POSTHOG_CLI_API_KEY: "phx_fixture",
  POSTHOG_CLI_PROJECT_ID: "42",
  DESKTOP_VERSION: "0.1.1-nightly.20260621.2.1",
  DOHC_DESKTOP_DIST: "win-x64",
};
const CHUNK_ID = "0192f5b8-7c3a-5e1d-9a2b-3c4d5e6f7a8b";

async function builtDist({ injected }) {
  const root = await mkdtemp(join(tmpdir(), "dohc-source-maps-"));
  const trailer = injected ? `\n//# chunkId=${CHUNK_ID}` : "";
  for (const file of [
    "main/app.js",
    "main/chunks/posthogErrors-Ab12.js",
    "renderer/assets/index-Cd34.js",
  ]) {
    await mkdir(join(root, file, ".."), { recursive: true });
    await writeFile(join(root, file), `console.log(1);\n${trailer}`);
    await writeFile(join(root, `${file}.map`), "{}");
  }
  // A file without a source map is not code the reports name.
  await writeFile(join(root, "renderer/assets/worker-copy.js"), "console.log(2);\n");
  return [join(root, "main"), join(root, "renderer")];
}

const CLI_RELEASE = "https://github.com/PostHog/posthog/releases/download/posthog-cli/v0.18.10";

/** A tiny CLI archive, its pin, and a download that serves it. */
async function cliArchive() {
  const root = await mkdtemp(join(tmpdir(), "dohc-posthog-cli-fixture-"));
  await mkdir(join(root, "posthog-cli-fixture"));
  await writeFile(join(root, "posthog-cli-fixture", "posthog-cli"), "fixture cli");
  const name = "posthog-cli-fixture.tar.gz";
  await promisify(execFile)(TAR, ["-czf", join(root, name), "-C", root, "posthog-cli-fixture"]);
  const bytes = await readFile(join(root, name));
  const downloads = [];
  return {
    archive: {
      name,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      binary: "posthog-cli-fixture/posthog-cli",
    },
    bytes,
    downloads,
    download: async (url) => {
      downloads.push(url);
      return new Response(bytes);
    },
  };
}

test("the source map upload refuses an archive that does not match its pin before it unpacks or runs it", async () => {
  const cli = await cliArchive();
  const directories = await builtDist({ injected: true });
  const spawn = () => assert.fail("the CLI must not run");
  const tampered = Buffer.concat([cli.bytes, Buffer.from("x")]);
  const tamperedHash = createHash("sha256").update(tampered).digest("hex");
  await assert.rejects(
    uploadSourceMaps(SOURCE_MAP_ENV, {
      archive: cli.archive,
      download: async () => new Response(tampered),
      spawn,
      directories,
    }),
    (error) =>
      error.message ===
      `posthog-cli-fixture.tar.gz has SHA-256 ${tamperedHash}, not the pinned ${cli.archive.sha256}.`,
  );
  await assert.rejects(
    uploadSourceMaps(SOURCE_MAP_ENV, {
      archive: cli.archive,
      download: async () => new Response("Not Found", { status: 404 }),
      spawn,
      directories,
    }),
    (error) =>
      error.message ===
      `Downloading ${CLI_RELEASE}/posthog-cli-fixture.tar.gz failed with HTTP 404.`,
  );
  const download = () => assert.fail("nothing downloads");
  await uploadSourceMaps({ DOHC_POSTHOG_KEY: "" }, { download, spawn });
  await assert.rejects(
    uploadSourceMaps({ ...SOURCE_MAP_ENV, POSTHOG_CLI_PROJECT_ID: "" }, { download, spawn }),
    /POSTHOG_CLI_PROJECT_ID is empty/,
  );
});

test("the installer leaves out every source map", async () => {
  const builder = load(
    await readFile(new URL("../apps/desktop/electron-builder.yml", import.meta.url), "utf8"),
  );
  assert.ok(builder.files.includes("dist/**"));
  assert.ok(builder.files.includes("!dist/**/*.map"));
});
// Writes the update manifest fields the verifier reads, as electron-builder lays them out.
function updateManifest({ version, files, path, sha512 }) {
  const quote = JSON.stringify;
  return [
    `version: ${quote(version)}`,
    "files:",
    ...files.flatMap((file) => [
      `  - url: ${quote(file.url)}`,
      `    sha512: ${quote(file.sha512)}`,
      `    size: ${file.size}`,
    ]),
    `path: ${quote(path)}`,
    `sha512: ${quote(sha512)}`,
    "",
  ].join("\n");
}

async function artifactFixture(platform = "win", arch = "x64") {
  const directory = await mkdtemp(join(tmpdir(), "dohc-artifact-test-"));
  const version = "0.1.0";
  const extension = platform === "win" ? "exe" : platform === "mac" ? "zip" : "AppImage";
  const artifactArch = platform === "linux" && arch === "x64" ? "x86_64" : arch;
  const name = `dohc-${version}-${platform}-${artifactArch}.${extension}`;
  const bytes = Buffer.from("packaged artifact fixture");
  const sha512 = createHash("sha512").update(bytes).digest("base64");
  await writeFile(join(directory, name), bytes);
  if (platform === "mac")
    await writeFile(join(directory, `dohc-${version}-mac-${arch}.dmg`), "dmg fixture");
  const files = [{ url: name, sha512, size: bytes.length }];
  // electron-builder lists every Linux package in one manifest, the .deb under amd64.
  if (platform === "linux") {
    for (const packageName of [
      `dohc-${version}-linux-amd64.deb`,
      `dohc-${version}-linux-x86_64.rpm`,
    ]) {
      const bytes = Buffer.from(`${packageName} fixture`);
      await writeFile(join(directory, packageName), bytes);
      files.push({
        url: packageName,
        sha512: createHash("sha512").update(bytes).digest("base64"),
        size: bytes.length,
      });
    }
  }
  const manifest = { version, files, path: name, sha512 };
  const manifestPath = join(directory, `latest${platform === "win" ? "" : `-${platform}`}.yml`);
  await writeFile(manifestPath, updateManifest(manifest));
  return {
    options: { directory, platform, arch, version, channel: "latest" },
    name,
    manifest,
    manifestPath,
  };
}

test("release verification hashes distributable files for each configured platform", async () => {
  for (const [platform, arch] of [
    ["win", "x64"],
    ["linux", "x64"],
    ["mac", "arm64"],
  ]) {
    const { options } = await artifactFixture(platform, arch);
    const result = await verifyDesktopReleaseArtifacts(options);
    assert.equal(result.status, "passed");
    assert.equal(result.artifacts.length, { win: 1, mac: 2, linux: 3 }[platform]);
    assert.ok(result.excludes.includes("installation"));
  }
  // A Linux manifest that leaves out a package strands every install of that package on its version.
  for (const [left, missing] of [
    [
      "dohc-0.1.0-linux-amd64.deb",
      /does not list the x64 update artifact: dohc-0\.1\.0-linux-amd64\.deb/,
    ],
    [
      "dohc-0.1.0-linux-x86_64.rpm",
      /does not list the x64 update artifact: dohc-0\.1\.0-linux-x86_64\.rpm/,
    ],
  ]) {
    const linux = await artifactFixture("linux", "x64");
    await writeFile(
      linux.manifestPath,
      updateManifest({
        ...linux.manifest,
        files: linux.manifest.files.filter((file) => file.url !== left),
      }),
    );
    await assert.rejects(verifyDesktopReleaseArtifacts(linux.options), missing);
  }
  const intel = await artifactFixture("mac", "x64");
  await assert.rejects(
    verifyDesktopReleaseArtifacts(intel.options),
    /Unsupported release target: mac-x64/,
  );
});

test("release verification rejects changed bytes, version, and legacy updater metadata", async () => {
  const { options, name, manifest, manifestPath } = await artifactFixture();
  await assert.rejects(
    verifyDesktopReleaseArtifacts({ ...options, version: "0.2.0" }),
    /Manifest version/,
  );
  await writeFile(manifestPath, updateManifest({ ...manifest, sha512: "incorrect" }));
  await assert.rejects(verifyDesktopReleaseArtifacts(options), /Manifest path and SHA-512/);
  await writeFile(manifestPath, updateManifest(manifest));
  await writeFile(join(options.directory, name), "different package bytes!");
  await assert.rejects(verifyDesktopReleaseArtifacts(options), /size or SHA-512/);
});

test("release verification rejects artifact paths outside the release directory", async () => {
  const { options, name, manifest, manifestPath } = await artifactFixture();
  for (const url of ["../outside.exe", "https://example.com/installer.exe", "..%2Foutside.exe"]) {
    await writeFile(
      manifestPath,
      updateManifest({ ...manifest, files: [{ ...manifest.files[0], url }] }),
    );
    await assert.rejects(verifyDesktopReleaseArtifacts(options), /local filename/);
  }
  const outside = await mkdtemp(join(tmpdir(), "dohc-artifact-outside-"));
  await writeFile(join(outside, name), "outside");
  await rm(join(options.directory, name));
  // Containment must fail before the file-type check; Windows junctions need no symlink privilege.
  await symlink(
    outside,
    join(options.directory, name),
    process.platform === "win32" ? "junction" : "dir",
  );
  await writeFile(manifestPath, updateManifest(manifest));
  await assert.rejects(verifyDesktopReleaseArtifacts(options), /escapes its directory/);
});

const RELEASE_COMMIT = "0123456789abcdef0123456789abcdef01234567";
const MAIN_COMMIT = "9".repeat(40);
const HEAD_COMMIT = "e".repeat(40);
const IDENTITY = "Developer ID Application: Example Maker (TEAM123456)";
const KEYCHAIN = "/Users/maker/Library/Keychains/dohc-release.keychain-db";
const NIGHTLY_TAG = "v0.1.1-nightly.20261019.42.1";
const PREFLIGHT_START = "2026-10-19T04:00:00Z";
const lines = (values) => values.map((value) => JSON.stringify(value)).join("\n") + "\n";
const publishJobs = (overrides = {}) => ({
  "gh api --paginate repos/dohchq/dohc/actions/runs/7/jobs": {
    stdout: lines([
      {
        name: "Preflight",
        conclusion: "success",
        run_attempt: 1,
        head_sha: RELEASE_COMMIT,
        started_at: PREFLIGHT_START,
      },
      {
        name: "Publish",
        conclusion: "success",
        run_attempt: 1,
        head_sha: RELEASE_COMMIT,
        ...overrides,
      },
    ]),
  },
});

// Answers the commands the Mac release preflight runs, by longest matching prefix.
function fakeMac(answers = {}) {
  const calls = [];
  const table = {
    "gh release view": {
      stdout: JSON.stringify({
        isDraft: false,
        isPrerelease: true,
        assets: [{ name: "nightly.yml" }, { name: "nightly-linux.yml" }],
      }),
    },
    "gh api repos/dohchq/dohc/commits/refs/tags/": { stdout: `${RELEASE_COMMIT}\n` },
    "gh api repos/dohchq/dohc/git/ref/heads/main": { stdout: `${MAIN_COMMIT}\n` },
    "gh api --paginate repos/dohchq/dohc/actions/workflows/desktop-release.yml/runs": {
      stdout: lines([{ id: 7, run_number: 42, event: "workflow_dispatch" }]),
    },
    ...publishJobs(),
    "gh api repos/dohchq/dohc/compare/": { stdout: "ahead\n" },
    "gh api repos/dohchq/dohc --jq .permissions.push": { stdout: "true\n" },
    "git rev-parse HEAD": { stdout: `${HEAD_COMMIT}\n` },
    "git status --porcelain": { stdout: "" },
    "security find-certificate -a -c Developer ID Application -Z": {
      stdout: `SHA-256 hash: ${"C".repeat(64)}\nSHA-1 hash: ${"A".repeat(40)}\nkeychain: "${KEYCHAIN}"\n`,
    },
    "security find-generic-password -a com.apple.gke.notary.tool.saved-creds.": { stdout: "" },
    "gh variable list": {
      stdout: JSON.stringify([
        { name: "DOHC_POSTHOG_KEY", value: "phc_abcdefghij0123456789" },
        { name: "POSTHOG_CLI_PROJECT_ID", value: "42" },
      ]),
    },
    "security find-generic-password -s dohc-posthog-cli-api-key": { stdout: "" },
    "security find-generic-password -s dohc-posthog-cli-api-key -w": { stdout: "phx_fixture\n" },
    "security find-generic-password -s dohc-release-keychain-password": {
      status: 44,
      stderr: "The specified item could not be found in the keychain.",
    },
    "security find-identity -v -p codesigning": {
      stdout: `  1) ${"A".repeat(40)} "${IDENTITY}"\n     1 valid identities found\n`,
    },
    "xcrun notarytool history --keychain-profile": { stdout: '{"history":[]}' },
    ...answers,
  };
  const run = (command, args) => {
    const line = [command, ...args].join(" ");
    calls.push(line);
    const prefix = Object.keys(table)
      .filter((candidate) => line.startsWith(candidate))
      .sort((a, b) => b.length - a.length)[0];
    if (!prefix) throw new Error(`The release ran an unexpected command: ${line}`);
    return { status: 0, stdout: "", stderr: "", ...table[prefix] };
  };
  return { run, calls };
}

const nightlyArgs = ["--version", NIGHTLY_TAG, "--channel", "nightly", "--keychain", KEYCHAIN];
const releaseWith = (assets, extra = {}) => ({
  "gh release view": {
    stdout: JSON.stringify({
      isDraft: false,
      isPrerelease: true,
      assets: assets.map((name) => ({ name })),
      ...extra,
    }),
  },
});
const macHost = (extra = {}) => ({
  platform: "darwin",
  arch: "arm64",
  keychainStatus: () => 2,
  ...extra,
});
const stableRelease = {
  ...releaseWith(["latest.yml"], { isPrerelease: false }),
  "gh api --paginate repos/dohchq/dohc/actions/workflows/desktop-release.yml/runs": {
    stdout: lines([{ id: 7, run_number: 3, event: "workflow_dispatch" }]),
  },
};

test("the Mac release preflight refuses another host, a release it cannot read, and a tag no dispatched run on main published", async () => {
  const preflight = (answers = {}, host = {}, args = nightlyArgs) =>
    preflightMacRelease(parseMacReleaseArgs(args), { run: fakeMac(answers).run, ...macHost(host) });
  for (const host of [{ arch: "x64" }, { platform: "linux" }]) {
    await assert.rejects(
      preflight({}, { ...host, run: () => assert.fail("no command runs on another host") }),
      /Apple silicon with arm64 Node/,
    );
  }
  await assert.rejects(
    preflight({ "gh release view": { status: 1, stderr: "release not found" } }),
    /has no release v0\.1\.1-nightly\.20261019\.42\.1: release not found/,
  );
  await assert.rejects(preflight(releaseWith([], { isDraft: true })), /still a draft/);
  await assert.rejects(
    preflight(releaseWith([], { isPrerelease: false })),
    /not on the nightly channel/,
  );
  await assert.rejects(
    preflight({}, {}, ["--version", NIGHTLY_TAG, "--channel", "latest"]),
    /not a latest version/,
  );
  const unpublished =
    /no dispatched Desktop Release run 42, attempt 1, published that commit from main/;
  // A run dispatched on a tag named main reports head_branch main, but skips Preflight and so Publish.
  await assert.rejects(preflight(publishJobs({ conclusion: "skipped" })), unpublished);
  await assert.rejects(
    preflight({
      "gh api --paginate repos/dohchq/dohc/actions/workflows/desktop-release.yml/runs": {
        stdout: lines([{ id: 7, run_number: 42, event: "push" }]),
      },
    }),
    unpublished,
  );
  await assert.rejects(
    preflight({
      "gh api --paginate repos/dohchq/dohc/actions/workflows/desktop-release.yml/runs": {
        stdout: lines([{ id: 7, run_number: 41, event: "workflow_dispatch" }]),
      },
    }),
    unpublished,
  );
  await assert.rejects(preflight(publishJobs({ run_attempt: 2 })), unpublished);
  await assert.rejects(preflight(publishJobs({ head_sha: "f".repeat(40) })), unpublished);
  await assert.rejects(
    preflight({ ...stableRelease, ...publishJobs({ conclusion: "skipped" }) }, {}, [
      "--version",
      "0.1.0",
      "--channel",
      "latest",
    ]),
    /no dispatched Desktop Release run published that commit from main/,
  );
  await assert.rejects(
    preflight({ [`gh api repos/dohchq/dohc/compare/${RELEASE_COMMIT}`]: { stdout: "diverged\n" } }),
    new RegExp(
      `${RELEASE_COMMIT}, the commit of ${NIGHTLY_TAG.replaceAll(".", "\\.")}, is not on main at ${MAIN_COMMIT}`,
    ),
  );
});

test("a new Mac release refuses a missing release keychain, or one without one certificate, the notarytool profile, or the PostHog key", async () => {
  const preflight = (answers = {}, host = {}, args = nightlyArgs) =>
    preflightMacRelease(parseMacReleaseArgs(args), { run: fakeMac(answers).run, ...macHost(host) });
  await assert.rejects(
    preflight({}, { keychainStatus: () => -25294 }),
    new RegExp(`release keychain ${KEYCHAIN} does not exist`),
  );
  const certificates = (count) => ({
    "security find-certificate -a -c Developer ID Application -Z": {
      stdout: `SHA-1 hash: ${"A".repeat(40)}\n`.repeat(count),
    },
  });
  for (const count of [0, 2])
    await assert.rejects(
      preflight(certificates(count)),
      new RegExp(`holds ${count} Developer ID Application certificates`),
    );
  await assert.rejects(
    preflight(
      {
        "security find-generic-password -a com.apple.gke.notary.tool.saved-creds.": { status: 44 },
      },
      {},
      [...nightlyArgs, "--keychain-profile", "other"],
    ),
    /no notarytool profile other/,
  );
  await assert.rejects(
    preflight({ "security find-generic-password -s dohc-posthog-cli-api-key": { status: 44 } }),
    /dohc-posthog-cli-api-key in the release keychain/,
  );
  const unreported = fakeMac({ "gh variable list": { stdout: "[]" } });
  await preflightMacRelease(parseMacReleaseArgs(nightlyArgs), {
    run: unreported.run,
    ...macHost(),
  });
  assert.ok(
    !unreported.calls.some((call) => call.startsWith("security find-generic-password -s")),
    "a release that reports nothing needs no PostHog key",
  );

  // A dry run builds unsigned and reports nothing, so a locked or missing keychain cannot stop it.
  const dry = fakeMac();
  const dryPlan = await preflightMacRelease(parseMacReleaseArgs([...nightlyArgs, "--dry-run"]), {
    run: dry.run,
    ...macHost({ keychainStatus: () => assert.fail("a dry run reads no keychain") }),
  });
  assert.deepEqual(signingEnvironment(dryPlan), { CSC_IDENTITY_AUTO_DISCOVERY: "false" });
  assert.ok(
    !dry.calls.some((call) => /^(security|xcrun|gh variable)/.test(call)),
    "a dry run reads no signing, notarization, or reporting credential",
  );
});

// The fake security is a POSIX shell script. The unlock it stands in for runs only on macOS.
test(
  "the saved password reaches security on its input, in a session of its own, and never in its arguments",
  { skip: process.platform === "win32" },
  async (t) => {
    const bin = await mkdtemp(join(tmpdir(), "dohc-security-"));
    const record = join(bin, "record");
    // A session leader's process group is its own process ID, and a new session has no terminal.
    await writeFile(
      join(bin, "security"),
      `#!/bin/sh
printf '%s\\n' "$*" > "${record}"
[ "$(ps -o pgid= -p $$ | tr -d ' ')" = "$$" ] && ! (true < /dev/tty) 2>/dev/null && echo own-session >> "${record}"
cat >> "${record}"
`,
      { mode: 0o755 },
    );
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    t.after(() => {
      process.env.PATH = path;
    });
    const password = 'pass "word" \\ %s';
    await unlockReleaseKeychain({ keychain: KEYCHAIN }, "Packaging", {
      keychainStatus: () => (existsSync(record) ? 7 : 2),
      run: () => ({
        status: 0,
        stdout: "",
        stderr: `password: 0x${Buffer.from(password).toString("hex").toUpperCase()}  "escaped"\n`,
      }),
      step: async () => assert.fail("nobody is asked for the password"),
      interactive: true,
      cancelled: () => false,
    });
    assert.equal(
      readFileSync(record, "utf8"),
      `unlock-keychain ${KEYCHAIN}\nown-session\n${password}\n`,
    );
  },
);

test("Mac packaging signs and notarizes only a real release, from the release keychain alone, and keeps the DMG out of the update manifest", () => {
  const real = electronBuilderArgs({ channel: "nightly", signs: true });
  const dry = electronBuilderArgs({ channel: "nightly", signs: false });
  for (const args of [real, dry]) {
    for (const arg of [
      "--mac",
      "--arm64",
      "-c.publish.channel=nightly",
      "-c.dmg.writeUpdateInfo=false",
    ])
      assert.ok(args.includes(arg), arg);
    assert.equal(args[args.indexOf("--publish") + 1], "never", "packaging cannot publish directly");
  }
  for (const arg of ["-c.forceCodeSigning=true", "-c.dmg.sign=true"]) {
    assert.ok(real.includes(arg), `a release passes ${arg}`);
    assert.ok(!dry.includes(arg), `a dry run leaves out ${arg}`);
  }
  assert.ok(dry.includes("-c.mac.identity=null"));
  assert.ok(!real.includes("-c.mac.identity=null"));

  const inherited = {
    PATH: "/usr/bin",
    CSC_LINK: "cert.p12",
    CSC_KEY_PASSWORD: "x",
    APPLE_ID: "a@b",
    APPLE_APP_SPECIFIC_PASSWORD: "x",
    APPLE_TEAM_ID: "T",
    WIN_CSC_LINK: "w",
    POSTHOG_CLI_API_KEY: "k",
    DOHC_POSTHOG_KEY: "phc",
    DOHC_SOURCE_MAPS_DRY_RUN: "true",
  };
  assert.deepEqual(releaseEnvironment(inherited, { CSC_NAME: "Example Maker (TEAM123456)" }), {
    PATH: "/usr/bin",
    CSC_NAME: "Example Maker (TEAM123456)",
  });

  const paths = { app: "/r/mac-arm64/dohc.app", dmg: "/r/dohc.dmg" };
  const line = ([command, args]) => [command, ...args].join(" ");
  assert.deepEqual(signatureChecks({ ...paths, signs: true }).map(line), [
    "codesign --verify --deep --strict --verbose=2 /r/mac-arm64/dohc.app",
    "spctl --assess --type execute --verbose=4 /r/mac-arm64/dohc.app",
    "xcrun stapler validate /r/mac-arm64/dohc.app",
    "xcrun stapler validate /r/dohc.dmg",
  ]);
  assert.deepEqual(signatureChecks({ ...paths, signs: false }).map(line), [
    "codesign --verify --deep --strict --verbose=2 /r/mac-arm64/dohc.app",
  ]);
});

// The four files a Mac release uploads, as electron-builder lays them out, and the plan that uploads them.

// Publishes with a release whose assets the queue gives, view by view, and records each upload.

test("a real Mac release locks the release keychain however it ends, reports a lock that fails, and a dry run leaves it alone", async () => {
  const keychain = join(
    await mkdtemp(join(tmpdir(), "dohc-keychain-")),
    "dohc-release.keychain-db",
  );
  await writeFile(keychain, "");
  const locker = (status) => {
    const calls = [];
    return {
      calls,
      run: (command, args) => {
        calls.push([command, ...args].join(" "));
        return { status, stdout: "", stderr: status ? "locking failed" : "" };
      },
    };
  };
  for (const dryRun of [false, true]) {
    const lock = locker(0);
    await assert.rejects(
      withReleaseKeychain(
        { dryRun, keychain },
        async () => {
          throw new Error("build failed");
        },
        lock.run,
      ),
      /build failed/,
    );
    assert.deepEqual(lock.calls, dryRun ? [] : [`security lock-keychain ${keychain}`]);
  }
  // A failed lock keeps the build's own error, and fails a run that otherwise succeeded.
  await assert.rejects(
    withReleaseKeychain(
      { dryRun: false, keychain },
      async () => {
        throw new Error("build failed");
      },
      locker(1).run,
    ),
    /^Error: build failed$/,
  );
  await assert.rejects(
    withReleaseKeychain({ dryRun: false, keychain }, async () => "uploaded", locker(1).run),
    /Could not lock the release keychain: locking failed\nLock it now with: security lock-keychain/,
  );
});

test("a real Mac release opens the release keychain only to check signing and to package, never while third-party code runs", async (t) => {
  const workRoot = await createTemporaryDirectory(join(tmpdir(), "dohc-mac-release-order-"));
  t.after(() => rm(workRoot, { recursive: true, force: true }));
  t.mock.property(process, "env", {
    ...process.env,
    DOHC_BUILD_SLOT_ROOT: join(workRoot, "slots"),
    DOHC_GATE_DISK_FLOOR_GB: "0",
  });
  const names = macFileNames("0.1.0", "latest");
  const checkout = join(workRoot, "v0.1.0", "checkout");
  const plan = {
    tag: "v0.1.0",
    version: "0.1.0",
    channel: "latest",
    repo: "dohchq/dohc",
    commit: RELEASE_COMMIT,
    buildCommit: RELEASE_COMMIT,
    names,
    workRoot,
    workDir: join(workRoot, "v0.1.0"),
    savedFiles: join(workRoot, "v0.1.0", "files"),
    state: { kind: "fresh" },
    signs: true,
    dryRun: false,
    rehearse: false,
    keychain: KEYCHAIN,
    keychainProfile: "dohc-notary",
    reporting: {
      DOHC_POSTHOG_KEY: "phc_abcdefghij0123456789",
      DOHC_POSTHOG_HOST: "",
      POSTHOG_CLI_PROJECT_ID: "42",
      POSTHOG_CLI_HOST: "",
    },
  };
  let open = false;
  const steps = [];
  const uploads = new Map();
  const asset = (path) => {
    const bytes = readFileSync(path);
    return {
      name: basename(path),
      state: "uploaded",
      size: bytes.length,
      digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    };
  };
  const step = async (command, args, env) => {
    const line = [command, ...args].join(" ");
    steps.push({ line, open, key: env?.POSTHOG_CLI_API_KEY });
    if (line === `security unlock-keychain ${KEYCHAIN}`) open = true;
    if (line.startsWith("git worktree add")) {
      mkdirSync(join(checkout, "apps/desktop"), { recursive: true });
      writeFileSync(
        join(checkout, "apps/desktop/package.json"),
        JSON.stringify({ name: "@dohc/desktop", version: "0.1.0" }),
      );
    }
    if (line.includes("exec electron-builder")) {
      const release = join(checkout, "apps/desktop/release");
      mkdirSync(join(release, "mac-arm64/dohc.app"), { recursive: true });
      for (const name of [names.zip, names.dmg, names.blockmap])
        writeFileSync(join(release, name), `${name} bytes`);
      const zip = readFileSync(join(release, names.zip));
      const sha512 = createHash("sha512").update(zip).digest("base64");
      writeFileSync(
        join(release, names.manifest),
        updateManifest({
          version: "0.1.0",
          files: [{ url: names.zip, sha512, size: zip.length }],
          path: names.zip,
          sha512,
        }),
      );
    }
    if (command === "gh" && args[1] === "upload")
      for (const path of args.slice(5)) uploads.set(basename(path), asset(path));
  };
  const run = (command, args) => {
    const line = [command, ...args].join(" ");
    steps.push({ line, open });
    if (line === `security lock-keychain ${KEYCHAIN}`) open = false;
    if (line.startsWith("gh release view"))
      return {
        status: 0,
        stderr: "",
        stdout: JSON.stringify({
          isDraft: false,
          isPrerelease: false,
          assets: [...uploads.values()],
        }),
      };
    if (line.startsWith("xcrun notarytool submit"))
      return { status: 0, stderr: "", stdout: JSON.stringify({ id: "1", status: "Accepted" }) };
    if (line.startsWith("git worktree") || line.startsWith("security lock-keychain"))
      return { status: 0, stderr: "", stdout: "" };
    return fakeMac().run(command, args);
  };
  await releaseMac(plan, {
    root: workRoot,
    run,
    step,
    keychainStatus: () => (open ? 7 : 2),
    interactive: true,
  });

  const at = (text) => steps.find((entry) => entry.line.includes(text));
  for (const text of [
    "pnpm install",
    "pnpm build:desktop",
    "run build:engine",
    "upload-desktop-source-maps.mjs",
    "smoke:package:desktop",
    "stapler staple",
    "smoke:fuses:desktop",
    "gh release upload",
  ]) {
    assert.equal(at(text).open, false, `${text} runs with the release keychain locked`);
  }
  for (const text of [
    "security find-identity",
    "xcrun notarytool history",
    "find-generic-password -s dohc-posthog-cli-api-key -w",
    "exec electron-builder",
    "xcrun notarytool submit",
  ]) {
    assert.equal(at(text).open, true, `${text} runs with the release keychain unlocked`);
  }
  assert.equal(
    steps.filter((entry) => entry.line === `security unlock-keychain ${KEYCHAIN}`).length,
    2,
    "one unlock checks signing, and one packages",
  );
  assert.equal(open, false, "the release keychain ends locked");
  assert.equal(
    at("upload-desktop-source-maps.mjs").key,
    "phx_fixture",
    "the source map upload sees the PostHog key",
  );
  assert.deepEqual(
    steps.filter((entry) => entry.key && !entry.line.includes("upload-desktop-source-maps.mjs")),
    [],
    "no other step sees the PostHog key",
  );
  assert.deepEqual([...uploads.keys()], [names.zip, names.dmg, names.blockmap, names.manifest]);
  assert.equal(existsSync(checkout), false, "the throwaway worktree is gone");
  assert.equal(existsSync(join(workRoot, "v0.1.0")), false, "a finished upload keeps no files");
});

// HOME moves the command's lock into a temporary directory, so the test never takes this Mac's real one.

test("release checkouts do not persist credentials", () => {
  for (const [name, job] of Object.entries(releaseWorkflow.jobs)) {
    const checkout = job.steps.find((step) => step.uses?.startsWith("actions/checkout@"));
    assert.ok(checkout, `${name} checks out the release commit`);
    assert.equal(checkout.with["persist-credentials"], false);
  }
});

const NIGHTLY_HEAD = "a".repeat(40);
const YESTERDAY = {
  tag: "v0.1.1-nightly.20261019.41.1",
  commit: "b".repeat(40),
  publishedAt: "2026-10-19T20:30:00Z",
  assets: ["nightly.yml", "nightly-linux.yml", "nightly-mac.yml"],
};
const TONIGHT = Date.parse("2026-10-20T20:00:00Z");

test("the nightly job dispatches only a new main that passed verification", () => {
  const night = {
    head: NIGHTLY_HEAD,
    verifiedHead: NIGHTLY_HEAD,
    lastNightly: YESTERDAY,
    now: TONIGHT,
  };
  assert.deepEqual(nightlyDecision(night), { kind: "dispatch" });
  assert.deepEqual(
    nightlyDecision({ ...night, lastNightly: null }),
    { kind: "dispatch" },
    "the first nightly needs no earlier one",
  );

  const quiet = nightlyDecision({ ...night, lastNightly: { ...YESTERDAY, commit: NIGHTLY_HEAD } });
  assert.deepEqual(
    [quiet.kind, quiet.report],
    ["skip", false],
    "a night with nothing new is not reported",
  );
  // A nightly published by hand before 18:00 UTC leaves tonight's to go ahead.
  assert.deepEqual(
    nightlyDecision({
      ...night,
      lastNightly: { ...YESTERDAY, publishedAt: "2026-10-20T01:00:00Z" },
    }),
    { kind: "dispatch" },
  );
  assert.deepEqual(
    nightlyDecision({
      ...night,
      now: Date.parse("2026-10-26T20:00:00Z"),
      lastNightly: { ...YESTERDAY, publishedAt: "2026-10-26T07:00:00Z" },
    }),
    { kind: "dispatch" },
    "on 26 October a nightly dispatched by hand published at about 07:00 UTC, and that evening's run still dispatches",
  );
  // One published after 18:00 UTC is tonight's, so main stays unpublished, and that is reported.
  const sameDay = nightlyDecision({
    ...night,
    lastNightly: { ...YESTERDAY, publishedAt: "2026-10-20T19:00:00Z" },
  });
  assert.deepEqual([sameDay.kind, sameDay.report], ["skip", true]);
  assert.equal(
    sameDay.reason,
    "v0.1.1-nightly.20261019.41.1 published at 2026-10-20 19:00 UTC, and one nightly publishes per nightly day, which starts at 18:00 UTC. main's head aaaaaaaaa stays unpublished until the next nightly, which can publish from 2026-10-21 18:00 UTC.",
  );

  const unverified = nightlyDecision({ ...night, verifiedHead: "c".repeat(40) });
  assert.deepEqual([unverified.kind, unverified.report], ["skip", true]);
  assert.match(
    unverified.reason,
    /has not passed on main's head aaaaaaaaa; its last pass is ccccccccc/,
  );
  assert.match(nightlyDecision({ ...night, verifiedHead: null }).reason, /has not passed/);

  // A dry run publishes nothing, so it skips publication and verification rules.
  assert.deepEqual(
    nightlyDecision({
      ...night,
      verifiedHead: null,
      lastNightly: { ...YESTERDAY, commit: NIGHTLY_HEAD },
      dryRun: true,
    }),
    { kind: "dispatch" },
  );
});

// Answers the commands the nightly job runs. The job's run is 9. Run 8 ran
// earlier, and run 10 is someone else's dispatch that starts at the same time.

// The launcher is a POSIX shell script. launchd runs it only on macOS.
