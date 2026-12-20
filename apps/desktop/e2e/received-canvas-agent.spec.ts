import { expect, test } from "@playwright/test";
import { connectDesktopMcp } from "@dohc/mcp/capability-exposure-fixture";
import { runDohcCli } from "./helpers/dohcCli";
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
