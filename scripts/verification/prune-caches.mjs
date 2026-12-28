// Deletes main's build caches that a newer one replaced. GitHub keeps 10 GB for the repository and drops whatever was
// used least recently, so leftovers from an old lockfile push out caches that pull requests still need.
// Usage: GH_TOKEN=<token with actions: write> node scripts/verification/prune-caches.mjs <owner/repo>
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const MAIN = "refs/heads/main";

/**
 * How many of main's newest entries to keep for each kind of cache, by the start of its key. Any other cache stays.
 * A job that finds no exact match restores the newest entry of the large kinds, so one is enough. Engines and the
 * Android app need an exact match, so a few stay for pull requests that run again on a slightly older main.
 */
export const KEPT_CACHES = {
  "gradle-Linux-": 1,
  "node-cache-Linux-x64-pnpm-": 1,
  "node-cache-Windows-x64-pnpm-": 1,
  "linux-engine-bin-v1-": 10,
  "windows-2025-engine-bin-v1-": 10,
  "android-sample-app-v1-": 3,
};

/** The entries to delete, from GitHub's list of the repository's caches. */
export function supersededCaches(caches) {
  return Object.entries(KEPT_CACHES).flatMap(([prefix, kept]) =>
    caches
      .filter(({ ref, key }) => ref === MAIN && key.startsWith(prefix))
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
      .slice(kept),
  );
}

function main(repository) {
  const gh = (...args) =>
    execFileSync("gh", ["api", ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const pages = JSON.parse(
    gh("--paginate", "--slurp", `repos/${repository}/actions/caches?ref=${MAIN}&per_page=100`),
  );
  const superseded = supersededCaches(pages.flatMap((page) => page.actions_caches));
  let bytes = 0;
  for (const { id, key, size_in_bytes: size } of superseded) {
    // By id: a key can name a pull request's cache as well as main's.
    gh("--method", "DELETE", `repos/${repository}/actions/caches/${id}`);
    bytes += size;
    console.log(`Deleted ${key} (${Math.round(size / 1e6)} MB)`);
  }
  console.log(`Deleted ${superseded.length} replaced caches, ${(bytes / 1e9).toFixed(2)} GB.`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main(process.argv[2]);
