#!/usr/bin/env node
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { run as runProcess } from "../../../scripts/verification/process.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const defaultDesktopDir = resolve(scriptDir, "..");
const defaultRepoRoot = resolve(scriptDir, "../../..");

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function parseBuildArguments(args) {
  const unoptimized = args.at(-1) === "--unoptimized";
  const rest = unoptimized ? args.slice(0, -1) : args;
  if (rest.length === 0) return { target: undefined, unoptimized };
  if (
    rest.length !== 2 ||
    rest[0] !== "--target" ||
    !/^[A-Za-z0-9_]+(?:-[A-Za-z0-9_]+)+$/.test(rest[1])
  ) {
    throw new Error(
      "Usage: build-workspace-engine.mjs [--target <Rust target triple>] [--unoptimized]",
    );
  }
  return { target: rest[1], unoptimized };
}

/** The crates whose source is in this repository: the workspace's members and the vendored patches. */
async function repositoryCrates(repoRoot, env, runCargo) {
  const { stdout } = await runCargo("cargo", ["metadata", "--no-deps", "--format-version", "1"], {
    cwd: repoRoot,
    env,
    quietStdout: true,
  });
  const manifest = readFileSync(join(repoRoot, "Cargo.toml"), "utf8");
  return [
    ...JSON.parse(stdout).packages.map(({ name }) => name),
    ...[...manifest.matchAll(/^([\w-]+) = \{ path = "vendor\//gmu)].map(([, name]) => name),
  ];
}

/**
 * Builds the engine that ships, and stages it for packaging. `unoptimized` is only for the
 * pull request check: it compiles this repository's crates without optimization, in about a
 * quarter of the time. Dependencies stay optimized, so a restored Cargo cache still serves them.
 */
export async function buildWorkspaceEngine({
  repoRoot = defaultRepoRoot,
  desktopDir = defaultDesktopDir,
  platform = process.platform,
  target,
  unoptimized = false,
  env = process.env,
  runCargo = runProcess,
} = {}) {
  const binaryName = `dohc-workspace-engine${
    target?.includes("-windows-") || (!target && platform === "win32") ? ".exe" : ""
  }`;
  const builtBinary = target
    ? join(repoRoot, "target", target, "release", binaryName)
    : join(repoRoot, "target", "release", binaryName);
  const resourceDir = join(desktopDir, "resources", "workspace-engine");
  const stagedBinary = join(resourceDir, binaryName);
  const cargoArgs = ["build", "--release", "--bin", "dohc-workspace-engine"];
  if (target) cargoArgs.push("--target", target);
  if (unoptimized)
    for (const name of await repositoryCrates(repoRoot, env, runCargo))
      cargoArgs.push("--config", `profile.release.package.${name}.opt-level=0`);

  mkdirSync(resourceDir, { recursive: true });
  rmSync(stagedBinary, { force: true });

  await runCargo("cargo", cargoArgs, {
    cwd: repoRoot,
    env,
  });
  if (!isFile(builtBinary)) {
    const targetDescription = target ? ` for target ${target}` : "";
    throw new Error(
      `cargo succeeded but the Rust workspace engine${targetDescription} is missing: ${builtBinary}`,
    );
  }

  copyFileSync(builtBinary, stagedBinary);
  if (!binaryName.endsWith(".exe")) chmodSync(stagedBinary, 0o755);
  const kind = unoptimized ? "NOT optimized, for a pull request check only" : "optimized";
  console.log(
    `[workspace-engine] staged ${stagedBinary}${target ? ` from target ${target}` : ""} (${kind})`,
  );
  if (env.GITHUB_STEP_SUMMARY)
    appendFileSync(env.GITHUB_STEP_SUMMARY, `Workspace engine: built here, ${kind}.\n`);
  return { builtBinary, stagedBinary, target };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { withBuildBudget } = await import("../../../scripts/verification/build.mjs");
  await withBuildBudget((env) =>
    buildWorkspaceEngine({
      ...parseBuildArguments(process.argv.slice(2)),
      env,
    }),
  );
}
