// Rust on Linux, with WSL, Git, and the Linux verifier replaced by recorded fakes.
// Slots are real, in a private root, so a test never holds the host's.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  linuxDistro,
  linuxRustJob,
  networkFailed,
  runScript,
  stopScript,
  syncScript,
  wslPath,
} from "./linux.mjs";

const head = "a".repeat(40);
const base = "b".repeat(40);
// The job maps its paths onto WSL's drive mounts, so it runs only from a Windows host.
const windowsOnly = {
  skip: process.platform !== "win32" && "the Linux job runs from a Windows host",
};

test("the host names its distro beside the build slots, and only a Windows host outside CI does", () => {
  const root = mkdtempSync(join(tmpdir(), "dohc-linux-setting-"));
  try {
    const env = { DOHC_BUILD_SLOT_ROOT: root };
    assert.equal(linuxDistro(env, "win32"), null);
    writeFileSync(join(root, "verification-linux"), "Ubuntu-24.04\n");
    assert.equal(linuxDistro(env, "win32"), "Ubuntu-24.04");
    assert.equal(linuxDistro(env, "linux"), null);
    assert.equal(linuxDistro({ CI: "true" }, "win32"), null);
    assert.equal(linuxDistro({ ...env, CI: "true" }, "win32"), null);
    assert.equal(linuxDistro({ ...env, CI: "false" }, "win32"), "Ubuntu-24.04");
    writeFileSync(join(root, "verification-linux"), "Ubuntu; rm -rf ~\n");
    assert.throws(() => linuxDistro(env, "win32"), /must name one WSL distro/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Windows paths map to WSL's mounts", () => {
  assert.equal(
    wslPath(String.raw`C:\w\_verification\requests\1\attempts\2\rust-linux`),
    "/mnt/c/w/_verification/requests/1/attempts/2/rust-linux",
  );
  assert.equal(wslPath("D:/x y/z"), "/mnt/d/x y/z");
});

test("a sync refuses a leftover scope, fetches only missing commits, prunes none of the run's own, and reports the page cache", () => {
  const script = syncScript({
    bundle: "/mnt/c/o/sync.bundle",
    ref: "refs/verification-linux/r1",
    missing: ["head"],
    head,
    base,
  });
  assert.match(
    script,
    /systemctl --user stop 'dohc-verification-linux-\*\.scope' 2>\/dev\/null \|\| true\nif systemctl --user list-units [^\n]*--state=active,activating,deactivating 'dohc-verification-linux-\*\.scope' \| grep -q \.; then\n[^\n]*\n {2}exit 1\nfi\n/,
  );
  assert.match(
    script,
    new RegExp(
      `git fetch -q --no-tags '/mnt/c/o/sync.bundle' '\\+refs/verification-linux/r1/head:refs/dohc/${head}'\n`,
    ),
  );
  assert.match(script, new RegExp(`grep -v -e '${head}' -e '${base}' \\|\\| true`));
  assert.match(script, /\nawk '\$1 == "Cached:" \{print "cached", \$2\}' \/proc\/meminfo\n$/);
  assert.doesNotMatch(script, /pnpm install/);
  assert.doesNotMatch(
    syncScript({ bundle: null, ref: "refs/verification-linux/r1", missing: [], head, base }),
    /git fetch/,
  );
});

test("the run script downloads the crates first, then runs clippy and the compiler owner's tests for a PR and installs then verifies for a full run, quotes the grant, and limits memory and time", () => {
  const grant = { request: "it's", attempt: 1, head, base };
  const script = (full) =>
    runScript({
      unit: "dohc-verification-linux-r1",
      base,
      grant,
      output: "/mnt/c/o",
      jobs: 8,
      full,
    });
  assert.match(script(true), /DOHC_VERIFICATION_GRANT='\{"request":"it'\\''s"/);
  assert.match(
    script(true),
    /CARGO_BUILD_JOBS=8 RUST_TEST_THREADS=8 NEXTEST_TEST_THREADS=8 CARGO_INCREMENTAL=0 RUSTUP_AUTO_INSTALL=0/,
  );
  assert.match(
    script(true),
    /--unit=dohc-verification-linux-r1 -p RuntimeMaxSec=7200 -p MemoryHigh=9G -p MemoryMax=11G -p OOMPolicy=continue/,
  );
  for (const full of [true, false]) {
    assert.match(script(full), /\nif cargo fetch --locked; then\n {2}fetched=true\n/);
    assert.match(script(full), /,"fetched":%s\}/);
  }
  assert.match(
    script(true),
    new RegExp(
      `\n  pnpm install --frozen-lockfile --config\\.confirm-modules-purge=false && node scripts/verification/verify\\.mjs pr --base ${base} --job rust\n`,
    ),
  );
  assert.match(
    script(false),
    /\n {2}cargo clippy --locked --workspace --all-targets --all-features -- -D warnings && cargo nextest run --locked --package dohc-compiler-owner\n/,
  );
  assert.doesNotMatch(script(false), /verify\.mjs|pnpm/);
  // Tests bind Unix sockets under the temp folder, whose paths must stay under SUN_LEN, so the job keeps /tmp.
  assert.doesNotMatch(script(true), /TMPDIR/);
});

/**
 * Run the job against fakes. `verify` stands in for the scope's command: it writes the Linux
 * verifier's receipt and the scope's record, or throws for the command's failure.
 */

const quiet = { memoryPeak: 1, oomKills: 0, fetched: true };

test("the stop script stops the scope, kills what remains, and succeeds only once the scope is inactive or failed", () => {
  const script = stopScript("dohc-verification-linux-r1");
  assert.match(
    script,
    /^systemctl --user stop dohc-verification-linux-r1\.scope 2>\/dev\/null \|\| true\n/,
  );
  assert.match(
    script,
    /systemctl --user show -p ActiveState --value dohc-verification-linux-r1\.scope/,
  );
  assert.match(
    script,
    /case "\$state" in inactive\|failed\) exit 0 ;; esac\n {2}systemctl --user kill --signal=SIGKILL dohc-verification-linux-r1\.scope/,
  );
  assert.match(script, /\nexit 1\n$/);
});

// cargo's output in request 481, and for a lockfile that needs an update, with the pinned toolchain.
const resolveHost = "[6] Could not resolve hostname (Could not resolve host: static.crates.io)";
const offline =
  [3, 2, 1]
    .map(
      (left) =>
        `warning: spurious network error (${left} ${left === 1 ? "try" : "tries"} remaining): ${resolveHost}\n`,
    )
    .join("") +
  `error: failed to download from \`https://static.crates.io/crates/rustls-webpki/0.103.16/download\`\n\nCaused by:\n  ${resolveHost}\n`;
const stale =
  "    Updating crates.io index\nerror: cannot update the lock file /home/ice/.dohc-verification/linux/Cargo.lock because --locked was passed to prevent this\n" +
  "help: to generate the lock file without accessing the network, remove the --locked flag and use --offline instead.\n";

test("cargo's last error decides a network failure: one cargo retries, not the warnings before it", () => {
  assert.equal(networkFailed(offline), true);
  const causedBy = (cause) =>
    `error: failed to get \`itoa\` as a dependency of package \`probe v0.1.0\`\n\nCaused by:\n  ${cause}\n`;
  const warned = (cause) => `warning: spurious network error (1 try remaining): ${cause}\n`;
  // The last try can fail differently from the ones before it.
  const timeout =
    "[28] Timeout was reached (Operation timed out after 30001 milliseconds with 0 bytes received)";
  assert.equal(networkFailed(warned(resolveHost) + causedBy(timeout)), true);
  const http = (code, ip = "18.65.3.12") =>
    `failed to get successful HTTP response from \`https://index.crates.io/config.json\` (${ip}), got ${code}`;
  assert.equal(
    networkFailed(`${warned(http(503))}body:\n\nerror: ${http(503, "18.65.3.71")}\nbody:\n`),
    true,
  );
  assert.equal(networkFailed(causedBy(http(429))), true);
  assert.equal(
    networkFailed(
      causedBy(
        "transfer too slow: failed to transfer more than 10 bytes in 30s (transferred 0 bytes)",
      ),
    ),
    true,
  );
  assert.equal(networkFailed(warned(http(503)) + causedBy(http(404))), false);
  assert.equal(networkFailed(warned(resolveHost) + stale), false);
  assert.equal(networkFailed(stale), false);
  assert.equal(
    networkFailed(
      causedBy(
        "[60] SSL peer certificate or SSH remote key was not OK (SSL certificate problem: unable to get local issuer certificate)",
      ),
    ),
    false,
  );
  assert.equal(networkFailed(""), false);
});

test("the slot root keeps one Linux run at a time", windowsOnly, async () => {
  const root = mkdtempSync(join(tmpdir(), "dohc-linux-turns-"));
  try {
    mkdirSync(join(root, "slots"), { recursive: true });
    const budget = { root: join(root, "slots"), slots: 4, jobs: 2, diskFloorGb: 0 };
    let active = 0;
    let most = 0;
    const command = async (executable, args) => {
      const script = args.at(-1);
      if (script.endsWith("wsl-run.sh")) {
        active += 1;
        most = Math.max(most, active);
        await new Promise((done) => setTimeout(done, 200));
        writeFileSync(
          join(
            script.replace(/^\/mnt\/(\w)\//u, "$1:/").replace(/\/wsl-run\.sh$/u, ""),
            "scope.json",
          ),
          JSON.stringify(quiet),
        );
        active -= 1;
      }
      return { stdout: script.endsWith("wsl-tips.sh") ? `has ${head}\nhas ${base}\n` : "" };
    };
    const runs = [1, 2].map((n) =>
      linuxRustJob({
        distro: "Ubuntu",
        head,
        base,
        output: join(root, `output-${n}`),
        command,
        gitRead: () => "",
        budget,
        freeMemoryGb: () => 64,
      }),
    );
    for (const { receipt } of await Promise.all(runs)) assert.equal(receipt.verdict, "PASS");
    assert.equal(most, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
