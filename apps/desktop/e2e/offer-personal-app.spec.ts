import { expect, test } from "@playwright/test";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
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

test("@canvas-cutover-shares a recipient allows and opens an app they built, then offers it to the canvas's owner, who reviews it, accepts it and opens it on their own list", async ({
  browser,
}, info) => {
  test.setTimeout(420_000);
  await withReceivedCanvas(
    async ({
      profileAt,
      owner,
      recipient,
      ownerRoot,
      page,
      folder,
      stock,
      dataset,
      cli,
      shared,
      grantId,
    }) => {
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
        const write = async (appRoot: string, kinds = ["read"]) => {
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
                operationIds: kinds.map((kind) => stock.op(kind).operationId),
              },
            }),
          );
          await writeFile(join(apps, appRoot, "main.ts"), appSource(read));
          await writeFile(join(apps, appRoot, "notes.md"), "Mine, and not part of the app.");
        };
        const shots = async (name: string) => {
          for (const theme of ["dark", "light"]) {
            await page.evaluate((value) => {
              document.documentElement.dataset.theme = value;
            }, theme);
            await page.screenshot({
              path: info.outputPath(`${name}-${theme}.png`),
              animations: "disabled",
            });
          }
        };
        // Where the person's browser is sent, in place of opening it on this computer.
        await recipient.app.evaluate(({ shell }) => {
          const opened: string[] = [];
          Object.assign(globalThis, { openedInBrowser: opened });
          shell.openExternal = async (url) => void opened.push(url);
        });
        const opened = () =>
          recipient.app.evaluate(
            () => (globalThis as unknown as { openedInBrowser: string[] }).openedInBrowser,
          );
        const approveAsAgent = async () => {
          const prepared = await publish({ action: "prepareLocal", appRoot: "Stock board" });
          expect(prepared.isError, JSON.stringify(prepared.content)).toBeFalsy();
          const { approvalId, candidateDigest } = prepared.structuredContent as Record<
            string,
            string
          >;
          return publish({ action: "approve", approvalId, candidateDigest });
        };
        const list = page.getByRole("dialog", { name: "Your apps", exact: true });
        const row = list.getByTestId("your-app-Stock board");
        const card = page.getByTestId("app-publication-dialog");
        const openList = () => page.getByTestId("shared-view-your-apps").click();

        await test.step("Before there is an app, the list says how to get one", async () => {
          await openList();
          await expect(list).toContainText("Ask your agent to build one");
          await shots("0-empty");
          await page.keyboard.press("Escape");
        });

        await write("Stock board");
        await write("Second");
        await test.step("The agent can't allow what the app reaches", async () => {
          const refused = await approveAsAgent();
          expect(refused.isError, JSON.stringify(refused.content)).toBe(true);
          expect(JSON.stringify(refused.content)).toContain(
            "This app asks to use Stock, which no one has approved yet. It is waiting for a person to approve it in dohc: open Your apps on that canvas and choose App access.",
          );
        });

        await test.step("The person allows it in Your apps, and it opens on the shared list", async () => {
          // The notice names the app and opens the list.
          const waits = page
            .getByTestId("workspace-shell-notice")
            .filter({ hasText: "Stock board waits for you" });
          await expect(waits).toContainText("It asks to use Stock.");
          await shots("1-notice");
          await waits.getByRole("button", { name: "Your apps" }).click();
          await expect(list.getByRole("listitem")).toHaveCount(2);
          await expect(row).toContainText("Waits for you");
          await expect(row.getByRole("button", { name: "Open", exact: true })).toHaveCount(0);
          await shots("1-waits");
          await row.getByRole("button", { name: "App access" }).click();
          await expect(card.getByTestId("app-access")).toContainText("Stock");
          await expect(card.getByTestId("app-publication-approve")).toBeEnabled();
          await expect(card).not.toContainText(/publish|preview|private home/i);
          await shots("2-access");
          await card.getByTestId("app-publication-approve").click();
          await expect(card).toBeHidden({ timeout: 30_000 });
          await expect(row).toContainText("Ready to open");
          await expect(row.getByRole("button", { name: "App access" })).toBeFocused();
          await shots("3-ready");
          await expect.poll(async () => (await opened()).length).toBe(1);
          await row.getByRole("button", { name: "Open", exact: true }).click();
          await expect.poll(async () => (await opened()).length).toBe(2);
          const context = await browser.newContext();
          try {
            const app = await context.newPage();
            await app.goto((await opened())[1]!);
            await expect(app.frameLocator("iframe").locator("#stock")).toContainText("Lanterns", {
              timeout: 30_000,
            });
            await app.screenshot({ path: info.outputPath("4-opened.png") });
          } finally {
            await context.close();
          }
        });

        await test.step("The agent updates it within that access", async () => {
          await writeFile(
            join(apps, "Stock board", "main.ts"),
            `${appSource(read)}document.title = "Stock";\n`,
          );
          const updated = await approveAsAgent();
          expect(updated.isError, JSON.stringify(updated.content)).toBeFalsy();
          await expect(row).toContainText("Ready to open");
          await row.getByRole("button", { name: "App access" }).click();
          await expect(card.getByTestId("app-access-approver")).toContainText(
            "You approved this access",
          );
          await expect(card.getByTestId("app-earlier-versions")).toBeVisible();
          await expect(card.getByRole("button", { name: "Remove approval" })).toBeVisible();
          await shots("5-within");
          await card.getByRole("button", { name: "Close" }).click();
          await page.keyboard.press("Escape");
          await expect(list).toBeHidden();
          await expect(page.getByTestId("shared-view-your-apps")).toBeFocused();
        });

        await test.step("A wider one waits, and the approved one still opens", async () => {
          await write("Stock board", ["read", "edit"]);
          const refused = await approveAsAgent();
          expect(refused.isError, JSON.stringify(refused.content)).toBe(true);
          expect(JSON.stringify(refused.content)).toContain("which its approval doesn't allow");
          await openList();
          await expect(row).toContainText("Changes wait for you");
          await expect(row.getByRole("button", { name: "Open", exact: true })).toBeVisible();
          await shots("6-wider-waits");
          await row.getByRole("button", { name: "App access" }).click();
          await expect(card.getByTestId("app-access-change")).toContainText("Can also run", {
            timeout: 30_000,
          });
          await expect(card.getByTestId("app-publication-approve")).toBeEnabled();
          await shots("7-wider-access");
          await card.getByRole("button", { name: "Close" }).click();
          await write("Stock board");
          const back = await approveAsAgent();
          expect(back.isError, JSON.stringify(back.content)).toBeFalsy();
          await expect(row).toContainText("Ready to open");
        });

        // The person offers it from the same list. Their own copy of the canvas doesn't change.
        await row.getByRole("button", { name: "Offer to owner" }).click();
        await expect(list).toBeHidden();
        const banner = page.getByTestId("shared-view-banner");
        await expect(banner).toContainText("waiting for review", { timeout: 60_000 });
        await shots("8-offered");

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

        // Below Edit, neither the person nor their agent can offer one, and nothing more arrives. Their apps stay.
        await cli("share", "level", shared.shareId, grantId, "comment");
        await page.getByRole("button", { name: "Refresh", exact: true }).click();
        await expect(page.getByTestId("shared-view-send-changes")).toHaveCount(0, {
          timeout: 30_000,
        });
        await openList();
        await expect(row).toContainText("Ready to open");
        await expect(list.getByRole("button", { name: "Offer to owner" })).toHaveCount(0);

        // An app whose folder is gone stays in the list, so the person can still stop it.
        await page.keyboard.press("Escape");
        await rename(join(apps, "Stock board"), join(apps, "Moved"));
        await openList();
        await expect(row).toContainText("Folder missing");
        await shots("9-folder-missing");
        await page.keyboard.press("Escape");
        await rename(join(apps, "Moved"), join(apps, "Stock board"));
        await openList();
        await expect(row).toContainText("Ready to open");

        // The person stops their app, and only they can start it again.
        await row.getByRole("button", { name: "App access" }).click();
        await card.getByRole("button", { name: "Remove approval" }).click();
        await expect(card.getByTestId("app-publication-approve")).toBeEnabled({ timeout: 30_000 });
        await expect(card).not.toContainText(/share link|publish/i);
        await shots("10-stopped-access");
        await card.getByRole("button", { name: "Close" }).click();
        await expect(row).toContainText("Stopped");
        await expect(row.getByRole("button", { name: "Open", exact: true })).toHaveCount(0);
        await shots("11-stopped");
        await page.keyboard.press("Escape");
        const stopped = await approveAsAgent();
        expect(JSON.stringify(stopped.content)).toContain(
          "This app's approval was removed. Only a person can approve it again",
        );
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
