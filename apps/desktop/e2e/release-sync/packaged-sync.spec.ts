// The packaged app, on two computers and in a browser, against the server this commit builds.
// tools/release-sync/setup.sh prepares the machine. docs/engineering/desktop-release.md says what this shows.
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:https";
import { join } from "node:path";
import {
  RELAY_API_VERSION,
  RELAY_API_VERSION_HEADER,
} from "@dohc/workspace-contracts/relay-values";
import { chromium, expect, test, type Browser, type Page } from "@playwright/test";
import { mailLinks } from "../../../../services/workspace-api/e2e/smtpCapture";
import type { DohcDesktopBridge } from "../../src/ipc/bridgeContract";
import { DOCUMENT_END } from "../helpers/keys";
import { approveDesktop } from "../helpers/selfHostOnboarding";
import {
  canvasWidget,
  closeCanvasSyncSettings,
  closeHomeFile,
  createCanvas,
  createCanvasList,
  openCanvasSyncSettings,
  openHomeFile,
  placeCanvasFile,
} from "../helpers/workspace";
import { computer, start, stop, type Computer } from "./computer";
import { redact } from "./redact";
import { startReleaseServer, type ReleaseServer } from "./server";

const need = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}. tools/release-sync/setup.sh does.`);
  return value;
};
const folder = need("RELEASE_SYNC_FOLDER");
const [appOne, appTwo, appPrevious] = need("RELEASE_SYNC_APPS").split("|") as [
  string,
  string,
  string?,
];
const LISTS = Number(process.env.RELEASE_SYNC_LISTS || 22);
const say = (text: string) =>
  console.log(`  ${new Date().toISOString().slice(11, 19)} ${redact(text)}`);

type Api = { dohcDesktop: DohcDesktopBridge };
const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");
const count = (text: string, needle: string) => text.split(needle).length - 1;

/** Waits for a check to hold and says how long it took. */
async function within(name: string, seconds: number, check: () => Promise<boolean> | boolean) {
  const began = Date.now();
  await expect.poll(check, { timeout: seconds * 1000, intervals: [500], message: name }).toBe(true);
  say(`${name}: ${((Date.now() - began) / 1000).toFixed(1)} s`);
}
const ready = (page: Page) =>
  expect(page.getByTestId("workspace-shell")).toHaveAttribute("data-ready", "true", {
    timeout: 120_000,
  });
async function homeOf(page: Page) {
  const workspaces = () =>
    page.evaluate(
      async () => (await (window as unknown as Api).dohcDesktop.getWorkspaceRegistry()).workspaces,
    );
  await expect
    .poll(async () => (await workspaces()).length, { timeout: 60_000 })
    .toBeGreaterThan(0);
  return (await workspaces()).find((workspace) => !workspace.shareView)!;
}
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
      if (answer.kind !== "list") throw new Error(`Lists answered ${answer.kind}.`);
      names.push(...answer.datasets.map((entry) => entry.name));
      if (!answer.nextCursor) return names.sort();
      after = answer.nextCursor;
    }
  }, workspaceId);
const conflictsOf = (page: Page, workspaceId: string) =>
  page.evaluate(
    async (id) =>
      (
        await (window as unknown as Api).dohcDesktop.listWorkspaceVersionConflicts({
          workspaceId: id,
        })
      ).conflicts.length,
    workspaceId,
  );
const syncIsOn = async (page: Page) =>
  (await page.getByRole("switch", { name: "Sync this workspace" }).getAttribute("aria-checked")) ===
  "true";
/** The person's own files, by content. */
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
async function typeAtEnd(page: Page, path: string, text: string) {
  await openHomeFile(page, path);
  const editor = page.getByTestId("canvas-file-modal").getByTestId("markdown-editor");
  await expect(editor).toBeVisible();
  await editor.click();
  await page.keyboard.press(DOCUMENT_END);
  await page.keyboard.type(text);
  await expect(editor).toContainText(text.trim());
}

/** A log's different lines with how often each came. Lines that differ only in numbers count as one. */
function inShort(log: string): string {
  const lines = new Map<string, { line: string; times: number }>();
  for (const line of log.split(/\r?\n/u)) {
    if (!line.trim() || /^\s+at /u.test(line)) continue;
    const kind = line.replace(/\d+/gu, "0");
    lines.set(kind, {
      line: lines.get(kind)?.line ?? line,
      times: (lines.get(kind)?.times ?? 0) + 1,
    });
  }
  return [...lines.values()]
    .slice(-150)
    .map(({ line, times }) => (times > 1 ? `${times} × ${line}` : line))
    .join("\n");
}

let server: ReleaseServer;
let chrome: Browser;
const running: Computer[] = [];
const launch = async (pc: Computer) => {
  if (!running.includes(pc)) running.push(pc);
  const began = Date.now();
  const page = await start(pc);
  say(`${pc.name}: window after ${((Date.now() - began) / 1000).toFixed(1)} s`);
  return page;
};

test.beforeAll(async () => {
  test.setTimeout(5 * 60_000);
  // Playwright starts over with a new worker, and so a new server, after a failure.
  const directory = mkdtempSync(join(folder, "server-"));
  const began = Date.now();
  server = await startReleaseServer({
    directory,
    host: need("RELEASE_SYNC_HOST"),
    port: 18_443,
    tls: {
      certificate: readFileSync(join(folder, "server.pem"), "utf8"),
      key: readFileSync(join(folder, "server.key"), "utf8"),
      caPath: join(folder, "ca.pem"),
    },
    resources: need("RELEASE_SYNC_RESOURCES"),
    postgresUrl: need("RELEASE_SYNC_POSTGRES"),
  });
  say(`server ready after ${((Date.now() - began) / 1000).toFixed(1)} s`);
  chrome = await chromium.launch({ channel: "chrome" });
});
test.afterEach(async ({}, info) => {
  test.setTimeout(3 * 60_000);
  if (info.status !== info.expectedStatus) {
    mkdirSync(join(folder, "evidence"), { recursive: true });
    for (const pc of running)
      if (pc.page && pc.child?.exitCode === null) {
        await pc.page
          .screenshot({
            path: join(folder, "evidence", `${pc.name}.png`),
            // Hidden rather than covered: a cover can miss when the page moves.
            style: ["cloud-user-code", "cloud-sync-code", "phone-connect-code"]
              .map((id) => `[data-testid="${id}"]{visibility:hidden!important}`)
              .join("\n"),
            timeout: 15_000,
          })
          .catch(() => say(`no screenshot of ${pc.name}`));
      }
    for (const pc of running) {
      const notices = pc.page?.getByTestId("notice-toasts").innerText({ timeout: 2_000 });
      say(`${pc.name} shows: ${(await notices?.catch(() => "no notice")) ?? "nothing"}`);
      say(`${pc.name} logged:\n${inShort(pc.log)}`);
    }
    // Only the home itself: the other pages hold sign-in codes and addresses with keys in them.
    for (const page of chrome.contexts().flatMap((context) => context.pages()))
      if (await page.locator(".cv-root").count())
        await page
          .screenshot({ path: join(folder, "evidence", "browser.png"), timeout: 15_000 })
          .catch(() => say("no screenshot of the browser"));
    say(`server output, without requests that worked:\n${server?.output()}`);
  }
  for (const pc of running.splice(0)) {
    if (pc.errors.length) say(`${pc.name}: page errors: ${pc.errors.join(" | ").slice(0, 600)}`);
    await stop(pc);
  }
});
test.afterAll(async () => {
  test.setTimeout(2 * 60_000);
  await chrome?.close();
  await server?.close();
});

/** Asks the server with this credential and nothing else, unlike a browser's request, which adds its cookies. */
const ask = (url: string, method: "GET" | "POST" | "PUT", bearer: string, content?: Buffer) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const sent = request(
      url,
      {
        method,
        ca: readFileSync(join(folder, "ca.pem")),
        headers: {
          authorization: `Bearer ${bearer}`,
          "content-type": content ? "application/octet-stream" : "application/json",
          // Without it, the server refuses a request before it looks at the credential.
          [RELAY_API_VERSION_HEADER]: String(RELAY_API_VERSION),
        },
        timeout: 30_000,
      },
      (answer) => {
        let body = "";
        answer.setEncoding("utf8").on("data", (chunk: string) => (body += chunk));
        answer.on("end", () => resolve({ status: answer.statusCode!, body }));
        answer.on("error", reject);
      },
    );
    sent.on("timeout", () => sent.destroy(new Error(`${method} got no answer in 30 s.`)));
    sent.on("error", reject);
    sent.end(content ?? (method === "POST" ? "{}" : undefined));
  });
/** The sign-in a credential belongs to. */
async function signInOf(bearer: string): Promise<string> {
  const { status, body } = await ask(`${server.origin}/sync/account/sessions`, "GET", bearer);
  expect(status, "the account's sign-ins").toBe(200);
  const { sessions } = JSON.parse(body) as { sessions: { sessionId: string; current: boolean }[] };
  return sessions.find((session) => session.current)!.sessionId;
}

/** Fills in the server's address and opens its approval page in the person's browser. */
async function askToConnect(pc: Computer, browserPage: Page) {
  const address = pc.page.getByTestId("cloud-server-url");
  const own = pc.page.getByTestId("cloud-own-server");
  await expect(address.or(own)).toBeVisible();
  if (await own.isVisible()) await own.click();
  await address.fill(server.origin);
  await pc.page.getByTestId("cloud-connect-start").click();
  const code = pc.page.getByTestId("cloud-user-code");
  await expect(code).toBeVisible({ timeout: 60_000 });
  const approval = `${server.origin}/device?user_code=${encodeURIComponent((await code.textContent())!.trim())}`;
  await browserPage.goto(approval);
}
async function signUp(page: Page, account: { email: string; password: string }) {
  const before = server.mail.length;
  await page.getByRole("link", { name: /create (an )?account|sign up/i }).click();
  await expect(page).toHaveURL(/\/account\/sign-up/);
  const fold = page.locator("details.password:not([open]) > summary");
  if (await fold.isVisible()) await fold.click();
  await page.getByLabel(/^name$/i).fill("Ana");
  await page.getByLabel(/^email$/i).fill(account.email);
  await page.getByLabel(/^password$/i).fill(account.password);
  await page.getByRole("button", { name: /create account|sign up/i }).click();
  await expect(page).toHaveURL(/\/account\/verify-email\?next=/);
  await expect.poll(() => server.mail.length).toBeGreaterThan(before);
  await page.goto(mailLinks(server.mail[before]!).find((link) => link.includes("verify-email"))!);
  await page.getByRole("link", { name: "Continue connecting your device" }).click();
}

/** Joins the person's synced home on a new computer. */
async function joinHome(pc: Computer, person: Page, account: { email: string; password: string }) {
  const page = await launch(pc);
  await page.getByTestId("first-run-join-synced").click({ timeout: 60_000 });
  await askToConnect(pc, person);
  await approveDesktop(person, account);
  await expect(page.getByTestId("join-workspace-start")).toBeEnabled({ timeout: 60_000 });
  await page.getByTestId("join-workspace-start").click();
  await ready(page);
  return homeOf(page);
}
const newAccount = () => ({
  email: `ana-${randomBytes(4).toString("hex")}@example.test`,
  password: randomBytes(18).toString("base64url"),
});

/** Turns on sync in the previous release, whose first run and settings can differ from this one's. */
async function syncFromPrevious(
  pc: Computer,
  person: Page,
  account: ReturnType<typeof newAccount>,
) {
  const page = await launch(pc);
  const named = page.getByLabel("Workspace name");
  const current = page.getByRole("button", { name: "Create folder and canvas" });
  await expect(named.or(current)).toBeVisible({ timeout: 60_000 });
  // Releases up to 0.4.0 name the workspace first and have no canvases.
  const early = await named.isVisible();
  if (early) {
    await named.fill("Older home");
    const make = page.getByRole("button", { name: /^Create (workspace|and play)$/u });
    await expect(make).toBeEnabled();
    if ((await make.innerText()).includes("play"))
      await page
        .getByTestId("workshop-island")
        .locator('[role="switch"],[role="checkbox"],input')
        .first()
        .click();
    await page.getByRole("button", { name: "Create workspace", exact: true }).click();
  } else await current.click();
  await ready(page);
  const home = await homeOf(page);
  writeFileSync(join(home.rootPath, "Trip.md"), "# Trip\n\nWritten before the update.\n");
  writeFileSync(join(home.rootPath, "Costs.csv"), "item,cost\ntrain,40\n");
  if (early) {
    await page.getByTestId("activity-settings").click();
    await page.getByTestId("settings-nav-cloud").click();
  } else await openCanvasSyncSettings(page);
  await page.getByTestId("settings-cloud-connect").click();
  await askToConnect(pc, person);
  await signUp(person, account);
  await approveDesktop(person, account);
  await expect(page.getByTestId("settings-row-account")).toContainText(account.email, {
    timeout: 60_000,
  });
  const sync = page.getByRole("switch", { name: "Sync this workspace" });
  if (early) await sync.click();
  await expect(sync).toHaveAttribute("aria-checked", "true", { timeout: 60_000 });
  await expect(page.getByTestId("cloud-sync-code")).toBeVisible({ timeout: 60_000 });
  return home;
}

// First, because on macOS the release that makes the app's keychain entry decides who may read it: a real update
// goes from the previous release to this one.
test("a home synced by the previous release still syncs after the update", async () => {
  test.skip(!appPrevious, "The previous release is not on this machine.");
  test.setTimeout(10 * 60_000);
  const account = newAccount();
  const updated = computer("updated", appPrevious!, folder);
  const two = computer("beside-updated", appTwo, folder);
  const person = await (await chrome.newContext()).newPage();

  let theirs: string[] = [];
  const home = await test.step("the previous release syncs a home", async () => {
    const home = await syncFromPrevious(updated, person, account);
    // The new release on another computer shows the work reached the server before the update.
    const before = new Set(server.bearers);
    const joined = await joinHome(two, person, account);
    theirs = server.bearers.filter((bearer) => !before.has(bearer));
    expect(joined.workspaceId).toBe(home.workspaceId);
    await within("the previous release's work on the second computer", 180, () =>
      ["Trip.md", "Costs.csv"].every(
        (name) => read(join(joined.rootPath, name)) === read(join(home.rootPath, name)),
      ),
    );
    return { ...home, other: joined.rootPath };
  });
  const files = filesIn(home.rootPath);
  await stop(updated);
  // Written while the app is closed for its update.
  writeFileSync(join(home.other, "During.md"), "Written during the update.\n");

  updated.app = appOne;
  const page = await launch(updated);
  await ready(page);
  expect((await homeOf(page)).workspaceId).toBe(home.workspaceId);
  const now = filesIn(home.rootPath);
  for (const [name, hash] of Object.entries(files)) expect(now[name], name).toBe(hash);
  // Nobody signs in again.
  await within("work from during the update arrives", 180, () =>
    read(join(home.rootPath, "During.md")).includes("Written during the update."),
  );
  writeFileSync(
    join(home.rootPath, "Trip.md"),
    "# Trip\n\nWritten before the update.\n\nWritten after the update.\n",
  );
  await within("an edit after the update reaches the second computer", 180, () =>
    read(join(home.other, "Trip.md")).includes("Written after the update."),
  );
  await createCanvas(page);
  await createCanvasList(page, "Packing");
  await within("a list made after the update reaches the second computer", 180, async () =>
    (await listsOf(two.page, home.workspaceId).catch((): string[] => [])).includes("Packing"),
  );
  // Disconnect makes this computer forget its credential, so nothing travels to or from it.
  await openCanvasSyncSettings(two.page);
  await two.page.getByTestId("cloud-disconnect").click();
  await expect(two.page.getByTestId("settings-cloud-connect")).toBeVisible({ timeout: 60_000 });
  await closeCanvasSyncSettings(two.page);
  for (const bearer of theirs) {
    const { status } = await ask(`${server.origin}/sync/account/sessions`, "GET", bearer);
    say(`trial: after Disconnect, the server answers its old credential with ${status}`);
  }
  writeFileSync(join(home.other, "After disconnect.md"), "Never sent.\n");
  writeFileSync(join(home.rootPath, "Still syncing.md"), "Never received.\n");
  await page.waitForTimeout(15_000);
  expect(read(join(home.rootPath, "After disconnect.md"))).toBe("");
  expect(read(join(home.other, "Still syncing.md"))).toBe("");
  expect([...updated.errors, ...two.errors]).toEqual([]);
});

test("a home with work syncs, survives an outage, and stops on a removed computer", async () => {
  test.setTimeout(15 * 60_000);
  // The other test's account used this server first.
  const earlier = new Set(server.bearers);
  const account = newAccount();
  const one = computer("one", appOne, folder);
  const two = computer("two", appTwo, folder);
  const person = await (await chrome.newContext()).newPage();

  const { home, title, names } = await test.step("a home with work, and no account", async () => {
    const page = await launch(one);
    await page.getByRole("button", { name: "Create folder and canvas" }).click({ timeout: 60_000 });
    await ready(page);
    const home = await homeOf(page);
    writeFileSync(join(home.rootPath, "Lisbon plan.md"), "# Lisbon\n\nLand at 10:40.\n");
    writeFileSync(join(home.rootPath, "Budget.csv"), "item,cost\nhotel,300\n");
    mkdirSync(join(home.rootPath, "Photos"));
    writeFileSync(join(home.rootPath, "Photos", "map.bin"), randomBytes(2_000_000));
    // Until the home's own canvas is drawn, createCanvas can take it for the new one.
    await expect(page.locator("[data-current-canvas] .cv-stage")).toBeVisible({ timeout: 60_000 });
    const title = await createCanvas(page);
    await placeCanvasFile(page, "Lisbon plan.md");
    const began = Date.now();
    for (let index = 1; index <= LISTS; index += 1) await createCanvasList(page, `List ${index}`);
    const names = await listsOf(page, home.workspaceId);
    expect(names).toHaveLength(LISTS);
    say(`made ${LISTS} lists in ${((Date.now() - began) / 1000).toFixed(1)} s`);
    return { home, title, names };
  });

  await test.step("it signs in and turns on sync", async () => {
    await openCanvasSyncSettings(one.page);
    await one.page.getByTestId("settings-cloud-connect").click();
    await askToConnect(one, person);
    await signUp(person, account);
    await approveDesktop(person, account);
    await expect(one.page.getByTestId("settings-row-account")).toContainText(account.email, {
      timeout: 60_000,
    });
    await expect(one.page.getByRole("switch", { name: "Sync this workspace" })).toHaveAttribute(
      "aria-checked",
      "true",
      { timeout: 60_000 },
    );
    // It appears once the server holds the home and its lists.
    await within("the home is on the server", 240, async () => {
      if (!(await syncIsOn(one.page))) throw new Error("Sync switched itself off.");
      return one.page.getByTestId("cloud-sync-code").isVisible();
    });
    await closeCanvasSyncSettings(one.page);
  });
  const firstBearers = new Set(server.bearers);

  const other = await test.step("a second computer gets all of it", async () => {
    const joined = await joinHome(two, person, account);
    const page = two.page;
    expect(joined.workspaceId).toBe(home.workspaceId);
    const files = filesIn(home.rootPath);
    await within(`${Object.keys(files).length} files on the second computer`, 180, () => {
      const there = filesIn(joined.rootPath);
      return Object.entries(files).every(([name, hash]) => there[name] === hash);
    });
    await within(
      `${LISTS} lists, each once, on the second computer`,
      180,
      async () =>
        JSON.stringify(await listsOf(page, joined.workspaceId).catch(() => [])) ===
        JSON.stringify(names),
    );
    await expect(
      page
        .getByRole("navigation", { name: "Open canvases" })
        .getByRole("button", { name: title, exact: true }),
    ).toBeVisible({ timeout: 120_000 });
    for (const name of ["List 1", `List ${LISTS}`])
      await expect(canvasWidget(page, name)).toBeAttached({ timeout: 60_000 });
    return joined;
  });

  const roots = [home.rootPath, other.rootPath];
  const onBoth = (path: string, text: string) => () =>
    roots.every((root) => count(read(join(root, path)), text) === 1);
  await test.step("an edit on each reaches the other", async () => {
    await typeAtEnd(two.page, "Lisbon plan.md", " From the second computer.");
    await within(
      "second computer's edit on both",
      120,
      onBoth("Lisbon plan.md", "From the second computer."),
    );
    await closeHomeFile(two.page);
    await typeAtEnd(one.page, "Lisbon plan.md", " From the first computer.");
    await within(
      "first computer's edit on both",
      120,
      onBoth("Lisbon plan.md", "From the first computer."),
    );
    await closeHomeFile(one.page);
  });

  await test.step("both work while the server can't be reached, and nothing is lost", async () => {
    await server.cut();
    try {
      await typeAtEnd(two.page, "Lisbon plan.md", " Written offline.");
      await closeHomeFile(two.page);
      await typeAtEnd(one.page, "Lisbon plan.md", " Written meanwhile.");
      await closeHomeFile(one.page);
      writeFileSync(join(home.rootPath, "From one.md"), "Made on the first with no server.\n");
      writeFileSync(join(other.rootPath, "From two.md"), "Made on the second with no server.\n");
      writeFileSync(join(home.rootPath, "Budget.csv"), "item,cost\nhotel,350\n");
      writeFileSync(join(other.rootPath, "Budget.csv"), "item,cost\nhotel,410\n");
      await within(
        "both saved their own work",
        60,
        () =>
          read(join(home.rootPath, "Lisbon plan.md")).includes("Written meanwhile.") &&
          read(join(other.rootPath, "Lisbon plan.md")).includes("Written offline."),
      );
      await one.page.waitForTimeout(10_000);
      expect(read(join(home.rootPath, "From two.md"))).toBe("");
      expect(read(join(other.rootPath, "From one.md"))).toBe("");
    } finally {
      await server.restore();
    }
    await within(
      "new files on both",
      180,
      () =>
        onBoth("From one.md", "first with no server")() &&
        onBoth("From two.md", "second with no server")(),
    );
    await within(
      "both offline edits of one page on both",
      180,
      () =>
        onBoth("Lisbon plan.md", "Written offline.")() &&
        onBoth("Lisbon plan.md", "Written meanwhile.")(),
    );
    let shown: Computer | undefined;
    await within("the conflicting change is shown", 180, async () => {
      for (const pc of [one, two])
        if ((await conflictsOf(pc.page, home.workspaceId)) > 0) shown = pc;
      return shown !== undefined;
    });
    const page = shown!.page;
    await page.getByTestId("notice-center-toggle").click();
    await page
      .getByTestId("notice-sync-conflict")
      .getByRole("button", { name: "Review", exact: true })
      .click();
    const card = page.locator('[data-testid="version-conflict"][data-conflict-path="Budget.csv"]');
    await expect(card).toContainText("350");
    await expect(card).toContainText("410");
    await card.getByTestId("version-conflict-keep-incoming").click();
    await expect(page.getByTestId("conflict-review-empty")).toBeVisible();
    await page.getByTestId("conflict-review-done").click();
    await within("the chosen version on both", 120, () => {
      const [left, right] = roots.map((root) => read(join(root, "Budget.csv")));
      return left === right && /hotel,(350|410)\n$/u.test(left!);
    });
  });

  await test.step("the home opens in a browser, and an edit there comes back", async () => {
    const page = await (
      await chrome.newContext({ viewport: { width: 1280, height: 800 } })
    ).newPage();
    await page.goto(`${server.origin}/workspaces`);
    const fold = page.locator("details.password:not([open]) > summary");
    if (await fold.isVisible()) await fold.click();
    await page.getByLabel("Email", { exact: true }).fill(account.email);
    await page.getByLabel("Password", { exact: true }).fill(account.password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.locator(".cv-bar h1")).toHaveText(title, { timeout: 60_000 });
    // The canvas opens on the middle of a tall stack of lists, and a widget loads once it is near the view.
    const edit = page.getByRole("button", { name: "Edit Lisbon plan", exact: true });
    await edit.focus();
    await page.keyboard.press("Shift+Digit2");
    await expect(page.locator(".cv-card").getByText("Land at 10:40.")).toBeVisible({
      timeout: 60_000,
    });
    await edit.click();
    const editor = page.locator('.cv-card [contenteditable="true"]');
    await expect(editor).toBeVisible({ timeout: 60_000 });
    await editor.getByText("Land at 10:40.").click();
    await page.keyboard.press(DOCUMENT_END);
    await page.keyboard.type(" From the browser.");
    await within("the browser's edit on both", 120, onBoth("Lisbon plan.md", "From the browser."));
    await page.context().close();
  });

  await test.step("a removed computer can no longer read or write", async () => {
    const block = (bytes: Buffer) =>
      `${server.origin}/sync/${encodeURIComponent(home.workspaceId)}/blobs/${createHash("sha256").update(bytes).digest("hex")}`;
    const stored = randomBytes(64);
    // The server's answers when a credential reads a file's content, and when it uploads some.
    const answers = async (bearer: string) => {
      const added = randomBytes(64);
      return [
        (await ask(block(stored), "GET", bearer)).status,
        (await ask(block(added), "PUT", bearer, added)).status,
      ];
    };
    // Every credential belongs to one computer's sign-in, and works until that sign-in is removed.
    const bearers = await Promise.all(
      server.bearers
        .filter((bearer) => !earlier.has(bearer))
        .map(async (bearer) => ({ bearer, signIn: await signInOf(bearer) })),
    );
    const kept = bearers.find(({ bearer }) => firstBearers.has(bearer))!;
    const removed = bearers.filter(({ signIn }) => signIn !== kept.signIn);
    expect(new Set(removed.map(({ signIn }) => signIn)).size).toBe(1);
    expect((await ask(block(stored), "PUT", kept.bearer, stored)).status).toBe(200);
    for (const { bearer } of bearers) expect(await answers(bearer)).toEqual([200, 200]);
    // The request the phone app sends for "Sign out" beside another device.
    const { status } = await ask(
      `${server.origin}/sync/account/sessions/${encodeURIComponent(removed[0]!.signIn)}/revoke`,
      "POST",
      kept.bearer,
    );
    expect(status).toBe(200);
    for (const { bearer } of removed) expect(await answers(bearer)).toEqual([401, 401]);
    expect(await answers(kept.bearer)).toEqual([200, 200]);
    writeFileSync(join(other.rootPath, "After removal.md"), "Never sent.\n");
    writeFileSync(join(home.rootPath, "Still here.md"), "Never received.\n");
    await typeAtEnd(one.page, "Lisbon plan.md", " Still syncing.");
    await closeHomeFile(one.page);
    await one.page.waitForTimeout(20_000);
    expect(read(join(home.rootPath, "After removal.md"))).toBe("");
    expect(read(join(other.rootPath, "Still here.md"))).toBe("");
    expect(read(join(other.rootPath, "Lisbon plan.md"))).not.toContain("Still syncing.");
    expect(read(join(other.rootPath, "Lisbon plan.md"))).toContain("Land at 10:40.");
  });
  expect([...one.errors, ...two.errors]).toEqual([]);
});
