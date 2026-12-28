import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test, expect, type BrowserContext } from "@playwright/test";
import {
  RELAY_API_VERSION,
  RELAY_API_VERSION_HEADER,
} from "@dohc/workspace-contracts/relay-values";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import {
  approveDesktop,
  createVerifiedAccount,
  openDesktopApproval,
  startSelfHostOnboardingStack,
} from "./helpers/selfHostOnboarding";
import {
  cleanupDesktopWorkspace,
  closeCanvasSyncSettings,
  createTempWorkspace,
  openCanvasSyncSettings,
  openWorkspaceFromFirstRun,
  writeWorkspaceFiles,
} from "./helpers/workspace";

test.skip(
  !process.env.POSTGRES_URL && process.env.DOHC_REQUIRE_POSTGRES !== "1",
  "Run with disposable POSTGRES_URL and DOHC_REQUIRE_POSTGRES=1.",
);

test("@self-host-onboarding a copied sign-in stops working after Disconnect, and a new sign-in keeps working", async ({
  browser,
}, testInfo) => {
  test.setTimeout(240_000);
  const workspace = await createTempWorkspace();
  let stack: Awaited<ReturnType<typeof startSelfHostOnboardingStack>> | undefined;
  let desktop: LaunchedDesktopApp | undefined;
  let accountBrowser: BrowserContext | undefined;
  const account = {
    email: `desktop-${randomUUID()}@example.test`,
    password: `Desktop-proof-${randomUUID()}`,
  };
  try {
    stack = await startSelfHostOnboardingStack(workspace.baseDir, {
      signal: AbortSignal.timeout(testInfo.timeout - 10_000),
    });
    const { relayUrl } = stack;
    const origin = stack.account.origin;
    await writeWorkspaceFiles(workspace, [{ path: "welcome.md", contents: "# Welcome\n" }]);
    desktop = await launchDesktopApp({ workspace });
    const { app, page } = desktop;
    await openWorkspaceFromFirstRun(page, workspace);
    await openCanvasSyncSettings(page);
    accountBrowser = await browser.newContext();
    const accountPage = await accountBrowser.newPage();

    // What someone who copied this computer's sign-in would hold.
    const copySignIn = async () => {
      const saved = JSON.parse(
        await readFile(join(workspace.homeDir, "dohc-cloud.json"), "utf8"),
      ) as {
        token: string;
      };
      if (saved.token.startsWith("plain:")) return saved.token.slice("plain:".length);
      return app.evaluate(
        ({ safeStorage }, sealed) => safeStorage.decryptString(Buffer.from(sealed, "base64")),
        saved.token.slice("enc:".length),
      );
    };
    const answerTo = async (token: string) =>
      (
        await fetch(`${relayUrl}/sync/account/sessions`, {
          headers: {
            authorization: `Bearer ${token}`,
            [RELAY_API_VERSION_HEADER]: String(RELAY_API_VERSION),
          },
        })
      ).status;
    const connected = page.getByTestId("settings-row-account");
    const connect = page.getByTestId("settings-cloud-connect");

    await connect.click();
    const approval = await openDesktopApproval(desktop, accountPage, origin);
    await createVerifiedAccount(accountPage, stack.account, account, approval);
    await approveDesktop(accountPage, account);
    await expect(connected).toContainText(account.email);
    const first = await copySignIn();
    expect(await answerTo(first)).toBe(200);

    await page.getByTestId("cloud-disconnect").click();
    await expect(connect).toBeVisible();
    // Signing in again at once: the first sign-in's end must not touch this one.
    await openDesktopApproval(desktop, accountPage, origin, () => connect.click());
    await approveDesktop(accountPage, account);
    await expect(connected).toContainText(account.email);
    await expect.poll(() => answerTo(first), { timeout: 30_000 }).toBe(401);
    const second = await copySignIn();
    expect(second).not.toBe(first);
    expect(await answerTo(second)).toBe(200);

    // Offline, Disconnect still works at once, and dohc says what it couldn't do.
    stack.pause();
    await page.getByTestId("cloud-disconnect").click();
    await expect(connect).toBeVisible();
    // Another message can replace its toast, so read it where it stays.
    await closeCanvasSyncSettings(page);
    await page.getByRole("button", { name: /^Notices/u }).click();
    await expect(
      page
        .getByRole("dialog", { name: "Notices", exact: true })
        .getByText(/may still be active there/u),
    ).toBeVisible({ timeout: 40_000 });
    stack.resume();
    expect(await answerTo(second)).toBe(200);
  } finally {
    const cleanup = await Promise.allSettled([
      accountBrowser?.close(),
      cleanupDesktopWorkspace(desktop, workspace),
    ]);
    cleanup.push(...(await Promise.allSettled([stack?.close()])));
    for (const result of cleanup) if (result.status === "rejected") console.error(result.reason);
  }
});
