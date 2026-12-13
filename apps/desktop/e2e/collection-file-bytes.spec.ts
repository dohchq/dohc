import { expect, test, type Page } from "@playwright/test";
import { createHash, randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { launchDesktopApp } from "./helpers/desktopApp";
import { collectionCommand, createRecord } from "./helpers/dataCollection";
import { claimRelayWorkspace } from "./helpers/relayPeer";
import { spawnSyncRelay, type SyncRelayHandle } from "./helpers/syncRelay";
import {
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  seedCloudCredentials,
  seedWorkspaceManifest,
  seedWorkspaceRegistry,
  type TempWorkspace,
} from "./helpers/workspace";

// A person makes a Collection, adds a File field, adds a record, attaches a
// file of binary bytes, and downloads it back. The bytes travel unencoded from
// the window to main, and on to the Collection's host: the local store for a
// workspace kept on this computer, and the relay's owner routes for a
// workspace whose Collections the server keeps. The downloaded bytes match.

const OWNER = {
  token: "test:e2e-file-bytes-owner",
  user: "e2e-file-bytes-owner",
  email: "e2e-file-bytes-owner@dohc.test",
};
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

async function attachAndDownload(page: Page, shot: string): Promise<number> {
  const bytes = randomBytes(384 * 1024);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.keyboard.press("ControlOrMeta+k");
  await page
    .getByTestId("command-palette")
    .getByRole("option", { name: "New Collection", exact: true })
    .click();
  const create = page.getByTestId("new-collection-dialog");
  await create.getByLabel("Collection name").fill("Scans");
  await create.getByTestId("new-collection-create").click();
  await expect(create).toBeHidden();
  const scans = page.getByRole("region", { name: "Scans", exact: true });
  await expect(scans).toBeVisible({ timeout: 30_000 });

  await (await collectionCommand(scans, "Fields and names")).click();
  const fields = page.getByRole("dialog", { name: "Fields and names" });
  await fields.getByLabel("Name", { exact: true }).fill("Scan");
  await fields.getByLabel("Type", { exact: true }).selectOption({ label: "File" });
  await fields.getByRole("button", { name: "Review change", exact: true }).click();
  const review = page.getByRole("dialog", { name: "Review Collection change" });
  await review.getByLabel("I reviewed this change and its effect on existing data").check();
  await review.getByRole("button", { name: "Approve change", exact: true }).click();
  await expect(review).toBeHidden({ timeout: 60_000 });
  await expect(scans.getByRole("columnheader").filter({ hasText: "Scan" })).toBeVisible();

  await createRecord(scans, "Receipt");
  await scans.getByRole("button", { name: "Add Scan", exact: true }).click();
  await scans
    .getByLabel("Scan", { exact: true })
    .and(scans.locator('input[type="file"]'))
    .setInputFiles({
      name: "scan.bin",
      mimeType: "application/octet-stream",
      buffer: bytes,
    });
  await expect(
    scans.getByText(`scan.bin · ${bytes.byteLength} bytes · Save to attach`),
  ).toBeVisible({ timeout: 60_000 });
  await scans.getByRole("button", { name: "Save", exact: true }).click();
  const download = scans.getByRole("button", { name: "Download Scan", exact: true });
  await expect(download).toBeVisible({ timeout: 60_000 });
  await scans.screenshot({ path: shot });

  // The download hands the bytes to a hidden link. Keep the blob and stop the
  // link, so no save dialog opens.
  await page.evaluate(() => {
    const kept: Blob[] = [];
    (window as unknown as { keptDownloads: Blob[] }).keptDownloads = kept;
    const create = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (blob: Blob | MediaSource) => {
      if (blob instanceof Blob) kept.push(blob);
      return create(blob);
    };
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
      if (!this.download) click.call(this);
    };
  });
  await download.click();
  const downloaded = async () =>
    await page.evaluate(async () => {
      const blob = (window as unknown as { keptDownloads: Blob[] }).keptDownloads[0];
      if (!blob) return null;
      const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
      return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    });
  await expect.poll(downloaded, { timeout: 60_000 }).toBe(sha256(bytes));
  return bytes.byteLength;
}

async function withDesktop(
  temp: TempWorkspace,
  run: (page: Page) => Promise<void>,
  relay?: SyncRelayHandle,
): Promise<void> {
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    desktop = await launchDesktopApp({ workspace: temp });
    await openWorkspaceFromFirstRun(desktop.page, temp);
    await run(desktop.page);
  } finally {
    for (const [what, step] of [
      ["Desktop", () => desktop?.close()],
      ["Relay", () => relay?.stop()],
      ["Workspace", () => temp.cleanup()],
    ] as const)
      try {
        await step();
      } catch (error) {
        console.error(`${what} cleanup failed:`, error);
      }
  }
}

const shotPath = async (name: string) => {
  const dir = process.env.DOHC_PROOF_SCREENSHOT_DIR;
  if (!dir) return test.info().outputPath(`${name}.png`);
  await mkdir(dir, { recursive: true });
  return join(dir, `${name}.png`);
};

test("@app-backend-local a file attached to a record in a local Collection downloads with the same bytes", async () => {
  test.setTimeout(180_000);
  const temp = await createTempWorkspace();
  const shot = await shotPath("collection-file-local");
  await withDesktop(temp, async (page) => void (await attachAndDownload(page, shot)));
});

test("@two-client a file attached to a record in a server-kept Collection downloads with the same bytes", async () => {
  test.setTimeout(240_000);
  const temp = await createTempWorkspace();
  const workspaceId = "collection-file-bytes";
  const shot = await shotPath("collection-file-relay");
  let started: SyncRelayHandle | undefined;
  try {
    started = await spawnSyncRelay({ dbPath: join(temp.baseDir, "relay", "relay.sqlite") });
    await claimRelayWorkspace({ baseUrl: started.baseUrl, token: OWNER.token, workspaceId });
    await seedWorkspaceManifest(temp, workspaceId);
    await seedWorkspaceRegistry(temp, [
      {
        workspaceId,
        rootPath: temp.rootPath,
        remote: { serverUrl: started.baseUrl, ownerUserId: OWNER.user },
      },
    ]);
    await seedCloudCredentials(temp, {
      serverUrl: started.baseUrl,
      relayUrl: started.baseUrl,
      email: OWNER.email,
      userId: OWNER.user,
      token: OWNER.token,
    });
  } catch (error) {
    await started?.stop().catch(() => undefined);
    await temp.cleanup().catch(() => undefined);
    throw error;
  }
  const relay = started;
  await withDesktop(
    temp,
    async (page) => {
      const byteLength = await attachAndDownload(page, shot);
      // The relay keeps the file, attached to the record, so the bytes went through it.
      const { DatabaseSync } = createRequire(import.meta.url)(
        "node:sqlite",
      ) as typeof import("node:sqlite");
      const db = new DatabaseSync(relay.dbPath, { readOnly: true });
      try {
        const kept = db
          .prepare(
            "SELECT json_extract(metadata,'$.byteLength') AS byteLength FROM sync_relay_dataset_files WHERE workspace_id=? AND attached_revision IS NOT NULL",
          )
          .all(workspaceId);
        expect(kept).toEqual([{ byteLength }]);
      } finally {
        db.close();
      }
    },
    relay,
  );
});
