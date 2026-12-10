import { execFile } from "node:child_process";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestScratch } from "./testTemp";
import { buildOutputSiteRoot } from "./sitePackage";
import {
  AppCommandStillRunningError,
  assertLoopbackOnlyDevServerCommand,
  buildSite,
  detectBuildOutput,
  packageManagerValidatedScriptCommand,
  siteCommandEnvironment,
  startSiteDevServer,
  startStaticSitePreview,
  type SiteLogEntry,
} from "./siteRunner";

async function describePids(pids: readonly number[]): Promise<string> {
  const read = (pid: number) =>
    process.platform === "win32"
      ? promisify(execFile)("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], {
          windowsHide: true,
        })
      : promisify(execFile)("ps", ["-o", "pid=,ppid=,comm=", "-p", String(pid)]);
  const rows = await Promise.all(
    pids.map((pid) =>
      read(pid).then(
        ({ stdout }) => (stdout.trim().includes(String(pid)) ? stdout.trim() : `${pid} gone`),
        () => `${pid} gone`,
      ),
    ),
  );
  return rows.join("; ");
}

let root: string;
const workspaceAuthority = { kind: "workspace" } as const;

function registerSiteScratch(): void {
  beforeEach(async () => {
    root = await createTestScratch("dohc-sites-");
  });

  afterEach(async () => {
    // Windows can hold a killed descendant's working directory for a moment
    // after it exits; rm retries EBUSY for up to about 5 s.
    await rm(root, { recursive: true, force: true, maxRetries: 10 });
  });
}

