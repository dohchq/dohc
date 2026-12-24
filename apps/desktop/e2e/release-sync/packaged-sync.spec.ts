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
import { parsePage } from "../../src/renderer/transactionalCollectionModel";
import { createRecord } from "../helpers/dataCollection";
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
  string,
];
if (!appPrevious) throw new Error("RELEASE_SYNC_APPS must end with the previous release.");
const LISTS = Number(need("RELEASE_SYNC_LISTS"));
const say = (text: string) =>
  console.log(`  ${new Date().toISOString().slice(11, 19)} ${redact(text)}`);

type Api = { dohcDesktop: DohcDesktopBridge };
const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");
const count = (text: string, needle: string) => text.split(needle).length - 1;

/** Waits for a check to hold and says how long it took. */
async function within(
  name: string,
  seconds: number,
  check: () => Promise<boolean> | boolean,
  every = 500,
) {
  const began = Date.now();
  const checked = async () => {
    try {
      return await check();
    } catch (error) {
      // The app can replace or hold a file while the test reads it. Anything else ends the wait.
      if (["ENOENT", "EBUSY", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? ""))
        return false;
      throw error;
    }
  };
  await expect
    .poll(checked, { timeout: seconds * 1000, intervals: [every], message: name })
    .toBe(true);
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
/** Every list with the names of its rows, in order. */
async function listsOf(page: Page, workspaceId: string) {
  const lists = await page.evaluate(async (id) => {
    const api = (window as unknown as Api).dohcDesktop;
    const lists: { name: string; field: string; records: unknown }[] = [];
    let after: string | undefined;
    for (;;) {
      const answer = await api.dataset({
        action: "list",
        workspaceId: id,
        limit: 50,
        ...(after ? { after } : {}),
      });
      if (answer.kind !== "list") throw new Error(`Lists answered ${answer.kind}.`);
      for (const { name, datasetPath } of answer.datasets) {
        if (!datasetPath) throw new Error("A list has no folder on this computer.");
        const about = await api.dataset({ action: "describe", workspaceId: id, datasetPath });
        if (about.kind !== "description") throw new Error(`A list answered ${about.kind}.`);
        const { revision, revisionSha256, operations, tables } = about.dataset;
        const read = await api.dataset({
          action: "invoke",
          workspaceId: id,
          datasetPath,
          revision,
          revisionSha256,
          operationId: operations.find((operation) => operation.name === "records.list")!
            .operationId,
          input: { limit: 50 },
          idempotencyKey: crypto.randomUUID(),
        });
        if (read.kind !== "invoked") throw new Error(`A list's rows answered ${read.kind}.`);
        const field = tables[0]!.fields.find((candidate) => candidate.name === "Name")!.fieldId;
        lists.push({ name, field, records: read.result });
      }
      if (!answer.nextCursor) return lists;
      after = answer.nextCursor;
    }
  }, workspaceId);
  return lists
    .map(({ name, field, records }) => ({
      name,
      rows: parsePage(records, [field])
        .rows.map((row) => String(row.values[field]))
        .sort(),
    }))
    .sort((a, b) => (a.name < b.name ? -1 : 1));
}
type Lists = Awaited<ReturnType<typeof listsOf>>;
/** Waits until a computer has these lists and rows and no others. */
async function listsOn(pc: Computer, workspaceId: string, lists: Lists) {
  let answer = "";
  const rows = lists.flatMap((list) => list.rows).length;
  try {
    // Each look asks the server for every list, so it looks seldom.
    await within(
      `${lists.length} lists with ${rows} rows on ${pc.name}`,
      180,
      async () => {
        const found = await listsOf(pc.page, workspaceId).catch((error: Error) => error.message);
        answer = JSON.stringify(found);
        return same(found, lists);
      },
      3_000,
    );
  } catch (error) {
    say(`${pc.name} last answered: ${answer.slice(0, 1_000)}`);
    throw error;
  }
}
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
/** Where every widget is on the open canvas, and how large. */
const layoutOf = (page: Page) =>
  page.locator("[data-current-canvas] .cv-card").evaluateAll((cards) =>
    cards
      .map((card) => {
        const { transform, width, height } = (card as HTMLElement).style;
        return [card.getAttribute("data-cv-id"), transform, width, height].join(" ");
      })
      .sort(),
  );
const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
/** The person's own files, by content. */
function filesIn(root: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    const name = path.slice(root.length + 1).replaceAll("\\", "/");
    // The app writes a file beside its target first, under a name that is soon gone.
    if (!name.startsWith(".dohc/") && !entry.name.startsWith(".dohc-write-"))
      found[name] = createHash("sha256").update(readFileSync(path)).digest("hex");
  }
  return found;
}
/** The files once the app has finished writing them. */
async function settledFiles(root: string) {
  let files = filesIn(root);
  await within("files settled", 60, async () => {
    const before = files;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    files = filesIn(root);
    return same(before, files);
  });
  return files;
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
      if (
        await page
          .locator(".cv-root")
          .count()
          .catch(() => 0)
      )
        await page
          .screenshot({ path: join(folder, "evidence", "browser.png"), timeout: 15_000 })
          .catch(() => say("no screenshot of the browser"));
    say(`server output, without requests that worked:\n${server?.output()}`);
  }
  // Each one closes even if another can't, so no app is left running for the next test.
  const closed = await Promise.allSettled([
    ...chrome.contexts().map((context) => context.close()),
    ...running.splice(0).map((pc) => {
      if (pc.errors.length) say(`${pc.name}: page errors: ${pc.errors.join(" | ").slice(0, 600)}`);
      return stop(pc);
    }),
  ]);
  const failed = closed.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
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
/** Every credential the server has seen since `earlier`. Each belongs to one computer's sign-in. */
const credentialsSince = (earlier: Set<string>) =>
  Promise.all(
    server.bearers
      .filter((bearer) => !earlier.has(bearer))
      .map(async (bearer) => ({ bearer, signIn: await signInOf(bearer) })),
  );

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

