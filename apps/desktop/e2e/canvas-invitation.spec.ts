import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import type { DohcDesktopBridge } from "../src/ipc/bridgeContract";
import { mailText } from "../../../services/workspace-api/e2e/smtpCapture";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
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
} from "./helpers/workspace";

// Someone shares one canvas by email, on a self-hosted server with real
// accounts and mail. The email's one button leads to a page, and the page's
// link starts a dohc that has never run on that computer.

test.skip(
  !process.env.POSTGRES_URL && process.env.DOHC_REQUIRE_POSTGRES !== "1",
  "Run with disposable POSTGRES_URL and DOHC_REQUIRE_POSTGRES=1.",
);

type ApiWindow = { dohcDesktop: DohcDesktopBridge };
type Account = { email: string; password: string; name: string };
const newAccount = (name: string): Account => ({
  email: `${name.toLowerCase()}-${randomUUID()}@example.test`,
  password: `${name}-${randomUUID()}`,
  name,
});

const card = (page: Page) => page.getByTestId("share-handoff-surface");
const openButton = (page: Page) => page.getByTestId("canvas-invitation-open");

// The page's link pressed while dohc runs. Windows and Linux start dohc again,
// and that launch hands its arguments to the one running. macOS sends the link.
async function press(desktop: LaunchedDesktopApp, link: string): Promise<void> {
  await desktop.app.evaluate(({ app }, argument) => {
    if (process.platform === "darwin")
      app.emit("open-url", { preventDefault: () => undefined }, argument);
    else app.emit("second-instance", {}, ["dohc", argument], "");
  }, link);
}

async function receivedCopies(page: Page): Promise<number> {
  return await page.evaluate(async () => {
    const api = (window as unknown as ApiWindow).dohcDesktop;
    const { workspaces } = await api.getWorkspaceRegistry();
    return workspaces.filter((workspace) => workspace.shareView).length;
  });
}

async function shoot(page: Page, name: string): Promise<void> {
  const dir = process.env.UI_AUDIT_SHOT_DIR;
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  await page.screenshot({ path: join(dir, `${name}.png`) });
}

