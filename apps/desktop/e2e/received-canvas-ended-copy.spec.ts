import { expect, test, type Page } from "@playwright/test";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DohcDesktopBridge } from "../src/ipc/bridgeContract";
import type { LaunchedDesktopApp } from "./helpers/desktopApp";
import { withReceivedCanvas } from "./helpers/receivedCanvas";

type ApiWindow = { dohcDesktop: DohcDesktopBridge };
const shotDir = process.env.DOHC_E2E_SHOT_DIR;

async function shoot(page: Page, name: string) {
  if (!shotDir) return;
  await mkdir(shotDir, { recursive: true });
  await page.screenshot({ path: join(shotDir, `${name}.png`), animations: "disabled" });
}

// The test's own trash, so a run leaves nothing in the computer's.
async function useTrash(desktop: LaunchedDesktopApp, bin: string, refuseFirst = false) {
  await mkdir(bin, { recursive: true });
  await desktop.app.evaluate(
    ({ shell }, [folder, refuseFirst]) => {
      const { basename, join } = process.getBuiltinModule("node:path");
      const { rename } = process.getBuiltinModule("node:fs/promises");
      let refusals = refuseFirst ? 1 : 0;
      shell.trashItem = async (path) => {
        if (refusals-- > 0) throw new Error("Operation was aborted");
        await rename(path, join(folder, basename(path)));
      };
      shell.showItemInFolder = () => {};
    },
    [bin, refuseFirst] as const,
  );
}

const rows = (page: Page) =>
  page.evaluate(
    async () =>
      (await (window as unknown as ApiWindow).dohcDesktop.getWorkspaceRegistry()).workspaces,
  );

test("a person sees what only an ended share's copy holds, then moves it to the trash", async () => {
  test.setTimeout(300_000);
  await withReceivedCanvas(
    async ({ page, recipient, cli, shared, grantId, folder, workspaceId }) => {
      const copy = (await rows(page)).find((row) => row.workspaceId === workspaceId)!;
      const bin = join(copy.rootPath, "..", "test-trash");
      await useTrash(recipient, bin, true);
      const banner = page.getByTestId("shared-view-banner");
      await expect(banner).not.toHaveAttribute("data-ended");
      await expect(page.getByTestId("ended-copy-trash")).toHaveCount(0);

      await cli("share", "end", shared.shareId, grantId);
      await page.getByRole("button", { name: "Refresh", exact: true }).click();
      await expect(banner).toHaveAttribute("data-ended", "true", { timeout: 30_000 });
      await shoot(page, "1-ended-banner");

      // Only the file made here shows. Nothing dohc wrote itself does.
      await page.getByTestId("ended-copy-trash").click();
      const dialog = page.getByTestId("ended-copy-dialog");
      await expect(dialog).toContainText("Every file here matches what the share last sent.");
      await page.getByTestId("ended-copy-cancel").click();
      await writeFile(join(copy.rootPath, folder, "Only here.md"), "Mine\n");
      await page.getByTestId("ended-copy-trash").click();
      await expect(page.getByTestId("ended-copy-unsent")).toHaveText(`Only here.md in ${folder}`);
      await shoot(page, "2-trash-dialog");
      expect(existsSync(copy.rootPath)).toBe(true);

      // A trash that refuses leaves the copy whole, and its window can try again.
      await page.getByTestId("ended-copy-confirm").click();
      await expect(page.getByTestId("ended-copy-problem")).toContainText("nothing changed", {
        timeout: 30_000,
      });
      expect(await readdir(bin)).toEqual([]);
      await page.getByTestId("ended-copy-cancel").click();
      await page.getByTestId("ended-copy-trash").click();
      await expect(page.getByTestId("ended-copy-unsent")).toHaveText(`Only here.md in ${folder}`);
      await page.getByTestId("ended-copy-confirm").click();
      await expect.poll(() => rows(page), { timeout: 30_000 }).toEqual([]);
      await expect(page.getByTestId("shared-workspace-view")).toHaveCount(0);
      await shoot(page, "3-after-trash");
      expect(existsSync(copy.rootPath)).toBe(false);
      const [moved] = await readdir(bin);
      expect(await readFile(join(bin, moved!, folder, "Only here.md"), "utf8")).toBe("Mine\n");
    },
  );
});

test("an open share refuses, and an ended one's files become the person's own from the command line", async () => {
  test.setTimeout(300_000);
  await withReceivedCanvas(
    async ({
      page,
      recipient,
      recipientCli,
      cli,
      shared,
      grantId,
      folder,
      pagePath,
      workspaceId,
    }) => {
      const copy = (await rows(page)).find((row) => row.workspaceId === workspaceId)!;
      const bin = join(copy.rootPath, "..", "test-trash");
      await useTrash(recipient, bin);
      const refused = await recipientCli("ended-copy", "preview", workspaceId).catch(
        (error: { stderr?: string; message: string }) => `${error.stderr ?? ""}${error.message}`,
      );
      expect(refused).toContain("isn't a copy of a share that ended");

      await cli("share", "end", shared.shareId, grantId);
      await page.getByRole("button", { name: "Refresh", exact: true }).click();
      await expect(page.getByTestId("shared-view-banner")).toHaveAttribute("data-ended", "true", {
        timeout: 30_000,
      });
      const preview = JSON.parse(
        (await recipientCli("--json", "ended-copy", "preview", workspaceId)).stdout,
      ) as { previewToken: string; unsentTotal: number; recoveryCopies: number };
      expect(preview).toMatchObject({ unsentTotal: 0, recoveryCopies: 0 });
      await page.getByTestId("ended-copy-keep").click();
      await expect(page.getByTestId("ended-copy-confirm")).toBeEnabled({ timeout: 30_000 });
      await shoot(page, "4-keep-dialog");
      await page.getByTestId("ended-copy-cancel").click();

      // The window looked again since, so the first token is spent.
      await expect(
        recipientCli("ended-copy", "keep", workspaceId, "--preview-token", preview.previewToken),
      ).rejects.toThrow();
      const again = JSON.parse(
        (await recipientCli("--json", "ended-copy", "preview", workspaceId)).stdout,
      ) as { previewToken: string };
      const { stdout } = await recipientCli(
        ...["ended-copy", "keep", workspaceId, "--preview-token", again.previewToken],
      );
      expect(stdout).toContain("are yours now");
      expect(await rows(page)).toEqual([]);
      expect(existsSync(join(copy.rootPath, ".dohc"))).toBe(false);
      expect(await readdir(bin)).toEqual([".dohc"]);
      expect(await readFile(join(copy.rootPath, pagePath), "utf8")).toContain("Bring the float");
      expect(await readdir(join(copy.rootPath, folder))).toContain("Plan.md");
    },
  );
});