/**
 * Unfolds the password form. The page then moves the cursor to the form's first field, unless
 * someone is already typing.
 */
async function openPasswordForm(page: Page) {
  const fold = page.locator("details.password:not([open]) > summary");
  if (!(await fold.isVisible())) return;
  await fold.click();
  await expect(page.locator("details.password input").first()).toBeFocused();
}

async function signUp(page: Page, account: { email: string; password: string }) {
  const before = server.mail.length;
  await page.getByRole("link", { name: /create (an )?account|sign up/i }).click();
  await expect(page).toHaveURL(/\/account\/sign-up/);
  // The form does nothing until the page's script has loaded.
  await page.waitForLoadState("load");
  await openPasswordForm(page);
  await page.getByLabel(/^name$/i).fill("Ana");
  await page.getByLabel(/^email$/i).fill(account.email);
  await page.getByLabel(/^password$/i).fill(account.password);
  await page.getByRole("button", { name: /create account|sign up/i }).click();
  await expect(page)
    .toHaveURL(/\/account\/verify-email\?next=/)
    .catch(async (error: unknown) => {
      const status = await page
        .locator("#status")
        .textContent({ timeout: 2_000 })
        .catch(() => "");
      say(
        `sign-up stayed on ${new URL(page.url()).pathname}, which says "${status}". Mail: ${server.mail.length - before}`,
      );
      throw error;
    });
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
  // Long enough for the log's cleaner to remove it.
  password: randomBytes(24).toString("base64url"),
});

/** Signs in to the home in Chrome, which has its own sign-in beside the account's pages. */
async function homeInChrome(account: { email: string; password: string }, title: string) {
  const context = await chrome.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  await page.goto(`${server.origin}/workspaces`);
  await page.getByLabel("Email", { exact: true }).fill(account.email);
  await page.getByLabel("Password", { exact: true }).fill(account.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.locator(".cv-bar h1")).toHaveText(title, { timeout: 60_000 });
  return page;
}