// stopChild sends SIGKILL and returns without waiting for the kernel to
// reap the process — signal delivery and reaping are asynchronous, so
// process.kill(pid, 0) can still succeed for a short window right after
// the signal on a loaded machine. Poll for the actual death instead of
// asserting it happened immediately.
async function waitForProcessDeath(pid: number, deadlineMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

describe("startStaticSitePreview", () => {
  registerSiteScratch();

  it("serves only the mounted site's own shared-with-me subtree", async () => {
    const mountRoot = "shared-with-me/alex";
    const siteRoot = `${mountRoot}/portal`;
    await mkdir(join(root, siteRoot), { recursive: true });
    await mkdir(join(root, "shared-with-me", "blair", "portal"), { recursive: true });
    await writeFile(join(root, siteRoot, "index.html"), "<h1>Alex portal</h1>");
    await writeFile(
      join(root, "shared-with-me", "blair", "portal", "index.html"),
      "<h1>Blair portal</h1>",
    );

    const preview = await startStaticSitePreview(root, siteRoot, {
      authority: { kind: "share", mountRoot },
    });
    try {
      await expect(fetch(preview.url).then((response) => response.text())).resolves.toContain(
        "Alex portal",
      );
    } finally {
      await preview.stop();
    }

    await expect(
      startStaticSitePreview(root, "shared-with-me/blair/portal", {
        authority: { kind: "share", mountRoot },
      }),
    ).rejects.toThrow(/own shared mount/i);
  });

  it("refuses a configured build output inside shared-with-me", async () => {
    const configuredBuildOutput = "shared-with-me/alex/site";
    await mkdir(join(root, configuredBuildOutput), { recursive: true });
    await writeFile(join(root, configuredBuildOutput, "index.html"), "<h1>Mounted build</h1>");
    const site = { root: ".", configuredBuildOutput };
    const servedRoot = buildOutputSiteRoot(site, configuredBuildOutput);
    const outcome = await startStaticSitePreview(root, servedRoot, {
      authority: workspaceAuthority,
    }).then(
      (preview) => ({ kind: "started" as const, preview }),
      (error: unknown) => ({ kind: "refused" as const, error }),
    );
    if (outcome.kind === "started") await outcome.preview.stop();

    expect(outcome.kind).toBe("refused");
    if (outcome.kind === "refused") {
      expect(String(outcome.error)).toMatch(/shared-with-me.*cannot preview/i);
    }
  });

  it("rejects traversal and missing entry files", async () => {
    await mkdir(join(root, "empty"), { recursive: true });
    await expect(
      startStaticSitePreview(root, "../escape", { authority: workspaceAuthority }),
    ).rejects.toThrow(/traversal|relative/);
    await expect(
      startStaticSitePreview(root, "empty", { authority: workspaceAuthority }),
    ).rejects.toThrow();
    await mkdir(join(root, "site"), { recursive: true });
    await writeFile(join(root, "site", "index.html"), "ok");
    await expect(
      startStaticSitePreview(root, "site", {
        authority: workspaceAuthority,
        entry: "../index.html",
      }),
    ).rejects.toThrow(/Invalid app entry/);
  });

  it("never serves nested dohc metadata from a static site root", async () => {
    await mkdir(join(root, "site", "nested", ".dohc"), { recursive: true });
    await writeFile(join(root, "site", "index.html"), "public");
    await writeFile(join(root, "site", "nested", ".dohc", "secret.txt"), "secret");

    const preview = await startStaticSitePreview(root, "site", {
      authority: workspaceAuthority,
    });
    try {
      const direct = await fetch(new URL("/nested/.dohc/secret.txt", preview.url));
      expect(direct.status).toBe(403);
      const encoded = await fetch(new URL("/nested/%2edohc/secret.txt", preview.url));
      expect(encoded.status).toBe(403);
    } finally {
      await preview.stop();
    }

    await expect(
      startStaticSitePreview(root, "site", {
        authority: workspaceAuthority,
        entry: "nested/.dohc/secret.txt",
      }),
    ).rejects.toThrow(/reserved metadata path/);
  });
});

describe("package manager helpers", () => {
  it("validates the visible body of package-backed dev scripts", () => {
    expect(() =>
      packageManagerValidatedScriptCommand("pnpm", "dev", "vite --host 0.0.0.0"),
    ).toThrow(/loopback/);
    expect(packageManagerValidatedScriptCommand("pnpm", "dev", "vite")).toEqual({
      command: "pnpm",
      args: ["dev"],
    });
  });

  it("validates every statement a package script's shell body actually runs, not just its first token", () => {
    // `export HOST=0.0.0.0; vite` runs as two statements under npm/pnpm's
    // own shell — the export must still be caught even though it isn't the
    // package script's first (and only recognized) command.
    expect(() =>
      packageManagerValidatedScriptCommand("pnpm", "dev", "export HOST=0.0.0.0; vite"),
    ).toThrow(/loopback/);
    expect(() =>
      packageManagerValidatedScriptCommand("pnpm", "dev", "true && HOST=0.0.0.0 vite"),
    ).toThrow(/loopback/);
    // A genuinely benign compound body (backgrounding a helper, chaining
    // unrelated commands, no HOST binding anywhere) must keep working —
    // refusing every compound shape outright would break real dev-server
    // wrapper scripts like this one.
    expect(() =>
      packageManagerValidatedScriptCommand(
        "pnpm",
        "dev",
        "sleep 1 & echo CHILD:$!; vite --host 127.0.0.1",
      ),
    ).not.toThrow();
  });

  it("rejects dev server commands that explicitly bind outside loopback", () => {
    expect(() => assertLoopbackOnlyDevServerCommand("vite", ["--host", "127.0.0.1"])).not.toThrow();
    expect(() => assertLoopbackOnlyDevServerCommand("vite", ["--host=localhost"])).not.toThrow();
    expect(() => assertLoopbackOnlyDevServerCommand("vite", ["--hostname", "::1"])).not.toThrow();
    expect(() => assertLoopbackOnlyDevServerCommand("vite", ["--host", "0.0.0.0"])).toThrow(
      /loopback/,
    );
    expect(() => assertLoopbackOnlyDevServerCommand("vite", ["--host=192.168.1.1"])).toThrow(
      /loopback/,
    );
    expect(() => assertLoopbackOnlyDevServerCommand("next", ["-H", "mysite.local"])).toThrow(
      /loopback/,
    );
    // A bare "--host" (no value at all — the last token, or immediately
    // followed by another flag) is unverifiable, not a known bind to "all
    // interfaces" — that claim asserted something this scanner never
    // actually observed. The message must name the flag instead.
    expect(() => assertLoopbackOnlyDevServerCommand("vite", ["--host"])).toThrow(
      /"--host" without a value/,
    );
    expect(() => assertLoopbackOnlyDevServerCommand("next", ["-h"])).toThrow(
      /"-h" without a value/,
    );
    expect(() => assertLoopbackOnlyDevServerCommand("vite", ["--host", "--port", "3000"])).toThrow(
      /"--host" without a value/,
    );
    // A genuinely empty INLINE value ("--host=") is different — the author
    // explicitly wrote an empty string, which a real tool commonly treats
    // as binding all interfaces, so "all interfaces" is still the accurate
    // claim there, unlike the unverifiable "no value at all" case above.
    expect(() => assertLoopbackOnlyDevServerCommand("vite", ["--host="])).toThrow(/all interfaces/);
    expect(() =>
      assertLoopbackOnlyDevServerCommand("vite", ["--host", "127.0.0.1", "--host", "0.0.0.0"]),
    ).toThrow(/loopback/);
    expect(() =>
      assertLoopbackOnlyDevServerCommand("vite", ["--host", "127.0.0.1", "--host", "127.0.0.1"]),
    ).not.toThrow();
  });

  it("refuses passthrough wrappers outright — commands this scanner cannot statically re-parse", () => {
    // nice/stdbuf/timeout/sudo/doas each have their own prefix-attached,
    // value-carrying option grammar; nohup/setsid take next to none, but
    // are refused for the same reason — none of them share env's single,
    // already-implemented option grammar, and reimplementing each
    // utility's own isn't proportionate for a rare wrapper shape.
    for (const wrapper of ["nice", "nohup", "stdbuf", "timeout", "setsid", "sudo", "doas"]) {
      expect(() =>
        assertLoopbackOnlyDevServerCommand(wrapper, ["sh", "-c", "HOST=0.0.0.0 vite"]),
      ).toThrow(new RegExp(wrapper));
      expect(() =>
        assertLoopbackOnlyDevServerCommand(wrapper, ["vite", "--host", "127.0.0.1"]),
      ).toThrow(new RegExp(wrapper));
    }
    // timeout's own first operand is a duration, not part of the wrapped
    // command line at all — refused before ever reaching that far.
    expect(() =>
      assertLoopbackOnlyDevServerCommand("timeout", ["300", "sh", "-c", "HOST=0.0.0.0 vite"]),
    ).toThrow(/timeout/);
    // cross-env-shell re-joins its own remaining args into one shell string
    // with a plain space join before handing it to a shell — unlike env's
    // sh -c "already one token", that join cannot soundly reconstruct
    // whatever quoting the author originally wrote, so it's refused rather
    // than recursed into as a shell body.
    expect(() =>
      assertLoopbackOnlyDevServerCommand("cross-env-shell", ["HOST=0.0.0.0", "vite"]),
    ).toThrow(/cross-env-shell/);
    // env-cmd and dotenv both load their assignments from a CONFIG FILE
    // this validator never reads — there is no command-line token to scan
    // a HOST/HOSTNAME assignment out of, so both are refused outright
    // regardless of what (if anything) their own args contain.
    expect(() => assertLoopbackOnlyDevServerCommand("env-cmd", ["vite"])).toThrow(/env-cmd/);
    expect(() => assertLoopbackOnlyDevServerCommand("dotenv", ["--", "vite"])).toThrow(/dotenv/);
  });
});

describe("siteCommandEnvironment", () => {
  it("drops dohc's host bindings and its own variables, and keeps the user's tools working", () => {
    const env = siteCommandEnvironment({
      HOST: "0.0.0.0",
      HOSTNAME: "lan-name",
      hostname: "lan-name",
      DOHC_DESKTOP_OWNER_HOST_CONFIG: "/owner/config.json",
      dohc_dev_tools: "1",
      ELECTRON_RUN_AS_NODE: "1",
      ELECTRON_RENDERER_URL: "http://127.0.0.1:5173",
      PATH: "/usr/bin",
      HOME: "/home/alex",
      HTTPS_PROXY: "http://proxy.example:8080",
      NODE_OPTIONS: "--max-old-space-size=4096",
      npm_config_registry: "https://registry.example",
    });
    expect(env).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/alex",
      HTTPS_PROXY: "http://proxy.example:8080",
      NODE_OPTIONS: "--max-old-space-size=4096",
      npm_config_registry: "https://registry.example",
    });
  });

  it.each([
    ["HOST", "0.0.0.0"],
    ["HOSTNAME", "lan-name"],
    ["Host", ""],
  ])("refuses an override that sets %s beyond loopback", (name, value) => {
    expect(() => siteCommandEnvironment({}, { [name]: value })).toThrow(/loopback host/);
  });
});

