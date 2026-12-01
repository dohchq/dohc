import { randomUUID } from "node:crypto";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import type { DohcDesktopBridge } from "../src/ipc/bridgeContract";
import { activityPin, settingsNavPin } from "../src/testPins";
import { launchDesktopApp, type LaunchedDesktopApp } from "./helpers/desktopApp";
import {
  approveDesktop,
  createVerifiedAccount,
  openDesktopApproval,
  startSelfHostOnboardingStack,
  trustFixtureCa,
} from "./helpers/selfHostOnboarding";
import {
  createTempWorkspace,
  explorerRow,
  openWorkspaceFromFirstRun,
  revealExplorerPath,
  waitForWorkspaceFile,
  writeWorkspaceFiles,
} from "./helpers/workspace";

test.skip(
  !process.env.POSTGRES_URL && process.env.DOHC_REQUIRE_POSTGRES !== "1",
  "Run with disposable POSTGRES_URL and DOHC_REQUIRE_POSTGRES=1.",
);

type Api = DohcDesktopBridge;
const NOTE = "notes/full.md";
const LIVE_MARKDOWN_MAX_BYTES = 2 * 1024 * 1024;
const PARAGRAPH_BYTES = 1000;
const START_PARAGRAPHS = 200;
const PASTE_PARAGRAPHS = 180;
const MAX_PASTES = 12;
const OWNER_LINE = "The owner writes here.";
const OWNER_EDIT = " And keeps writing after the refusal.";
const LAST_LINE = "The last line before the pastes.";
const FULL =
  "This file is full, or your edit is too large for it. To keep editing, continue in a new file copied from this one.";
const PAUSED = /editing paused/i;
const FILLER =
  "Plans for the trip keep growing with trains and hotels and long walks by the river ";

const paragraph = (label: string) =>
  `${label} ${FILLER.repeat(Math.ceil(PARAGRAPH_BYTES / FILLER.length))}`
    .slice(0, PARAGRAPH_BYTES - 3)
    .trimEnd()
    .padEnd(PARAGRAPH_BYTES - 3, "x") + ".";
const marker = (paste: number, index: number) =>
  `Paste ${String(paste).padStart(2, "0")} paragraph ${String(index).padStart(3, "0")}`;
const START =
  [
    "# Full note",
    OWNER_LINE,
    ...Array.from({ length: START_PARAGRAPHS }, (_, index) =>
      paragraph(`Start paragraph ${String(index + 1).padStart(3, "0")}`),
    ),
    LAST_LINE,
  ].join("\n\n") + "\n";
const pasteText = (paste: number) =>
  Array.from(
    { length: PASTE_PARAGRAPHS },
    (_, index) => `\n\n${paragraph(marker(paste, index + 1))}`,
  ).join("");

const textOf = (page: Page, selector: string) =>
  page.evaluate((selector) => document.querySelector(selector)?.textContent ?? "", selector);