/** Opens a page on the home's canvas in Chrome and answers with its text, for reading and typing. */
async function pageInChrome(chromePage: Page, name: string, text: string) {
  // The canvas opens on the middle of a tall stack of lists, and a widget loads once it is near the view.
  const edit = chromePage.getByRole("button", { name: `Edit ${name}`, exact: true });
  await edit.focus({ timeout: 60_000 });
  await chromePage.keyboard.press("Shift+Digit2");
  await expect(chromePage.locator(".cv-card").getByText(text)).toBeVisible({ timeout: 60_000 });
  await edit.click();
  const editor = chromePage.locator('.cv-card [contenteditable="true"]');
  await expect(editor).toBeVisible({ timeout: 60_000 });
  return editor;
}

const EARLIER_WORK = {
  "Trip.md": "# Trip\n\nWritten before the update.\n",
  "Costs.csv": "item,cost\ntrain,40\n",
};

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
  for (const [name, text] of Object.entries(EARLIER_WORK))
    writeFileSync(join(home.rootPath, name), text);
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
  return { ...home, early };
}

test("a home synced by the previous release still syncs after the update", async () => {
  test.setTimeout(10 * 60_000);
  const earlier = new Set(server.bearers);
  const account = newAccount();
  const updated = computer("updated", appPrevious, folder);
  const two = computer("beside-updated", appTwo, folder);
  const person = await (await chrome.newContext()).newPage();

  const home = await test.step("the previous release syncs a home", async () => {
    const home = await syncFromPrevious(updated, person, account);
    const firstBearers = new Set(server.bearers);
    // The new release on another computer shows the work reached the server before the update.
    const joined = await joinHome(two, person, account);
    expect(joined.workspaceId).toBe(home.workspaceId);
    await within("the previous release's work on the second computer", 180, () =>
      Object.entries(EARLIER_WORK).every(([name, text]) =>
        [home.rootPath, joined.rootPath].every((root) => read(join(root, name)) === text),
      ),
    );
    return { ...home, other: joined.rootPath, firstBearers };
  });
  const files = await settledFiles(home.rootPath);
  expect(await stop(updated), "how the previous release quit").toBe("clean");
  // Written while the app is closed for its update.
  writeFileSync(join(home.other, "During.md"), "Written during the update.\n");

  updated.app = appOne;
  const page = await launch(updated);
  await ready(page);
  expect((await homeOf(page)).workspaceId).toBe(home.workspaceId);
  const now = filesIn(home.rootPath);
  for (const [name, hash] of Object.entries(files)) expect(now[name], name).toBe(hash);
  for (const [name, text] of Object.entries(EARLIER_WORK))
    for (const root of [home.rootPath, home.other]) expect(read(join(root, name)), name).toBe(text);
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
  // Until the home's own canvas is drawn, createCanvas can take it for the new one.
  await expect(
    home.early
      ? page.getByRole("heading", { name: "No canvases here yet" })
      : page.locator("[data-current-canvas] .cv-stage"),
  ).toBeVisible({ timeout: 60_000 });
  const title = await createCanvas(page);
  await placeCanvasFile(page, "Trip.md");
  await createRecord(await createCanvasList(page, "Packing"), "Row tent");
  await page.keyboard.press("Escape");
  await listsOn(two, home.workspaceId, [{ name: "Packing", rows: ["Row tent"] }]);
  const inChrome = await pageInChrome(
    await homeInChrome(account, title),
    "Trip",
    "Written after the update.",
  );
  // Disconnect ends this computer's sign-in on the server too, so a copy of its credential is worth nothing.
  const credentials = await credentialsSince(earlier);
  const kept = credentials.find(({ bearer }) => home.firstBearers.has(bearer))!;
  const ended = credentials.filter(({ signIn }) => signIn !== kept.signIn);
  expect(new Set(ended.map(({ signIn }) => signIn)).size).toBe(1);
  const answer = async (bearer: string) =>
    (await ask(`${server.origin}/sync/account/sessions`, "GET", bearer)).status;
  await openCanvasSyncSettings(two.page);
  await two.page.getByTestId("cloud-disconnect").click();
  await expect(two.page.getByTestId("settings-cloud-connect")).toBeVisible({ timeout: 60_000 });
  await closeCanvasSyncSettings(two.page);
  await within("the server refuses the disconnected computer's credentials", 60, async () =>
    (await Promise.all(ended.map(({ bearer }) => answer(bearer)))).every(
      (status) => status === 401,
    ),
  );
  expect(await answer(kept.bearer), "the updated computer's credential").toBe(200);
  writeFileSync(join(home.other, "After disconnect.md"), "Never sent.\n");
  await typeAtEnd(page, "Trip.md", " Still syncing.");
  await closeHomeFile(page);
  await within("the updated computer's edit in Chrome", 120, async () =>
    (await inChrome.innerText()).includes("Still syncing."),
  );
  await page.waitForTimeout(15_000);
  expect(read(join(home.rootPath, "After disconnect.md"))).toBe("");
  expect(read(join(home.other, "Trip.md"))).toContain("Written after the update.");
  expect(read(join(home.other, "Trip.md"))).not.toContain("Still syncing.");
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

  const { home, title, lists, files, layout } =
    await test.step("a home with work, and no account", async () => {
      const page = await launch(one);
      await page
        .getByRole("button", { name: "Create folder and canvas" })
        .click({ timeout: 60_000 });
      await ready(page);
      const home = await homeOf(page);
      writeFileSync(join(home.rootPath, "Lisbon plan.md"), "# Lisbon\n\nLand at 10:40.\n");
      writeFileSync(join(home.rootPath, "Budget.csv"), "item,cost\nhotel,300\n");
      mkdirSync(join(home.rootPath, "Photos"));
      writeFileSync(join(home.rootPath, "Photos", "map.bin"), randomBytes(2_000_000));
      // Until the home's own canvas is drawn, createCanvas can take it for the new one.
      await expect(page.locator("[data-current-canvas] .cv-stage")).toBeVisible({
        timeout: 60_000,
      });
      const title = await createCanvas(page);
      await placeCanvasFile(page, "Lisbon plan.md");
      const began = Date.now();
      for (let index = 1; index <= LISTS; index += 1) {
        await createRecord(await createCanvasList(page, `List ${index}`), `Row ${index}`);
        await page.keyboard.press("Escape");
      }
      const made = Array.from({ length: LISTS }, (_, index) => index + 1)
        .map((index) => ({ name: `List ${index}`, rows: [`Row ${index}`] }))
        .sort((a, b) => (a.name < b.name ? -1 : 1));
      await listsOn(one, home.workspaceId, made);
      say(`made ${LISTS} lists in ${((Date.now() - began) / 1000).toFixed(1)} s`);
      // What the person had before the server knew of it. Both computers are compared with this.
      const files = await settledFiles(home.rootPath);
      expect(Object.keys(files)).toEqual(
        expect.arrayContaining(["Lisbon plan.md", "Budget.csv", "Photos/map.bin"]),
      );
      const layout = await layoutOf(page);
      // The lists, the page, and the chat that a new canvas starts with.
      expect(layout).toHaveLength(LISTS + 2);
      return { home, title, lists: made, files, layout };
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
    await within(`${Object.keys(files).length} files on both, as before sync`, 180, () =>
      [home.rootPath, joined.rootPath].every((root) => {
        const there = filesIn(root);
        return Object.entries(files).every(([name, hash]) => there[name] === hash);
      }),
    );
    for (const pc of [one, two]) await listsOn(pc, home.workspaceId, lists);
    await expect(
      page
        .getByRole("navigation", { name: "Open canvases" })
        .getByRole("button", { name: title, exact: true }),
    ).toBeVisible({ timeout: 120_000 });
    for (const { name } of lists)
      await expect(canvasWidget(page, name)).toBeAttached({ timeout: 60_000 });
    for (const pc of [one, two])
      await within(`every widget in its place on computer ${pc.name}`, 60, async () =>
        same(await layoutOf(pc.page), layout),
      );
    return joined;
  });

  const roots = [home.rootPath, other.rootPath];
  const onBoth = (path: string, text: string) => () =>
    roots.every((root) => count(read(join(root, path)), text) === 1);
  const written = ["Land at 10:40."];
  /** Every edit so far, once each, on both. */
  const allWritten = (text: string) => {
    written.push(text);
    return () => written.every((each) => onBoth("Lisbon plan.md", each)());
  };
  await test.step("an edit on each reaches the other", async () => {
    await typeAtEnd(two.page, "Lisbon plan.md", " From the second computer.");
    await within("second computer's edit on both", 120, allWritten("From the second computer."));
    await closeHomeFile(two.page);
    await typeAtEnd(one.page, "Lisbon plan.md", " From the first computer.");
    await within("first computer's edit on both", 120, allWritten("From the first computer."));
    await closeHomeFile(one.page);
    const list = canvasWidget(two.page, "List 1");
    await list.locator(".cv-grip").focus();
    await two.page.keyboard.press("Shift+Digit2");
    await createRecord(list, "Row from the second computer");
    await two.page.keyboard.press("Escape");
    lists[0]!.rows.push("Row from the second computer");
    for (const pc of [two, one]) await listsOn(pc, home.workspaceId, lists);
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
    written.push("Written offline.");
    await within(
      "both offline edits, and every earlier one, on both",
      180,
      allWritten("Written meanwhile."),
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
    const sides = card.getByTestId("version-conflict-side-text");
    await expect(sides).toHaveCount(2);
    const [current, incoming] = await sides.allTextContents();
    expect([current, incoming].sort()).toEqual([
      "item,cost\nhotel,350\n",
      "item,cost\nhotel,410\n",
    ]);
    await card.getByTestId("version-conflict-keep-incoming").click();
    await expect(page.getByTestId("conflict-review-empty")).toBeVisible();
    await page.getByTestId("conflict-review-done").click();
    await within("the chosen version on both", 120, () =>
      roots.every((root) => read(join(root, "Budget.csv")) === incoming),
    );
    // Work from before the outage that nobody touched is still what it was.
    for (const root of roots)
      expect(filesIn(root)["Photos/map.bin"], "the photo").toBe(files["Photos/map.bin"]);
    for (const pc of [one, two]) {
      await listsOn(pc, home.workspaceId, lists);
      expect(await layoutOf(pc.page)).toEqual(layout);
    }
  });

  const inChrome = await test.step("it opens in a browser, and edits there come back", async () => {
    const page = await homeInChrome(account, title);
    const editor = await pageInChrome(page, "Lisbon plan", "Land at 10:40.");
    await editor.getByText("Land at 10:40.").click();
    await page.keyboard.press(DOCUMENT_END);
    await page.keyboard.type(" From the browser.");
    await within("the browser's edit on both", 120, allWritten("From the browser."));
    return editor;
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
    // Every credential works until its sign-in is removed.
    const bearers = await credentialsSince(earlier);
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
    // The first computer still syncs, so what the removed one lacks below was there to be had.
    await within("the first computer's edit in Chrome", 120, async () =>
      (await inChrome.innerText()).includes("Still syncing."),
    );
    await one.page.waitForTimeout(20_000);
    expect(read(join(home.rootPath, "After removal.md"))).toBe("");
    expect(read(join(other.rootPath, "Still here.md"))).toBe("");
    expect(read(join(other.rootPath, "Lisbon plan.md"))).not.toContain("Still syncing.");
    expect(read(join(other.rootPath, "Lisbon plan.md"))).toContain("Land at 10:40.");
  });
  expect([...one.errors, ...two.errors]).toEqual([]);
});
