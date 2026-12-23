// Release-candidate journeys in the unmodified packaged app, against a disposable server with a public
// certificate. This file lives only on the drive/release-candidate branch and never merges.
//
// The app is started the way its packaged checks start it: its own profile, --dohc-isolated-test and a
// debugging port. No DOHC_ test setting reaches it. Every address, code and link stays out of the output.
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import type { DohcDesktopBridge } from "../src/ipc/bridgeContract";
import { DOCUMENT_END } from "./helpers/keys";
import {
  closeCanvasSyncSettings,
  closeHomeFile,
  createCanvas,
  createCanvasList,
  openCanvasSyncSettings,
  openHomeFile,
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
  const clean = text.replaceAll(note.origin, "[server]").replaceAll(new URL(note.origin).host, "[server]");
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
  errors: string[];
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
        !/^(DOHC_|RC_|ELECTRON_|NODE_|GITHUB_|ACTIONS_|RUNNER_|GH_|PLAYWRIGHT|CLAUDE|CODEX|XDG_|HOMEDRIVE|HOMEPATH|CI$)/iu.test(key),
    ),
  ) as Record<string, string>;
  Object.assign(env, {
    HOME: pc.home,
    USERPROFILE: pc.home,
    APPDATA: join(pc.home, "AppData", "Roaming"),
    LOCALAPPDATA: join(pc.home, "AppData", "Local"),
  });
  const began = Date.now();
  const child = spawn(
    pc.app,
    [`--user-data-dir=${pc.profile}`, "--dohc-isolated-test", "--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1"],
    { env, stdio: ["ignore", "pipe", "pipe"], cwd: pc.home },
  );
  let log = "";
  for (const stream of [child.stdout, child.stderr]) stream!.on("data", (chunk) => (log += String(chunk)));
  child.once("exit", (code) => writeFileSync(join(out, `${pc.name}-${began}.log`), `exit ${code}\n${log}`));
  pc.child = child;
  const portFile = join(pc.profile, "DevToolsActivePort");
  let port = 0;
  await expect
    .poll(
      () => {
        if (child.exitCode !== null) throw new Error(`${pc.name}: the app exited with ${child.exitCode}.`);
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
  say(`${pc.name}: window after ${((Date.now() - began) / 1000).toFixed(1)} s`);
  return pc.page;
}
const pages = (pc: Computer) => pc.browser!.contexts().flatMap((context) => context.pages());

/** Quits as a person's Quit does. Says so when the app had to be killed. */
async function stop(pc: Computer): Promise<void> {
  const child = pc.child;
  if (!child || child.exitCode !== null) return;
  const exited = new Promise<boolean>((resolve) => child.once("exit", () => resolve(true)));
  const session = await pc.browser!.newBrowserCDPSession().catch(() => null);
  await session?.send("Browser.close").catch(() => undefined);
  if (!(await Promise.race([exited, delay(20_000, false)]))) {
    say(`${pc.name}: did not quit in 20 s, so the test ended it`);
    if (mac || process.platform === "linux") child.kill("SIGTERM");
    else execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    await Promise.race([exited, delay(15_000)]);
  } else say(`${pc.name}: quit cleanly`);
  await pc.browser?.close().catch(() => undefined);
}

let shots = 0;
async function shoot(page: Page, name: string): Promise<void> {
  await page
    .screenshot({ path: join(out, `${String(++shots).padStart(2, "0")}-${name}.png`), timeout: 15_000 })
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
async function signUp(page: Page, who: ReturnType<typeof person>) {
  const before = await mailCount(who.email);
  await page.getByRole("link", { name: /create (an )?account|sign up/i }).click();
  await expect(page).toHaveURL(/\/account\/sign-up/);
  await foldedPassword(page);
  await page.getByLabel(/^name$/i).fill(who.name);
  await page.getByLabel(/^email$/i).fill(who.email);
  await page.getByLabel(/^password$/i).fill(note.password);
  await page.getByRole("button", { name: /create account|sign up/i }).click();
  await expect(page).toHaveURL(/\/account\/verify-email\?next=/);
  const mail = await mailTo(who.email, before);
  const link = /https:\/\/\S*verify-email\S*/u.exec(mail.text)?.[0];
  if (!link) throw new Error("The email holds no confirmation link.");
  await page.goto(link);
  await page.getByRole("link", { name: "Continue connecting your device" }).click();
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
  await page.goto(`${note.origin}/device?user_code=${encodeURIComponent((await code.textContent())!.trim())}`);
  if (isNew) await signUp(page, who);
  const password = page.getByLabel(/^password$/i);
  const approve = page.getByRole("button", { name: /^approve|allow/i });
  await expect(password.or(approve).or(page.locator("details.password > summary")).first()).toBeVisible();
  await foldedPassword(page);
  if (await password.isVisible()) {
    await page.getByLabel(/^email$/i).fill(who.email);
    await password.fill(note.password);
    await page.getByRole("button", { name: /^sign in$/i }).click();
  }
  await approve.click();
  await expect(page.getByText(/approved|connected|return to dohc/i).first()).toBeVisible();
}

// --- What the app and the disk say -------------------------------------------
const registry = (page: Page) =>
  page.evaluate(async () => (await (window as unknown as Api).dohcDesktop.getWorkspaceRegistry()).workspaces);
async function homeOf(pc: Computer) {
  await expect.poll(async () => (await registry(pc.page)).length, { timeout: 60_000 }).toBeGreaterThan(0);
  return (await registry(pc.page)).find((workspace) => !workspace.shareView)!;
}
const ready = (page: Page) =>
  expect(page.getByTestId("workspace-shell")).toHaveAttribute("data-ready", "true", { timeout: 120_000 });
const read = (root: string, path: string) => {
  try {
    return readFileSync(join(root, path), "utf8");
  } catch {
    return "";
  }
};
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
  const label = await status.getByRole("button").first().getAttribute("aria-label").catch(() => null);
  return `${await status.first().getAttribute("data-state")} / ${label ?? (await status.first().innerText())}`;
};

// --- Taking a computer off the network ---------------------------------------
function network(pc: Computer, on: boolean) {
  if (process.env.RC_CAN_CUT_NETWORK !== "1") throw new Error("This machine's network is not the test's to cut.");
  if (process.platform === "win32") {
    const root = join(pc.app, "..");
    const engine = readdirSync(join(root, "resources"), { recursive: true })
      .map(String)
      .find((path) => path.endsWith("dohc-workspace-engine.exe"));
    if (!engine) throw new Error("The packaged engine was not found.");
    const script = on
      ? "Remove-NetFirewallRule -DisplayName 'rc-cut-*'"
      : [pc.app, join(root, "resources", engine)]
          .map((path, index) => `New-NetFirewallRule -DisplayName 'rc-cut-${index}' -Direction Outbound -Program '${path}' -Action Block | Out-Null`)
          .join("; ");
    execFileSync("powershell", ["-NoProfile", "-Command", script], { stdio: "pipe" });
  } else {
    const rule = on ? "pass all\n" : "block drop out quick proto { tcp udp } to any port 443\npass all\n";
    execFileSync("sudo", ["pfctl", "-q", "-f", "-"], { input: rule, stdio: ["pipe", "pipe", "pipe"] });
    if (!on) {
      try { execFileSync("sudo", ["pfctl", "-q", "-e"], { stdio: "pipe" }); } catch { /* already on */ }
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
test.setTimeout(20 * 60_000);
test.beforeAll(async () => {
  mkdirSync(out, { recursive: true });
  chrome = await chromium.launch({ channel: "chrome", headless: process.env.RC_HEADED !== "1" });
});
test.afterEach(async ({}, info) => {
  if (info.status !== info.expectedStatus)
    for (const pc of running) if (pc.child?.exitCode === null) await shoot(pc.page, `failed-${pc.name}`);
  for (const pc of running.splice(0)) {
    if (pc.errors.length) say(`${pc.name}: ${pc.errors.length} page errors, first: ${pc.errors[0]!.slice(0, 160)}`);
    await stop(pc).catch((error) => say(`${pc.name}: ${String(error).slice(0, 160)}`));
  }
  for (const context of contexts.splice(0)) await context.close().catch(() => undefined);
});
test.afterAll(async () => chrome?.close());

/** A new person makes their home, canvas, page and list, then turns on sync. */
async function firstComputer(pc: Computer, who: ReturnType<typeof person>, web: Page) {
  const desk = await launch(pc);
  await expect(desk.getByRole("heading", { name: "Welcome to dohc" })).toBeVisible({ timeout: 60_000 });
  await shoot(desk, `${pc.name}-welcome`);
  await desk.getByRole("button", { name: "Create folder and canvas" }).click();
  await ready(desk);
  const home = await homeOf(pc);
  const title = await createCanvas(desk);
  await openCanvasSyncSettings(desk);
  await desk.getByTestId("settings-cloud-connect").click();
  await connect(pc, who, web, true);
  await expect(desk.getByTestId("settings-row-account")).toContainText(who.email, { timeout: 60_000 });
  await expect(desk.getByRole("switch", { name: "Sync this workspace" })).toHaveAttribute("aria-checked", "true");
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
            (await (window as unknown as Api).dohcDesktop.listWorkspaceFiles({ workspaceId: id })).files.map((file) => file.path),
          home.workspaceId,
        ),
      { timeout: 60_000 },
    )
    .toContain("Lisbon plan.md");
  await placeCanvasFile(one.page, "Lisbon plan.md");
  await createCanvasList(one.page, "Packing");
  await shoot(one.page, "one-canvas");

  const other = await test.step("the second computer signs in and gets everything", async () => {
    const joined = await secondComputer(two, ana, web);
    expect(joined.workspaceId).toBe(home.workspaceId);
    await within("the page reached the second computer", 120, () => read(joined.rootPath, "Lisbon plan.md").includes("Land at 10:40."));
    await expect(
      two.page.getByRole("navigation", { name: "Open canvases" }).getByRole("button", { name: title, exact: true }),
    ).toBeVisible({ timeout: 120_000 });
    await expect(two.page.getByRole("article", { name: "Packing", exact: true })).toBeVisible({ timeout: 60_000 });
    await shoot(two.page, "two-canvas");
    return joined;
  });

  const both = (text: string) => () =>
    count(read(home.rootPath, "Lisbon plan.md"), text) === 1 && count(read(other.rootPath, "Lisbon plan.md"), text) === 1;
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
      await within("offline work reached the first computer", 180, () => read(home.rootPath, "Offline note.md").includes("no network"));
      await within("both offline edits on both disks", 180, () => both("Written offline.")() && both("Written meanwhile.")());
      say(`back online, the second computer says: ${await syncWords(two.page)}`);
    });

  await test.step("both close and reopen, still signed in, with the same work", async () => {
    await stop(one);
    await stop(two);
    for (const pc of [one, two]) {
      await launch(pc);
      await ready(pc.page);
    }
    await expect(two.page.getByRole("article", { name: "Packing", exact: true })).toBeVisible({ timeout: 60_000 });
    await typeInto(two, "Lisbon plan.md", " After reopening.");
    await within("an edit after reopening on both disks", 180, both("After reopening."));
    await closeHomeFile(two.page);
    for (const pc of [one, two]) {
      const status = await pc.page.evaluate(() => (window as unknown as Api).dohcDesktop.cloudStatus({}));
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
    await expect(page.locator(".cv-card").getByText("Land at 10:40.")).toBeVisible({ timeout: 60_000 });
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
  for (const text of ["From the first computer.", "From the second computer.", "After reopening.", "From the browser."])
    expect(both(text)(), text).toBe(true);
  expect([...one.errors, ...two.errors]).toEqual([]);
});

test("a full account still receives, and marks what it could not send", async () => {
  const full = person("Full");
  const one = computer("full-one");
  const two = computer("full-two", APP_B);
  const web = await (await browserFor()).newPage();
  const { home } = await firstComputer(one, full, web);
  writeFileSync(join(home.rootPath, "shared.md"), "# Shared\n\nStarting together.\n");
  const other = await secondComputer(two, full, web);
  await within("the page reached the second computer", 120, () => read(other.rootPath, "shared.md").includes("Starting together."));

  // Fill to just under the limit, then one file with no room.
  const usage = await one.page.evaluate(() => (window as unknown as Api).dohcDesktop.readServerAccountUsage({}));
  if (usage.status !== "available" || !usage.usage.storageLimitBytes) throw new Error("The server gave no storage figures.");
  const room = usage.usage.storageLimitBytes - usage.usage.storageBytes;
  say(`room before filling: ${(room / 1e6).toFixed(1)} MB of ${(usage.usage.storageLimitBytes / 1e6).toFixed(1)} MB`);
  const chunk = 4_000_000;
  const files = Math.floor((room - 1_500_000) / chunk);
  for (let index = 0; index < files; index += 1) writeFileSync(join(home.rootPath, `filler-${index}.bin`), randomBytes(chunk));
  await within("the filler files reached the second computer", 420, () =>
    Array.from({ length: files }, (_, index) => existsSync(join(other.rootPath, `filler-${index}.bin`))).every(Boolean));
  writeFileSync(join(home.rootPath, "no-room.bin"), randomBytes(6_000_000));
  const button = one.page.getByTestId("sync-status").getByRole("button").first();
  await expect(button).toHaveAccessibleName(/limit reached|full/iu, { timeout: 180_000 });
  say(`full, the first computer says: ${await syncWords(one.page)}`);
  await button.click();
  await shoot(one.page, "full-status");
  await one.page.keyboard.press("Escape");

  writeFileSync(join(other.rootPath, "small.md"), "A small change with room.\n");
  await within("the other computer's change still arrived", 180, () => read(home.rootPath, "small.md").includes("with room"));
  expect(existsSync(join(other.rootPath, "no-room.bin"))).toBe(false);
  expect(statSync(join(home.rootPath, "no-room.bin")).size).toBe(6_000_000);
  await expect(button).toHaveAccessibleName(/limit reached|full/iu);

  await test.step("closing and reopening keeps the mark", async () => {
    await stop(one);
    await launch(one);
    await ready(one.page);
    await expect(one.page.getByTestId("sync-status").getByRole("button").first()).toHaveAccessibleName(/limit reached|full/iu, { timeout: 180_000 });
    await shoot(one.page, "full-after-reopen");
  });
  expect([...one.errors, ...two.errors]).toEqual([]);
});

test("an emailed invitation opens dohc from a real browser", async () => {
  test.skip(process.env.RC_LINK !== "1", "Only a throwaway machine may change which app opens dohc links.");
  const ana = person("Cleo");
  const ben = person("Ben");
  const owner = computer("cleo-owner");
  const web = await (await browserFor()).newPage();
  const { title } = await firstComputer(owner, ana, web);
  await createCanvas(owner.page);
  await owner.page
    .getByRole("navigation", { name: "Open canvases" })
    .getByRole("button", { name: title, exact: true })
    .click({ button: "right" });
  await owner.page.getByRole("menuitem", { name: "Share canvas…" }).click();
  const sheet = owner.page.getByTestId("share-dialog");
  await sheet.getByTestId("share-email").fill(ben.email);
  await sheet.getByTestId("share-create").click();
  await expect(sheet.getByTestId("share-invited")).toContainText(ben.email, { timeout: 60_000 });
  await shoot(owner.page, "owner-invited");
  const mail = await mailTo(ben.email);
  const url = /^Open canvas:\r?\n(\S+)/mu.exec(mail.text)?.[1];
  if (!url) throw new Error("The invitation email holds no canvas address.");
  // The second half needs the operating system's own browser, dialogs and link handler. link.mjs reads this file.
  writeFileSync(join(out, "invitation.json"), JSON.stringify({ url, email: ben.email, name: ben.name, title, owner: ana.email }));
  say("the invitation email arrived with a canvas address");
});
