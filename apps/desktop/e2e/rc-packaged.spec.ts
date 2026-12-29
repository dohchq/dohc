// Release-candidate journeys in the unmodified packaged app, against a disposable server with a public
// certificate. This file lives only on the drive/release-candidate branch and never merges.
//
// The app is started the way its packaged checks start it: its own profile, --dohc-isolated-test and a
// debugging port. No DOHC_ test setting reaches it. Every address, code and link stays out of the output.
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  chromium,
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import type { DohcDesktopBridge } from "../src/ipc/bridgeContract";
import { DOCUMENT_END } from "./helpers/keys";
import { editCell, fieldCells } from "./helpers/dataCollection";
import {
  canvasWidget,
  closeCanvasSyncSettings,
  closeHomeFile,
  createCanvas,
  createCanvasList,
  openCanvasSyncSettings,
  openHomeFile,
  openHomeHistory,
  placeCanvasFile,
} from "./helpers/workspace";

const need = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}.`);
  return value;
};
const note = JSON.parse(readFileSync(need("RC_NOTE"), "utf8")) as {
  origin: string;
  mail: string;
  password: string;
};
const where = need("RC_WHERE");
const out = need("RC_OUT");
const APP = need("RC_APP");
// A byte-for-byte copy of the installed app, so one "computer" can lose its network alone.
const APP_B = process.env.RC_APP_B ?? APP;
const mac = process.platform === "darwin";
const person = (name: string) => ({ name, email: `${name.toLowerCase()}.${where}@rc.test` });
const say = (text: string) => {
  const clean = text
    .replaceAll(note.origin, "[server]")
    .replaceAll(new URL(note.origin).host, "[server]");
  console.log(`  ${new Date().toISOString().slice(11, 19)} ${clean}`);
};

type Api = { dohcDesktop: DohcDesktopBridge };
interface Computer {
  name: string;
  home: string;
  profile: string;
  app: string;
  child?: ChildProcess;
  browser?: Browser;
  page: Page;
  /** When this start's window loaded. */
  openedAt?: number;
  errors: string[];
  /** The installed app as a person starts it: its default profile, and it handles dohc links. */
  installed?: true;
}

function computer(name: string, app = APP): Computer {
  const home = join(out, "computers", name);
  mkdirSync(join(home, "AppData", "Roaming"), { recursive: true });
  mkdirSync(join(home, "AppData", "Local"), { recursive: true });
  if (mac && !existsSync(join(home, "Library"))) {
    // The person's sign-in is kept with a key in their macOS keychain.
    mkdirSync(join(home, "Library"));
    symlinkSync(join(homedir(), "Library", "Keychains"), join(home, "Library", "Keychains"));
  }
  return { name, home, profile: join(home, "profile"), app, page: undefined as never, errors: [] };
}

async function start(pc: Computer): Promise<Page> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !/^(DOHC_|RC_|ELECTRON_|NODE_|GITHUB_|ACTIONS_|RUNNER_|GH_|PLAYWRIGHT|CLAUDE|CODEX|XDG_|HOMEDRIVE|HOMEPATH|CI$)/iu.test(
          key,
        ),
    ),
  ) as Record<string, string>;
  if (!pc.installed)
    Object.assign(env, {
      HOME: pc.home,
      USERPROFILE: pc.home,
      APPDATA: join(pc.home, "AppData", "Roaming"),
      LOCALAPPDATA: join(pc.home, "AppData", "Local"),
    });
  const began = Date.now();
  const child = spawn(
    pc.app,
    [
      ...(pc.installed ? [] : [`--user-data-dir=${pc.profile}`, "--dohc-isolated-test"]),
      "--remote-debugging-port=0",
      "--remote-debugging-address=127.0.0.1",
    ],
    { env, stdio: ["ignore", "pipe", "pipe"], cwd: pc.home },
  );
  let log = "";
  for (const stream of [child.stdout, child.stderr])
    stream!.on("data", (chunk) => (log += String(chunk)));
  child.once("exit", (code) =>
    writeFileSync(join(out, `${pc.name}-${began}.log`), `exit ${code}\n${log}`),
  );
  pc.child = child;
  const portFile = join(pc.profile, "DevToolsActivePort");
  let port = 0;
  await expect
    .poll(
      () => {
        if (child.exitCode !== null)
          throw new Error(`${pc.name}: the app exited with ${child.exitCode}.`);
        if (!existsSync(portFile) || statSync(portFile).mtimeMs < began - 1000) return 0;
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
  pc.openedAt = Date.now();
  say(`${pc.name}: window after ${((Date.now() - began) / 1000).toFixed(1)} s`);
  return pc.page;
}
const pages = (pc: Computer) => pc.browser!.contexts().flatMap((context) => context.pages());

/** Quits as a person's Quit does. Says so when the app had to be killed. */
async function stop(pc: Computer): Promise<void> {
  const child = pc.child;
  if (!child || child.exitCode !== null) return;
  const exited = new Promise<boolean>((resolve) => child.once("exit", () => resolve(true)));
  // The connection can drop before it answers, and then the answer never comes. So only the exit is awaited.
  void pc.browser
    ?.newBrowserCDPSession()
    .then((session) => session.send("Browser.close"))
    .catch(() => undefined);
  if (!(await Promise.race([exited, delay(20_000, false)]))) {
    say(`${pc.name}: did not quit in 20 s, so the test ended it`);
    if (process.platform !== "win32") child.kill("SIGTERM");
    else execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    await Promise.race([exited, delay(15_000)]);
  } else say(`${pc.name}: quit cleanly`);
  await Promise.race([pc.browser?.close().catch(() => undefined), delay(5_000)]);
}

let shots = 0;
async function shoot(page: Page, name: string): Promise<void> {
  await page
    .screenshot({
      path: join(out, `${String(++shots).padStart(2, "0")}-${name}.png`),
      timeout: 15_000,
    })
    .catch(() => say(`no screenshot of ${name}`));
}

// --- The mailbox and the person's own browser --------------------------------
interface Mail {
  ID: string;
  To: Array<{ Address: string }>;
  Subject: string;
}
async function mailTo(email: string, after = 0): Promise<{ count: number; text: string }> {
  let found: Mail[] = [];
  await expect
    .poll(
      async () => {
        const response = await fetch(`${note.mail}/api/v1/messages?limit=200`);
        found = ((await response.json()) as { messages: Mail[] }).messages.filter((mail) =>
          mail.To.some((to) => to.Address === email),
        );
        return found.length;
      },
      { timeout: 60_000, intervals: [1_000] },
    )
    .toBeGreaterThan(after);
  const response = await fetch(`${note.mail}/api/v1/message/${found[0]!.ID}`);
  return { count: found.length, text: ((await response.json()) as { Text: string }).Text };
}
async function mailCount(email: string): Promise<number> {
  const response = await fetch(`${note.mail}/api/v1/messages?limit=200`);
  return ((await response.json()) as { messages: Mail[] }).messages.filter((mail) =>
    mail.To.some((to) => to.Address === email),
  ).length;
}

let chrome: Browser;
const contexts: BrowserContext[] = [];
const browserFor = async (options: Parameters<Browser["newContext"]>[0] = {}) => {
  const context = await chrome.newContext(options);
  contexts.push(context);
  return context;
};
async function foldedPassword(page: Page) {
  const fold = page.locator("details.password:not([open]) > summary");
  if (await fold.isVisible()) await fold.click();
}
/** A server open only to listed people: the form asks for an email, and the emailed link sets name and password. */
async function signUp(page: Page, who: ReturnType<typeof person>) {
  const before = await mailCount(who.email);
  await page.getByRole("link", { name: /create (an )?account|sign up/i }).click();
  await expect(page).toHaveURL(/\/account\/sign-up/);
  await foldedPassword(page);
  await page.getByLabel("Email", { exact: true }).fill(who.email);
  await page.getByRole("button", { name: "Create account", exact: true }).click();
  await expect(page).toHaveURL(/\/account\/verify-email\?next=/);
  const mail = await mailTo(who.email, before);
  const link = /https:\/\/\S*\/account\/reset-password\S*/u.exec(mail.text)?.[0];
  if (!link) throw new Error("The email holds no link to finish the account.");
  await page.goto(link);
  await page.getByLabel("Name", { exact: true }).fill(who.name);
  await page.getByLabel("Password", { exact: true }).fill(note.password);
  await page.getByLabel("Confirm password", { exact: true }).fill(note.password);
  await page.getByRole("button", { name: "Finish setup", exact: true }).click();
  await page.getByRole("link", { name: "Sign in with your new password" }).click();
  await expect(page).toHaveURL(/\/account\/sign-in/);
}

/** Signs in if the page asks, then approves the computer. */
async function approveIn(page: Page, who: ReturnType<typeof person>) {
  const password = page.getByLabel(/^password$/i);
  const approve = page.getByRole("button", { name: /^approve|allow/i });
  await expect(
    password.or(approve).or(page.locator("details.password > summary")).first(),
  ).toBeVisible();
  await foldedPassword(page);
  if (await password.isVisible()) {
    await page.getByLabel("Email", { exact: true }).fill(who.email);
    await password.fill(note.password);
    await page.getByRole("button", { name: /^sign in$/i }).click();
  }
  await approve.click();
  await expect(page.getByText(/approved|connected|return to dohc/i).first()).toBeVisible();
}

/** Signs this computer in from its sign-in card: address, code, the browser, approval. */
async function connect(pc: Computer, who: ReturnType<typeof person>, page: Page, isNew: boolean) {
  const address = pc.page.getByTestId("cloud-server-url");
  const own = pc.page.getByTestId("cloud-own-server");
  await expect(address.or(own)).toBeVisible();
  if (await own.isVisible()) await own.click();
  await address.fill(note.origin);
  await pc.page.getByTestId("cloud-connect-start").click();
  const code = pc.page.getByTestId("cloud-user-code");
  await expect(code).toBeVisible({ timeout: 60_000 });
  await page.goto(
    `${note.origin}/device?user_code=${encodeURIComponent((await code.textContent())!.trim())}`,
  );
  if (isNew) await signUp(page, who);
  await approveIn(page, who);
}

// --- What the app and the disk say -------------------------------------------
const registry = (page: Page) =>
  page.evaluate(
    async () => (await (window as unknown as Api).dohcDesktop.getWorkspaceRegistry()).workspaces,
  );
async function homeOf(pc: Computer) {
  await expect
    .poll(async () => (await registry(pc.page)).length, { timeout: 60_000 })
    .toBeGreaterThan(0);
  return (await registry(pc.page)).find((workspace) => !workspace.shareView)!;
}
const ready = (page: Page) =>
  expect(page.getByTestId("workspace-shell")).toHaveAttribute("data-ready", "true", {
    timeout: 120_000,
  });
const read = (root: string, path: string) => {
  try {
    return readFileSync(join(root, path), "utf8");
  } catch {
    return "";
  }
};
async function storageUsed(page: Page): Promise<number> {
  const answer = await page.evaluate(() =>
    (window as unknown as Api).dohcDesktop.readServerAccountUsage({}),
  );
  if (answer.status !== "available") throw new Error(`Storage answered ${answer.status}.`);
  return answer.usage.storageBytes;
}
const count = (text: string, needle: string) => text.split(needle).length - 1;
async function typeInto(pc: Computer, path: string, text: string) {
  await openHomeFile(pc.page, path);
  const editor = pc.page.getByTestId("canvas-file-modal").getByTestId("markdown-editor");
  await expect(editor).toBeVisible();
  await editor.click();
  await pc.page.keyboard.press(DOCUMENT_END);
  await pc.page.keyboard.type(text);
  await expect(editor).toContainText(text.trim());
}
/** Waits for a check to hold and says how long it took. */
async function within(name: string, seconds: number, check: () => Promise<boolean> | boolean) {
  const began = Date.now();
  await expect.poll(check, { timeout: seconds * 1000, intervals: [500], message: name }).toBe(true);
  say(`${name}: ${((Date.now() - began) / 1000).toFixed(1)} s`);
}
const syncWords = async (page: Page) => {
  const status = page.getByTestId("sync-status");
  if (!(await status.count())) return "no sync status shown";
  const label = await status
    .getByRole("button")
    .first()
    .getAttribute("aria-label")
    .catch(() => null);
  return `${await status.first().getAttribute("data-state")} / ${label ?? (await status.first().innerText())}`;
};

// --- Taking a computer off the network ---------------------------------------
function network(pc: Computer, on: boolean) {
  if (process.env.RC_CAN_CUT_NETWORK !== "1")
    throw new Error("This machine's network is not the test's to cut.");
  if (process.platform === "win32") {
    const root = join(pc.app, "..");
    const engine = readdirSync(join(root, "resources"), { recursive: true })
      .map(String)
      .find((path) => path.endsWith("dohc-workspace-engine.exe"));
    if (!engine) throw new Error("The packaged engine was not found.");
    const script = on
      ? "Remove-NetFirewallRule -DisplayName 'rc-cut-*'"
      : [pc.app, join(root, "resources", engine)]
          .map(
            (path, index) =>
              `New-NetFirewallRule -DisplayName 'rc-cut-${index}' -Direction Outbound -Program '${path}' -Action Block | Out-Null`,
          )
          .join("; ");
    execFileSync("powershell", ["-NoProfile", "-Command", script], { stdio: "pipe" });
  } else {
    const rule = on
      ? "pass all\n"
      : "block drop out quick proto { tcp udp } to any port 443\npass all\n";
    execFileSync("sudo", ["pfctl", "-q", "-f", "-"], {
      input: rule,
      stdio: ["pipe", "pipe", "pipe"],
    });
    if (!on) {
      try {
        execFileSync("sudo", ["pfctl", "-q", "-e"], { stdio: "pipe" });
      } catch {
        /* already on */
      }
      execFileSync("sudo", ["pfctl", "-q", "-F", "states"], { stdio: "pipe" });
    }
  }
}

const running: Computer[] = [];
const launch = async (pc: Computer) => {
  if (!running.includes(pc)) running.push(pc);
  return start(pc);
};

test.describe.configure({ mode: "default" });
test.setTimeout(14 * 60_000);
test.beforeAll(async () => {
  mkdirSync(out, { recursive: true });
  chrome = await chromium.launch({ channel: "chrome", headless: process.env.RC_HEADED !== "1" });
});
test.afterEach(async ({}, info) => {
  if (info.status !== info.expectedStatus)
    for (const pc of running)
      if (pc.page && pc.child?.exitCode === null) await shoot(pc.page, `failed-${pc.name}`);
  for (const pc of running.splice(0)) {
    if (pc.errors.length)
      say(`${pc.name}: ${pc.errors.length} page errors, first: ${pc.errors[0]!.slice(0, 160)}`);
    await stop(pc).catch((error) => say(`${pc.name}: ${String(error).slice(0, 160)}`));
  }
  for (const context of contexts.splice(0)) await context.close().catch(() => undefined);
});
test.afterAll(async () => chrome?.close());

/** Why a new canvas's welcome buttons can't be clicked: which ancestor hides them, and whether the window paints. */
function welcomeState() {
  const chain = [];
  for (
    let el = document.querySelector("[data-current-canvas] .cv-welcome button");
    el;
    el = el.parentElement
  ) {
    const style = getComputedStyle(el);
    const box = el.getBoundingClientRect();
    chain.push([
      el.tagName,
      el.className.toString().slice(0, 40),
      style.display,
      style.visibility,
      style.opacity,
      Math.round(box.width),
      Math.round(box.height),
    ]);
  }
  const marks = document
    .querySelector("[data-current-canvas] .cv-ink-surface")
    ?.getAttribute("data-marks");
  return {
    page: document.visibilityState,
    focus: document.hasFocus(),
    size: [innerWidth, innerHeight],
    marks,
    chain,
  };
}
/** A new person makes their home, canvas, page and list, then turns on sync. */
async function firstComputer(pc: Computer, who: ReturnType<typeof person>, web: Page) {
  const desk = await launch(pc);
  await expect(desk.getByRole("heading", { name: "Welcome to dohc" })).toBeVisible({
    timeout: 60_000,
  });
  await shoot(desk, `${pc.name}-welcome`);
  await desk.getByRole("button", { name: "Create folder and canvas" }).click();
  await ready(desk);
  const home = await homeOf(pc);
  const title = await createCanvas(desk).catch(async (error) => {
    say(`${pc.name}: new canvas state ${JSON.stringify(await desk.evaluate(welcomeState))}`);
    throw error;
  });
  await openCanvasSyncSettings(desk);
  await desk.getByTestId("settings-cloud-connect").click();
  await connect(pc, who, web, true);
  await expect(desk.getByTestId("settings-row-account")).toContainText(who.email, {
    timeout: 60_000,
  });
  await expect(desk.getByRole("switch", { name: "Sync this workspace" })).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await expect(desk.getByTestId("cloud-sync-code")).toBeVisible({ timeout: 60_000 });
  await shoot(desk, `${pc.name}-sync-on`);
  await closeCanvasSyncSettings(desk);
  return { home, title };
}
async function secondComputer(pc: Computer, who: ReturnType<typeof person>, web: Page) {
  const desk = await launch(pc);
  await desk.getByTestId("first-run-join-synced").click({ timeout: 60_000 });
  await connect(pc, who, web, false);
  const join = desk.getByTestId("join-workspace-start");
  await expect(join).toBeEnabled({ timeout: 60_000 });
  await shoot(desk, `${pc.name}-join`);
  const began = Date.now();
  await join.click();
  await ready(desk);
  say(`${pc.name}: joined and opened in ${((Date.now() - began) / 1000).toFixed(1)} s`);
  return homeOf(pc);
}

// --- A home from 0.4.0 ---------------------------------------------------------
const historyKeys = (page: Page, workspaceId: string) =>
  page.evaluate(async (id) => {
    const keys: string[] = [];
    let cursor: unknown;
    for (let turn = 0; turn < 20; turn += 1) {
      const result = await (window as unknown as Api).dohcDesktop.listHistory({
        workspaceId: id,
        limit: 50,
        ...(cursor ? { cursor: cursor as never } : {}),
      });
      if (result.status !== "ready") throw new Error(`History answered ${result.status}.`);
      for (const entry of result.entries)
        if (entry.kind === "file")
          keys.push(`file ${JSON.stringify(entry.moment.id)} ${entry.moment.path}`);
        else if (entry.kind === "collection")
          keys.push(`list ${entry.name} ${JSON.stringify(entry.change)}`);
      if (!result.nextCursor) break;
      cursor = result.nextCursor;
    }
    return keys;
  }, workspaceId);
function filesIn(root: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    const name = path.slice(root.length + 1).replaceAll("\\", "/");
    if (!name.startsWith(".dohc/"))
      found[name] = createHash("sha256").update(readFileSync(path)).digest("hex");
  }
  return found;
}
function installNew() {
  const from = need("RC_NEW");
  if (process.platform === "win32")
    execFileSync(from, ["/S"], { stdio: "ignore", timeout: 180_000 });
  else {
    execFileSync("rm", ["-rf", "/Applications/dohc.app"]);
    execFileSync("ditto", [from, "/Applications/dohc.app"]);
  }
}

test("a home made with 0.4.0 updates to this version", async () => {
  test.skip(process.env.RC_OLD !== "1", "0.4.0 is not installed here.");
  const pc = computer("upgrade");
  const old = await launch(pc);
  await expect(old.getByRole("heading", { name: "Create a workspace" })).toBeVisible({
    timeout: 60_000,
  });
  await old.getByLabel("Workspace name").fill("Old home");
  const make = old.getByRole("button", { name: /^Create (workspace|and play)$/u });
  await expect(make).toBeEnabled();
  if ((await make.innerText()).includes("play"))
    await old
      .getByTestId("workshop-island")
      .locator('[role="switch"],[role="checkbox"],input')
      .first()
      .click();
  await old.getByRole("button", { name: "Create workspace", exact: true }).click();
  await ready(old);
  const home = await homeOf(pc);
  const trip = join(home.rootPath, "Trip.md");
  for (const text of ["First plan.", "Second plan.", "Third plan."]) {
    writeFileSync(trip, `# Trip\n\n${text}\n`);
    await delay(7_000);
  }
  mkdirSync(join(home.rootPath, "Drawings"), { recursive: true });
  const shape = {
    id: "one",
    type: "rectangle",
    x: 80,
    y: 80,
    width: 240,
    height: 120,
    angle: 0,
    strokeColor: "#1e1e1e",
    backgroundColor: "#ffc9c9",
    fillStyle: "solid",
    strokeWidth: 2,
    strokeStyle: "solid",
    roughness: 1,
    opacity: 100,
    groupIds: [],
    frameId: null,
    roundness: null,
    seed: 1,
    version: 1,
    versionNonce: 1,
    isDeleted: false,
    boundElements: null,
    updated: 1,
    link: null,
    locked: false,
  };
  writeFileSync(
    join(home.rootPath, "Drawings", "Map.excalidraw"),
    JSON.stringify({
      type: "excalidraw",
      version: 2,
      source: "rc",
      elements: [shape],
      appState: {},
      files: {},
    }),
  );
  await old.keyboard.press("ControlOrMeta+k");
  await old
    .getByTestId("command-palette")
    .getByRole("option", { name: "New Collection", exact: true })
    .click();
  const dialog = old.getByTestId("new-collection-dialog");
  await dialog.getByLabel("Collection name").fill("Volunteers");
  await dialog.getByTestId("new-collection-create").click();
  const list = old.getByRole("region", { name: "Volunteers", exact: true });
  await list.getByRole("grid").getByRole("button", { name: "Add record", exact: true }).click();
  // Enter saves the record and opens the next empty row.
  for (const name of ["Linh", "Zoe"]) {
    const input = list.locator("[data-cell-editor] input");
    await expect(input).toHaveValue("");
    await input.fill(name);
    await input.press("Enter");
    await expect(list.getByRole("grid")).toContainText(name);
  }
  await old.keyboard.press("Escape");
  await delay(5_000);
  await shoot(old, "old-list");
  const before = await historyKeys(old, home.workspaceId);
  say(`0.4.0 recorded ${before.length} history entries`);
  expect(
    before.filter((key) => key.startsWith("file") && key.endsWith(" Trip.md")).length,
  ).toBeGreaterThanOrEqual(3);
  await stop(pc);
  const files = filesIn(home.rootPath);
  say(`files: ${Object.keys(files).join(", ")}`);

  installNew();
  const page = await launch(pc);
  await ready(page);
  await shoot(page, "updated-first-open");
  expect((await homeOf(pc)).workspaceId).toBe(home.workspaceId);
  const now = filesIn(home.rootPath);
  for (const [name, hash] of Object.entries(files)) expect(now[name], name).toBe(hash);
  say(
    `files added by the update: ${
      Object.keys(now)
        .filter((name) => !files[name])
        .join(", ") || "none"
    }`,
  );
  const after = await historyKeys(page, home.workspaceId);
  const part = (key: string) => (key.startsWith("file") ? key : key.slice(0, 40));
  const kept = new Set(after.map(part));
  expect(before.filter((key) => !kept.has(part(key)))).toEqual([]);
  say(`history after the update: ${after.length} entries, none lost`);

  await createCanvas(page);
  await placeCanvasFile(page, "Trip.md");
  await expect(page.getByText("Third plan.").first()).toBeVisible();
  await typeInto(pc, "Trip.md", " Typed after the update.");
  await within("an edit after the update is on disk", 60, () =>
    read(home.rootPath, "Trip.md").includes("Typed after the update."),
  );
  await closeHomeFile(page);
  await openHomeFile(page, "Drawings/Map.excalidraw");
  await expect(page.getByTestId("canvas-file-modal").locator("canvas").first()).toBeVisible({
    timeout: 60_000,
  });
  await shoot(page, "updated-drawing");
  await closeHomeFile(page);
  await page.getByRole("button", { name: "Add", exact: true }).click();
  const picker = page.getByRole("dialog", { name: "Add to canvas" });
  await picker.getByRole("button", { name: "Table", exact: true }).click();
  await shoot(page, "updated-add-table");
  await picker.getByText("Volunteers", { exact: true }).first().click();
  const widget = page.getByRole("article", { name: "Volunteers", exact: true });
  await expect(widget).toContainText("Linh", { timeout: 60_000 });
  await expect(widget).toContainText("Zoe");
  await shoot(page, "updated-canvas");
  await openHomeHistory(page);
  await shoot(page, "updated-history");
  await page.keyboard.press("Escape");

  await stop(pc);
  await launch(pc);
  await ready(pc.page);
  await expect(pc.page.getByRole("article", { name: "Volunteers", exact: true })).toContainText(
    "Linh",
    { timeout: 60_000 },
  );
  expect(read(home.rootPath, "Trip.md")).toContain("Typed after the update.");
  expect(pc.errors).toEqual([]);
});

