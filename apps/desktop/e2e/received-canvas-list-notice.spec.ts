import { expect, test, type Page } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DohcDesktopBridge } from "../src/ipc/bridgeContract";
import { withReceivedCanvas } from "./helpers/receivedCanvas";

// Stock stays in the owner's Library, and the canvas share gives the recipient
// only operations on it (ADR 0023). The server runs Stock's automation, so it
// tells the recipient only while those operations read what the notice says.
test("@canvas-cutover-shares an automation notifies someone who has a list only through operations until they can't read it", async () => {
  test.setTimeout(300_000);
  await withReceivedCanvas(
    async ({
      ownerRoot,
      owner,
      recipient,
      page,
      title,
      stock,
      dataset,
      cli,
      grantId,
      serverWatchesStock,
    }) => {
      const described = await dataset<{ dataset: { tables: Array<{ name: string }> } }>({
        action: "describe",
        datasetPath: stock.datasetPath,
      });
      await writeFile(
        join(ownerRoot, dirname(stock.datasetPath), "automations.yaml"),
        `version: 1
automations:
  - id: tell
    name: New stock
    when: { record-added: , table: ${described.dataset.tables[0]!.name} }
    do:
      - notify: '{record.Name} came in'
        to: [e2e-canvas-recipient]
`,
      );
      const host = await cli<"automationHost">("automation", "host");
      if (!("generation" in host)) throw new Error(JSON.stringify(host));
      await cli("automation", "use-server", "--generation", String(host.generation));

      const add = (name: string) =>
        dataset({
          action: "invoke",
          datasetPath: stock.datasetPath,
          revision: stock.revision,
          revisionSha256: stock.revisionSha256,
          operationId: stock.op("create").operationId,
          input: { values: { [stock.field]: name } },
          idempotencyKey: crypto.randomUUID(),
        });
      const newestRun = () =>
        owner.page.evaluate(
          async (input) => {
            const { runs } = await (
              window as unknown as { dohcDesktop: DohcDesktopBridge }
            ).dohcDesktop.listServerAutomationRuns(input);
            return { count: runs?.length ?? 0, state: runs?.[0]?.state, error: runs?.[0]?.error };
          },
          {
            workspaceId: "shared-canvas-owner",
            automationId: `collection:${stock.datasetId}#tell`,
          },
        );

      // People see notices on a canvas of their own, so the recipient opens one.
      const windows = page.context();
      const opening = windows.waitForEvent("page");
      await page.getByRole("button", { name: "Open another workspace", exact: true }).click();
      const manager = await opening;
      await manager.getByRole("button", { name: /^Open folder/ }).click();
      let home: Page | undefined;
      await expect
        .poll(
          async () => {
            for (const window of windows.pages())
              // The window that opened the folder can close while it's counted.
              if (
                (await window
                  .locator(".cv-shell")
                  .count()
                  .catch(() => 0)) > 0
              )
                home = window;
            return home !== undefined;
          },
          { timeout: 60_000 },
        )
        .toBe(true);
      const mine = home!;

      await expect.poll(serverWatchesStock, { timeout: 90_000 }).toBe(true);
      await add("Paper lanterns");
      await expect
        .poll(newestRun, { timeout: 90_000 })
        .toMatchObject({ count: 1, state: "done", error: null });
      // dohc fetches notices when a window gets focus, which a test window never does.
      const focus = () =>
        recipient.app.evaluate(({ app, BrowserWindow }) =>
          app.emit("browser-window-focus", {}, BrowserWindow.getAllWindows()[0]!),
        );
      const center = mine.getByTestId("notice-center");
      const openNotices = () =>
        expect(async () => {
          await focus();
          if (!(await center.isVisible())) await mine.getByTestId("notice-center-toggle").click();
          await expect(center).toContainText("Paper lanterns came in", { timeout: 2_000 });
        }).toPass({ timeout: 90_000 });
      await openNotices();
      await mine.screenshot({ path: test.info().outputPath("recipient-notice.png") });

      // The owner takes reading away and leaves changing.
      await dataset({
        action: "setGrant",
        datasetPath: stock.datasetPath,
        grantId,
        grant: {
          revision: stock.revision,
          revisionSha256: stock.revisionSha256,
          operationIds: [stock.op("edit").operationId],
          discover: true,
        },
      });
      await add("Glass beads");
      await expect.poll(newestRun, { timeout: 90_000 }).toMatchObject({
        count: 2,
        state: "failed",
        error: expect.stringContaining("cannot read"),
      });
      await openNotices();
      await expect(center).not.toContainText("Glass beads");

      // It opens the canvas the owner shared, which is all it names.
      await page.close();
      await openNotices();
      await center.getByTestId(/automation-notify:.*-open-row$/).click();
      await expect
        .poll(
          async () => {
            for (const window of windows.pages()) {
              const shared = window.getByTestId("shared-workspace-view");
              if (await shared.getByRole("heading", { name: title, exact: true }).isVisible())
                return true;
            }
            return false;
          },
          { timeout: 60_000 },
        )
        .toBe(true);
    },
    { live: true, room: { post: "Fair plans", reply: "Noted" } },
  );
});
