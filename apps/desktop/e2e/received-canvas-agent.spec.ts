import { expect, test } from "@playwright/test";
import { connectDesktopMcp } from "@dohc/mcp/capability-exposure-fixture";
import { runDohcCli } from "./helpers/dohcCli";
import { canvasWidget } from "./helpers/workspace";
import { withReceivedCanvas } from "./helpers/receivedCanvas";

test("@canvas-cutover-shares a recipient's agent reads granted records at View and Comment, edits at Edit and stops on revocation", async () => {
  test.setTimeout(300_000);
  await withReceivedCanvas(
    async ({
      workspaceId,
      pagePath,
      profileAt,
      shared,
      grantId,
      stock,
      prices,
      cli,
      dataset,
      invokeAtRelay,
    }) => {
      const { datasetId, revision, revisionSha256 } = stock;
      const describe = { action: "describe", datasetId };
      const invoke = (kind: string, input: object) => ({
        action: "invoke",
        datasetId,
        revision,
        revisionSha256,
        operationId: stock.op(kind).operationId,
        input,
        idempotencyKey: crypto.randomUUID(),
      });
      const read = () => invoke("read", { limit: 10 });
      const ownerRead = async () => {
        const { datasetId: _, ...input } = read();
        return JSON.stringify(await dataset({ ...input, datasetPath: stock.datasetPath }));
      };
      for (const level of ["edit", "comment", "view"] as const) {
        const config = await profileAt(level);
        const agent = await connectDesktopMcp(config);
        const access = (request: object) =>
          agent.callTool({ name: "dohc_collection_access", arguments: { request } });
        const viaCli = (request: { action: string } = describe) =>
          runDohcCli({ homeDir: config.home, rootPath: config.workspacePath }, [
            "--json",
            "dataset",
            request.action,
            JSON.stringify({ workspaceId, ...request }),
          ]);
        try {
          if (level === "edit") {
            // This relay serves the share without hosting live pages.
            const args = { path: pagePath };
            const page = await agent.callTool({ name: "dohc_read_document", arguments: args });
            expect(page.structuredContent).toMatchObject({
              markdown: expect.stringContaining("Bring the float"),
              warning: expect.stringContaining("copy"),
            });
            const read = await runDohcCli(
              { homeDir: config.home, rootPath: config.workspacePath },
              ["--as-agent", "document", "read", pagePath],
            );
            expect(page.structuredContent).toMatchObject({ markdown: read.stdout });
            expect(read.stderr).toContain("copy");
          }
          expect(
            (await agent.callTool({ name: "dohc_read_canvas", arguments: {} })).isError,
          ).not.toBe(true);
          const description = await access(describe);
          expect(description.structuredContent, JSON.stringify(description.content)).toMatchObject({
            kind: "description",
            dataset: { datasetId, datasetPath: null },
          });
          // The real relay shares one request budget across all three levels and
          // the window. Exercise the CLI once alongside the three MCP sessions.
          if (level === "edit") {
            expect(JSON.parse((await viaCli()).stdout)).toMatchObject({
              kind: "description",
              dataset: { datasetId },
            });
            expect(JSON.parse((await viaCli(read())).stdout)).toMatchObject({ kind: "invoked" });
          }
          expect(
            JSON.stringify(description.structuredContent).includes(stock.op("edit").operationId),
          ).toBe(level === "edit");
          if (level === "edit")
            expect((await access({ ...describe, datasetId: prices.datasetId })).isError).toBe(true);
          const records = await access(read());
          expect(records.structuredContent, JSON.stringify(records.content)).toMatchObject({
            kind: "invoked",
            result: {
              rows: [{ values: { [stock.field]: level === "edit" ? "Lanterns" : "Candles" } }],
            },
          });
          const { id, version } = (
            records.structuredContent as { result: { rows: { id: string; version: number }[] } }
          ).result.rows[0]!;
          const edit = () =>
            invoke("edit", {
              id,
              expectedVersion: version,
              values: { [stock.field]: level === "edit" ? "Candles" : "Forbidden" },
            });
          const change = await access(edit());
          if (level === "edit") {
            expect(change.structuredContent, JSON.stringify(change.content)).toMatchObject({
              kind: "invoked",
            });
            await expect.poll(ownerRead).toContain("Candles");
            expect(
              (await access(invoke("create", { values: { [stock.field]: "Forbidden" } }))).isError,
            ).toBe(true);
          } else {
            expect(change.isError).toBe(true);
            // The relay must independently enforce the new level on the still-granted edit.
            const { action: _action, datasetId: _id, ...payload } = edit();
            const denied = await invokeAtRelay(payload);
            expect(denied.status, await denied.text()).toBe(404);
          }
          expect(await ownerRead()).not.toContain("Forbidden");
          if (level === "view") {
            await cli("share", "end", shared.shareId, grantId);
            for (const request of [describe, read(), edit()])
              expect((await access(request)).isError).toBe(true);
            await expect(viaCli()).rejects.toThrow();
          }
        } finally {
          await agent.close();
        }
      }
    },
  );
});

