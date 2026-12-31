import { mainProcessLogLines } from "./mainProcessCrashText";
import { test, type Page } from "@playwright/test";
import { _electron as electron, type ElectronApplication } from "playwright";
import { createRequire } from "node:module";
import { appendFileSync, existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { assertPrepared } from "../../../../scripts/verification/build.mjs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AGENT_TOOLS } from "../../src/agents/agentToolCatalog";
import { electronLaunchArgs } from "../../src/testing/electronLaunchArgs";
import { closeElectronApplication } from "../../../../scripts/verification/close-electron.mjs";
import { DESKTOP_CLOSE_GRACE_MS } from "../../../../scripts/verification/desktop-close-policy.mjs";
import type { TempWorkspace } from "./workspace";

export interface DesktopLogEntry {
  source: "main" | "renderer";
  level: string;
  text: string;
  timestamp?: string;
  elapsedMs?: number;
}

/** Fail the flow while the app is still open when its engine has already failed. */
export function assertDesktopEngineHealthy(logs: readonly DesktopLogEntry[]): void {
  const failures = logs.filter(
    (entry) =>
      entry.source === "main" &&
      /Rust engine daemon:|EngineDaemonUnavailableError|engine stopped answering|engine client is closed/i.test(
        entry.text,
      ),
  );
  if (failures.length)
    throw new Error(
      `Rust engine failed during the flow:\n${failures.map((entry) => entry.text.trim()).join("\n")}`,
    );
}

export interface LaunchedDesktopApp {
  app: ElectronApplication;
  page: Page;
  logs: DesktopLogEntry[];
  close(): Promise<void>;
}

type ElectronProcess = ReturnType<ElectronApplication["process"]>;

const require = createRequire(import.meta.url);
const helpersDir = dirname(fileURLToPath(import.meta.url));
export const desktopRoot = resolve(helpersDir, "../..");
const mainEntry = join(desktopRoot, "dist/main/main.js");
const rendererEntry = join(desktopRoot, "dist/renderer/index.html");
const launchedApps = new WeakMap<Page, ElectronApplication>();

/** Settles as `work` does, or with null once `ms` pass first. */
export async function within<T>(work: Promise<T>, ms: number): Promise<T | null> {
  void work.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** Reads state for a failure message, giving up after 2 s. */
function stateWithin(read: Promise<object>): Promise<string> {
  return within(read, 2_000).then(
    (state) => (state ? JSON.stringify(state) : "no answer in 2 s"),
    (error: unknown) => `unreadable (${error instanceof Error ? error.message : String(error)})`,
  );
}

/** The renderer's startup marks, in ms since its page started, for a failure message. */
function describeRenderer(page: Page): Promise<string> {
  return stateWithin(
    page.evaluate(() => ({
      now: Math.round(performance.now()),
      visibilityState: document.visibilityState,
      marks: performance
        .getEntriesByType("mark")
        .filter((mark) => mark.name.startsWith("dohc:"))
        .map((mark) => `${mark.name} ${Math.round(mark.startTime)}`),
    })),
  );
}

/** What Electron says about the page's window, for a failure message. */
function describeWindow(page: Page): Promise<string> {
  const app = launchedApps.get(page);
  if (!app) return Promise.resolve("unknown, not launched by launchDesktopApp");
  return stateWithin(
    (async () => {
      const window = await app.browserWindow(page);
      try {
        return await window.evaluate((window) => ({
          visible: window.isVisible(),
          minimized: window.isMinimized(),
          focused: window.isFocused(),
          bounds: window.getBounds(),
          crashed: window.webContents.isCrashed(),
          loading: window.webContents.isLoading(),
        }));
      } finally {
        await window.dispose();
      }
    })(),
  );
}

/**
 * Waits for the page to get two animation frames. Playwright clicks only once
 * the page paints, and without frames a click waits silently until it times
 * out.
 */
export async function waitForPaintedFrames(page: Page): Promise<void> {
  let failure: unknown;
  try {
    const painted = await within(
      page.evaluate(
        () =>
          new Promise<boolean>((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
          }),
      ),
      5_000,
    );
    if (painted) return;
  } catch (error) {
    failure = error;
  }
  const pageState = await stateWithin(
    page.evaluate(() => ({
      visibilityState: document.visibilityState,
      hasFocus: document.hasFocus(),
    })),
  );
  const reason = failure
    ? "couldn't be checked for animation frames"
    : "didn't get two animation frames within 5 s";
  const message = `The desktop window ${reason}, so Playwright can't click in it. Page: ${pageState}. Window: ${await describeWindow(
    page,
  )}.`;
  throw failure ? new Error(message, { cause: failure }) : new Error(message);
}

function requireBuiltDesktopApp() {
  const build = assertPrepared();
  if (!existsSync(mainEntry) || !existsSync(rendererEntry)) {
    throw new Error(
      "Desktop E2E needs a built Electron app. Run `pnpm --filter @dohc/desktop build` first.",
    );
  }
  return build;
}

// Each run gets its own Electron profile inside the temp workspace sandbox. A
// relaunch inside one spec reuses that spec's profile on purpose, exactly as a
// user relaunching the app keeps theirs.
//
// The sandbox is already unique per run under the test scratch root and
// its teardown already survives Windows' refusal to unlink an open file:
// removeTestScratch retries EBUSY/EPERM, and cleanupDesktopWorkspace logs a
// failure rather than failing the spec. A leaked profile under the scratch run
// root costs disk until the sweep; a shared one costs the run.
async function createUserDataDir(workspace: Pick<TempWorkspace, "baseDir">): Promise<string> {
  const dir = join(workspace.baseDir, "electron-user-data");
  await mkdir(dir, { recursive: true });
  return dir;
}

const holdsAgentTool = (dir: string) =>
  AGENT_TOOLS.some(({ command }) =>
    ["", ".exe", ".cmd", ".bat", ".com"].some((extension) =>
      existsSync(join(dir, `${command}${extension}`)),
    ),
  );

// The app's own APPDATA and LOCALAPPDATA, inside its home folder. The engine
// keeps its private-folder records in LOCALAPPDATA.
const appDataFolders = (homeDir: string) => ({
  APPDATA: join(homeDir, "AppData", "Roaming"),
  LOCALAPPDATA: join(homeDir, "AppData", "Local"),
});

// The tester's PATH without the folders that hold an agent tool, so agent
// detection finds only the fakes a spec installs. Node's own folder stays,
// because runner commands and dohc's CLI shim run `node`.
export const testSearchPath = (process.env.Path ?? process.env.PATH ?? "")
  .split(delimiter)
  .filter((entry) => {
    // Detection reads a quoted entry without its quotes, so this does too.
    const dir = entry.replace(/^"(.*)"$/u, "$1");
    return dir !== "" && (resolve(dir) === dirname(process.execPath) || !holdsAgentTool(dir));
  })
  .join(delimiter);

function launchEnv(input: {
  workspace: Pick<TempWorkspace, "homeDir" | "rootPath">;
  env?: NodeJS.ProcessEnv;
}): Record<string, string> {
  const entries = Object.entries({
    ...process.env,
    CI: process.env.CI ?? "0",
    DOHC_DESKTOP_TEST: "1",
    DOHC_TEST_IGNORE_MOUSE: "1",
    // The e2e relay is a local plain-http server; the daemon transport only
    // accepts it when this explicit flag is set (and the URL is loopback).
    DOHC_E2E_ALLOW_INSECURE_LOOPBACK_RELAY: "1",
    // dohc keeps its state in the test home. The person's home folder, where
    // a new workspace goes by default, is the folder that holds it.
    DOHC_TEST_HOME: input.workspace.homeDir,
    DOHC_TEST_USER_HOME: dirname(input.workspace.homeDir),
    DOHC_TEST_PICK_PATH: input.workspace.rootPath,
    // The app's own home folder, so agent detection and the tools it runs
    // never read the tester's installs or sign-ins.
    HOME: input.workspace.homeDir,
    USERPROFILE: input.workspace.homeDir,
    ...appDataFolders(input.workspace.homeDir),
    PATH: testSearchPath,
    Path: testSearchPath,
    // Detection looks for the fakes' .cmd files only when PATHEXT lists .CMD.
    ...(process.platform === "win32" ? { PATHEXT: ".COM;.EXE;.BAT;.CMD" } : {}),
    CLAUDE_CONFIG_DIR: undefined,
    CODEX_HOME: undefined,
    XDG_CACHE_HOME: undefined,
    XDG_CONFIG_HOME: undefined,
    XDG_DATA_HOME: undefined,
    XDG_STATE_HOME: undefined,
    NVM_BIN: undefined,
    NVM_SYMLINK: undefined,
    VOLTA_HOME: undefined,
    ELECTRON_DISABLE_SECURITY_WARNINGS: "true",
    ...input.env,
  }).filter((entry): entry is [string, string] => typeof entry[1] === "string");
  const env = Object.fromEntries(entries);
  // Force Electron to launch the desktop UI instead of inheriting a parent test
  // env that makes it behave like plain Node.js.
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

export async function launchDesktopApp(input: {
  workspace: Pick<TempWorkspace, "baseDir" | "homeDir" | "rootPath">;
  env?: NodeJS.ProcessEnv;
  /** Extra Chromium switches for this launch. */
  switches?: string[];
  /** A dohc:// link this launch opens. */
  link?: string;
}): Promise<LaunchedDesktopApp> {
  const build = requireBuiltDesktopApp();
  const userDataDir = await createUserDataDir(input.workspace);
  for (const dir of Object.values(appDataFolders(input.workspace.homeDir)))
    await mkdir(dir, { recursive: true });
  const artifacts = test.info().outputPath(`electron-${randomUUID()}`);
  await mkdir(artifacts, { recursive: true });

  const logs: DesktopLogEntry[] = [];
  const launchedAt = performance.now();
  const logPath = join(artifacts, "desktop.jsonl");
  await writeFile(logPath, "");
  let logFailure: unknown;
  const record = (entry: DesktopLogEntry) => {
    const timed = {
      ...entry,
      timestamp: new Date().toISOString(),
      elapsedMs: Math.round(performance.now() - launchedAt),
    };
    logs.push(timed);
    try {
      appendFileSync(logPath, JSON.stringify(timed) + "\n");
    } catch (error) {
      logFailure ??= error;
    }
  };
  const stdoutLines = mainProcessLogLines((text) =>
    record({ source: "main", level: "stdout", text }),
  );
  const stderrLines = mainProcessLogLines((text) =>
    record({ source: "main", level: "stderr", text }),
  );
  const onStdoutData = (chunk: string) => stdoutLines.chunk(chunk);
  const onStderrData = (chunk: string) => stderrLines.chunk(chunk);

  let app: ElectronApplication | null = null;
  let processHandle: ElectronProcess | null = null;
  try {
    app = await electron.launch({
      // Loading Electron can download its binary and print to stdout during Playwright's JSON --list.
      executablePath: require("electron") as string,
      args: electronLaunchArgs({
        mainEntry,
        userDataDir,
        switches: input.switches,
        link: input.link,
      }),
      cwd: desktopRoot,
      env: launchEnv(input),
      artifactsDir: artifacts,
    });

    processHandle = app.process();
    processHandle.stdout?.setEncoding("utf8").on("data", onStdoutData);
    processHandle.stderr?.setEncoding("utf8").on("data", onStderrData);

    // A loaded gate host can take well over 10 s to start Electron, so each
    // boot wait allows 20 s inside the shortest 60 s test timeout.
    const page = await app.firstWindow({ timeout: 20_000 });
    page.on("console", (message) => {
      record({
        source: "renderer",
        level: message.type(),
        text: message.text(),
      });
    });
    page.on("pageerror", (error) => {
      record({
        source: "renderer",
        level: "pageerror",
        text: error.message,
      });
    });
    launchedApps.set(page, app);
    // Hand the spec its window only once it shows, which dohc does after the
    // first paint. The first screen's 20 s wait needs that paint anyway.
    const window = await app.browserWindow(page);
    try {
      const shown = await within(
        window.evaluate(
          (window) =>
            window.isVisible() ||
            new Promise<boolean>((resolve) => window.once("show", () => resolve(true))),
        ),
        20_000,
      );
      if (!shown) {
        throw new Error(
          `The desktop window didn't show within 20 s. Window: ${await describeWindow(
            page,
          )}. Renderer: ${await describeRenderer(page)}.`,
        );
      }
    } finally {
      await window.dispose();
    }

    const launchedApp = app;
    const launchedProcess = processHandle;
    if (process.platform === "darwin") {
      await launchedApp.evaluate(({ app }) => {
        app.on("before-quit", () => console.log("[quit-probe] before-quit"));
        app.on("will-quit", () => console.log("[quit-probe] will-quit"));
        app.on("quit", () => console.log("[quit-probe] quit"));
      });
    }
    await writeFile(
      join(artifacts, "instance.json"),
      JSON.stringify(
        {
          launcherPid: launchedProcess.pid,
          electronPid: await launchedApp.evaluate(() => process.pid),
          root: desktopRoot,
          userDataDir,
          workspace: input.workspace.rootPath,
          build,
        },
        null,
        2,
      ),
    );
    return {
      app: launchedApp,
      page,
      logs,
      close: async () => {
        try {
          if (!page.isClosed()) {
            await page
              .screenshot({ path: join(artifacts, "last-screen.png"), timeout: 5000 })
              .catch(() => undefined);
          }
        } finally {
          const closeStarted = performance.now();
          try {
            await closeElectronApplication(launchedApp, launchedProcess, DESKTOP_CLOSE_GRACE_MS);
          } finally {
            stdoutLines.end();
            stderrLines.end();
            if (process.platform === "darwin") {
              const events = logs
                .filter(
                  (row) =>
                    row.source === "main" && /^\[(?:quit-probe\]|desktop\] quit:)/.test(row.text),
                )
                .map((row) => row.text.trim());
              console.log(
                "[quit-probe]",
                JSON.stringify({
                  pid: launchedProcess.pid,
                  elapsed: Math.round(performance.now() - closeStarted),
                  code: launchedProcess.exitCode,
                  signal: launchedProcess.signalCode,
                  events,
                }),
              );
            }
            launchedProcess.stdout?.off("data", onStdoutData);
            launchedProcess.stderr?.off("data", onStderrData);
            await test
              .info()
              .attach("desktop logs", { path: logPath, contentType: "application/x-ndjson" });
            if (logFailure) throw new Error("Desktop log recording failed.", { cause: logFailure });
          }
        }
      },
    };
  } catch (error) {
    try {
      await writeFile(join(artifacts, "launch-error.txt"), String(error)).catch(() => undefined);
    } finally {
      try {
        if (app && processHandle)
          await closeElectronApplication(app, processHandle, DESKTOP_CLOSE_GRACE_MS);
      } catch (cleanupError) {
        console.error("Failed-launch cleanup:", cleanupError);
      } finally {
        stdoutLines.end();
        stderrLines.end();
        processHandle?.stdout?.off("data", onStdoutData);
        processHandle?.stderr?.off("data", onStderrData);
      }
    }
    throw error;
  }
}