test("two computers and a browser", async () => {
  const ana = person("Ana");
  const one = computer("ana-one");
  const two = computer("ana-two", APP_B);
  const web = await (await browserFor()).newPage();
  const { home, title } = await firstComputer(one, ana, web);
  writeFileSync(join(home.rootPath, "Lisbon plan.md"), "# Lisbon\n\nLand at 10:40.\n");
  await expect
    .poll(
      () =>
        one.page.evaluate(
          async (id) =>
            (
              await (window as unknown as Api).dohcDesktop.listWorkspaceFiles({ workspaceId: id })
            ).files.map((file) => file.path),
          home.workspaceId,
        ),
      { timeout: 60_000 },
    )
    .toContain("Lisbon plan.md");
  await placeCanvasFile(one.page, "Lisbon plan.md");
  const before = await storageUsed(one.page);
  await createCanvasList(one.page, "Packing");
  await delay(3_000);
  say(
    `one empty list added ${((await storageUsed(one.page)) - before).toLocaleString("en")} bytes to the account's storage`,
  );
  await shoot(one.page, "one-canvas");

  const other = await test.step("the second computer signs in and gets everything", async () => {
    const joined = await secondComputer(two, ana, web);
    expect(joined.workspaceId).toBe(home.workspaceId);
    await within("the page reached the second computer", 120, () =>
      read(joined.rootPath, "Lisbon plan.md").includes("Land at 10:40."),
    );
    await expect(
      two.page
        .getByRole("navigation", { name: "Open canvases" })
        .getByRole("button", { name: title, exact: true }),
    ).toBeVisible({ timeout: 120_000 });
    await expect(two.page.getByRole("article", { name: "Packing", exact: true })).toBeVisible({
      timeout: 60_000,
    });
    await shoot(two.page, "two-canvas");
    return joined;
  });

  const both = (text: string) => () =>
    count(read(home.rootPath, "Lisbon plan.md"), text) === 1 &&
    count(read(other.rootPath, "Lisbon plan.md"), text) === 1;
  await test.step("an edit on each reaches the other", async () => {
    await typeInto(one, "Lisbon plan.md", " From the first computer.");
    await within("first computer's edit on both disks", 120, both("From the first computer."));
    await closeHomeFile(one.page);
    await typeInto(two, "Lisbon plan.md", " From the second computer.");
    await within("second computer's edit on both disks", 120, both("From the second computer."));
    await closeHomeFile(two.page);
  });

  if (process.env.RC_CAN_CUT_NETWORK === "1")
    await test.step("the second computer goes offline, both edit, and it comes back", async () => {
      network(two, false);
      try {
        await typeInto(two, "Lisbon plan.md", " Written offline.");
        await closeHomeFile(two.page);
        writeFileSync(join(other.rootPath, "Offline note.md"), "Made with no network.\n");
        await typeInto(one, "Lisbon plan.md", " Written meanwhile.");
        await closeHomeFile(one.page);
        await delay(25_000);
        say(`offline, the second computer says: ${await syncWords(two.page)}`);
        await shoot(two.page, "two-offline");
        expect(read(home.rootPath, "Offline note.md")).toBe("");
        expect(read(other.rootPath, "Lisbon plan.md")).toContain("Written offline.");
      } finally {
        network(two, true);
      }
      await within("offline work reached the first computer", 180, () =>
        read(home.rootPath, "Offline note.md").includes("no network"),
      );
      await within(
        "both offline edits on both disks",
        180,
        () => both("Written offline.")() && both("Written meanwhile.")(),
      );
      say(`back online, the second computer says: ${await syncWords(two.page)}`);
    });

  await test.step("both close and reopen, still signed in, with the same work", async () => {
    await stop(one);
    await stop(two);
    for (const pc of [one, two]) {
      await launch(pc);
      await ready(pc.page);
    }
    await expect(two.page.getByRole("article", { name: "Packing", exact: true })).toBeVisible({
      timeout: 60_000,
    });
    await typeInto(two, "Lisbon plan.md", " After reopening.");
    await within("an edit after reopening on both disks", 180, both("After reopening."));
    await closeHomeFile(two.page);
    for (const pc of [one, two]) {
      const status = await pc.page.evaluate(() =>
        (window as unknown as Api).dohcDesktop.cloudStatus({}),
      );
      expect(status.connected).toBe(true);
    }
  });

  await test.step("the same home opens in a browser and takes an edit", async () => {
    const page = await (await browserFor({ viewport: { width: 1280, height: 800 } })).newPage();
    await page.goto(`${note.origin}/workspaces`);
    await foldedPassword(page);
    await page.getByLabel("Email", { exact: true }).fill(ana.email);
    await page.getByLabel("Password", { exact: true }).fill(note.password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.locator(".cv-bar h1")).toHaveText(title, { timeout: 60_000 });
    await expect(page.locator(".cv-card").getByText("Land at 10:40.")).toBeVisible({
      timeout: 60_000,
    });
    await shoot(page, "browser-canvas");
    await page.getByRole("button", { name: "Edit Lisbon plan", exact: true }).click();
    const editor = page.locator('.cv-card [contenteditable="true"]');
    await expect(editor).toBeVisible({ timeout: 60_000 });
    await editor.getByText("Land at 10:40.").click();
    await page.keyboard.press(DOCUMENT_END);
    await page.keyboard.type(" From the browser.");
    await within("the browser's edit on both disks", 120, both("From the browser."));
    await shoot(page, "browser-edited");
  });
  for (const text of [
    "From the first computer.",
    "From the second computer.",
    "After reopening.",
    "From the browser.",
  ])
    expect(both(text)(), text).toBe(true);
  expect([...one.errors, ...two.errors]).toEqual([]);
});