const REPORT_SITE_ENVIRONMENT =
  "const names=['HOST','HOSTNAME','DOHC_SITE_TEST_SECRET','ELECTRON_RUN_AS_NODE','DOHC_SITE_TEST_TRUSTED'];" +
  "console.log('ENV:'+JSON.stringify(Object.fromEntries(names.map((n)=>[n,process.env[n]??null]))));";

function stubDohcParentEnvironment(): void {
  vi.stubEnv("HOST", "0.0.0.0");
  vi.stubEnv("HOSTNAME", "lan-name");
  vi.stubEnv("DOHC_SITE_TEST_SECRET", "owner-token");
  vi.stubEnv("ELECTRON_RUN_AS_NODE", "1");
}

function reportedSiteEnvironment(logs: SiteLogEntry[]): unknown {
  const line = logs.find((entry) => entry.text.startsWith("ENV:"))?.text;
  return line ? JSON.parse(line.slice("ENV:".length)) : null;
}

const EXPECTED_SITE_ENVIRONMENT = {
  HOST: null,
  HOSTNAME: null,
  DOHC_SITE_TEST_SECRET: null,
  ELECTRON_RUN_AS_NODE: null,
  DOHC_SITE_TEST_TRUSTED: "1",
};

// A loaded gate can take seconds to start a child. Ready and build timeouts
// the test does not expect to fire are 20 s, inside the 30 s test timeout.
describe("startSiteDevServer", () => {
  registerSiteScratch();

  it("starts the dev server without dohc's host bindings or its own variables", async () => {
    await mkdir(join(root, "site"), { recursive: true });
    stubDohcParentEnvironment();
    try {
      const handle = await startSiteDevServer({
        workspaceRoot: root,
        siteRoot: "site",
        command: process.execPath,
        args: [
          "-e",
          `${REPORT_SITE_ENVIRONMENT}console.log('Local: http://127.0.0.1:43298');setInterval(()=>{},1000);`,
        ],
        env: { DOHC_SITE_TEST_TRUSTED: "1" },
        readyTimeoutMs: 20_000,
      });
      try {
        expect(reportedSiteEnvironment(handle.logs())).toEqual(EXPECTED_SITE_ENVIRONMENT);
      } finally {
        await handle.stop();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.runIf(process.platform !== "win32")(
    "stops descendants after the shell wrapper exits",
    async () => {
      await mkdir(join(root, "site"), { recursive: true });
      const handle = await startSiteDevServer({
        workspaceRoot: root,
        siteRoot: "site",
        command: "sh",
        args: [
          "-c",
          "sleep 500 & child=$!; echo CHILD:$child; echo 'Local: http://127.0.0.1:43210'; wait",
        ],
        readyTimeoutMs: 20_000,
      });
      const childLog = handle.logs().find((entry) => entry.text.includes("CHILD:"));
      const descendantPid = Number(/CHILD:(\d+)/.exec(childLog?.text ?? "")?.[1]);
      expect(descendantPid).toBeGreaterThan(0);

      try {
        await handle.stop();
        expect(await waitForProcessDeath(descendantPid)).toBe(true);
      } finally {
        try {
          process.kill(descendantPid, "SIGKILL");
        } catch {
          // The fixed teardown already removed it.
        }
      }
    },
  );

  it("cancels an in-flight dev server start", async () => {
    await mkdir(join(root, "site"), { recursive: true });
    const controller = new AbortController();
    const startedAt = Date.now();
    // The ceiling proves the abort drove the rejection, not the ready
    // timeout. Honest cancels measured up to 3.3s on a 24-process load,
    // so the old 5000/2000 band held no room for both margins:
    // 30_000/10_000 keeps 3x above the measured cancel and 3x below the
    // ready timeout.
    const starting = startSiteDevServer({
      workspaceRoot: root,
      siteRoot: "site",
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
      readyTimeoutMs: 30_000,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 50);

    const error = await starting.then(
      () => undefined,
      (cause: unknown) => cause,
    );
    if (error instanceof AppCommandStillRunningError) {
      expect.fail(
        `The cancel answered that the app is still running: ${await describePids(error.pids)}`,
      );
    }
    expect(error instanceof Error ? error.message : error).toMatch(/cancelled/);
    expect(Date.now() - startedAt).toBeLessThan(10_000);
  });
});

// On Windows buildSite snapshots descendants with PowerShell. Beside other
// work a trivial build passed 30 s, and a build that exits at once still hit a
// 20 s build timeout. These builds get 45 s inside a 60 s test.
const BUILD_TIMEOUT_MS = 45_000;
const BUILD_TEST_TIMEOUT_MS = 60_000;

describe("buildSite", () => {
  registerSiteScratch();

  it(
    "reports failed builds without stale output",
    async () => {
      await mkdir(join(root, "site"), { recursive: true });
      const result = await buildSite({
        workspaceRoot: root,
        siteRoot: "site",
        command: process.execPath,
        args: ["-e", "console.error('broken build'); process.exit(3)"],
        timeoutMs: BUILD_TIMEOUT_MS,
      });
      expect(result.ok).toBe(false);
      expect(result.outputPath).toBeNull();
      expect(result.exitCode).toBe(3);
      expect(result.logs.some((entry) => entry.text.includes("broken build"))).toBe(true);
    },
    BUILD_TEST_TIMEOUT_MS,
  );

  it("does not report a build output whose index.html symlinks outside the output directory", async () => {
    // Readable, stat()-follows-symlinks-so-isFile()-passes, and it's still
    // inside the site overall — every earlier check in detectBuildOutput
    // passes. But the static preview server's own per-request containment
    // check (staticDirectoryPreview.ts) resolves the same entry's real
    // path and requires it stay inside the output directory specifically,
    // not just the site — buildSite would otherwise report ok: true for
    // an artifact the preview then serves as a 403/blank page.
    await mkdir(join(root, "site", "dist"), { recursive: true });
    await mkdir(join(root, "site", "secret"), { recursive: true });
    await writeFile(join(root, "site", "secret", "real.html"), "<h1>Escaped</h1>");
    await symlink(
      join(root, "site", "secret", "real.html"),
      join(root, "site", "dist", "index.html"),
      "file",
    );

    expect(await detectBuildOutput(join(root, "site"))).toBeNull();
  });
});
