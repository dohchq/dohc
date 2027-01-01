import { expect, test } from "@playwright/test";
import type { DatasetHistoryPage } from "@dohc/cli/dataset";
import { canvasWidget } from "./helpers/workspace";
import { withReceivedCanvas } from "./helpers/receivedCanvas";

test("@canvas-cutover-shares a private question can update a granted list while the owner is offline", async () => {
  test.setTimeout(300_000);
  await withReceivedCanvas(
    async ({ page, stock, dataset, whileOwnerOffline, cli, shared, grantId, ...recipient }) => {
      const { revision, revisionSha256, datasetId } = stock;
      const read = () =>
        dataset<{
          result: {
            rows: { id: string; version: number; values: Record<string, string | number> }[];
          };
        }>({
          action: "invoke",
          datasetPath: stock.datasetPath,
          revision,
          revisionSha256,
          operationId: stock.op("read").operationId,
          input: { limit: 10 },
          idempotencyKey: crypto.randomUUID(),
        });
      const stockHistory = () =>
        dataset<DatasetHistoryPage>({
          action: "history",
          datasetPath: stock.datasetPath,
          limit: 5,
        });
      const before = await stockHistory();
      const order = stock.fields["Draft order"]!;
      const available = stock.fields.Available!;
      const { id, version, values } = (await read()).result.rows[0]!;
      expect(values).toMatchObject({ [order]: 20, [available]: 18 });
      const grid = canvasWidget(page, "Stock").getByRole("grid");
      await expect(grid).toContainText("Medium shirts", { timeout: 60_000 });
      await expect(grid.getByText("20", { exact: true })).toHaveCount(1);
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
        await ask.getByText("Review what your agent receives").click();
        await expect(ask.locator("details[open]")).toContainText("Avoid backorders");
        await expect(ask).not.toContainText("Secret price");
        await ask.getByText(/What your agent can read/).click();
        await expect(ask.getByText("List · Stock")).toBeVisible();
        await expect(ask.getByText("Page · Plan.md")).toBeVisible();
        await expect(ask).not.toContainText("List · Prices");
        await ask.getByText(/What your agent can read/).click();
        await expect(allow).not.toBeChecked();
        await question.fill("How many shirts can we order without a backorder?");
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
          input: { id, expectedVersion: version, values: { [order]: 18 } },
        };
        await question.fill(
          "Ask MCP " + JSON.stringify({ name: "dohc_collection_access", arguments: { request } }),
        );
        await allow.check();
        await send.click();
        await expect(ask).toContainText('"kind":"invoked"', { timeout: 45_000 });
        await ask.getByRole("button", { name: "Close private question" }).click();
        await history.getByRole("button", { name: "Close", exact: true }).click();
        await expect(grid.getByText("18", { exact: true })).toHaveCount(2, { timeout: 30_000 });
        await expect(grid.getByText("20", { exact: true })).toHaveCount(0);
      });
      await expect
        .poll(async () => (await read()).result.rows[0], { timeout: 30_000 })
        .toMatchObject({
          id,
          version: version + 1,
          values: { [stock.field]: "Medium shirts", [order]: 18, [available]: 18 },
        });
      // Independently verify the printer can see the correction after reopening.
      await expect
        .poll(async () => (await stockHistory()).entries[0], { timeout: 30_000 })
        .toMatchObject({
          revision: before.headRevision + 1,
          by: { kind: "person" },
          undo: {
            recordId: id,
            fields: expect.arrayContaining([
              expect.objectContaining({ fieldId: order, value: 20 }),
            ]),
          },
        });
      await openQuestion();
      await expect(allow).not.toBeChecked();
      await question.fill("Read it again");
      await cli("share", "end", shared.shareId, grantId);
      // The window hears of it at once and closes the question. A press that comes first starts no agent.
      await send.click({ timeout: 2_000 }).catch(() => undefined);
      await expect(ask).toBeHidden({ timeout: 30_000 });
      await expect(page.getByText("Private answer from claude")).toHaveCount(0);
      expect(await recipient.closeRecipientAndListAsks()).toEqual([
        "How many shirts can we order without a backorder?",
        expect.stringContaining("Ask MCP "),
      ]);
    },
    { handoff: true },
  );
});