/** The phone is driven by hand from the lane's own emulator, so this computer waits for what it writes. */
test("a computer and the phone trade edits", async () => {
  test.setTimeout(70 * 60_000);
  const pc = computer("phone-desk");
  const web = await (await browserFor()).newPage();
  const home = await secondComputer(pc, person("Ana"), web);
  const page = () => read(home.rootPath, "Lisbon plan.md");
  await within("the page reached this computer", 180, () => page().includes("Land at 10:40."));
  await typeInto(pc, "Lisbon plan.md", " For the phone.");
  await closeHomeFile(pc.page);
  await shoot(pc.page, "phone-desk-ready");
  const earlier = ["From the phone.", "Phone offline.", "Phone reopened."];
  await within("all three phone edits reached disk once", 40 * 60, () =>
    earlier.every((text) => count(page(), text) === 1),
  );
  const fromPath = "Lisbon plan.md", toPath = "Lisbon itinerary.md";
  const renamed = () => read(home.rootPath, toPath);
  const typed = "Phone after rename.";
  const present = (texts: string[]) => {
    const contents = renamed();
    return !existsSync(join(home.rootPath, fromPath)) && texts.every((text) => count(contents, text) === 1);
  };
  await test.step("rename the confirmed phone save in dohc, then receive a phone edit under its new name", async () => {
    await delay(35000); // Let the person verify Saved and leave the phone editor before Stop.
    // The two most recently visited canvases keep editors mounted, even when hidden.
    const tabs = pc.page.getByRole("navigation", { name: "Open canvases" });
    await tabs.getByRole("button", { name: "Canvas", exact: true }).click();
    await expect(pc.page.locator("[data-current-canvas] .cv-welcome")).toBeVisible();
    say("Mounted editors after switching tabs: " + await pc.page.getByTestId("markdown-editor").count());
    await pc.page.getByRole("button", { name: "New canvas", exact: true }).click();
    await expect(pc.page.getByTestId("markdown-editor")).toHaveCount(0);
    await shoot(pc.page, "phone-desk-editors-closed");
    await delay(3000);
    expect(earlier.every(t=>count(page(),t)===1)).toBe(true);
    const stopped=await pc.page.evaluate(async input=> (window as unknown as Api).dohcDesktop.stopOwnerLiveDocument(input), {workspaceId:home.workspaceId,path:fromPath});
    say("Stop live editing returned "+JSON.stringify(stopped));
    expect(stopped.keptEdits).not.toBe("kept");
    await delay(5000);
    expect(earlier.every(t=>count(page(),t)===1)).toBe(true);
    await pc.page.evaluate(async (move) => {
      await (window as unknown as Api).dohcDesktop.moveWorkspacePath(move);
    }, { workspaceId: home.workspaceId, fromPath, toPath });
    await within("the renamed file kept the phone text", 120, () => present(earlier));
    await delay(8000);
    const live = await pc.page.evaluate(async input => (window as unknown as Api).dohcDesktop.listOwnerLiveDocuments(input),{workspaceId:home.workspaceId});
    const moved = live.documents.find(d=>d.path===toPath);
    say("New live state "+JSON.stringify({canResume:moved?.canResume,status:moved?.status,stopped:moved?.stopped}));
    if (moved?.canResume) await pc.page.evaluate(async input=>(window as unknown as Api).dohcDesktop.resumeOwnerLiveDocument(input), {workspaceId:home.workspaceId,path:toPath});
    await within("the phone edited the new name", 12 * 60, () => present([...earlier, typed]));
  });
  await test.step("restart the desktop and verify the next desktop edit on the phone", async () => {
    await stop(pc);
    expect(present([...earlier, typed])).toBe(true);
    await launch(pc);
    await ready(pc.page);
    expect(present([...earlier, typed])).toBe(true);
    const proof = randomBytes(4).toString("hex");
    const sent = "Desktop after restart " + proof + ".";
    await typeInto(pc, toPath, " " + sent);
    await closeHomeFile(pc.page);
    // The person testing on the phone reads the random code from the renamed page and echoes it.
    await within("the phone read and echoed the new desktop edit", 12 * 60, () =>
      present([...earlier, typed, sent, "Phone saw " + proof + "."]),
    );
  });
  await shoot(pc.page, "phone-desk-done");
  expect(pc.errors).toEqual([]);
});

test("a full account still receives, and marks what it could not send", async () => {
  const full = person("Full");
  const one = computer("full-one");
  const two = computer("full-two", APP_B);
  const web = await (await browserFor()).newPage();
  const { home } = await firstComputer(one, full, web);
  writeFileSync(join(home.rootPath, "shared.md"), "# Shared\n\nStarting together.\n");
  const other = await secondComputer(two, full, web);
  await within("the page reached the second computer", 120, () =>
    read(other.rootPath, "shared.md").includes("Starting together."),
  );

  // Fill to just under the limit, then one file with no room.
  const usage = await one.page.evaluate(() =>
    (window as unknown as Api).dohcDesktop.readServerAccountUsage({}),
  );
  if (usage.status !== "available" || !usage.usage.storageLimitBytes)
    throw new Error("The server gave no storage figures.");
  const room = usage.usage.storageLimitBytes - usage.usage.storageBytes;
  say(
    `room before filling: ${(room / 1e6).toFixed(1)} MB of ${(usage.usage.storageLimitBytes / 1e6).toFixed(1)} MB`,
  );
  const chunk = 4_000_000;
  const files = Math.floor((room - 1_500_000) / chunk);
  for (let index = 0; index < files; index += 1)
    writeFileSync(join(home.rootPath, `filler-${index}.bin`), randomBytes(chunk));
  await within("the filler files reached the second computer", 420, () =>
    Array.from({ length: files }, (_, index) =>
      existsSync(join(other.rootPath, `filler-${index}.bin`)),
    ).every(Boolean),
  );
  writeFileSync(join(home.rootPath, "no-room.bin"), randomBytes(6_000_000));
  const button = one.page.getByTestId("sync-status").getByRole("button").first();
  await expect(button).toHaveAccessibleName(/limit reached|full/iu, { timeout: 180_000 });
  say(`full, the first computer says: ${await syncWords(one.page)}`);
  await button.click();
  await shoot(one.page, "full-status");
  await one.page.keyboard.press("Escape");

  writeFileSync(join(other.rootPath, "small.md"), "A small change with room.\n");
  await within("the other computer's change still arrived", 180, () =>
    read(home.rootPath, "small.md").includes("with room"),
  );
  expect(existsSync(join(other.rootPath, "no-room.bin"))).toBe(false);
  expect(statSync(join(home.rootPath, "no-room.bin")).size).toBe(6_000_000);
  await expect(button).toHaveAccessibleName(/limit reached|full/iu);

  await test.step("closing and reopening keeps the mark", async () => {
    await stop(one);
    await launch(one);
    await ready(one.page);
    await expect(
      one.page.getByTestId("sync-status").getByRole("button").first(),
    ).toHaveAccessibleName(/limit reached|full/iu, { timeout: 180_000 });
    await shoot(one.page, "full-after-reopen");
  });
  expect([...one.errors, ...two.errors]).toEqual([]);
});

test("a home with eight empty lists turns on sync", async () => {
  const who = person("Lia");
  const pc = computer("lia");
  const web = await (await browserFor()).newPage();
  const desk = await launch(pc);
  await desk.getByRole("button", { name: "Create folder and canvas" }).click({ timeout: 60_000 });
  await ready(desk);
  const home = await homeOf(pc);
  writeFileSync(join(home.rootPath, "Plan.md"), "# Plan\n\nBefore sync.\n");
  await createCanvas(desk);
  for (let index = 1; index <= 8; index += 1) await createCanvasList(desk, `List ${index}`);
  say("made eight empty lists with no account");
  await openCanvasSyncSettings(desk);
  await desk.getByTestId("settings-cloud-connect").click();
  await connect(pc, who, web, true);
  await expect(desk.getByTestId("settings-row-account")).toContainText(who.email, {
    timeout: 60_000,
  });
  await delay(90_000);
  await shoot(desk, "eight-lists-sync");
  const usage = await desk.evaluate(() =>
    (window as unknown as Api).dohcDesktop.readServerAccountUsage({}),
  );
  if (usage.status === "available")
    say(
      `storage used: ${usage.usage.storageBytes.toLocaleString("en")} of ${usage.usage.storageLimitBytes?.toLocaleString("en")} bytes`,
    );
  for (const alert of await desk.getByRole("alert").allInnerTexts()) say(`the app says: ${alert}`);
  await expect(desk.getByRole("switch", { name: "Sync this workspace" })).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await expect(desk.getByTestId("cloud-sync-code")).toBeVisible();
  await closeCanvasSyncSettings(desk);
  say(`sync says: ${await syncWords(desk)}`);
});

const LISTS = 22;
const listsOf = (page: Page, workspaceId: string) =>
  page.evaluate(async (id) => {
    const names: string[] = [];
    let after: string | undefined;
    for (;;) {
      const answer = await (window as unknown as Api).dohcDesktop.dataset({
        action: "list",
        workspaceId: id,
        limit: 50,
        ...(after ? { after } : {}),
      });
      if (answer.kind !== "list") throw new Error(`Collections answered ${answer.kind}.`);
      names.push(...answer.datasets.map((entry) => entry.name));
      if (!answer.nextCursor) return names.sort();
      after = answer.nextCursor;
    }
  }, workspaceId);
// Observe only. No app reload, notice actions or programmatic retries of a list read.
async function observeListLoads(desk: Page) {
  await desk.evaluate(() => {
    const watch = {
      start: performance.timeOrigin,
      began: performance.now(),
      phase: "connecting",
      events: [] as string[],
      affected: [] as string[],
    };
    Object.assign(window, { quotaWatch: watch });
    const last = new Map<string, string>();
    function sample() {
      const alerts = Array.from(
        document.querySelectorAll('[role="alert"]'),
        (node) => node.textContent ?? "",
      );
      const note = (key: string, state: string) => {
        if (last.get(key) === state) return;
        last.set(key, state);
        watch.events.push(
          [Math.round(performance.now() - watch.began), watch.phase, key, state].join(" "),
        );
      };
      for (const alert of alerts) {
        if (!alert.includes("rules changed")) continue;
        const name = /could not load (List \d+)\./.exec(alert)?.[1];
        if (name && !watch.affected.includes(name)) watch.affected.push(name);
      }
      note(
        "alerts",
        JSON.stringify({
          rules: alerts
            .filter((t) => t.includes("rules changed"))
            .map((t) => t.match(/List \d+/)?.[0] ?? "other"),
          storage: alerts.some((t) => t.includes("storage limit")),
        }),
      );
      for (const article of document.querySelectorAll("article.cv-card")) {
        const name = document
          .getElementById(article.getAttribute("aria-labelledby") ?? "")
          ?.textContent?.trim();
        if (!name || !/^List \d+$/.test(name)) continue;
        const rules = article.textContent?.includes("rules changed");
        if (rules && !watch.affected.includes(name)) watch.affected.push(name);
        const add = article.querySelector<HTMLButtonElement>('button[aria-label="New record"]');
        note(
          name,
          [
            rules ? "rules" : "-",
            article.textContent?.includes("Try again") ? "retry" : "-",
            add ? (add.disabled ? "disabled" : "enabled") : "absent",
          ].join("/"),
        );
      }
    }
    sample();
    setInterval(sample, 200);
    new MutationObserver(() => sample()).observe(document.body, {childList:true,subtree:true,characterData:true});
  });
}
async function sampleLoads(desk: Page, phase: string) {
  const trace = await desk.evaluate((phase) => {
    const watch = (
      window as unknown as {
        quotaWatch: {
          start: number;
          began: number;
          phase: string;
          events: string[];
          affected: string[];
        };
      }
    ).quotaWatch;
    if (!watch || watch.start !== performance.timeOrigin) throw Error("Window reloaded");
    watch.phase = phase;
    watch.events.push(Math.round(performance.now() - watch.began) + " " + phase);
    return watch;
  }, phase);
  writeFileSync(join(out, "quota-trace.json"), JSON.stringify(trace, null, 2));
  say("Phase " + phase + "; affected " + JSON.stringify(trace.affected));
  return trace.affected;
}

/** A home with 22 empty lists and no account signs in, which starts sending everything. */
async function manyLists(pc: Computer, who: ReturnType<typeof person>, web: Page) {
  const desk = await launch(pc);
  await desk.getByRole("button", { name: "Create folder and canvas" }).click({ timeout: 60_000 });
  await ready(desk);
  const home = await homeOf(pc);
  writeFileSync(join(home.rootPath, "Plan.md"), "# Plan\n\nBefore sync.\n");
  await createCanvas(desk);
  for (let index = 1; index <= LISTS; index += 1) await createCanvasList(desk, `List ${index}`);
  const names = await listsOf(desk, home.workspaceId);
  expect(names).toHaveLength(LISTS);
  say(`made ${LISTS} empty lists with no account`);
  if (process.env.RC_PART === "refused") await observeListLoads(desk);
  await openCanvasSyncSettings(desk);
  await desk.getByTestId("settings-cloud-connect").click();
  await connect(pc, who, web, true);
  await expect(desk.getByTestId("settings-row-account")).toContainText(who.email, {
    timeout: 60_000,
  });
  return { desk, home, names };
}
const syncSwitch = (page: Page) => page.getByRole("switch", { name: "Sync this workspace" });
const storageWords = async (page: Page) => {
  const answer = await page.evaluate(() =>
    (window as unknown as Api).dohcDesktop.readServerAccountUsage({}),
  );
  return answer.status === "available"
    ? `storage used: ${answer.usage.storageBytes.toLocaleString("en")} of ${answer.usage.storageLimitBytes?.toLocaleString("en")} bytes`
    : `storage answered ${answer.status}`;
};
/** Sync is on, and a second computer gets every list exactly once. */
async function allListsArrive(
  pc: Computer,
  who: ReturnType<typeof person>,
  web: Page,
  workspaceId: string,
  names: string[],
  onClosed?: () => Promise<void>,
) {
  await expect(pc.page.getByTestId("cloud-sync-code")).toBeVisible({ timeout: 60_000 });
  say(await storageWords(pc.page));
  await shoot(pc.page, `${pc.name}-sync-on`);
  await closeCanvasSyncSettings(pc.page);
  if (onClosed) await onClosed();
  expect(await listsOf(pc.page, workspaceId)).toEqual(names);
  const two = computer(`${pc.name}-two`, APP_B);
  const joined = await secondComputer(two, who, web);
  expect(joined.workspaceId).toBe(workspaceId);
  await within(
    `all ${LISTS} lists, each once, on the second computer`,
    180,
    async () =>
      JSON.stringify(await listsOf(two.page, workspaceId).catch(() => [])) ===
      JSON.stringify(names),
  );
  await expect(two.page.getByRole("article", { name: `List ${LISTS}`, exact: true })).toBeVisible({
    timeout: 60_000,
  });
  await shoot(two.page, `${pc.name}-two-canvas`);
  await delay(5_000);
  say(await storageWords(two.page));
  expect([...pc.errors, ...two.errors]).toEqual([]);
  return two;
}


