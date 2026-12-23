import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import {
  assertDesktopEngineHealthy,
  launchDesktopApp,
  type LaunchedDesktopApp,
} from "./helpers/desktopApp";
import {
  approveDesktop,
  createVerifiedAccount,
  openDesktopApproval,
  startSelfHostOnboardingStack,
  trustFixtureCa,
} from "./helpers/selfHostOnboarding";
import {
  closeCanvasSyncSettings,
  createCanvas,
  createTempWorkspace,
  openCanvasSyncSettings,
  openWorkspaceFromFirstRun,
  placeCanvasFile,
  waitForWorkspaceFile,
  writeWorkspaceFiles,
} from "./helpers/workspace";
import { DOCUMENT_END } from "./helpers/keys";

test.skip(
  !process.env.POSTGRES_URL && process.env.DOHC_REQUIRE_POSTGRES !== "1",
  "Run with disposable POSTGRES_URL and DOHC_REQUIRE_POSTGRES=1.",
);

const PATH = "Lisbon plan.md";
const LANDING = "Land at 10:40.";
const LAPTOP = "Then the metro to Baixa.";
const DESKTOP = "Dinner is at eight.";
const PHONE = "Bring the tickets.";

// The real desktop, account server, relay, live host and share-web behind one origin, as on a self-hosted server.
test("@canvas-cutover-shares an owner signs in on a browser, lands on their canvas, and edits its page with their desktop", async ({
  browser,
}, info) => {
  test.setTimeout(600_000);
  const signal = AbortSignal.timeout(info.timeout - 10_000);
  const temp = await createTempWorkspace();
  const contexts: BrowserContext[] = [];
  const failures: string[] = [];
  let desktop: LaunchedDesktopApp | undefined;
  let stack: Awaited<ReturnType<typeof startSelfHostOnboardingStack>> | undefined;
  let trust: ReturnType<typeof trustFixtureCa> | undefined;
  let bodyFailure: { error: unknown } | undefined;
  const account = {
    email: `owner-${randomUUID()}@example.test`,
    password: `Owner-${randomUUID()}`,
    name: "Ana",
  };
  const file = () => readFile(join(temp.rootPath, PATH), "utf8");
  // Live editing uses a WebSocket, which a routed request can't carry, so these browsers accept the fixture's certificate.
  const signIn = async (options: Parameters<typeof browser.newContext>[0]) => {
    const context = await browser.newContext({ ignoreHTTPSErrors: true, ...options });
    contexts.push(context);
    const page = await context.newPage();
    page.on("pageerror", (error) => failures.push(String(error)));
    await page.goto(`${stack!.relayUrl}/workspaces`);
    await page.getByLabel("Email", { exact: true }).fill(account.email);
    await page.getByLabel("Password", { exact: true }).fill(account.password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    return page;
  };
  const typeAfter = async (page: Page, line: string, text: string) => {
    const editor = page.locator('.cv-card [contenteditable="true"]');
    await expect(editor).toBeVisible({ timeout: 60_000 });
    await editor.getByText(line).click();
    await page.keyboard.press(DOCUMENT_END);
    await page.keyboard.type(` ${text}`);
  };
  try {
    stack = await startSelfHostOnboardingStack(temp.baseDir, {
      live: true,
      shareWeb: true,
      signal,
    });
    trust = trustFixtureCa(stack.ca!.ca);
    const approvalContext = await browser.newContext();
    contexts.push(approvalContext);
    await trust.route(approvalContext, stack.relayUrl);
    const approvalPage = await approvalContext.newPage();
    await writeWorkspaceFiles(temp, [{ path: PATH, contents: `# Lisbon\n\n${LANDING}\n` }]);
    desktop = await launchDesktopApp({ workspace: temp, env: stack.trustEnv });
    const desk = desktop.page;
    const title = await test.step("the desktop syncs a canvas with a page", async () => {
      const opened = await openWorkspaceFromFirstRun(desk, temp);
      await openCanvasSyncSettings(desk);
      await desk.getByTestId("settings-cloud-connect").click();
      const approval = await openDesktopApproval(desktop!, approvalPage, stack!.relayUrl);
      await createVerifiedAccount(approvalPage, stack!.account, account, approval);
      await approveDesktop(approvalPage, account);
      await expect(desk.getByTestId("settings-row-account")).toContainText(account.email);
      await expect(desk.getByRole("switch", { name: "Sync this workspace" })).toHaveAttribute(
        "aria-checked",
        "true",
      );
      await expect(desk.getByTestId("cloud-sync-code")).toBeVisible();
      await closeCanvasSyncSettings(desk);
      await waitForWorkspaceFile(desk, opened.workspaceId, PATH);
      const name = await createCanvas(desk);
      await placeCanvasFile(desk, PATH);
      // A home whose canvases haven't synced yet opens its files instead.
      await approvalPage.goto(`${stack!.relayUrl}/workspaces`);
      await expect
        .poll(
          () =>
            approvalPage.evaluate(async (workspaceId) => {
              const response = await fetch("/api/named/canvases", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ workspaceId }),
              });
              return `${response.status} ${await response.text()}`;
            }, opened.workspaceId),
          { timeout: 60_000, intervals: [1_000] },
        )
        .toContain(PATH);
      return name;
    });
    const deskEditor = desk
      .locator("[data-current-canvas]")
      .getByTestId("markdown-editor")
      .filter({ hasText: LANDING });
    await expect(deskEditor).toBeVisible();

    const laptop = await test.step("a laptop signs in and lands on the canvas", async () => {
      const page = await signIn({ viewport: { width: 1280, height: 800 } });
      await expect(page.locator(".cv-bar h1")).toHaveText(title, { timeout: 30_000 });
      await expect(page.locator(".cv-card").getByText(LANDING)).toBeVisible({ timeout: 60_000 });
      return page;
    });

    await test.step("the laptop and the desktop edit the page together", async () => {
      await laptop.getByRole("button", { name: "Edit Lisbon plan", exact: true }).click();
      await typeAfter(laptop, LANDING, LAPTOP);
      await expect(deskEditor).toContainText(LAPTOP, { timeout: 60_000 });
      await expect.poll(file, { timeout: 60_000 }).toContain(`${LANDING} ${LAPTOP}`);
      await deskEditor.getByText(LAPTOP).click();
      await desk.keyboard.press(DOCUMENT_END);
      await desk.keyboard.type(` ${DESKTOP}`);
      await expect(laptop.locator('.cv-card [contenteditable="true"]')).toContainText(DESKTOP, {
        timeout: 60_000,
      });
      await laptop.screenshot({
        path: info.outputPath("web-edit-laptop.png"),
        animations: "disabled",
      });
      await laptop.getByRole("button", { name: "Done editing Lisbon plan", exact: true }).click();
      await expect(laptop.locator('.cv-card [contenteditable="true"]')).toHaveCount(0);
      await expect(laptop.locator(".cv-card").getByText(DESKTOP)).toBeVisible({ timeout: 60_000 });
    });

    await test.step("a phone signs in and edits the same page", async () => {
      const page = await signIn({
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
        deviceScaleFactor: 2,
      });
      const plan = page.locator('section.cv-card[aria-label="Lisbon plan"]');
      await plan.tap({ timeout: 60_000 });
      await page.getByRole("button", { name: "Edit Lisbon plan", exact: true }).tap();
      await typeAfter(page, LANDING, PHONE);
      await expect.poll(file, { timeout: 60_000 }).toContain(PHONE);
      await expect(deskEditor).toContainText(PHONE);
      await page.screenshot({
        path: info.outputPath("web-edit-phone.png"),
        animations: "disabled",
      });
    });
    const saved = await file();
    for (const text of [LANDING, LAPTOP, DESKTOP, PHONE])
      expect(saved.split(text), text).toHaveLength(2);
    expect(failures).toEqual([]);
    expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
    assertDesktopEngineHealthy(desktop.logs);
  } catch (error) {
    bodyFailure = { error };
    if (stack)
      for (const [name, body] of [
        ["relay-output", stack.relayOutput()],
        ["share-web-output", stack.shareWebOutput()],
      ] as const)
        await info.attach(name, { body, contentType: "text/plain" }).catch(() => undefined);
    throw error;
  } finally {
    const cleanup = await Promise.allSettled([
      desktop?.close(),
      ...contexts.map((context) => context.close()),
    ]);
    trust?.restore();
    cleanup.push(...(await Promise.allSettled([stack?.close()])));
    cleanup.push(...(await Promise.allSettled([temp.cleanup()])));
    const failed = cleanup.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failed.length)
      throw new AggregateError(
        [...(bodyFailure ? [bodyFailure.error] : []), ...failed.map((result) => result.reason)],
        "Owner canvas cleanup failed.",
      );
  }
});