// Proves a link editor's edit that would make a live note too large is refused with a reason, and the note does not pause.
test("@live-note-full a live note that would grow past its limit refuses the edit, keeps its text, and keeps taking edits", async ({
  browser,
}, testInfo) => {
  test.setTimeout(2_400_000);
  const began = Date.now();
  const elapsed = () => Math.round((Date.now() - began) / 1000);
  const signal = AbortSignal.timeout(testInfo.timeout - 10_000);
  const temp = await createTempWorkspace();
  let stack: Awaited<ReturnType<typeof startSelfHostOnboardingStack>> | undefined;
  let trust: ReturnType<typeof trustFixtureCa> | undefined;
  let owner: LaunchedDesktopApp | undefined;
  let recipient: Page | undefined;
  const contexts: BrowserContext[] = [];
  const browserErrors: string[] = [];
  let bodyFailure: { error: unknown } | undefined;
  const account = (name: string) => ({
    email: `${name}-${randomUUID()}@example.test`,
    password: `${name}-${randomUUID()}`,
    name,
  });
  const ownerAccount = account("owner");
  const recipientAccount = account("recipient");
  const shot = async (page: Page, name: string) => {
    const path = testInfo.outputPath(`${name}.png`);
    await page.screenshot({ path, animations: "disabled" });
    await testInfo.attach(name, { path, contentType: "image/png" });
  };
  try {
    stack = await startSelfHostOnboardingStack(temp.baseDir, {
      live: true,
      shareWeb: true,
      signal,
    });
    trust = trustFixtureCa(stack.ca!.ca);
    const recipientContext = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport: { width: 1280, height: 800 },
      reducedMotion: "reduce",
    });
    contexts.push(recipientContext);
    recipient = await recipientContext.newPage();
    recipient.on("pageerror", (error) => browserErrors.push(String(error)));
    await createVerifiedAccount(recipient, stack.account, recipientAccount);

    await writeWorkspaceFiles(temp, [{ path: NOTE, contents: START }]);
    owner = await launchDesktopApp({ workspace: temp, env: stack.trustEnv });
    const page = owner.page;
    const { workspaceId } = await openWorkspaceFromFirstRun(page, temp);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.getByTestId(activityPin("settings")).click();
    await page.getByTestId(settingsNavPin("cloud")).click();
    await page.getByTestId("settings-cloud-connect").click();
    await expect(page.getByTestId("cloud-sync-panel")).toBeVisible();
    const approvalContext = await browser.newContext();
    contexts.push(approvalContext);
    await trust.route(approvalContext, stack.relayUrl);
    const ownerApproval = await approvalContext.newPage();
    const approval = await openDesktopApproval(owner, ownerApproval, stack.relayUrl);
    await createVerifiedAccount(ownerApproval, stack.account, ownerAccount, approval);
    await approveDesktop(ownerApproval, ownerAccount);
    const syncSwitch = page.getByRole("switch", { name: "Sync this workspace" });
    await syncSwitch.click();
    await expect(page.getByTestId("cloud-sync-code")).toBeVisible();
    await page.keyboard.press("Escape");
    await waitForWorkspaceFile(page, workspaceId, NOTE);

    const rowOf = async () =>
      (
        await page.evaluate(
          (workspaceId) =>
            (window as unknown as { dohcDesktop: Api }).dohcDesktop.listOwnerLiveDocuments({
              workspaceId,
            }),
          workspaceId,
        )
      ).documents.find((document) => document.path === NOTE);
    const share = await page.evaluate(
      (input) =>
        (window as unknown as { dohcDesktop: Api }).dohcDesktop.createRelayShare({
          ...input,
          access: "edit",
        }),
      { workspaceId, recipientEmail: recipientAccount.email, paths: [NOTE] },
    );
    expect(share.browserInvitationUrl).toBeTruthy();
    await expect
      .poll(async () => (await rowOf())?.reason, { timeout: 180_000, intervals: [1000] })
      .toBe("live-document-without-lineage");
    await revealExplorerPath(page, NOTE);
    await explorerRow(page, NOTE).click();
    const ownerEditor = page.getByTestId("markdown-editor");
    await expect(ownerEditor).toContainText(LAST_LINE, { timeout: 60_000 });
    await expect
      .poll(async () => (await rowOf())?.status, {
        message: "the note goes live once its owner opens it",
        timeout: 180_000,
        intervals: [1000],
      })
      .toBe("ready");
    console.log(`FULLNOTE step the note is live at ${elapsed()}s`);

    const openShared = async (target: Page) => {
      await target.goto(share.browserInvitationUrl!);
      const signIn = target.getByRole("button", { name: "Sign in", exact: true });
      const file = target.getByRole("button", { name: NOTE, exact: true });
      await expect(signIn.or(file)).toBeVisible({ timeout: 60_000 });
      if (await signIn.isVisible()) {
        await target.getByLabel("Email", { exact: true }).fill(recipientAccount.email);
        await target.getByLabel("Password", { exact: true }).fill(recipientAccount.password);
        await signIn.click();
      }
      target.on("console", (message) => {
        if (message.type() === "error" || message.type() === "warning")
          console.log(`FULLNOTE browser ${message.type()} ${message.text().slice(0, 300)}`);
      });
      target.on("pageerror", (error) =>
        console.log(`FULLNOTE pageerror ${error.message.slice(0, 300)}`),
      );
      await file.click({ timeout: 60_000 });
      console.log(`FULLNOTE step recipient opened the file at ${elapsed()}s`);
      const editor = target.getByRole("textbox", { name: "Shared file editor", exact: true });
      await expect(editor).toHaveAttribute("contenteditable", "true", { timeout: 300_000 });
      return editor;
    };
    const recipientEditor = await openShared(recipient);
    console.log(`FULLNOTE step recipient editor is editable at ${elapsed()}s`);
    await expect(recipientEditor).toContainText(LAST_LINE);
    await recipientEditor.getByText(LAST_LINE, { exact: true }).click();
    await recipient.keyboard.press("End");

    const outcomeOf = async (paste: number) => {
      if ((await recipient!.getByText(FULL).count()) > 0) return "refused";
      if (
        (await recipient!.getByText(PAUSED).count()) > 0 ||
        (await page.getByText(PAUSED).count()) > 0 ||
        (await rowOf())?.status === "paused"
      )
        return "paused";
      const ownerText = await textOf(page, '[data-testid="markdown-editor"]');
      return ownerText.includes(marker(paste, PASTE_PARAGRAPHS)) ? "reached owner" : "waiting";
    };
    let refusedAt: number | undefined;
    for (let paste = 1; paste <= MAX_PASTES && refusedAt === undefined; paste++) {
      const markdownBytes = START.length + paste * PASTE_PARAGRAPHS * PARAGRAPH_BYTES;
      await recipientEditor.evaluate((box, text) => {
        const data = new DataTransfer();
        data.setData("text/plain", text);
        box.dispatchEvent(
          new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
        );
      }, pasteText(paste));
      let outcome = "waiting";
      await expect
        .poll(async () => (outcome = await outcomeOf(paste)), {
          message: `paste ${paste} reaches the owner or is refused`,
          timeout: 180_000,
          intervals: [500],
        })
        .not.toBe("waiting");
      console.log(`FULLNOTE paste=${paste} markdownBytes~${markdownBytes} result=${outcome}`);
      expect(outcome, `paste ${paste} of about ${markdownBytes} bytes`).not.toBe("paused");
      if (outcome === "refused") refusedAt = paste;
    }
    expect(refusedAt, `an edit is refused before ${MAX_PASTES} pastes`).toBeDefined();
    expect(START.length + refusedAt! * PASTE_PARAGRAPHS * PARAGRAPH_BYTES).toBeGreaterThan(
      LIVE_MARKDOWN_MAX_BYTES,
    );
    const lastTaken = refusedAt! > 1 ? marker(refusedAt! - 1, PASTE_PARAGRAPHS) : LAST_LINE;

    await test.step("the refused edit says the note is full, nothing pauses, and the text stays", async () => {
      await expect(recipient!.getByText(FULL)).toBeVisible();
      await expect(recipient!.getByText(PAUSED)).toHaveCount(0);
      await expect(page.getByText(PAUSED)).toHaveCount(0);
      expect(await textOf(recipient!, '[aria-label="Shared file editor"]')).toContain(lastTaken);
      const ownerText = await textOf(page, '[data-testid="markdown-editor"]');
      expect(ownerText).toContain(lastTaken);
      expect(ownerText).not.toContain(marker(refusedAt!, 1));
      expect(await rowOf()).toMatchObject({ status: "ready" });
      await shot(recipient!, "recipient-after-refusal");
      await page.bringToFront();
      await shot(page, "owner-after-refusal");
    });

    await test.step("the owner's edit after the refusal reaches the recipient", async () => {
      await expect(ownerEditor).toHaveAttribute("contenteditable", "true");
      await ownerEditor.getByText(OWNER_LINE, { exact: true }).click();
      await page.keyboard.press("End");
      await page.keyboard.insertText(OWNER_EDIT);
      await expect(
        ownerEditor.getByText(`${OWNER_LINE}${OWNER_EDIT}`, { exact: true }),
      ).toBeVisible();
      const fresh = await recipientContext.newPage();
      fresh.on("pageerror", (error) => browserErrors.push(String(error)));
      const freshEditor = await openShared(fresh);
      await expect(
        freshEditor.getByText(`${OWNER_LINE}${OWNER_EDIT}`, { exact: true }),
      ).toBeVisible({
        timeout: 120_000,
      });
      expect(await textOf(fresh, '[aria-label="Shared file editor"]')).toContain(lastTaken);
      await expect(fresh.getByText(FULL)).toHaveCount(0);
      await expect(fresh.getByText(PAUSED)).toHaveCount(0);
      await expect(page.getByText(PAUSED)).toHaveCount(0);
      expect(await rowOf()).toMatchObject({ status: "ready" });
      await shot(fresh, "recipient-reopened-sees-owner-edit");
    });

    expect(browserErrors).toEqual([]);
    expect(owner.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
  } catch (error) {
    bodyFailure = { error };
    for (const [target, name] of [
      [recipient, "recipient-at-failure"],
      [owner?.page, "owner-at-failure"],
    ] as const)
      if (target)
        await target
          .screenshot({ path: testInfo.outputPath(`${name}.png`) })
          .then(() =>
            testInfo.attach(name, {
              path: testInfo.outputPath(`${name}.png`),
              contentType: "image/png",
            }),
          )
          .catch(() => undefined);
    throw error;
  } finally {
    if (stack) {
      await testInfo
        .attach("relay output", { contentType: "text/plain", body: stack.relayOutput() })
        .catch(() => undefined);
      await testInfo
        .attach("share-web output", { contentType: "text/plain", body: stack.shareWebOutput() })
        .catch(() => undefined);
    }
    const cleanup = await Promise.allSettled([
      ...contexts.map((context) => context.close()),
      owner?.close(),
    ]);
    trust?.restore();
    cleanup.push(...(await Promise.allSettled([stack?.close()])));
    cleanup.push(...(await Promise.allSettled([temp.cleanup()])));
    const failures = cleanup.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failures.length && !bodyFailure)
      throw new AggregateError(
        failures.map((result) => result.reason),
        "Full live note test cleanup failed.",
      );
  }
});