async function checkSetupCleared(page: Page, phase: string, failure: string) {
  await page.bringToFront();
  const center = page.getByTestId("notice-center");
  const toggle = page.getByTestId("notice-center-toggle");
  await expect(center).toBeHidden();
  const check = async (surface: "canvas" | "notices") => {
    const scope = surface === "canvas" ? page.locator("body") : center;
    const lines = await scope.locator('[role="alert"],[data-notice-row],[data-testid="workspace-shell-error"]').allTextContents();
    const content = await scope.innerText();
    const retries = await scope.getByRole("button", {name:/^(Try again|Trying again…?)$/i}).count();
    const retryActions = await scope.getByTestId("workspace-shell-error-retry").count();
    const stale = [...lines, content].some(line => line.includes(failure) || /storage limit|rules changed|could not enable sync|server limit reached/i.test(line));
    writeFileSync(join(out, phase + "-" + surface + ".json"), JSON.stringify({lines,content,retries,retryActions,stale}, null, 2));
    await shoot(page, phase + "-" + surface);
    say(phase + " " + surface + " stale failure=" + stale + " retries=" + retries + " setup retry=" + retryActions);
    expect.soft(stale).toBe(false);
    expect.soft(retries).toBe(0);
    expect.soft(retryActions).toBe(0);
  };
  await expect(page.getByTestId("sync-status")).toBeVisible();
  await expect(page.getByRole("button", { name: "Fit to canvas", exact: true })).toBeVisible();
  await check("canvas");
  // WorkspaceNotices.tsx renders the bell whenever workspaceErrors.length > 0.
  // A fresh workspace with no notices intentionally unmounts the whole panel.
  if (!(await toggle.count())) {
    await delay(1500);
    if (!(await toggle.count())) {
      await expect(page.getByTestId("workspace-notices")).toHaveCount(0);
      await expect(center).toHaveCount(0);
      await expect(page.locator("[data-notice-row]")).toHaveCount(0);
      await expect(page.getByTestId("sync-status")).toBeVisible();
      await check("canvas");
      writeFileSync(join(out, phase + "-notices.json"), JSON.stringify({bell:false,container:false,rows:0}));
      say(phase + " Notices empty: no bell, notice container or rows on mounted canvas");
      return;
    }
  }
  await toggle.click();
  await expect(center).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await check("notices");
  await page.keyboard.press("Escape");
  await expect(center).toBeHidden();
}
test("22 lists refused partway all arrive once after a retry", async () => {
  const who = person("Lia");
  const pc = computer("lia");
  const web = await (await browserFor()).newPage();
  const { desk, home, names } = await manyLists(pc, who, web);
  // The server has room for some of them, and gives more room two minutes after its first refusal.
  await expect(desk.getByTestId("cloud-sync-stopped")).toContainText("storage limit", {
    timeout: 100_000,
  });
  await expect(syncSwitch(desk)).toHaveAttribute("aria-checked", "false", { timeout: 60_000 });

  await expect.soft(desk.getByTestId("workspace-notices")).toHaveCount(1);
  await expect.soft(desk.getByTestId("notice-center-toggle")).toHaveCount(1);
  const failure = (await desk.getByTestId("cloud-sync-stopped").innerText()).trim();
  expect(failure).toContain("storage limit");
  say("Setup failure: " + failure);
  await delay(5_000);
  await shoot(desk, "lists-refused");
  const usage = await desk.evaluate(() => (window as unknown as Api).dohcDesktop.readServerAccountUsage({}));
  if (usage.status !== "available" || usage.usage.storageLimitBytes !== 250000 || usage.usage.storageBytes < 10240)
    throw new Error("Expected partial uploads before the quota increase");
  const expected = Math.floor(usage.usage.storageBytes / 1024) + " KB of 244 KB";
  const summary = desk.getByTestId("cloud-usage-summary");
  await expect.soft(summary).toContainText(expected, { timeout: 15000 });
  say("Usage after refusal, expected " + expected + ", Settings showed " + await summary.textContent({timeout: 3000}));
  say(`refused: ${await storageWords(desk)}`);
  const words = await desk.getByRole("alert").allInnerTexts();
  const settings = desk.getByTestId("settings-row-sync-workspace");
  await settings.scrollIntoViewIfNeeded();
  const message = await settings.innerText();
  say("Settings explains storage limit: " + message.includes("storage limit"));
  say("Alert reports rules changed: " + words.some((text) => text.includes("rules changed")));
  await shoot(desk, "lists-refused-settings");
  for (const alert of words) say(`the app says: ${alert.replaceAll("\n", " | ")}`);
  expect(await listsOf(desk, home.workspaceId)).toEqual(names);
  await sampleLoads(desk, "waiting-without-input");
  await delay(20_000);

  await sampleLoads(desk, "before-sync-retry");
  await expect.soft(desk.getByTestId("cloud-sync-stopped")).toContainText(failure);
  await expect.soft(desk.getByTestId("workspace-shell-error")).toContainText("storage limit");
  await expect.soft(desk.getByTestId("workspace-shell-error-retry")).toHaveCount(1);
  const visible = await settings.evaluate((el) => {
    const box = el.getBoundingClientRect();
    return (
      box.top < innerHeight &&
      box.bottom > 0 &&
      el.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))
    );
  });
  say("Storage row visible after scrolling: " + visible);
  const full = await settings.innerText();
  say("Storage row still explains limit: " + full.includes("storage limit"));
  await expect
    .poll(() => storageWords(desk).catch(() => ""), { timeout: 300_000, intervals: [10_000] })
    .toContain("of 1,000,000,000 bytes");

  // Usage can answer while the disposable server is still restarting.
  for (let i = 0; i < 3; i += 1) {
    await delay(10000);
    expect(await storageWords(desk)).toContain("of 1,000,000,000 bytes");
  }
  await sampleLoads(desk,"quota-raised");
  const before = JSON.parse(readFileSync(join(out, "quota-trace.json"), "utf8")) as {events:string[]};
  const alerts = before.events.filter(t => t.includes(" alerts ")).map(t => JSON.parse(t.split(" alerts ")[1]!) as {rules:string[];storage:boolean});
  expect.soft(alerts.some(a => a.storage)).toBe(true);
  expect.soft(alerts.flatMap(a => a.rules)).toEqual([]);
  const storageAt = alerts.findIndex(a => a.storage);
  expect.soft(storageAt >= 0 && alerts.slice(storageAt).every(a => a.storage)).toBe(true);
  let tries = 0;
  await expect
    .poll(
      async () => {
        const control = syncSwitch(desk);
        if (
          (await control.getAttribute("aria-checked")) === "true" &&
          (await desk.getByTestId("cloud-sync-code").count())
        )
          return true;
        if (
          tries === 0 && (await control.getAttribute("aria-checked")) === "false" &&
          (await control.isEnabled())
        ) {
          tries += 1;
          await sampleLoads(desk, "sync-retry-" + tries);
          await control.click();
        }
        return false;
      },
      { timeout: 7 * 60_000, intervals: [15_000] },
    )
    .toBe(true);
  say(`sync turned on after ${tries} more tries`);
  expect(tries).toBe(1);
  await expect.soft(desk.getByTestId("cloud-sync-stopped")).toHaveCount(0);
  await sampleLoads(desk, "sync-on");
  await delay(6_000);
  await sampleLoads(desk, "before-close-settings");
  const second = await allListsArrive(pc, who, web, home.workspaceId, names, () => checkSetupCleared(desk,"after-settings",failure));
  const again = await sampleLoads(desk, "before-edit");
  expect.soft(again).toEqual([]);
  const targets = [...new Set(["List 7", "List 20", ...again])];
  await desk.getByRole("button", { name: "Fit to canvas", exact: true }).click();
  await delay(1200);
  await shoot(desk, "after-retry-canvas");
  const blocked: string[] = [];
  for (const name of targets) {
    const list = canvasWidget(desk, name);
    const add = list.getByRole("button", { name: "New record", exact: true }).first();
    const inlineRetry = await list.getByRole("button", { name: "Try again", exact: true }).count();
    const enabled = (await add.isVisible()) && (await add.isEnabled());
    say(name + " after sync: New record enabled=" + enabled + " inline retries=" + inlineRetry);
    if (!enabled || inlineRetry) {
      blocked.push(name);
      continue;
    }
    const marker = "After storage " + name;
    // Activate the existing button from the keyboard, even on a card outside the viewport.
    await add.press("Enter");
    await expect(list.locator("[data-cell-editor] input")).toBeVisible();
    await addRow(list, marker);
    await within(name + " saved on both computers once without a reload", 70, async () => {
      const rows = await savedTexts(desk, home.workspaceId, name).catch(() => []);
      const remote = await savedTexts(second.page, home.workspaceId, name).catch(() => []);
      return [rows, remote].every((values) => values.filter((t) => t === marker).length === 1);
    });
    await sampleLoads(desk, "saved-" + name);
  }
  await checkSetupCleared(desk, "after-edit", failure);
  const affected = await sampleLoads(desk,"after-edit");
  expect.soft(affected).toEqual([]);
  say("Unrecovered: " + JSON.stringify(blocked));
  expect(blocked).toEqual([]);
  expect(visible).toBe(true);
  expect(message).toContain("storage limit");
});

test("22 lists start syncing with room to spare", async () => {
  const who = person("Cleo");
  const pc = computer("cleo");
  const web = await (await browserFor()).newPage();
  const { desk, home, names } = await manyLists(pc, who, web);
  await expect(syncSwitch(desk)).toHaveAttribute("aria-checked", "true", { timeout: 60_000 });
  await allListsArrive(pc, who, web, home.workspaceId, names);
});

// --- A row that only the open window holds --------------------------------------
type Fault = "refuse" | "error" | "hang" | "lost" | "none";
/** Chooses what the test server does with one list's row changes, or reads how many it met. */
async function fault(listId: string, mode?: Fault): Promise<{ mode: string; hits: number }> {
  const response = await fetch(`${note.mail}/fault?list=${listId}${mode ? `&mode=${mode}` : ""}`);
  return (await response.json()) as { mode: string; hits: number };
}
/** Ends the app as a crash or a power cut would: nothing in it runs again. */
/**
 * Waits until dohc counts this start as finished, 30 s after its window loaded. After two starts in a row that
 * ended sooner, the next one checks for an update and starts itself again, which this test can't follow.
 */
const started = (pc: Computer) => delay(Math.max(0, pc.openedAt! + 35_000 - Date.now()));
async function kill(pc: Computer) {
  const child = pc.child!;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  if (process.platform === "win32")
    execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  else {
    try {
      execFileSync("pkill", ["-9", "-P", String(child.pid)]);
    } catch {
      /* no children left */
    }
    child.kill("SIGKILL");
  }
  await Promise.race([exited, delay(15_000)]);
  await Promise.race([pc.browser?.close().catch(() => undefined), delay(5_000)]);
  await delay(2_000);
}
/** Whether a value waits in the app's own file of unsent rows. */
function waitsOnDisk(root: string, text: string): boolean {
  // A Collection's copy lives in its workspace, not in the app's profile.
  return readdirSync(join(root, ".dohc", "local"), { recursive: true })
    .map(String)
    .filter((path) => path.endsWith("offline-writes.json") || path.endsWith("list-changes.json"))
    .some((path) => readFileSync(join(root, ".dohc", "local", path), "utf8").includes(text));
}
const listId = (page: Page, workspaceId: string, name: string) =>
  page.evaluate(
    async ([id, wanted]) => {
      let after: string | undefined;
      for (;;) {
        const answer = await (window as unknown as Api).dohcDesktop.dataset({
          action: "list",
          workspaceId: id!,
          limit: 50,
          ...(after ? { after } : {}),
        });
        if (answer.kind !== "list") throw new Error(`Collections answered ${answer.kind}.`);
        const found = answer.datasets.find((entry) => entry.name === wanted);
        if (found) return found.datasetId;
        if (!answer.nextCursor) throw new Error("The new list has no id.");
        after = answer.nextCursor;
      }
    },
    [workspaceId, name],
  );
/** Opens an empty row to type in. A new list opens with its first row ready, and then offers no Add record. */
async function startRow(list: ReturnType<typeof canvasWidget>) {
  const input = list.locator("[data-cell-editor] input");
  const add = list.getByRole("button", { name: "New record", exact: true }).first();
  await expect(input.or(add).first()).toBeVisible();
  if (!(await input.isVisible())) await add.click();
}
/** Closes the notices in the corner, which can cover what a person wants to press. */
async function closeNotices(page: Page) {
  const close = page
    .getByTestId("notice-toasts")
    .getByRole("button", { name: /^(Close|Dismiss)/u });
  for (let press = 0; press < 5 && (await close.count()) > 0; press++) {
    await close
      .first()
      .click({ timeout: 5_000 })
      .catch(() => undefined);
    await delay(400);
  }
}
async function addRow(list: ReturnType<typeof canvasWidget>, text: string, shown = true) {
  await startRow(list);
  const input = list.locator("[data-cell-editor] input");
  await input.fill(text);
  await input.press("Enter");
  if (shown) await expect(list).toContainText(text);
  else await delay(500);
  // The next empty row can open after the first Escape.
  const add = list.getByRole("button", { name: "New record", exact: true }).first();
  for (let press = 0; press < 5; press++) {
    await list.page().keyboard.press("Escape");
    await delay(400);
    if (!(await input.isVisible()) && await add.isVisible()) return;
  }
}
/** Presses each Try again a list offers until none is left, as a person would. Says how many it pressed. */
async function tryAgain(list: ReturnType<typeof canvasWidget>): Promise<number> {
  const again = list.getByRole("button", { name: "Try again", exact: true });
  let pressed = 0;
  for (let round = 0; round < 120 && (await again.count()) > 0; round++) {
    await again
      .first()
      .click({ timeout: 5_000 })
      .then(
        () => pressed++,
        () => undefined,
      );
    await delay(600);
  }
  return pressed;
}
/** Every text the list's saved records hold, read from the list and not from the rows a window draws. */
const savedTexts = (page: Page, workspaceId: string, name: string): Promise<string[]> =>
  page.evaluate(
    async ([id, wanted]) => {
      const ask = (request: object) =>
        (window as unknown as Api).dohcDesktop.dataset({
          workspaceId: id!,
          ...request,
        } as never) as Promise<unknown>;
      let path: string | undefined;
      for (let after: string | undefined; !path;) {
        const answer = (await ask({ action: "list", limit: 50, ...(after ? { after } : {}) })) as {
          datasets: Array<{ name: string; datasetPath: string }>;
          nextCursor?: string | null;
        };
        path = answer.datasets.find((entry) => entry.name === wanted)?.datasetPath;
        if (!path && !answer.nextCursor) throw new Error("The list is missing.");
        after = answer.nextCursor ?? undefined;
      }
      const { dataset } = (await ask({ action: "describe", datasetPath: path })) as {
        dataset: {
          revision: number;
          revisionSha256: string;
          operations: Array<{ kind: string; operationId: string }>;
        };
      };
      const texts: string[] = [];
      for (let after: unknown; ;) {
        const { result } = (await ask({
          action: "invoke",
          datasetPath: path,
          revision: dataset.revision,
          revisionSha256: dataset.revisionSha256,
          operationId: dataset.operations.find((operation) => operation.kind === "read")!
            .operationId,
          input: { limit: 50, ...(after ? { after } : {}) },
          idempotencyKey: crypto.randomUUID(),
        })) as {
          result: { rows: Array<{ values: Record<string, unknown> }>; nextCursor?: unknown };
        };
        for (const row of result.rows)
          for (const value of Object.values(row.values))
            // A record's own id is among its values.
            if (
              typeof value === "string" &&
              !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(value)
            )
              texts.push(value);
        if (!result.nextCursor) return texts;
        after = result.nextCursor;
      }
    },
    [workspaceId, name],
  );
