// Every main run uploads the Rust test archive it compiled, named by the content
// of everything the compiler read. A run with the same content downloads that
// archive instead of compiling it again, and still runs every test in it.
import { createHash } from "node:crypto";
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { join, posix, relative, resolve } from "node:path";
import { git, repoRoot } from "./process.mjs";

// Whole folders, so that an added or deleted file changes the key as well.
const COMPILED = [
  "crates",
  "vendor",
  ".cargo",
  "Cargo.toml",
  "Cargo.lock",
  "rust-toolchain",
  "rust-toolchain.toml",
  // Decides which tests the archive's inventory plans.
  ".config/nextest.toml",
  // What runs the compiler, and with which settings.
  "scripts/verification/build.mjs",
  "scripts/verification/cloud-rust.mjs",
  "scripts/verification/process.mjs",
  "scripts/verification/rust-archive.mjs",
  "tools/rust-engine-program/build-slot.mjs",
];
const ENVIRONMENT =
  /^(?:CARGO_|RUST|NEXTEST_|(?:CC|CXX|AR|CFLAGS|CXXFLAGS|LDFLAGS)(?:_|$)|ImageOS$)/u;
const INCLUDE = /\binclude(?:_str|_bytes)?!\s*[([{]\s*(?:"([^"\\]+)"\s*,?\s*[)\]}])?/gu;
const DAY = 24 * 60 * 60_000;

/** The files outside `COMPILED` that Rust sources embed, or null when one has no literal path. */
export function embeddedFiles(sources) {
  const files = new Set();
  for (const [path, text] of sources)
    for (const [, embedded] of text.matchAll(INCLUDE)) {
      if (!embedded) return null;
      files.add(posix.join(posix.dirname(path), embedded));
    }
  return [...files].sort();
}

const committed = (root, paths) =>
  git(["ls-tree", "-r", "-z", "--full-tree", "HEAD", "--", ...paths], root)
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const [object, path] = entry.split("\t");
      return { object, path };
    });

/** Every committed file the archive is compiled from, or null when that is unknown. */
export function archiveInputs(root = repoRoot, list = committed) {
  const compiled = list(root, COMPILED);
  // A build script can read anything, and rustc does not record what.
  if (compiled.some(({ path }) => path.endsWith("/build.rs"))) return null;
  const embedded = embeddedFiles(
    compiled
      .filter(({ path }) => /^(?:crates|vendor)\/.*\.rs$/u.test(path))
      .map(({ path }) => [path, readFileSync(join(root, path), "utf8")]),
  );
  if (!embedded || embedded.some((path) => path.startsWith("../"))) return null;
  const inputs = new Map(compiled.map(({ object, path }) => [path, object]));
  const outside = embedded.filter((path) => !inputs.has(path));
  if (outside.length) for (const { object, path } of list(root, outside)) inputs.set(path, object);
  return outside.every((path) => inputs.has(path)) ? inputs : null;
}

export function archiveKey(inputs, { root = repoRoot, env = process.env } = {}) {
  const environment = Object.entries(env)
    .filter(([name]) => ENVIRONMENT.test(name))
    .sort(([a], [b]) => (a < b ? -1 : 1));
  // Test binaries hold the checkout's path.
  const parts = [process.platform, process.arch, resolve(root), environment, [...inputs].sort()];
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/**
 * What rustc read that `inputs` does not hold, from the dep-info it wrote. Any
 * entry means the key cannot vouch for the archive.
 */
export function unkeyedInputs(inputs, target, root = repoRoot) {
  const missing = new Set();
  for (const name of readdirSync(target)) {
    if (!name.endsWith(".d")) continue;
    const variables = new Set();
    let ours = false;
    for (const line of readFileSync(join(target, name), "utf8").split(/\r?\n/u)) {
      const variable = /^# env-dep:([^=]+)/u.exec(line)?.[1];
      if (variable && !variable.startsWith("CARGO_")) variables.add(variable);
      // Rustc gives each file it read a line of its own, with no prerequisites.
      const file = /^([^#].*):$/u.exec(line)?.[1].replaceAll("\\ ", " ");
      if (!file) continue;
      const path = relative(root, resolve(root, file)).replaceAll("\\", "/");
      if (/^(?:\.\.\/|target\/|\/|[A-Za-z]:)/u.test(path)) continue;
      ours = true;
      if (!inputs.has(path)) missing.add(path);
    }
    // Cargo.lock pins a dependency from the registry, with what its build script writes.
    for (const variable of variables)
      if (ours || variable !== "OUT_DIR") missing.add(`$${variable}`);
  }
  return [...missing].sort();
}

/**
 * The main run that uploaded the archive named `name`, or null. Only main's
 * count: a pull request could upload anything under the same name.
 */
export async function mainArchiveRun(
  name,
  { env = process.env, request = fetch, now = Date.now } = {},
) {
  try {
    const signal = AbortSignal.timeout(10_000);
    const read = async (path) => {
      const response = await request(
        `${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}/actions/${path}`,
        {
          headers: {
            Authorization: `Bearer ${env.GITHUB_TOKEN}`,
            Accept: "application/vnd.github+json",
          },
          signal,
        },
      );
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.json();
    };
    const { artifacts } = await read(`artifacts?per_page=100&name=${name}`);
    const usable = artifacts.find(
      ({ name: found, expired, expires_at, workflow_run: run }) =>
        found === name &&
        !expired &&
        // Leave a full week for shard reruns, plus time to finish the build job.
        Date.parse(expires_at) - now() > 7 * DAY + 60 * 60_000 &&
        run?.head_branch === "main" &&
        run.repository_id === Number(env.GITHUB_REPOSITORY_ID) &&
        run.head_repository_id === run.repository_id,
    );
    if (!usable) return null;
    // The artifact listing cannot tell a push from a PR whose source branch is main.
    const { id } = usable.workflow_run;
    const run = await read(`runs/${id}`);
    return run.id === id &&
      run.event === "push" &&
      run.head_branch === "main" &&
      run.path === ".github/workflows/pr-checks.yml"
      ? id
      : null;
  } catch (error) {
    // Compiling needs no answer, so a failed lookup costs time and nothing else.
    console.log(`Main's Rust archives could not be read: ${error.message}`);
    return null;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const inputs = archiveInputs();
  const name = inputs && `rust-tests-${archiveKey(inputs)}`;
  const run = name && (await mainArchiveRun(name));
  console.log(
    run
      ? `Main run ${run} compiled this archive: ${name}`
      : `No main run has this archive: ${name ?? "a Rust source embeds a file by a computed path"}`,
  );
  appendFileSync(process.env.GITHUB_OUTPUT, `name=${name ?? ""}\nrun=${run ?? ""}\n`);
}
