import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { DohcDesktopBridge } from "../src/ipc/bridgeContract";
import { openEditLinkOnServer } from "./helpers/editLinkServer";

type Api = DohcDesktopBridge;
const WORKSPACE = "live-note-full";
const NOTE = "Full note.md";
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
test("@live-note-full a live note that would grow past its limit refuses the edit, keeps its text, and keeps taking edits", async ({}, testInfo) => {
  test.setTimeout(1_200_000);
  const began = Date.now();
  const elapsed = () => Math.round((Date.now() - began) / 1000);
  const server = await openEditLinkOnServer({
    workspaceId: WORKSPACE,
    owner: "e2e-live-note-full-owner",
    path: NOTE,
    files: [{ path: NOTE, contents: START }],
    selfHostLinkLimits: true,
  });
  const { ownerPage: page, linkPage: recipient, editor: recipientEditor } = server;
  const browserErrors: string[] = [];
  recipient.on("pageerror", (error) => browserErrors.push(String(error)));
  const shot = async (target: Page, name: string) => {
    const path = testInfo.outputPath(`${name}.png`);
    await target.screenshot({ path, animations: "disabled" });
    await testInfo.attach(name, { path, contentType: "image/png" });
  };
  try {
    console.log(`FULLNOTE step the link editor is editable at ${elapsed()}s`);
    const rowOf = async () =>
      (
        await page.evaluate(
          (workspaceId) =>
            (window as unknown as { dohcDesktop: Api }).dohcDesktop.listOwnerLiveDocuments({
              workspaceId,
            }),
          WORKSPACE,
        )
      ).documents.find((document) => document.path === NOTE);
    const ownerEditor = page.getByTestId("markdown-editor");
    await expect(recipientEditor).toContainText(LAST_LINE);
    await recipientEditor.getByText(LAST_LINE, { exact: true }).click();
    await recipient.keyboard.press("End");

    const outcomeOf = async (paste: number) => {
      if ((await recipient.getByText(FULL).count()) > 0) return "refused";
      if (
        (await recipient.getByText(PAUSED).count()) > 0 ||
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
      console.log(
        `FULLNOTE paste=${paste} markdownBytes~${markdownBytes} result=${outcome} at ${elapsed()}s`,
      );
      expect(outcome, `paste ${paste} of about ${markdownBytes} bytes`).not.toBe("paused");
      if (outcome === "refused") refusedAt = paste;
    }
    expect(refusedAt, `an edit is refused before ${MAX_PASTES} pastes`).toBeDefined();
    expect(START.length + refusedAt! * PASTE_PARAGRAPHS * PARAGRAPH_BYTES).toBeGreaterThan(
      LIVE_MARKDOWN_MAX_BYTES,
    );
    const lastTaken = refusedAt! > 1 ? marker(refusedAt! - 1, PASTE_PARAGRAPHS) : LAST_LINE;

    await test.step("the refused edit says the note is full, nothing pauses, and the text stays", async () => {
      await expect(recipient.getByText(FULL)).toBeVisible();
      await expect(recipient.getByText(PAUSED)).toHaveCount(0);
      await expect(page.getByText(PAUSED)).toHaveCount(0);
      expect(await textOf(recipient, '[aria-label="Shared file editor"]')).toContain(lastTaken);
      const ownerText = await textOf(page, '[data-testid="markdown-editor"]');
      expect(ownerText).toContain(lastTaken);
      expect(ownerText).not.toContain(marker(refusedAt!, 1));
      expect(await rowOf()).toMatchObject({ status: "ready" });
      await recipient.getByText(FULL).scrollIntoViewIfNeeded();
      await shot(recipient, "recipient-after-refusal");
      await page.bringToFront();
      await shot(page, "owner-after-refusal");
    });

    await test.step("the owner's edit after the refusal reaches the file and a reopened link", async () => {
      await expect(ownerEditor).toHaveAttribute("contenteditable", "true");
      await ownerEditor.getByText(OWNER_LINE, { exact: true }).click();
      await page.keyboard.press("End");
      await page.keyboard.insertText(OWNER_EDIT);
      await expect
        .poll(() => readFile(join(server.workspaceRoot, NOTE), "utf8"), { timeout: 120_000 })
        .toContain(`${OWNER_LINE}${OWNER_EDIT}`);
      await recipient.reload();
      await recipient.getByRole("button", { name: NOTE, exact: true }).click({ timeout: 30_000 });
      await recipient.getByRole("button", { name: "Edit file", exact: true }).click({
        timeout: 30_000,
      });
      await expect(recipientEditor).toHaveAttribute("contenteditable", "true", {
        timeout: 120_000,
      });
      await expect(
        recipientEditor.getByText(`${OWNER_LINE}${OWNER_EDIT}`, { exact: true }),
      ).toBeVisible({ timeout: 120_000 });
      expect(await textOf(recipient, '[aria-label="Shared file editor"]')).toContain(lastTaken);
      await expect(recipient.getByText(FULL)).toHaveCount(0);
      await expect(recipient.getByText(PAUSED)).toHaveCount(0);
      await expect(page.getByText(PAUSED)).toHaveCount(0);
      expect(await rowOf()).toMatchObject({ status: "ready" });
      await shot(recipient, "recipient-reopened-sees-owner-edit");
    });

    expect(browserErrors).toEqual([]);
  } catch (error) {
    for (const [target, name] of [
      [recipient, "recipient-at-failure"],
      [page, "owner-at-failure"],
    ] as const)
      await shot(target, name).catch(() => undefined);
    throw error;
  } finally {
    await server.close();
  }
});