/** Files of unsent rows dohc could not read and set aside. */
const setAside = (root: string) =>
  readdirSync(join(root, ".dohc", "local"), { recursive: true })
    .map(String)
    .filter((path) => path.includes("list-changes.unreadable"));
const oneLine = (text: string) => text.replaceAll(/\s*\n\s*/gu, " | ").slice(0, 400);

const ROW_CASES: Array<{ name: string; server?: Fault; cut?: "now" | "known"; wait: number }> = [
  { name: "refused", server: "refuse", wait: 6 },
  { name: "error", server: "error", wait: 6 },
  { name: "no answer", server: "hang", wait: 40 },
  { name: "answer lost", server: "lost", wait: 6 },
  { name: "cut, ended at once", cut: "now", wait: 3 },
  { name: "cut, ended later", cut: "now", wait: 45 },
  { name: "known offline", cut: "known", wait: 5 },
];
for (const [group, cases] of [
  ["a server that fails", ROW_CASES.filter((item) => item.server)],
  ["a lost connection", ROW_CASES.filter((item) => item.cut)],
] as const)
  test(`rows survive the app dying after ${group}`, async () => {
    test.setTimeout(30 * 60_000);
    const who = person("Ana");
    const pc = computer("rows");
    const web = await (await browserFor()).newPage();
    const { home } = await firstComputer(pc, who, web);
    const results: Array<Record<string, unknown>> = [];
    for (const [index, item] of cases.entries())
      await test.step(item.name, async () => {
        const slug = item.name.replaceAll(/\W+/gu, "-");
        const result: Record<string, unknown> = { case: item.name };
        const names = [`New ${index + 1}`, `Edit ${index + 1}`];
        const before = `Before ${index + 1}`,
          fresh = `Fresh row ${index + 1}`,
          edited = `After ${index + 1}`;
        try {
          const canvasTitle = await createCanvas(pc.page);
          for (const name of names) await createCanvasList(pc.page, name);
          const [adds, edits] = names.map((name) => canvasWidget(pc.page, name)) as [
            ReturnType<typeof canvasWidget>,
            ReturnType<typeof canvasWidget>,
          ];
          // Both lists have to clear the toolbar at the bottom of the window.
          for (let step = 0; step < 3; step++)
            await pc.page.getByRole("button", { name: "Zoom out", exact: true }).click();
          await delay(1_000);
          await addRow(edits, before);
          await delay(6_000);
          const ids: string[] = [];
          for (const name of names)
            await expect
              .poll(
                () =>
                  listId(pc.page, home.workspaceId, name).then(
                    (id) => (ids.push(id), true),
                    () => false,
                  ),
                { timeout: 60_000, intervals: [2_000] },
              )
              .toBe(true);
          await started(pc);
          if (item.server) for (const id of ids) await fault(id, item.server);
          if (item.cut) network(pc, false);
          if (item.cut === "known") {
            const cutAt = Date.now();
            await expect
              .poll(() => syncWords(pc.page), { timeout: 120_000, intervals: [2_000] })
              .toMatch(/offline|reach/iu)
              .then(
                () => (result.saidOfflineAfterMs = Date.now() - cutAt),
                async () => (result.stillSaid = await syncWords(pc.page)),
              );
            await delay(10_000);
          }
          const began = Date.now();
          await addRow(adds, fresh, false);
          const cell = await fieldCells(edits, "Name");
          await editCell(edits, cell.first(), edited);
          result.typedInMs = Date.now() - began;
          await delay(item.wait * 1000);
          await shoot(pc.page, `${slug}-before-end`);
          result.sync = await syncWords(pc.page);
          result.alerts = (await pc.page.getByRole("alert").allInnerTexts()).map(oneLine);
          result.status = (await pc.page.getByRole("status").allInnerTexts())
            .map(oneLine)
            .filter(Boolean);
          result.newList = oneLine(await adds.innerText());
          result.editList = oneLine(await edits.innerText());
          if (item.server)
            result.hits = await Promise.all(ids.map(async (id) => (await fault(id)).hits));
          result.newOnDisk = waitsOnDisk(home.rootPath, fresh);
          result.editOnDisk = waitsOnDisk(home.rootPath, edited);
          await kill(pc);
          if (item.server) for (const id of ids) await fault(id, "none");
          if (item.cut) network(pc, true);
          await launch(pc);
          await ready(pc.page);
          // Ended this way, the app can open on the canvas used before.
          result.reopenedOn = await pc.page
            .locator("[data-current-canvas]")
            .getAttribute("aria-label");
          if (result.reopenedOn !== canvasTitle)
            await pc.page
              .getByRole("navigation", { name: "Open canvases" })
              .getByRole("button", { name: canvasTitle, exact: true })
              .click();
          result.canvas = canvasTitle;
          const [addsNow, editsNow] = names.map((name) => canvasWidget(pc.page, name)) as [
            ReturnType<typeof canvasWidget>,
            ReturnType<typeof canvasWidget>,
          ];
          await expect(editsNow).toContainText(/Before|After/u, { timeout: 90_000 });
          const shows = (list: ReturnType<typeof canvasWidget>, text: string) =>
            expect(list)
              .toContainText(text, { timeout: 60_000 })
              .then(
                () => true,
                () => false,
              );
          [result.newKept, result.editKept] = await Promise.all([
            shows(addsNow, fresh),
            shows(editsNow, edited),
          ]);
          result.newCopies = count(await addsNow.innerText(), fresh);
          result.alertsAfter = (await pc.page.getByRole("alert").allInnerTexts()).map(oneLine);
          await shoot(pc.page, `${slug}-reopened`);
          // Try again sends each one once more. The list then holds each exactly once, and this computer keeps neither.
          result.triedAgain = [await tryAgain(addsNow), await tryAgain(editsNow)];
          await delay(8_000);
          [result.newSaved, result.editSaved] = await Promise.all(
            names.map((name) => savedTexts(pc.page, home.workspaceId, name)),
          );
          result.leftOnDisk =
            waitsOnDisk(home.rootPath, fresh) || waitsOnDisk(home.rootPath, edited);
          result.setAside = setAside(home.rootPath);
          await shoot(pc.page, `${slug}-tried-again`);
        } catch (error) {
          result.harness = String(error).slice(0, 3_000);
          await shoot(pc.page, `${slug}-stopped`);
          if (item.cut)
            try {
              network(pc, true);
            } catch {
              /* already back */
            }
          if (pc.child?.exitCode !== null || pc.child?.signalCode) {
            await launch(pc);
            await ready(pc.page);
          }
        }
        results.push(result);
        say(JSON.stringify(result));
        writeFileSync(join(out, "rows.json"), JSON.stringify(results, null, 2));
        expect.soft(result.harness, `${item.name}: the test itself`).toBeUndefined();
        expect
          .soft(result.newKept, `${item.name}: the new row is there after reopening`)
          .toBe(true);
        expect.soft(result.editKept, `${item.name}: the edit is there after reopening`).toBe(true);
        expect.soft(result.newSaved, `${item.name}: the new row is saved once`).toEqual([fresh]);
        expect.soft(result.editSaved, `${item.name}: the edit is saved once`).toEqual([edited]);
        expect.soft(result.leftOnDisk, `${item.name}: nothing is left to send`).toBe(false);
        expect.soft(result.setAside, `${item.name}: the file stays readable`).toEqual([]);
      });
  });

test("rows survive the app ending while it saves them", async () => {
  test.setTimeout(30 * 60_000);
  const pc = computer("saving");
  const web = await (await browserFor()).newPage();
  const { home } = await firstComputer(pc, person("Ana"), web);
  const results: Array<Record<string, unknown>> = [];
  for (let round = 1; round <= 6; round++) {
    const canvasTitle = await createCanvas(pc.page);
    const name = `Saving ${round}`;
    await createCanvasList(pc.page, name);
    const list = canvasWidget(pc.page, name);
    await delay(6_000);
    let id = "";
    await expect
      .poll(
        () =>
          listId(pc.page, home.workspaceId, name).then(
            (found) => ((id = found), true),
            () => false,
          ),
        { timeout: 60_000, intervals: [2_000] },
      )
      .toBe(true);
    await started(pc);
    await fault(id, "hang");
    // Rows go in one after another until the app is gone, so it ends at any point of a save.
    const entered: Array<{ text: string; at: number }> = [];
    let ended = false;
    const typing = (async () => {
      await startRow(list);
      for (let at = 1; !ended; at++) {
        const text = `Round ${round} row ${at}`;
        const input = list.locator("[data-cell-editor] input");
        await input.fill(text, { timeout: 5_000 });
        await input.press("Enter", { timeout: 5_000 });
        entered.push({ text, at: Date.now() });
      }
    })().catch((error: unknown) =>
      ended ? undefined : say(`typing stopped: ${String(error).slice(0, 300)}`),
    );
    await delay(1_200 + Math.random() * 800);
    const endedAt = Date.now();
    await kill(pc);
    ended = true;
    await typing;
    // A row entered half a second before the end had time to reach the disk. A later one may have, or may not.
    const old = entered.filter(({ at }) => at < endedAt - 500).map(({ text }) => text);
    const onDisk = entered
      .filter(({ text }) => waitsOnDisk(home.rootPath, `"${text}"`))
      .map(({ text }) => text);
    await fault(id, "none");
    await launch(pc);
    await ready(pc.page);
    if ((await pc.page.locator("[data-current-canvas]").getAttribute("aria-label")) !== canvasTitle)
      await pc.page
        .getByRole("navigation", { name: "Open canvases" })
        .getByRole("button", { name: canvasTitle, exact: true })
        .click();
    const now = canvasWidget(pc.page, name);
    await expect(now.getByRole("grid")).toBeVisible({ timeout: 90_000 });
    await delay(5_000);
    await shoot(pc.page, `saving-${round}-reopened`);
    const pressed = await tryAgain(now);
    await delay(4_000);
    const saved = await savedTexts(pc.page, home.workspaceId, name);
    const records = Object.fromEntries(
      entered.map(({ text }) => [text, saved.filter((found) => found === text).length]),
    );
    const result = {
      round,
      entered: entered.length,
      old: old.length,
      onDisk: onDisk.length,
      pressed,
      records,
      setAside: setAside(home.rootPath),
    };
    results.push(result);
    say(JSON.stringify(result));
    writeFileSync(join(out, "saving.json"), JSON.stringify(results, null, 2));
    await shoot(pc.page, `saving-${round}-tried-again`);
    expect.soft(old.length, `round ${round}: rows were entered`).toBeGreaterThan(0);
    expect
      .soft(
        old.filter((text) => !onDisk.includes(text)),
        `round ${round}: rows that never reached the disk`,
      )
      .toEqual([]);
    expect
      .soft(
        Object.entries(records).filter(
          ([text, found]) => found !== (onDisk.includes(text) ? 1 : 0),
        ),
        `round ${round}: rows lost or saved twice`,
      )
      .toEqual([]);
    expect.soft(result.setAside, `round ${round}: the file stays readable`).toEqual([]);
  }
});

test("an emailed invitation opens dohc from a real browser", async () => {
  test.skip(
    process.env.RC_LINK !== "1",
    "Only a throwaway machine may change which app opens dohc links.",
  );
  const ana = person("Cleo");
  const ben = person("Ben");
  const owner = computer("cleo-owner");
  const web = await (await browserFor()).newPage();
  const { title, home } = await firstComputer(owner, ana, web);
  await createCanvasList(owner.page, "Stock");
  await addRow(canvasWidget(owner.page, "Stock"), "Lanterns");
  const readStock = () => savedTexts(owner.page, home.workspaceId, "Stock");
  await expect.poll(async () => {
    try { return await readStock(); }
    catch (e) { if (String(e).includes("The list is missing.")) return []; throw e; }
  }, { timeout: 60_000 }).toContain("Lanterns");
  const stock = await owner.page.evaluate(async (workspaceId) => {
    const result = await (window as unknown as Api).dohcDesktop.dataset({
      action: "list", workspaceId, limit: 50,
    });
    if (result.kind !== "list") throw new Error("Could not list the owner's Collections");
    return result.datasets.find((entry) => entry.name === "Stock")!;
  }, home.workspaceId);
  await createCanvas(owner.page);
  await owner.page
    .getByRole("navigation", { name: "Open canvases" })
    .getByRole("button", { name: title, exact: true })
    .click({ button: "right" });
  await owner.page.getByRole("menuitem", { name: "Share canvas…" }).click();
  const sheet = owner.page.getByTestId("share-dialog");
  await sheet.getByTestId("share-email").fill(ben.email);
  await sheet.getByTestId("share-access").click();
  await owner.page.getByTestId("share-access-edit").click();
  await sheet.getByRole("button", { name: "Include Stock" }).click();
  await sheet.getByTestId(`canvas-share-list-${stock.datasetId}`)
    .getByRole("checkbox", { name: /^Edit record/ }).check();
  await sheet.getByTestId("share-create").click();
  await expect(sheet.getByTestId("share-invited")).toContainText(ben.email, { timeout: 60_000 });
  await shoot(owner.page, "owner-invited");
  const mail = await mailTo(ben.email);
  const url = /^Open canvas:\r?\n(\S+)/mu.exec(mail.text)?.[1];
  if (!url) throw new Error("The invitation email holds no canvas address.");
  say("the invitation email arrived with a canvas address");
  await stop(owner);

  // The guest has dohc installed and has opened it once. macOS could hand the link to a second copy of the app.
  if (mac) rmSync(APP_B, { recursive: true, force: true });
  const guest: Computer = { ...computer("ben-guest"), installed: true };
  guest.profile = mac
    ? join(homedir(), "Library", "Application Support", "@dohc", "desktop")
    : join(process.env.APPDATA!, "@dohc", "desktop");
  await launch(guest);
  await expect(guest.page.getByRole("heading", { name: "Welcome to dohc" })).toBeVisible({
    timeout: 60_000,
  });
  await stop(guest);

  const visitor = await (await browserFor({ viewport: null })).newPage();
  await visitor.goto(url);
  const open = visitor.getByRole("link", { name: "Open in dohc", exact: true });
  await expect(open).toBeVisible();
  await expect(visitor.locator("body")).not.toContainText(ana.email);
  await shoot(visitor, "invitation-page");

  await test.step("with dohc closed, the link starts it", async () => {
    expect(runningApps()).toBe(0);
    await open.click();
    await within("dohc started from the link", 60, () => runningApps() > 0);
    await delay(20_000);
    screenshotDesktop("link-cold-start");
    if (mac) execFileSync("pkill", ["-f", "/Applications/dohc.app/Contents/MacOS/dohc"]);
    else execFileSync("taskkill", ["/IM", "dohc.exe", "/T", "/F"], { stdio: "ignore" });
    await within("dohc closed", 30, () => runningApps() === 0);
  });

  await test.step("with dohc open, the link brings the invitation, and signing in opens the canvas", async () => {
    await launch(guest);
    await expect(guest.page.getByRole("heading", { name: "Welcome to dohc" })).toBeVisible({
      timeout: 60_000,
    });
    await visitor.bringToFront();
    await open.click();
    const card = guest.page.getByTestId("share-handoff-surface");
    await expect(card).toContainText("Sign in with the email address the invitation was sent to.", {
      timeout: 60_000,
    });
    await shoot(guest.page, "guest-invitation");
    await guest.page.getByTestId("cloud-connect-start").click();
    const code = guest.page.getByTestId("cloud-user-code");
    await expect(code).toBeVisible({ timeout: 60_000 });
    const account = await (await browserFor()).newPage();
    await account.goto(
      `${note.origin}/device?user_code=${encodeURIComponent((await code.textContent())!.trim())}`,
    );
    await signUp(account, ben);
    await approveIn(account, ben);
    const invitation = guest.page.getByTestId("canvas-invitation");
    await expect(invitation).toContainText(ana.email, { timeout: 60_000 });
    await expect(invitation).toContainText(title);
    await shoot(guest.page, "guest-card");
    await guest.page.getByTestId("canvas-invitation-open").click();
    await expect(guest.page.getByTestId("shared-workspace-view")).toHaveAttribute(
      "data-ready",
      "true",
      { timeout: 120_000 },
    );
    await shoot(guest.page, "guest-canvas");
    await expect.soft(guest.page.getByText("Opening Room…")).toHaveCount(0, { timeout: 45_000 });
    await shoot(guest.page, "guest-canvas-settled");
  });
  await test.step("a guest returns from Files and edits an included list without its source files", async () => {
    const files = guest.page.getByRole("tab", { name: "Files", exact: true });
    await files.click();
    if (!stock.datasetPath) throw new Error("The fixture is missing the owner's Collection path.");
    const file = guest.page.getByRole("navigation", { name: "Shared files" })
      .getByRole("button", { name: stock.datasetPath, exact: true });
    await expect(guest.page.getByRole("navigation", { name: "Shared files" })).toBeVisible();
    await expect(file).toHaveCount(0);
    await shoot(guest.page, "guest-files-no-source");
    const canvas = guest.page.getByRole("tab", {name:"Canvas",exact:true});
    await canvas.click();
    const grid = guest.page.getByRole("grid");
    const input = grid.locator("[data-cell-editor] input");
    await expect.poll(async () => {
      await grid.getByRole("gridcell").filter({ hasText: "Lanterns" }).click();
      await guest.page.keyboard.press("F2");
      return input.count();
    }, { timeout: 60_000, intervals: [1_000] }).toBe(1);
    await input.fill("Paper lanterns");
    await input.press("Enter");
    await expect(grid).toContainText("Paper lanterns");
    await launch(owner);
    await ready(owner.page);
    await expect.poll(readStock, { timeout: 120_000 }).toEqual(["Paper lanterns"]);
    await expect(canvas).toHaveAttribute("aria-selected", "true");
    await expect(grid).toContainText("Paper lanterns");
    await shoot(guest.page, "guest-edited-stock-after-files");
  });
  expect([...owner.errors, ...guest.errors]).toEqual([]);
});