test("@canvas-cutover-shares a private question can update a granted list while the owner is offline", async () => {
  test.setTimeout(300_000);
  await withReceivedCanvas(
    async ({ page, stock, dataset, whileOwnerOffline, cli, shared, grantId }) => {
      const { revision, revisionSha256, datasetId } = stock;
      const read = () =>
        dataset<{
          result: { rows: { id: string; version: number; values: Record<string, string> }[] };
        }>({
          action: "invoke",
          datasetPath: stock.datasetPath,
          revision,
          revisionSha256,
          operationId: stock.op("read").operationId,
          input: { limit: 10 },
          idempotencyKey: crypto.randomUUID(),
        });
      const { id, version } = (await read()).result.rows[0]!;
      const grid = canvasWidget(page, "Stock").getByRole("grid");
      await expect(grid).toContainText("Lanterns", { timeout: 60_000 });
      const history = page.getByRole("dialog", { name: "History", exact: true });
      const ask = page.getByRole("dialog", { name: "Ask my agent" });
      const openQuestion = async () => {
        await page.getByRole("button", { name: "History", exact: true }).click();
        await history
          .getByRole("button", { name: "Ask my agent about Plan.md", exact: true })
          .first()
          .click();
        await expect(ask.locator("blockquote")).toContainText("Plan.md");
      };
      const question = ask.getByRole("textbox", { name: "Question" });
      const allow = ask.getByRole("checkbox", { name: /Allow edits/ });
      const send = ask.getByRole("button", { name: "Ask Nova" });
      await whileOwnerOffline(async () => {
        await openQuestion();
        await ask.getByText("Review quoted details").click();
        await expect(ask.locator("details[open]")).toContainText("Bring the float");
        await expect(ask).not.toContainText("Secret price");
        await ask.getByText(/What your agent can read/).click();
        await expect(ask.getByText("List · Stock")).toBeVisible();
        await expect(ask.getByText("Page · Plan.md")).toBeVisible();
        await expect(ask).not.toContainText("List · Prices");
        await ask.getByText(/What your agent can read/).click();
        await expect(allow).not.toBeChecked();
        await question.fill("What did we agree to bring?");
        await send.click();
        await expect(ask).toContainText("Private answer from claude", { timeout: 30_000 });
        await ask.getByRole("button", { name: "Close private question" }).click();
        await history.getByRole("button", { name: "Close", exact: true }).click();
        await openQuestion();
        // The test runner makes the supplied call through the desktop's real MCP connection.
        const request = {
          action: "invoke",
          datasetId,
          operationId: stock.op("edit").operationId,
          revision,
          revisionSha256,
          idempotencyKey: crypto.randomUUID(),
          input: { id, expectedVersion: version, values: { [stock.field]: "Paper lanterns · 18" } },
        };
        await question.fill(
          "Ask MCP " + JSON.stringify({ name: "dohc_collection_access", arguments: { request } }),
        );
        await allow.check();
        await send.click();
        await expect(ask).toContainText('"kind":"invoked"', { timeout: 45_000 });
        await ask.getByRole("button", { name: "Close private question" }).click();
        await history.getByRole("button", { name: "Close", exact: true }).click();
        await expect(grid).toContainText("Paper lanterns · 18", { timeout: 30_000 });
      });
      await expect
        .poll(async () => (await read()).result.rows[0]?.values[stock.field], { timeout: 30_000 })
        .toBe("Paper lanterns · 18");
      await openQuestion();
      await expect(allow).not.toBeChecked();
      await question.fill("Read it again");
      await cli("share", "end", shared.shareId, grantId);
      if (await send.isVisible()) await send.click();
      await expect
        .poll(async () => !(await ask.isVisible()) || (await ask.getByRole("alert").isVisible()), {
          timeout: 30_000,
        })
        .toBe(true);
      await expect(ask).not.toContainText("Private answer from claude");
    },
    { personalAgent: true },
  );
});
