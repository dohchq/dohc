// One "computer": an unpacked copy of the packaged app with its own home folder and profile, started as a
// person starts it and driven over Chromium's debugging port. Adapted from Drive's release-candidate checks.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, expect, type Browser, type Page } from "@playwright/test";

export interface Computer {
  name: string;
  home: string;
  profile: string;
  app: string;
  child?: ChildProcess;
  browser?: Browser;
  page: Page;
  errors: string[];
  /** The end of what the app itself printed. */
  log: string;
}

export function computer(name: string, app: string, folder: string): Computer {
  const home = join(folder, "computers", name);
  mkdirSync(join(home, "AppData", "Roaming"), { recursive: true });
  mkdirSync(join(home, "AppData", "Local"), { recursive: true });
  if (process.platform === "darwin") {
    // The app keeps its sign-in under a key in the person's keychain. setup.sh made this one.
    const keychains = join(home, "Library", "Keychains");
    mkdirSync(join(home, "Library"));
    symlinkSync(join(folder, "keychains"), keychains);
    execFileSync("security", [
      "unlock-keychain",
      "-p",
      "release-sync",
      join(keychains, "login.keychain-db"),
    ]);
  }
  if (process.platform === "linux")
    cpSync(join(folder, "nssdb"), join(home, ".pki", "nssdb"), { recursive: true });
  return {
    name,
    home,
    profile: join(home, "profile"),
    app,
    page: undefined as unknown as Page,
    errors: [],
    log: "",
  };
}

const pages = (pc: Computer) => pc.browser!.contexts().flatMap((context) => context.pages());

export async function start(pc: Computer, localOnly = false): Promise<Page> {
  const env: NodeJS.ProcessEnv = {
    // Nothing of the test's own setup reaches the app.
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) =>
          !/^(DOHC_|RELEASE_SYNC_|ELECTRON_|NODE_|GITHUB_|ACTIONS_|RUNNER_|GH_|PLAYWRIGHT|XDG_|HOMEDRIVE$|HOMEPATH$|CI$)/iu.test(
            key,
          ),
      ),
    ),
    HOME: pc.home,
    USERPROFILE: pc.home,
    APPDATA: join(pc.home, "AppData", "Roaming"),
    LOCALAPPDATA: join(pc.home, "AppData", "Local"),
    // Node's own setting: its requests trust this machine's certificate store as well as the built-in roots.
    NODE_USE_SYSTEM_CA: "1",
    ...(process.platform === "linux"
      ? {
          SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
          // Chromium picks the system keyring by desktop.
          XDG_CURRENT_DESKTOP: "GNOME",
        }
      : {}),
  };
  const portFile = join(pc.profile, "DevToolsActivePort");
  rmSync(portFile, { force: true });
  const child = spawn(
    pc.app,
    [
      `--user-data-dir=${pc.profile}`,
      // A switch every build has. It keeps this app out of telemetry and this machine's link handling.
      "--dohc-isolated-test",
      ...(localOnly && process.platform === "darwin" ? ["--use-mock-keychain"] : []),
      "--remote-debugging-port=0",
      "--remote-debugging-address=127.0.0.1",
    ],
    { env, stdio: ["ignore", "pipe", "pipe"], cwd: pc.home },
  );
  pc.log = "";
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (chunk) => (pc.log = (pc.log + String(chunk)).slice(-1_000_000)));
  pc.child = child;
  let port = 0;
  await expect
    .poll(
      () => {
        if (child.exitCode !== null)
          throw new Error(`${pc.name}: the app exited with ${child.exitCode}.\n${pc.log}`);
        if (!existsSync(portFile)) return 0;
        return (port = Number(readFileSync(portFile, "utf8").split("\n")[0]) || 0);
      },
      { timeout: 90_000 },
    )
    .toBeGreaterThan(0);
  pc.browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  await expect
    .poll(() => pages(pc).some((page) => page.url().includes("index.html")), { timeout: 60_000 })
    .toBe(true);
  pc.page = pages(pc).find((page) => page.url().includes("index.html"))!;
  pc.page.on("pageerror", (error) => pc.errors.push(error.message));
  return pc.page;
}

/** Quits as a person's Quit does, and answers how the app ended: "clean", or what went wrong. */
export async function stop(pc: Computer): Promise<string> {
  const child = pc.child;
  const ending = () =>
    child?.exitCode === 0 ? "clean" : `exit code ${child?.exitCode}, signal ${child?.signalCode}`;
  if (!child) return "never started";
  if (child.exitCode !== null || child.signalCode !== null)
    return `it had already ended: ${ending()}`;
  const exited = new Promise<boolean>((resolve) => child.once("exit", () => resolve(true)));
  // The connection can drop before it answers, so only the exit is awaited.
  void pc.browser
    ?.newBrowserCDPSession()
    .then((session) => session.send("Browser.close"))
    .catch(() => undefined);
  const closed = await Promise.race([exited, delay(20_000, false)]);
  const ended = closed ? ending() : "it did not quit within 20 s";
  if (!closed) {
    if (process.platform === "win32")
      execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    else child.kill("SIGKILL");
    await Promise.race([exited, delay(15_000)]);
  }
  await Promise.race([pc.browser?.close().catch(() => undefined), delay(5_000)]);
  return ended;
}