function runningApps(): number {
  if (process.platform === "win32") {
    const list = execFileSync("tasklist", ["/FI", "IMAGENAME eq dohc.exe", "/FO", "CSV", "/NH"], {
      encoding: "utf8",
    });
    return count(list, '"dohc.exe"');
  }
  try {
    return execFileSync("pgrep", ["-f", "/Applications/dohc.app/Contents/MacOS/dohc"], {
      encoding: "utf8",
    })
      .trim()
      .split("\n").length;
  } catch {
    return 0;
  }
}
function screenshotDesktop(name: string) {
  const path = join(out, `${String(++shots).padStart(2, "0")}-${name}.png`);
  try {
    if (mac) execFileSync("screencapture", ["-x", path]);
    else
      execFileSync("powershell", [
        "-NoProfile",
        "-Command",
        `Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[Windows.Forms.SystemInformation]::VirtualScreen; $i=New-Object Drawing.Bitmap $b.Width,$b.Height; $g=[Drawing.Graphics]::FromImage($i); $g.CopyFromScreen($b.Location,[Drawing.Point]::Empty,$b.Size); $i.Save('${path}')`,
      ]);
  } catch (error) {
    say(`no desktop screenshot: ${String(error).slice(0, 120)}`);
  }
}

test("entering rows quickly", async () => {
  test.setTimeout(25 * 60_000);
  const pc = computer("speed");
  const web = await (await browserFor()).newPage();
  const { home } = await firstComputer(pc, person("Ben"), web);
  const results: Array<Record<string, unknown>> = [];
  const at = (sorted: number[], share: number) =>
    Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))]!);
  for (const phase of [
    { name: "Answering 1", rows: 100, server: "none" as Fault },
    { name: "Silent 1", rows: 200, server: "hang" as Fault },
    { name: "Answering 2", rows: 100, server: "none" as Fault },
    { name: "Silent 2", rows: 200, server: "hang" as Fault },
  ]) {
    await createCanvas(pc.page);
    await createCanvasList(pc.page, phase.name);
    const list = canvasWidget(pc.page, phase.name);
    await delay(8_000);
    let id = "";
    await expect
      .poll(
        () =>
          listId(pc.page, home.workspaceId, phase.name).then(
            (found) => ((id = found), true),
            () => false,
          ),
        { timeout: 60_000, intervals: [2_000] },
      )
      .toBe(true);
    await fault(id, phase.server);
    await startRow(list);
    await expect(list.locator("[data-cell-editor] input")).toBeVisible();
    // Typed inside the window, so the numbers hold the app's own work and not the test driver's.
    const measured = await pc.page.evaluate(
      async ({ rows, prefix }) => {
        const frame = () => new Promise<number>((done) => requestAnimationFrame(done));
        const gaps: number[] = [],
          waits: number[] = [];
        let running = true,
          last = performance.now();
        const watch = () => {
          const now = performance.now();
          gaps.push(now - last);
          last = now;
          if (running) requestAnimationFrame(watch);
        };
        requestAnimationFrame(watch);
        const editor = () => document.querySelector<HTMLInputElement>("[data-cell-editor] input");
        const write = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
        const began = performance.now();
        for (let row = 1; row <= rows; row++) {
          const start = performance.now();
          const input = editor();
          if (!input) return { error: `The editor was gone before row ${row}.` };
          input.focus();
          write.call(input, `${prefix} ${row}`);
          input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
          await Promise.resolve();
          input.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: "Enter",
              code: "Enter",
              bubbles: true,
              cancelable: true,
            }),
          );
          // Ready for the next row: the editor is there again and empty.
          for (let tries = 0; tries < 600 && (editor()?.value ?? "x") !== ""; tries++)
            await frame();
          waits.push(performance.now() - start);
        }
        const total = performance.now() - began;
        running = false;
        return { total, waits, gaps };
      },
      { rows: phase.rows, prefix: phase.name },
    );
    if ("error" in measured) throw new Error(measured.error);
    const typedAt = Date.now();
    const result: Record<string, unknown> = {
      phase: phase.name,
      rows: phase.rows,
      totalMs: Math.round(measured.total!),
    };
    for (const [name, values] of [
      ["row", measured.waits!],
      ["frame", measured.gaps!],
    ] as const) {
      const sorted = [...values].sort((a, b) => a - b);
      result[name] = { median: at(sorted, 0.5), p95: at(sorted, 0.95), longest: at(sorted, 1) };
    }
    if (phase.server === "hang") {
      result.onDisk = await expect
        .poll(() => waitsOnDisk(home.rootPath, `"${phase.name} ${phase.rows}"`), {
          timeout: 15_000,
          intervals: [50],
        })
        .toBe(true)
        .then(
          () => Date.now() - typedAt,
          () => "no",
        );
    } else {
      await expect
        .poll(async () => (await savedTexts(pc.page, home.workspaceId, phase.name)).length, {
          timeout: 180_000,
          intervals: [500],
        })
        .toBe(phase.rows)
        .then(
          () => (result.savedAfterMs = Date.now() - typedAt),
          () => (result.savedAfterMs = "not in 3 minutes"),
        );
      const saved = await savedTexts(pc.page, home.workspaceId, phase.name);
      result.saved = saved.length;
      result.different = new Set(saved).size;
    }
    results.push(result);
    say(JSON.stringify(result));
    writeFileSync(join(out, "speed.json"), JSON.stringify(results, null, 2));
    await shoot(pc.page, phase.name.replaceAll(" ", "-"));
  }
});

/** Signs in from this window's settings again, as whoever `web` is or signs up as. */
async function signInAgain(
  pc: Computer,
  who: ReturnType<typeof person>,
  web: Page,
  isNew: boolean,
): Promise<string[]> {
  const desk = pc.page;
  await openCanvasSyncSettings(desk);
  await desk.getByTestId("settings-cloud-connect").click();
  const address = desk.getByTestId("cloud-server-url"),
    own = desk.getByTestId("cloud-own-server"),
    begin = desk.getByTestId("cloud-connect-start"),
    code = desk.getByTestId("cloud-user-code");
  await expect(address.or(own).or(begin).or(code).first()).toBeVisible();
  if (!(await code.isVisible())) {
    if (!(await address.isVisible()) && (await own.isVisible())) await own.click();
    if (await address.isVisible()) await address.fill(note.origin);
    await begin.click();
  }
  await expect(code).toBeVisible({ timeout: 60_000 });
  await web.goto(
    `${note.origin}/device?user_code=${encodeURIComponent((await code.textContent())!.trim())}`,
  );
  if (isNew) await signUp(web, who);
  await approveIn(web, who);
  // dohc may ask first, in the system's own box.
  const asked: string[] = [];
  const row = desk.getByTestId("settings-row-account");
  const until = Date.now() + 90_000;
  while (Date.now() < until) {
    if (
      (await row.count()) > 0 &&
      ((await row.innerText().catch(() => "")) || "").includes(who.email)
    )
      break;
    if (nativeButton(pc, false)) {
      screenshotDesktop(`asked-before-${who.name}`);
      const button = nativeButton(pc, true);
      if (button) asked.push(button);
    }
    await delay(1_500);
  }
  if (!((await row.innerText().catch(() => "")) || "").includes(who.email)) {
    screenshotDesktop(`not-signed-in-${who.name}`);
    await shoot(web, `not-signed-in-${who.name}-browser`);
  }
  await expect(row).toContainText(who.email, { timeout: 5_000 });
  await shoot(desk, `signed-in-${who.name}`);
  await closeCanvasSyncSettings(desk);
  return asked;
}
/** Finds, and presses if asked to, the button that goes on in the question dohc asks before another account signs in. */
function nativeButton(pc: Computer, press: boolean): string {
  const names = ["Sign in and discard", "Sign in and remove"];
  // The box offers no press action here, so its button gets a click message, then its box the number, then the mouse.
  const pressed = `$w=[IntPtr]$b.Current.NativeWindowHandle; $r=$b.Current.BoundingRectangle
      function Gone { Start-Sleep -Milliseconds 800; -not [Box]::IsWindowVisible($h) }
      if ($w -ne [IntPtr]::Zero) { [void][Box]::PostMessage($w,0xF5,[IntPtr]::Zero,[IntPtr]::Zero); if (Gone) { "$n (click)"; exit }
        [void][Box]::PostMessage($h,0x466,[IntPtr][Box]::GetDlgCtrlID($w),[IntPtr]::Zero); if (Gone) { "$n (number)"; exit } }
      [void][Box]::SetWindowPos($h,[IntPtr](-1),0,0,0,0,3); Start-Sleep -Milliseconds 300
      [void][Box]::SetCursorPos([int]($r.X+$r.Width/2),[int]($r.Y+$r.Height/2)); [Box]::mouse_event(2,0,0,0,[IntPtr]::Zero); [Box]::mouse_event(4,0,0,0,[IntPtr]::Zero)
      if (Gone) { "$n (mouse)"; exit }; [Console]::Error.WriteLine("not pressed: window $w at $r"); exit`;
  try {
    if (mac)
      return execFileSync(
        "osascript",
        [
          "-e",
          `tell application "System Events" to tell (first process whose unix id is ${pc.child!.pid})
  repeat with w in windows
    repeat with holder in ({contents of w} & (sheets of w))
      repeat with b in buttons of holder
        if name of b is in {"${names.join('", "')}"} then
          set n to name of b
          ${press ? "click b" : ""}
          return n
        end if
      end repeat
    end repeat
  end repeat
  return ""
end tell`,
        ],
        { encoding: "utf8", timeout: 20_000 },
      ).trim();
    return execFileSync(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        `Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
Add-Type 'using System; using System.Runtime.InteropServices; public static class Box { [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindowEx(IntPtr p, IntPtr a, string c, string t);
[DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
[DllImport("user32.dll")] public static extern int GetDlgCtrlID(IntPtr h);
[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int w, int t, uint f);
[DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
[DllImport("user32.dll")] public static extern void mouse_event(uint f, uint x, uint y, uint d, IntPtr e); }'
$h=[IntPtr]::Zero
while (($h=[Box]::FindWindowEx([IntPtr]::Zero,$h,'#32770',[NullString]::Value)) -ne [IntPtr]::Zero) {
  $e=[Windows.Automation.AutomationElement]::FromHandle($h)
  foreach ($n in '${names.join("','")}') {
    $c=New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::NameProperty,$n)
    $b=$e.FindFirst([Windows.Automation.TreeScope]::Descendants,$c)
    if ($b) { ${press ? pressed : ""}; $n; exit }
  }
}`,
      ],
      { encoding: "utf8", timeout: 30_000 },
    ).trim();
  } catch (error) {
    say(`looking for the question: ${String(error).slice(0, 300)}`);
    return "";
  }
}

