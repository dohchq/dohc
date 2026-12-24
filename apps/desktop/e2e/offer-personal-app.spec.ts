import { expect, test } from "@playwright/test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { connectDesktopMcp } from "@dohc/mcp/capability-exposure-fixture";
import { withReceivedCanvas } from "./helpers/receivedCanvas";
import { openCanvasSyncSettings, placeCanvasApp } from "./helpers/workspace";

// The app reads the list through the window's channel and shows its records.
const appSource = (operation: string) => `
window.addEventListener("message", (event) => {
  if (event.source !== window.parent || event.data?.kind !== "dohc-app-channel" || event.ports.length !== 1) return;
  const port = event.ports[0];
  port.onmessage = ({ data }) => {
    if (data.kind === "dataset.changed") return;
    const out = document.createElement("p");
    out.id = "stock";
    out.textContent = data.ok ? data.value.result.rows.map((row) => Object.values(row.values ?? row).join(" ")).join(", ") : "refused " + data.status;
    document.body.append(out);
  };
  port.postMessage({ id: crypto.randomUUID(), op: "backend.invoke", operation: ${JSON.stringify(operation)}, idempotencyKey: "read-1", input: { limit: 10 } });
});
`;

test("@canvas-cutover-shares a recipient offers the canvas's owner an app they built, and the owner reviews it, accepts it and opens it on their own list", async ({}, info) => {
  test.setTimeout(300_000);
  await withReceivedCanvas(
    async ({ profileAt, owner, ownerRoot, page, folder, stock, dataset, cli, shared, grantId }) => {
      const { dataset: owned } = await dataset<{
        dataset: { operations: Array<{ kind: string; name: string }> };
      }>({ action: "describe", datasetPath: stock.datasetPath });
      const read = owned.operations.find((op) => op.kind === "read")!.name;
      const profile = await profileAt("edit");
      const copy = profile.workspacePath;
      const agent = await connectDesktopMcp(profile);
      const publish = (request: Record<string, unknown>) =>
        agent.callTool({ name: "dohc_publish_app", arguments: { request } });
      try {
        const { path: apps } = (await publish({ action: "personalFolder" })).structuredContent as {
          path: string;
        };
        const write = async (appRoot: string) => {
          await mkdir(join(apps, appRoot), { recursive: true });
          await writeFile(
            join(apps, appRoot, "app.publish.json"),
            JSON.stringify({
              version: 1,
              entryPath: "main.ts",
              inputs: ["main.ts"],
              packageMap: {},
              dataset: {
                kind: "dataset",
                datasetId: stock.datasetId,
                operationIds: [stock.op("read").operationId],
              },
            }),
          );
          await writeFile(join(apps, appRoot, "main.ts"), appSource(read));
          await writeFile(join(apps, appRoot, "notes.md"), "Mine, and not part of the app.");
        };
        await write("Stock board");
        await write("Second");

        // The person offers it from the canvas. Their own copy of the canvas doesn't change.
        await page.getByTestId("shared-view-offer-app").click();
        const menu = page.getByRole("menu", { name: "Offer an app" });
        await expect(menu.getByRole("menuitem")).toHaveText(["Second", "Stock board"]);
        await page.screenshot({ path: info.outputPath("offer-menu.png") });
        await menu.getByRole("menuitem", { name: "Stock board" }).click();
        const banner = page.getByTestId("shared-view-banner");
        await expect(banner).toContainText("waiting for review", { timeout: 60_000 });
        await page.screenshot({ path: info.outputPath("offered.png") });

        // The owner sees which list it asks for, in their own words, before anything lands.
        const home = owner.page;
        const review = home.getByTestId("proposal-review-dialog");
        const openReview = async () => {
          const sheet = await openCanvasSyncSettings(home);
          await sheet.getByTestId("canvas-sharing-tab").click();
          // The owner's dohc asks the server for changes once a minute.
          await sheet.getByTestId("sharing-review").click({ timeout: 90_000 });
          await expect(review).toBeVisible();
        };
        await openReview();
        await expect(review.getByTestId("proposal-review-app")).toContainText(
          "Stock board is an app. It asks to use Stock.",
        );
        await expect(review.getByTestId("proposal-review-file")).toHaveCount(2);
        await expect(review).not.toContainText("notes.md");
        await home.screenshot({ path: info.outputPath("owner-review.png") });
        await review.getByTestId("proposal-review-accept").click();
        await expect(review).toBeHidden({ timeout: 30_000 });
        // Settings comes back once the review closes, so Escape can meet it at either step.
        const settings = home.getByRole("dialog", { name: /^(?:Settings|Sync and sharing)$/ });
        await expect(async () => {
          if (await settings.count()) await home.keyboard.press("Escape");
          await expect(settings).toHaveCount(0, { timeout: 1_000 });
        }).toPass({ timeout: 30_000 });
        await expect
          .poll(
            () =>
              readFile(join(ownerRoot, folder, "Stock board", "main.ts"), "utf8").catch(() => ""),
            { timeout: 60_000 },
          )
          .toBe(appSource(read));

        // Accepting ran nothing. The owner adds the app and allows it like any other.
        const widget = await placeCanvasApp(home, `${folder}/Stock board`);
        await expect(widget.getByTestId("app-access")).toContainText("Read records from Stock");
        await home.screenshot({ path: info.outputPath("owner-access.png") });
        await widget.getByRole("button", { name: "Allow and open", exact: true }).click();
        await expect
          .poll(
            () =>
              owner.app.evaluate(async ({ webContents }) => {
                for (const guest of webContents.getAllWebContents()) {
                  if (guest.getType() !== "webview") continue;
                  // Only the app's own frame. The webview's first, blank page never answers once the app's page replaces it.
                  const frame = guest.mainFrame.framesInSubtree.find(
                    (child) => child.url === "about:srcdoc",
                  );
                  if (!frame) continue;
                  // A frame that goes away doesn't answer either, so the poll asks again.
                  const text = await Promise.race([
                    frame
                      .executeJavaScript("document.querySelector('#stock')?.textContent ?? ''")
                      .catch(() => ""),
                    new Promise((resolve) => setTimeout(resolve, 1_000, "")),
                  ]);
                  if (text) return text as string;
                }
                return "";
              }),
            { timeout: 60_000 },
          )
          .toContain("Lanterns");
        await home.screenshot({ path: info.outputPath("owner-open.png") });

        // Once the accepted app reaches their copy, its name is taken.
        await page.getByRole("button", { name: "Refresh", exact: true }).click();
        await expect
          .poll(
            () => readFile(join(copy, folder, "Stock board", "main.ts"), "utf8").catch(() => ""),
            {
              timeout: 60_000,
            },
          )
          .toBe(appSource(read));
        const taken = await publish({
          action: "offer",
          appRoot: "Stock board",
          operationId: crypto.randomUUID(),
        });
        expect(JSON.stringify(taken.content)).toContain("already has something named Stock board");

        // Below Edit, neither the person nor their agent can offer one, and nothing more arrives.
        await cli("share", "level", shared.shareId, grantId, "comment");
        await page.getByRole("button", { name: "Refresh", exact: true }).click();
        await expect(page.getByTestId("shared-view-offer-app")).toHaveCount(0, { timeout: 30_000 });
        const refused = await publish({
          action: "offer",
          appRoot: "Second",
          operationId: crypto.randomUUID(),
        });
        expect(refused.isError, JSON.stringify(refused.content)).toBe(true);
        expect(JSON.stringify(refused.content)).toMatch(/Edit/);
      } finally {
        await agent.close();
      }
    },
  );
});