test("@canvas-cutover-shares an email invitation opens its canvas on a computer dohc has never run on, again without a second copy, and says when it isn't theirs or has ended", async ({
  browser,
}, info) => {
  test.setTimeout(600_000);
  const signal = AbortSignal.timeout(info.timeout - 10_000);
  const ownerTemp = await createTempWorkspace();
  const guestTemp = await createTempWorkspace();
  const otherTemp = await createTempWorkspace();
  const apps: LaunchedDesktopApp[] = [];
  const contexts: BrowserContext[] = [];
  let stack: Awaited<ReturnType<typeof startSelfHostOnboardingStack>> | undefined;
  let trust: ReturnType<typeof trustFixtureCa> | undefined;
  let bodyFailure: { error: unknown } | undefined;
  let backgroundPath = "";
  const ownerAccount = newAccount("Ana");
  const guestAccount = newAccount("Ben");
  const otherAccount = newAccount("Cleo");
  const browserPage = async () => {
    const context = await browser.newContext();
    contexts.push(context);
    await trust!.route(context, stack!.relayUrl);
    return context.newPage();
  };
  const launch = async (temp: typeof ownerTemp, link?: string) => {
    const mac = process.platform === "darwin";
    const desktop = await launchDesktopApp({
      workspace: temp,
      env: stack!.trustEnv,
      link: mac ? undefined : link,
    });
    apps.push(desktop);
    if (mac && link) await press(desktop, link);
    return desktop;
  };
  try {
    stack = await startSelfHostOnboardingStack(ownerTemp.baseDir, {
      live: true,
      shareWeb: true,
      relayMail: true,
      signal,
    });
    trust = trustFixtureCa(stack.ca!.ca);
    const { mail } = stack.account;

    const owner = await launch(ownerTemp);
    const desk = owner.page;
    const title = await test.step("the owner connects their home and makes a canvas", async () => {
      await openWorkspaceFromFirstRun(desk, ownerTemp);
      await openCanvasSyncSettings(desk);
      await desk.getByTestId("settings-cloud-connect").click();
      const approvalPage = await browserPage();
      const approval = await openDesktopApproval(owner, approvalPage, stack!.relayUrl);
      await createVerifiedAccount(approvalPage, stack!.account, ownerAccount, approval);
      await approveDesktop(approvalPage, ownerAccount);
      await expect(desk.getByTestId("settings-row-account")).toContainText(ownerAccount.email);
      await expect(desk.getByRole("switch", { name: "Sync this workspace" })).toHaveAttribute(
        "aria-checked",
        "true",
      );
      await expect(desk.getByTestId("cloud-sync-code")).toBeVisible();
      await closeCanvasSyncSettings(desk);
      const made = await createCanvas(desk);
      const id = await desk.locator("[data-current-canvas]").getAttribute("data-current-canvas");
      backgroundPath = join(ownerTemp.rootPath, `canvas-${id}`, "canvas.background.html");
      await writeFile(backgroundPath, "<style>body{background:#246}</style>");
      await expect(desk.locator(".cv-backdrop iframe")).toBeVisible();
      await createCanvas(desk);
      return made;
    });

    const shareTab = desk
      .getByRole("navigation", { name: "Open canvases" })
      .getByRole("button", { name: title, exact: true });
    const sheet = desk.getByTestId("share-dialog");
    const openShareSheet = async () => {
      await shareTab.click({ button: "right" });
      await desk.getByRole("menuitem", { name: "Share canvas…" }).click();
      await expect(sheet).toBeVisible();
    };

    const { pageUrl, shareId } =
      await test.step("the owner types an address with no account, and an email goes to it", async () => {
        const before = mail.messages.length;
        await openShareSheet();
        await sheet.getByTestId("share-email").fill(guestAccount.email);
        await sheet.getByTestId("share-access").click();
        await desk.getByTestId("share-access-comment").click();
        await sheet.getByTestId("share-create").click();
        await expect(sheet.getByTestId("share-invited")).toContainText(guestAccount.email, {
          timeout: 60_000,
        });
        await expect.poll(() => mail.messages.length, { timeout: 30_000 }).toBe(before + 1);
        await sheet.getByRole("button", { name: "Close" }).click();
        const text = mailText(mail.messages[before]!);
        const url = /^Open canvas:\r?\n(\S+)/mu.exec(text)?.[1] ?? "";
        const path = /^\/s\/canvas\/([a-z0-9-]+)$/u.exec(new URL(url).pathname);
        expect(new URL(url).origin).toBe(stack!.relayUrl);
        expect(path).not.toBeNull();
        // The address names the share and holds no secret.
        expect(new URL(url).search + new URL(url).hash).toBe("");
        return { pageUrl: url, shareId: path![1]! };
      });

    const link = await test.step("the email's button leads to a page that opens dohc", async () => {
      const page = await browserPage();
      await page.goto(pageUrl);
      const open = page.getByRole("link", { name: "Open in dohc", exact: true });
      await expect(open).toBeVisible();
      await expect(page.locator("body")).not.toContainText(ownerAccount.email);
      await shoot(page, "invitation-page");
      return (await open.getAttribute("href"))!;
    });
    expect(link).toMatch(new RegExp(`^dohc://canvas/${shareId}\\?server=`, "u"));

    const guest = await launch(guestTemp, link);
    await test.step("a first launch of dohc shows the invitation, not an empty start", async () => {
      await expect(card(guest.page)).toContainText(
        "Sign in with the email address the invitation was sent to.",
        { timeout: 30_000 },
      );
      await expect(guest.page.getByTestId("cloud-server-url")).toHaveValue(stack!.relayUrl);
      await shoot(guest.page, "invitation-first-launch");
      const approvalPage = await browserPage();
      const approval = await openDesktopApproval(guest, approvalPage, stack!.relayUrl);
      await createVerifiedAccount(approvalPage, stack!.account, guestAccount, approval);
      await approveDesktop(approvalPage, guestAccount);
    });

    await test.step("the card names the canvas and who shared it, and one press opens it", async () => {
      const invitation = guest.page.getByTestId("canvas-invitation");
      await expect(invitation).toContainText(ownerAccount.email, { timeout: 60_000 });
      await expect(invitation).toContainText(title);
      await expect(invitation).toContainText("You can comment on it.");
      // Any website can open a dohc link, so nothing is copied before the press.
      expect(await receivedCopies(guest.page)).toBe(0);
      await shoot(guest.page, "invitation-card");
      await openButton(guest.page).click();
      await expect(guest.page.getByTestId("shared-workspace-view")).toHaveAttribute(
        "data-ready",
        "true",
        { timeout: 90_000 },
      );
      await expect(card(guest.page)).toHaveCount(0);
      expect(await receivedCopies(guest.page)).toBe(1);
      await shoot(guest.page, "invitation-canvas-open");
    });

    await test.step("its moving background waits for the guest, and again once it changes", async () => {
      const play = guest.page.getByRole("button", { name: "Play background" });
      const running = guest.page.locator(".cv-backdrop iframe");
      await expect(play).toBeVisible({ timeout: 60_000 });
      await expect(running).toHaveCount(0);
      await play.click();
      await expect(running.contentFrame().locator("body")).toHaveCSS(
        "background-color",
        "rgb(34, 68, 102)",
      );
      await shoot(guest.page, "invitation-background");
      await guest.page.getByRole("button", { name: "Stop background" }).click();
      await expect(running).toHaveCount(0);
      await play.click();
      await expect(running).toBeVisible();
      await writeFile(backgroundPath, "<style>body{background:#642}</style>");
      await expect(play).toBeVisible({ timeout: 60_000 });
      await expect(running).toHaveCount(0);
    });

    await test.step("pressing the link again asks again, then shows the same copy", async () => {
      await press(guest, link);
      await openButton(guest.page).click({ timeout: 60_000 });
      await expect(card(guest.page)).toHaveCount(0, { timeout: 60_000 });
      await expect(guest.page.getByTestId("shared-workspace-view")).toHaveAttribute(
        "data-ready",
        "true",
      );
      expect(await receivedCopies(guest.page)).toBe(1);
    });

    const other = await launch(otherTemp, link);
    await test.step("another account is told the invitation isn't for it", async () => {
      const approvalPage = await browserPage();
      const approval = await openDesktopApproval(other, approvalPage, stack!.relayUrl);
      await createVerifiedAccount(approvalPage, stack!.account, otherAccount, approval);
      await approveDesktop(approvalPage, otherAccount);
      await expect(card(other.page)).toContainText(
        `This invitation isn’t for ${otherAccount.email}, or it has ended.`,
        { timeout: 60_000 },
      );
      // Neither the canvas nor its owner is named to it.
      await expect(card(other.page)).not.toContainText(ownerAccount.email);
      await expect(card(other.page)).not.toContainText(title);
      await shoot(other.page, "invitation-other-account");
    });

    await test.step("once the owner ends the share, the link says so", async () => {
      await desk.evaluate(
        (id) => (window as unknown as ApiWindow).dohcDesktop.revokeRelayShare({ shareId: id }),
        shareId,
      );
      await press(guest, link);
      await expect(card(guest.page).getByRole("alert")).toHaveText(
        "The owner removed your access.",
        { timeout: 60_000 },
      );
      await expect(openButton(guest.page)).toHaveCount(0);
      await shoot(guest.page, "invitation-ended");
    });

    for (const desktop of apps)
      expect(desktop.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } catch (error) {
    bodyFailure = { error };
    if (stack)
      await info
        .attach("relay-output", { body: stack.relayOutput(), contentType: "text/plain" })
        .catch(() => undefined);
    throw error;
  } finally {
    const cleanup = await Promise.allSettled([
      ...apps.map((app) => app.close()),
      ...contexts.map((context) => context.close()),
    ]);
    trust?.restore();
    cleanup.push(...(await Promise.allSettled([stack?.close()])));
    cleanup.push(
      ...(await Promise.allSettled([
        ownerTemp.cleanup(),
        guestTemp.cleanup(),
        otherTemp.cleanup(),
      ])),
    );
    const failures = cleanup.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failures.length)
      throw new AggregateError(
        [...(bodyFailure ? [bodyFailure.error] : []), ...failures.map((result) => result.reason)],
        "Canvas invitation cleanup failed.",
      );
  }
});