test("a change discarded while signed out never comes back", async () => {
  test.setTimeout(30 * 60_000);
  const ana = person("Ana"),
    ben = person("Ben");
  const pc = computer("signed-out");
  const web = await (await browserFor()).newPage(),
    webBen = await (await browserFor()).newPage();
  const { home } = await firstComputer(pc, ana, web);
  const desk = pc.page;
  const names = ["Discarded", "Kept"];
  await createCanvas(desk);
  for (const name of names) await createCanvasList(desk, name);
  const [gone, kept] = names.map((name) => canvasWidget(desk, name)) as [
    ReturnType<typeof canvasWidget>,
    ReturnType<typeof canvasWidget>,
  ];
  for (let step = 0; step < 3; step++)
    await desk.getByRole("button", { name: "Zoom out", exact: true }).click();
  await delay(1_000);
  await addRow(gone, "Before");
  await delay(6_000);
  const ids: string[] = [];
  for (const name of names)
    await expect
      .poll(
        () =>
          listId(desk, home.workspaceId, name).then(
            (id) => (ids.push(id), true),
            () => false,
          ),
        { timeout: 60_000, intervals: [2_000] },
      )
      .toBe(true);
  const faults = (mode: Fault) => Promise.all(ids.map((id) => fault(id, mode)));
  const hits = () => Promise.all(ids.map(async (id) => (await fault(id)).hits));
  const onDisk = (texts: string[]) =>
    texts.filter((text) => {
      try {
        return waitsOnDisk(home.rootPath, text);
      } catch {
        return false;
      }
    });
  const shown = async (texts: string[]) => {
    const words = await desk.locator("body").innerText();
    return texts.filter((text) => words.includes(text));
  };
  const results: Array<Record<string, unknown>> = [];
  const keep = (result: Record<string, unknown>) => {
    results.push(result);
    say(JSON.stringify(result));
    writeFileSync(join(out, "signed-out.json"), JSON.stringify(results, null, 2));
  };
  /** Leaves three changes unconfirmed, signs out and discards the two in one list there. */
  const discardSignedOut = async (round: number) => {
    const row = `Row ${round} discarded`,
      edited = `Edit ${round} discarded`,
      keeps = `Row ${round} kept`,
      all = [row, edited, keeps];
    await faults("error");
    await addRow(gone, row, false);
    await editCell(gone, (await fieldCells(gone, "Name")).first(), edited);
    await addRow(kept, keeps, false);
    await delay(6_000);
    const result: Record<string, unknown> = { round, before: onDisk(all) };
    await shoot(desk, `round-${round}-unconfirmed`);
    await openCanvasSyncSettings(desk);
    await desk.getByTestId("cloud-disconnect").click();
    await expect(desk.getByTestId("settings-cloud-connect")).toBeVisible({ timeout: 60_000 });
    await closeCanvasSyncSettings(desk);
    await delay(3_000);
    await shoot(desk, `round-${round}-signed-out`);
    result.signedOut = oneLine(await gone.innerText());
    const discard = gone.getByRole("button", { name: "Discard", exact: true });
    await expect(discard.first()).toBeVisible({ timeout: 30_000 });
    let pressed = 0;
    for (; pressed < 10 && (await discard.count()) > 0; pressed++) {
      await closeNotices(desk);
      await discard.first().click();
      await delay(1_000);
    }
    await delay(2_000);
    result.discarded = pressed;
    result.after = onDisk(all);
    await shoot(desk, `round-${round}-discarded`);
    await faults("error");
    expect.soft(result.before, `round ${round}: all three were kept here`).toEqual(all);
    expect.soft(pressed, `round ${round}: two changes to discard`).toBe(2);
    expect.soft(result.after, `round ${round}: only the other one is left`).toEqual([keeps]);
    return { result, row, edited, keeps };
  };

  await test.step("the same account signs in", async () => {
    const { result, row, edited, keeps } = await discardSignedOut(1);
    result.asked = await signInAgain(pc, ana, web, false);
    await delay(12_000);
    await shoot(desk, "round-1-signed-in");
    result.sent = await hits();
    result.shown = await shown([row, edited, keeps]);
    await faults("none");
    result.triedAgain = [await tryAgain(gone), await tryAgain(kept)];
    await delay(8_000);
    result.saved = await Promise.all(names.map((name) => savedTexts(desk, home.workspaceId, name)));
    result.left = onDisk([row, edited, keeps]);
    keep(result);
    expect.soft(result.asked, "nothing to ask the same account").toEqual([]);
    expect.soft((result.sent as number[])[0], "the discarded changes were not sent").toBe(0);
    expect.soft(result.shown, "only the kept change shows").toEqual([keeps]);
    expect.soft(result.saved, "saved once, and nothing discarded").toEqual([["Before"], [keeps]]);
    expect.soft(result.left, "nothing is left to send").toEqual([]);
  });

  await test.step("another account signs in, then the first again", async () => {
    const { result, row, edited, keeps } = await discardSignedOut(2);
    const all = [row, edited, keeps];
    result.asked = await signInAgain(pc, ben, webBen, true);
    await delay(12_000);
    await shoot(desk, "round-2-other-account");
    result.shownToOther = await shown(all);
    result.sentByOther = await hits();
    result.leftForOther = onDisk(all);
    await openCanvasSyncSettings(desk);
    await desk.getByTestId("cloud-disconnect").click();
    await expect(desk.getByTestId("settings-cloud-connect")).toBeVisible({ timeout: 60_000 });
    await closeCanvasSyncSettings(desk);
    result.askedBack = await signInAgain(pc, ana, web, false);
    await delay(15_000);
    result.sentOnReturn = await hits();
    result.shownOnReturn = await shown(all);
    await shoot(desk, "round-2-first-again");
    await faults("none");
    await delay(3_000);
    result.saved = await Promise.all(names.map((name) => savedTexts(desk, home.workspaceId, name)));
    keep(result);
    expect.soft(result.asked, "dohc asked before removing the kept change").toHaveLength(1);
    expect.soft(result.shownToOther, "nothing of the first account shows").toEqual([]);
    expect.soft(result.sentByOther, "nothing was sent as the other account").toEqual([0, 0]);
    expect.soft(result.leftForOther, "the first account's file is gone").toEqual([]);
    expect
      .soft((result.sentOnReturn as number[])[0], "the discarded changes were not sent later")
      .toBe(0);
    expect
      .soft(
        (result.shownOnReturn as string[]).filter((text) => text !== keeps),
        "the discarded changes stay gone",
      )
      .toEqual([]);
    expect.soft((result.saved as string[][])[0], "the server never got them").toEqual(["Before"]);
  });
});
test("a local save is recoverable on both computers after one excludes an already tracked folder", async () => {
  test.skip(process.platform !== "win32");
  const one = computer("writer");
  const two = computer("receiver", APP_B);
  for (const folder of ["Desktop","Documents","Downloads"]) mkdirSync(join(two.home,folder),{recursive:true});
  const personHere = person("Lia");
  const web = await (await browserFor()).newPage();
  const {home} = await firstComputer(one, personHere, web);
  const names=["renders/note.md","renders/data.bin","keep.md"];
  const initial=names.map((_,i)=>Buffer.from("Unique "+i+" "+randomBytes(8).toString("hex")+"\n"));
  mkdirSync(join(home.rootPath,"renders"),{recursive:true});
  names.forEach((name,i)=>writeFileSync(join(home.rootPath,name),initial[i]));
  const other=await secondComputer(two,personHere,web);
  const state=(root:string)=>names.map((p,i)=>{
    const path=join(root,p);
    try{return readFileSync(path).equals(initial[i])?"original":"different"}catch(err){return (err as NodeJS.ErrnoException).code;}
  });
  const both=()=>[state(home.rootPath),state(other.rootPath)];
  const intact=()=>both().flat().every(v=>v==="original");
  const record=async(label:string)=>{
    say(label+" [sender,receiver] [note,binary,control] "+JSON.stringify(both()));
    const observations = [];
    for(const [pc,h] of [[one,home],[two,other]] as const) {
      const db = new DatabaseSync(join(h.rootPath, ".dohc", "engine", "engine.db"), {readOnly:true,timeout:5000});
      try {
        db.exec("BEGIN");
        const identity = db.prepare("SELECT workspace_id, origin_id FROM sync_identity").all();
        const moments = db.prepare(`SELECT moment_id, moment_order, workspace_id, version_id, object_id,
          path, operation, metadata_origin, metadata_summary, recorded_at_ms, before_latest_moment_id,
          before_content_kind, before_present, sync_record_only
          FROM moments WHERE path IN (?,?,?) ORDER BY moment_order`).all(...names);
        const log = db.prepare(`SELECT workspace_id, origin_id, origin_seq, imported, apply_disposition, op_kind,
          json_extract(payload_json,'$.momentId') AS moment_id, json_extract(payload_json,'$.path') AS path,
          json_extract(payload_json,'$.operation') AS operation, json_extract(payload_json,'$.metadata.summary') AS metadata_summary
          FROM replication_log WHERE op_kind='moment.append' ORDER BY recorded_at_ms, origin_seq`).all();
        observations.push({pc:pc.name,at:Date.now(),identity,moments,log,files:state(h.rootPath)});
        db.exec("COMMIT");
      } finally {
        db.close();
      }
    }
    writeFileSync(join(out, label.replaceAll(" ", "-") + "-moments.json"), JSON.stringify(observations,null,2));
  };
  await within("originals reached both computers",120,intact);
  await delay(8000);
  await record("initial");
  expect(intact()).toBe(true);
  await stop(two);
  await launch(two);
  await ready(two.page);
  await delay(16000);
  await record("ordinary restart");
  expect(intact()).toBe(true);
  await stop(two);
  const rules=join(other.rootPath,".dohc","files.toml");
  expect(existsSync(rules)).toBe(false);
  expect(existsSync(join(home.rootPath,".dohc","files.toml"))).toBe(false);
  writeFileSync(rules,'version = 1\n[[rule]]\npath = "renders/**"\ntracked = false\n');
  say("before starting with exclusion "+JSON.stringify(both()));
  expect(intact()).toBe(true);
  await launch(two);
  await ready(two.page);
  await delay(10000);
  await record("exclusion");
  // No file operations after the policy change. Give replication more time, then sample again.
  await delay(20000);
  await record("without edits");
  expect(existsSync(join(home.rootPath,".dohc","files.toml"))).toBe(false);
  expect(both()).toEqual([["original","original","original"],["original","original","original"]]);
});

// Extra Windows cases. The original no-edit reproduction above runs independently.
function inspectPolicy(root: string, path: string) {
  const db = new DatabaseSync(join(root, ".dohc", "engine", "engine.db"), {
    readOnly: true,
    timeout: 5000,
  });
  try {
    db.exec("BEGIN");
    const identity = db.prepare("SELECT workspace_id,origin_id FROM sync_identity").get() as {
      workspace_id: string;
      origin_id: string;
    };
    const moments = db
      .prepare(
        "SELECT moment_id,object_id,path,operation,metadata_summary FROM moments WHERE version_id='main' AND path=? ORDER BY moment_order",
      )
      .all(path) as { moment_id: string; object_id: string; operation: string }[];
    const object = moments.at(-1)?.object_id ?? "";
    const local = db
      .prepare(`SELECT origin_id,origin_seq,op_kind,json_extract(payload_json,'$.operation') AS operation
      FROM replication_log WHERE imported=0 AND op_kind IN ('moment.append','ydoc.update','ydoc.base')
      AND (json_extract(payload_json,'$.path')=? OR json_extract(payload_json,'$.objectId')=?) ORDER BY origin_seq`)
      .all(path, object);
    const aside = db
      .prepare("SELECT reason FROM set_aside_files WHERE path=? AND version_id='main'")
      .get(path)?.reason;
    const updates = db
      .prepare("SELECT seq,update_blob_sha256 FROM ydoc_updates WHERE object_id=? ORDER BY seq")
      .all(object);
    const queue = db
      .prepare(
        "SELECT outbox_id,next_sequence,pending_bytes FROM owner_ydoc_outboxes WHERE object_id=? ORDER BY outbox_id",
      )
      .all(object);
    db.exec("COMMIT");
    return { identity, path, object, moments, aside, local, updates, queue };
  } finally {
    db.close();
  }
}

const exclusion = 'version = 1\n[[rule]]\npath = "renders/**"\ntracked = false\n';
async function policyHome(label: string, account: string, initial: Record<string, string>) {
  const sender = computer(label + "-sender");
  const receiver = computer(label + "-receiver", APP_B);
  for (const folder of ["Desktop", "Documents", "Downloads"])
    mkdirSync(join(receiver.home, folder), { recursive: true });
  const who = person(account);
  const web = await (await browserFor()).newPage();
  const { home } = await firstComputer(sender, who, web);
  const a = home.rootPath;
  mkdirSync(join(a, "renders"), { recursive: true });
  for (const [path, bytes] of Object.entries(initial))
    writeFileSync(join(a, path), bytes, { flag: "wx" });
  const other = await secondComputer(receiver, who, web);
  const b = other.rootPath;
  expect(home.workspaceId).toBe(other.workspaceId);
  expect(a).not.toBe(b);
  await within("all original files on the other disk", 150, () =>
    Object.entries(initial).every(([p, t]) => read(b, p) === t),
  );
  const rules = join(b, ".dohc", "files.toml");
  expect(existsSync(rules)).toBe(false);
  async function barrier(name: string, from = b, to = a) {
    const path = label + "-" + name + ".md",
      body = randomBytes(12).toString("hex") + "\n";
    writeFileSync(join(from, path), body, { flag: "wx" });
    await within(
      "ordinary edit crossed from " + (from === b ? "receiver" : "sender") + " at " + name,
      120,
      () => read(to, path) === body,
    );
    expect(existsSync(join(a, ".dohc", "files.toml"))).toBe(false);
  }
  async function restart(pc: Computer) {
    await stop(pc);
    await launch(pc);
    await ready(pc.page);
    expect((await homeOf(pc)).workspaceId).toBe(home.workspaceId);
  }
  function save(phase: string) {
    const pairs = Object.keys(initial).map((path) => ({
      path,
      sender: inspectPolicy(a, path),
      receiver: inspectPolicy(b, path),
      disk: [a, b].map((root) =>
        existsSync(join(root, path))
          ? createHash("sha256")
              .update(readFileSync(join(root, path)))
              .digest("hex")
          : null,
      ),
    }));
    writeFileSync(join(out, label + "-" + phase + ".json"), JSON.stringify(pairs, null, 2));
    return pairs;
  }
  return { sender, receiver, a, b, workspaceId: home.workspaceId, rules, barrier, restart, save };
}

