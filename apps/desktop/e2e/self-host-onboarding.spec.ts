import { holdSystemClipboard } from "./helpers/systemClipboard";
import { DOCUMENT_END } from "./helpers/keys";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test, expect, type BrowserContext } from "@playwright/test";
import type { DohcDesktopBridge } from "../src/ipc/bridgeContract";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import {
  approveDesktop,
  createVerifiedAccount,
  openDesktopApproval,
  startSelfHostOnboardingStack,
} from "./helpers/selfHostOnboarding";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  closeCanvasSyncSettings,
  closeHomeFile,
  openCanvasSyncSettings,
  openHomeFile,
  openWorkspaceFromFirstRun,
  waitForWorkspaceFile,
  waitForWorkspaceReady,
  writeWorkspaceFiles,
  chooseJoinFolder,
} from "./helpers/workspace";

test.skip(
  !process.env.POSTGRES_URL && process.env.DOHC_REQUIRE_POSTGRES !== "1",
  "Run with disposable POSTGRES_URL and DOHC_REQUIRE_POSTGRES=1.",
);

async function readFileIfPresent(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

test("@self-host-onboarding a real account connects two fresh desktops and keeps synced work after restart", async ({
  browser,
  request,
}, testInfo) => {
  test.setTimeout(240_000);
  const signal = AbortSignal.timeout(testInfo.timeout - 10_000);
  const first = await createTempWorkspace();
  const second = await createTempWorkspace();
  let stack: Awaited<ReturnType<typeof startSelfHostOnboardingStack>> | undefined;
  let left: LaunchedDesktopApp | undefined;
  let right: LaunchedDesktopApp | undefined;
  let ownerBrowser: BrowserContext | undefined;
  let otherBrowser: BrowserContext | undefined;
  let bodyFailure: { error: unknown } | undefined;
  const account = {
    email: `desktop-${randomUUID()}@example.test`,
    password: `Desktop-proof-${randomUUID()}`,
  };
  try {
    stack = await startSelfHostOnboardingStack(first.baseDir, { signal });
    expect((await request.get(`${stack.account.origin}/ready`)).status()).toBe(200);
    expect(
      await (await request.get(`${stack.account.origin}/.well-known/dohc-server`)).json(),
    ).toMatchObject({
      version: 1,
      authUrl: stack.account.origin,
      relayUrl: stack.relayUrl,
    });
    // A fake bearer must fail against this running relay, not merely be absent in our fixture code.
    expect(
      (
        await request.post(`${stack.relayUrl}/sync/workspaces`, {
          headers: { authorization: "Bearer test:must-not-authenticate" },
          data: { workspaceId: "must-not-be-created" },
        })
      ).status(),
    ).toBe(401);
    expect(
      (
        await request.post(`${stack.account.origin}/test/device/approve`, {
          data: { userCode: "NO-TEST-AUTH", email: account.email },
        })
      ).status(),
    ).toBe(404);

    await writeWorkspaceFiles(first, [
      { path: "welcome.md", contents: "# Self-hosted workspace\n\nCreated before connecting.\n" },
    ]);
    left = await launchDesktopApp({ workspace: first });
    const workspace = await openWorkspaceFromFirstRun(left.page, first);
    await openCanvasSyncSettings(left.page);
    await left.page.getByTestId("settings-cloud-connect").click();
    await expect(left.page.getByTestId("cloud-sync-panel")).toBeVisible();
    ownerBrowser = await browser.newContext();
    const ownerPage = await ownerBrowser.newPage();
    const approval = await openDesktopApproval(left, ownerPage, stack.account.origin);
    await createVerifiedAccount(ownerPage, stack.account, account, approval);
    await approveDesktop(ownerPage, account);
    await expect(left.page.getByTestId("settings-row-account")).toContainText(account.email);
    const syncSwitch = left.page.getByRole("switch", { name: "Sync this workspace" });
    await expect(syncSwitch).toHaveAttribute("aria-checked", "true");
    await expect(left.page.getByTestId("cloud-sync-code")).toBeVisible();
    const syncCode = await holdSystemClipboard(test.info(), async (remainingMs) => {
      await left!.app.evaluate(({ clipboard }) => clipboard.writeText(""));
      await left!.page.getByTestId("cloud-sync-code").click({ timeout: remainingMs() });
      await expect
        .poll(() => left!.app.evaluate(({ clipboard }) => clipboard.readText()), {
          timeout: remainingMs(),
        })
        .toMatch(/^dohc-sync:/u);
      return await left!.app.evaluate(({ clipboard }) => clipboard.readText());
    });
    expect(syncCode).toContain(stack.relayUrl);
    await closeCanvasSyncSettings(left.page);

    right = await launchDesktopApp({ workspace: second });
    await right.page.getByTestId("first-run-join-synced").click();
    otherBrowser = await browser.newContext();
    const otherPage = await otherBrowser.newPage();
    await openDesktopApproval(right, otherPage, stack.account.origin);
    await approveDesktop(otherPage, account);
    await right.page.getByRole("button", { name: "Use a workspace code" }).click();
    await expect(right.page.getByTestId("join-sync-code")).toBeEnabled();
    await right.page.getByTestId("join-sync-code").fill(syncCode);
    await chooseJoinFolder(right.page);
    await right.page.getByTestId("join-workspace-start").click();
    await waitForWorkspaceReady(right.page);
    // The home arrived with files and no canvases, so the screen leads to the files.
    await expect(right.page.getByRole("heading", { name: "No canvases here yet" })).toBeVisible();
    await expect(right.page.getByTestId("canvas-home-browse-files")).toBeVisible();
    await waitForWorkspaceFile(right.page, workspace.workspaceId, "welcome.md");
    await expect
      .poll(() => readFileIfPresent(join(second.rootPath, "welcome.md")))
      .toContain("Created before connecting.");

    await openHomeFile(left.page, "welcome.md");
    await expect(left.page.getByTestId("markdown-editor")).toContainText(
      "Created before connecting.",
    );
    await left.page.getByTestId("markdown-editor").click();
    await left.page.keyboard.press(DOCUMENT_END);
    await left.page.keyboard.type(" Edited through the connected desktop.");
    await expect(left.page.getByTestId("markdown-save-state")).toHaveAttribute(
      "data-state",
      "saved",
    );
    await expect
      .poll(() => readFileIfPresent(join(first.rootPath, "welcome.md")))
      .toContain("Edited through the connected desktop.");
    await expect
      .poll(() => readFileIfPresent(join(second.rootPath, "welcome.md")), { timeout: 90_000 })
      .toContain("Edited through the connected desktop.");
    const joinedLogs = [...right.logs];
    await right.close();
    right = undefined;
    right = await launchDesktopApp({ workspace: second });
    await openWorkspaceFromFirstRun(right.page, second);
    await waitForWorkspaceFile(right.page, workspace.workspaceId, "welcome.md");
    await openHomeFile(right.page, "welcome.md");
    await expect(right.page.getByTestId("markdown-editor")).toContainText(
      "Edited through the connected desktop.",
    );
    const status = await right.page.evaluate(() =>
      (window as unknown as { dohcDesktop: DohcDesktopBridge }).dohcDesktop.cloudStatus({}),
    );
    expect(status).toMatchObject({
      connected: true,
      email: account.email,
      serverUrl: stack.account.origin,
      relayUrl: stack.relayUrl,
    });

    await closeHomeFile(left.page);
    // The first computer finds the second in the account's list and removes it, as for a lost one.
    await openCanvasSyncSettings(left.page);
    const devices = left.page.getByTestId("account-device");
    const others = devices.filter({ has: left.page.getByTestId("account-device-remove") });
    await expect(devices.filter({ hasText: "This computer" })).toHaveCount(1);
    const lost = others.filter({ hasText: /dohc on (Windows|macOS|Linux)/u });
    await expect(lost).toHaveCount(1);
    // The browsers that approved the two computers are signed in as well.
    await expect(others).toHaveCount(3);
    await devices.first().scrollIntoViewIfNeeded();
    await left.page.screenshot({ path: testInfo.outputPath("signed-in-devices.png") });
    await lost.getByTestId("account-device-remove").click();
    await expect(left.page.getByTestId("account-device-dialog")).toContainText(
      "Files already on it stay there.",
    );
    await left.page.screenshot({ path: testInfo.outputPath("remove-device.png") });
    await left.page.getByTestId("account-device-confirm").click();
    await expect(others).toHaveCount(2);
    await expect(lost).toHaveCount(0);
    const connected = (desktop: LaunchedDesktopApp) =>
      desktop.page.evaluate(
        async () =>
          (
            await (window as unknown as { dohcDesktop: DohcDesktopBridge }).dohcDesktop.cloudStatus(
              {},
            )
          ).connected,
      );
    await expect.poll(() => connected(right!), { timeout: 60_000 }).toBe(false);
    expect(await connected(left)).toBe(true);
    // What it already had stays on it.
    expect(await readFileIfPresent(join(second.rootPath, "welcome.md"))).toContain(
      "Edited through the connected desktop.",
    );
    await closeCanvasSyncSettings(left.page);
    expect(
      left.logs.concat(joinedLogs, right.logs).filter((entry) => entry.level === "pageerror"),
    ).toEqual([]);
    await right.close();
    right = undefined;
    await left.close();
    left = undefined;
  } catch (error) {
    bodyFailure = { error };
    throw error;
  } finally {
    const cleanup = await Promise.allSettled([
      otherBrowser?.close(),
      ownerBrowser?.close(),
      cleanupDesktopWorkspace(right, second),
      left?.close(),
    ]);
    cleanup.push(...(await Promise.allSettled([stack?.close()])));
    cleanup.push(...(await Promise.allSettled([first.cleanup()])));
    const failures = cleanup.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failures.length) {
      const errors = [
        ...new Set([
          ...(bodyFailure ? [bodyFailure.error] : []),
          ...failures.map((result) => result.reason),
        ]),
      ];
      if (bodyFailure && errors.length === 1) throw bodyFailure.error;
      throw new AggregateError(errors, "Self-host onboarding cleanup failed.");
    }
  }
});