test("policy: an already open editor cannot send excluded typing", async () => {
  test.skip(process.platform !== "win32");
  const path = "renders/live.md",
    original = "Shared paragraph " + randomBytes(6).toString("hex") + "\n";
  const { sender, receiver, a, b, workspaceId, rules, barrier, restart, save } = await policyHome(
    "editor",
    "Ben",
    { [path]: original },
  );
  const page = receiver.page;
  const editor = (await openHomeFile(page, path)).getByTestId("markdown-editor");
  await expect(editor).toContainText(original.trim());
  await editor.click();
  await page.keyboard.press(DOCUMENT_END);
  const openEditor = await editor.elementHandle();
  await page.evaluate(
    ({ workspaceId, path }) => {
      const messages: string[] = [];
      Object.assign(window, { policyRefusals: messages });
      (window as unknown as Api).dohcDesktop.onEngineYDocSaveState((event) => {
        const r = event.editRefusal;
        if (r?.workspaceId === workspaceId && r.path === path) messages.push(r.message);
      });
    },
    { workspaceId, path },
  );
  await barrier("before");
  writeFileSync(rules, exclusion, { flag: "wx" });
  await within(
    "the rule took effect with the editor still open",
    90,
    () => inspectPolicy(b, path).aside === "rules",
  );
  await barrier("excluded");
  const [baseline] = save("excluded");
  expect(baseline!.receiver.queue.every((q) => q.pending_bytes === 0)).toBe(true);
  expect(baseline!.receiver.object).not.toBe("");
  expect(baseline!.receiver.object).toBe(baseline!.sender.object);
  expect(baseline!.receiver.moments.filter((m) => m.operation === "delete")).toEqual([]);
  expect([read(a, path), read(b, path)]).toEqual([original, original]);
  expect(await editor.evaluate((current, old) => old === current, openEditor)).toBe(true);
  const marker = "PrivateText" + randomBytes(9).toString("hex");
  await editor.click();
  await page.keyboard.press(DOCUMENT_END);
  await page.keyboard.insertText(marker);
  const messages = () =>
    page.evaluate(() => (window as unknown as { policyRefusals: string[] }).policyRefusals);
  await expect
    .configure({ soft: true })
    .poll(messages, { timeout: 30000 })
    .toContainEqual(expect.stringContaining("file rules exclude this file"));
  const refusals = await messages();
  expect.soft(refusals.some(t => t.includes("file rules exclude this file") && t.includes("Open Notices and choose Copy edits beside this file. Paste the text somewhere safe."))).toBe(true);
  writeFileSync(join(out, "editor-refusals.json"), JSON.stringify(refusals));
  await shoot(page, "after-excluded-typing");
  const draft = async () =>
    receiver.page.evaluate(
      async ({ workspaceId, path, marker }) => {
        // This is the retired editor's draft store, which backs RecoveryList in Notices.
        const records = await (window as unknown as Api).dohcDesktop.listSetAsideDrafts({});
        return records.some(({ raw }) => {
          const r = JSON.parse(raw);
          return r.workspaceId === workspaceId && r.path === path && r.text.split(marker).length === 2;
        });
      },
      { workspaceId, path, marker },
    );
  await barrier("after-typing");
  const assertUnsent = (phase: string) => {
    const [pair] = save(phase);
    expect([read(a, path), read(b, path)]).toEqual([original, original]);
    expect(pair!.receiver.aside).toBe("rules");
    expect(pair!.receiver.local).toEqual(baseline!.receiver.local);
    expect(pair!.receiver.updates).toEqual(baseline!.receiver.updates);
    expect(pair!.receiver.queue).toEqual(baseline!.receiver.queue);
    expect(pair!.sender.moments).toEqual(baseline!.sender.moments);
    expect(pair!.sender.updates).toEqual(baseline!.sender.updates);
    expect(readdirSync(join(a, "renders"))).toEqual(["live.md"]);
  };
  assertUnsent("after-typing");
  await closeHomeFile(page);
  await expect
    .configure({ soft: true })
    .poll(draft, { timeout: 30000, intervals: [2000] })
    .toBe(true);
  await restart(receiver);
  await restart(sender);
  await barrier("restart");
  await barrier("return", a, b);
  await delay(8000);
  assertUnsent("restart");
  await expect
    .configure({ soft: true })
    .poll(draft, { timeout: 30000, intervals: [2000] })
    .toBe(true);
  await receiver.page.bringToFront();
  await receiver.page.getByTestId("notice-center-toggle").click();
  const center = receiver.page.getByTestId("notice-center");
  await expect(center).toBeVisible();
  await shoot(receiver.page, "editor-recovery-after-restart");
  const row = center.getByTestId("recovery-list-row").filter({ hasText: path });
  await expect(row).toHaveCount(1);
  const copy = row.getByTestId("recovery-list-copy");
  await expect(copy).toBeVisible();
  await expect(copy).toHaveAccessibleName("Copy edits");
  const label = await copy.innerText();
  say("Recovery action after restart: " + label);
  await copy.click();
  await within("Notices copied the original and excluded typing once", 20, () => {
    const copied = execFileSync("powershell", ["-NoProfile", "-Command",
      "[Console]::Write((Get-Clipboard -Raw))"], { encoding: "utf8", timeout: 5000 });
    return count(copied, marker) === 1 && count(copied, original.trim()) === 1;
  });
  expect(await draft()).toBe(true);
  await barrier("after-copy");
  assertUnsent("after-copy");
  await openHomeFile(sender.page, path);
  const peer = sender.page.getByTestId("canvas-file-modal").getByTestId("markdown-editor");
  await expect(peer).toContainText(original.trim());
  await expect(peer).not.toContainText(marker);
  await shoot(sender.page, "peer-after-excluded-typing");
  expect([...sender.errors, ...receiver.errors]).toEqual([]);
});

test("policy: private bytes survive a peer deletion and History restores the shared file", async () => {
  test.skip(process.platform !== "win32");
  const path = "renders/removed.md",
    kept = "renders/kept.md";
  const first = "Shared before delete " + randomBytes(6).toString("hex") + "\n";
  const local = "Private during delete " + randomBytes(6).toString("hex") + "\n";
  const privateKept = "Private during update " + randomBytes(6).toString("hex") + "\n";
  const next = "Changed on the other computer\n";
  const { sender, receiver, a, b, workspaceId, rules, barrier, restart, save } = await policyHome(
    "history",
    "Cleo",
    { [path]: first, [kept]: "Before update\n" },
  );
  await stop(receiver);
  writeFileSync(rules, exclusion, { flag: "wx" });
  await launch(receiver);
  await ready(receiver.page);
  await within("receiver excluded both paths", 90, () =>
    [path, kept].every((p) => inspectPolicy(b, p).aside === "rules"),
  );
  await barrier("excluded");
  const before = save("excluded");
  for (const pair of before) {
    expect(pair.receiver.moments.some((m) => m.operation === "delete")).toBe(false);
    expect(pair.receiver.object).toBe(pair.sender.object);
    expect(pair.receiver.object).not.toBe("");
  }
  writeFileSync(join(b, path), local);
  writeFileSync(join(b, kept), privateKept);
  await barrier("private");
  await restart(sender);
  await barrier("roundtrip", a, b);
  expect(read(a, path)).toBe(first);
  expect(read(a, kept)).toBe("Before update\n");
  expect(read(b, path)).toBe(local);
  expect(read(b, kept)).toBe(privateKept);
  save("before-delete");
  // Only the sender's generated test file, after proving it still holds the initial bytes.
  rmSync(join(a, path));
  writeFileSync(join(a, kept), next);
  await within(
    "sender recorded a real deletion",
    120,
    () => inspectPolicy(a, path).moments.at(-1)?.operation === "delete",
  );
  const deletion = inspectPolicy(a, path).moments.at(-1)!;
  await within("receiver imported that same deletion", 120, () =>
    inspectPolicy(b, path).moments.some(
      (m) => m.moment_id === deletion.moment_id && m.operation === "delete",
    ),
  );
  await barrier("deleted", a, b);
  await restart(receiver);
  await restart(sender);
  await barrier("still-private");
  await delay(6000);
  const after = save("deleted");
  expect(existsSync(join(a, path))).toBe(false);
  expect(read(a, kept)).toBe(next);
  expect(read(b, path)).toBe(local);
  expect(read(b, kept)).toBe(privateKept);
  for (const pair of after)
    expect(pair.receiver.local).toEqual(before.find((x) => x.path === pair.path)!.receiver.local);
  const input = { workspaceId, momentId: deletion.moment_id };
  const listed = await historyKeys(sender.page, workspaceId);
  expect(listed.some((line) => line.includes(input.momentId) && line.endsWith(" " + path))).toBe(
    true,
  );
  const detail = await sender.page.evaluate(
    async (input) => (await (window as unknown as Api).dohcDesktop.readEngineMoment(input)).moment,
    input,
  );
  expect(detail).toMatchObject({ path, operation: "delete", beforeText: first, afterText: null });
  await shoot(sender.page, "before-history-recovery");
  const restored = await sender.page.evaluate(
    (input) => (window as unknown as Api).dohcDesktop.restoreEngineMomentFile(input),
    input,
  );
  expect(restored).toMatchObject({ restored: "text", path });
  await within("History restored the original shared bytes", 90, () => read(a, path) === first);
  await within("receiver recorded restore while keeping private bytes", 120, () =>
    inspectPolicy(b, path).moments.some((m) => m.moment_id === restored.restoredMomentId),
  );
  await barrier("restored", a, b);
  expect(read(b, path)).toBe(local);
  expect(read(b, kept)).toBe(privateKept);
  save("restored");
  // Re-admit only the updated path. The surviving file under the delete remains private.
  writeFileSync(rules, exclusion.replace("renders/**", path));
  await barrier("included", a, b);
  await within("shared update materialized on re-inclusion", 150, () => read(b, kept) === next);
  const drafts = () =>
    receiver.page.evaluate(
      async (workspaceId) =>
        (await (window as unknown as Api).dohcDesktop.listPrivateDrafts({ workspaceId })).drafts,
      workspaceId,
    );
  const rescued = async () =>
    (await drafts()).find((d) => d.path === kept && d.bytes === Buffer.byteLength(privateKept));
  await within("local version is recoverable", 100, async () => !!(await rescued()));
  const version = (await rescued())!.version;
  await restart(receiver);
  await restart(sender);
  await barrier("final");
  await within("private version persisted", 90, async () => (await rescued())?.version === version);
  expect([read(a, path), read(b, path), read(a, kept), read(b, kept)]).toEqual([
    first,
    local,
    next,
    next,
  ]);
  for (const root of [a, b])
    expect(readdirSync(join(root, "renders")).sort()).toEqual(["kept.md", "removed.md"]);
  save("restart");
  await receiver.page.bringToFront();
  await receiver.page.getByTestId("notice-center-toggle").click();
  const row = receiver.page
    .getByTestId("notice-center")
    .locator("[data-notice-row]")
    .filter({ hasText: "Kept your version of " + kept })
    .first();
  await expect(row).toBeVisible();
  await shoot(receiver.page, "re-included-private-draft");
  const target = join(out, "Recovered-history-kept.md");
  expect(existsSync(target)).toBe(false);
  await row.getByRole("button", { name: "Save As…" }).click();
  await delay(1800);
  execFileSync(
    "powershell",
    [
      "-NoProfile",
      "-File",
      join(process.cwd(), "../../rc/save-dialog.ps1"),
      String(receiver.child!.pid),
      target,
    ],
    { timeout: 40000 },
  );
  await within(
    "export matches the private bytes",
    45,
    () => existsSync(target) && readFileSync(target).equals(Buffer.from(privateKept)),
  );
  expect((await rescued())?.version).toBe(version);
  expect([...sender.errors, ...receiver.errors]).toEqual([]);
});

test("resume the moved page from a second packaged computer", async () => {
  test.setTimeout(240_000);
  const pc = computer("resume-desk");
  const web = await (await browserFor()).newPage();
  const home = await secondComputer(pc, person("Ana"), web);
  const path = "Lisbon itinerary.md";
  const prior = ["From the phone.", "Phone offline.", "Phone reopened."];
  const intact = () => prior.every(t=>count(read(home.rootPath,path), t)===1) &&
    !existsSync(join(home.rootPath, "Lisbon plan.md"));
  await within("the renamed file kept all three edits", 90, intact);
  const list = () => pc.page.evaluate(async workspaceId =>
    (window as unknown as Api).dohcDesktop.listOwnerLiveDocuments({workspaceId}), home.workspaceId);
  const before = (await list()).documents.find(d => d.movedTo===path || d.path===path);
  say("Before resume "+JSON.stringify(before));
  expect(before?.canResume).toBe(true);
  const result = await pc.page.evaluate(async input =>
    (window as unknown as Api).dohcDesktop.resumeOwnerLiveDocument(input), {workspaceId:home.workspaceId,path});
  say("Resume returned "+JSON.stringify(result));
  await within("live editing ready at the new path", 60, async () =>
    (await list()).documents.some(d=>d.path===path && d.status==="ready"));
  expect(intact()).toBe(true);
});

test("a paused phone can retry the renamed page in place", async () => {
  test.setTimeout(42 * 60_000);
  const pc = computer("phone-owner");
  const web = await (await browserFor()).newPage();
  const { home } = await firstComputer(pc, person("Ana"), web);
  const workspaceId = home.workspaceId;
  const fromPath = "Lisbon plan.md", toPath = "Lisbon itinerary.md";
  const before = "Phone before stop.", after = "Phone after resume.";
  const log: unknown[] = [];
  const mark = (step: string, data: object = {}) => {
    log.push({ at: new Date().toISOString(), step, ...data });
    writeFileSync(join(out, "pause-observations.json"), JSON.stringify(log, null, 2));
    say(step);
  };
  const list = async () => (await pc.page.evaluate(async workspaceId =>
    (window as unknown as Api).dohcDesktop.listOwnerLiveDocuments({workspaceId}), workspaceId)).documents;
  const observe = () => {
    const text = read(home.rootPath, toPath);
    return {originalAbsent: !existsSync(join(home.rootPath, fromPath)), text,
      beforeCount: count(text,before), afterCount: count(text,after)};
  };
  const verify = (expected: number) => {
    const disk = observe();
    expect(disk.originalAbsent).toBe(true);
    expect(disk.text).toContain("Land at noon.");
    expect(disk.beforeCount).toBe(1);
    expect(disk.afterCount).toBe(expected);
    return disk;
  };
  writeFileSync(join(home.rootPath, fromPath), "# Lisbon\n\nLand at noon.\n");
  await expect.poll(() => pc.page.evaluate(async id =>
    (await (window as unknown as Api).dohcDesktop.listWorkspaceFiles({workspaceId:id})).files.map(file=>file.path),
    workspaceId), {timeout:60_000}).toContain(fromPath);
  await placeCanvasFile(pc.page, fromPath);
  await shoot(pc.page,"before-stop");
  await within("phone edit on disk before Stop", 18*60, () => count(read(home.rootPath,fromPath),before)===1);
  mark("Initial phone edit arrived once");
  await delay(35000);
  const current = (await list()).find(row=>row.path===fromPath);
  expect(current?.status).toBe("ready");
  // Leave both the visible and most recent canvas so no hidden editor owns the file.
  const tabs = pc.page.getByRole("navigation", {name:"Open canvases"});
  await tabs.getByRole("button",{name:"Canvas",exact:true}).click();
  await expect(pc.page.locator("[data-current-canvas] .cv-welcome")).toBeVisible();
  await pc.page.getByRole("button",{name:"New canvas",exact:true}).click();
  await expect(pc.page.getByTestId("markdown-editor")).toHaveCount(0);
  await delay(3000);
  const stopped = await pc.page.evaluate(async input =>
    (window as unknown as Api).dohcDesktop.stopOwnerLiveDocument(input), {workspaceId,path:fromPath});
  mark("Stop answered",{keptEdits:stopped.keptEdits});
  expect(stopped.keptEdits).not.toBe("kept");
  await delay(5000);
  await pc.page.evaluate(async input =>
    (window as unknown as Api).dohcDesktop.moveWorkspacePath(input), {workspaceId,fromPath,toPath});
  const paused = async () => (await list()).find(row=>row.objectId===current!.objectId &&
    row.path===fromPath && row.movedTo===toPath && row.status==="retired" && row.stopped && row.canResume);
  await within("retired original now offers Resume at the destination",120,async()=>Boolean(await paused()));
  mark("Retired, stopped, same object, Resume offered",{fromPath,toPath,...verify(0)});
  // Allow the Android operator to inspect the guidance and try again before Resume.
  await delay(210000);
  expect(await paused()).toBeTruthy();
  mark("Still stopped before explicit Resume",verify(0));
  const result = await pc.page.evaluate(async input =>
    (window as unknown as Api).dohcDesktop.resumeOwnerLiveDocument(input), {workspaceId,path:toPath});
  expect(result.ended).not.toBe(true);
  await within("same object live at destination",90,async()=>
    (await list()).some(row=>row.objectId===current!.objectId && row.path===toPath && row.status==="ready"));
  mark("Explicit Resume ready at destination",verify(0));
  await within("Android edit reached renamed file",12*60,()=>observe().afterCount>0);
  mark("Android edit reached disk",verify(1));
  await delay(15000);
  mark("Final disk check",verify(1));
  expect(pc.errors).toEqual([]);
});
