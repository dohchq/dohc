import { expect, test } from "@playwright/test";
import { connectDesktopMcp } from "@dohc/mcp/capability-exposure-fixture";
import { runDohcCli } from "./helpers/dohcCli";
import { withReceivedCanvas } from "./helpers/receivedCanvas";
import { canvasWidget } from "./helpers/workspace";

test("@canvas-cutover-shares a recipient's agent reads files, edits a live page only at Edit and loses access on revocation", async () => {
  test.setTimeout(300_000);
  await withReceivedCanvas(
    async ({ owner, pagePath: path, profileAt, shared, grantId, cli }) => {
      const config = await profileAt("edit");
      const agent = await connectDesktopMcp(config);
      const call = (name: string, input: Record<string, unknown> = {}) =>
        agent.callTool({ name, arguments: input });
      const viaCli = (...args: string[]) =>
        runDohcCli({ homeDir: config.home, rootPath: config.workspacePath }, [
          "--json",
          "--as-agent",
          "document",
          ...args,
        ]);
      const change = {
        path,
        find: "Bring the float",
        replacement: "Bring the till",
        requestId: "till",
      };
      const reads = () => [
        call("dohc_read_document", { path }),
        call("dohc_list_files"),
        call("dohc_read_file", { path }),
        call("dohc_search_files", { query: "fair" }),
      ];
      try {
        expect((await viaCli("read", path)).stdout).toContain("Bring the float");
        expect((await call("dohc_read_document", { path: "outside.md" })).isError).toBe(true);
        expect((await call("dohc_edit_document", { ...change, path: "outside.md" })).isError).toBe(
          true,
        );
        for (const level of ["edit", "comment", "view"] as const) {
          // Keep the Edit client open. Downgrade must stop a previously allowed tool and request ID.
          if (level !== "edit") await profileAt(level);
          for (const read of await Promise.all(reads())) {
            expect(read.isError, JSON.stringify(read.content)).not.toBe(true);
            expect(JSON.stringify(read.structuredContent)).toContain(path);
          }
          const result = await call("dohc_edit_document", change);
          if (level === "edit") {
            expect(result.structuredContent, JSON.stringify(result.content)).toMatchObject({
              ok: true,
              changed: true,
              path,
            });
            expect((await call("dohc_read_document", { path })).structuredContent).toMatchObject({
              markdown: expect.stringContaining("Bring the till"),
            });
            await expect(canvasWidget(owner.page, "Plan")).toContainText("Bring the till", {
              timeout: 60_000,
            });
          } else {
            expect(result.isError).toBe(true);
            expect(JSON.stringify(result.content)).toContain("Edit access");
            await expect(viaCli("edit", path, "--text", "Forbidden")).rejects.toThrow(
              /Edit access/,
            );
          }
        }
        await cli("share", "end", shared.shareId, grantId);
        for (const read of await Promise.all(reads())) expect(read.isError).toBe(true);
        expect((await call("dohc_edit_document", change)).isError).toBe(true);
        await expect(viaCli("read", path)).rejects.toThrow();
        await expect(canvasWidget(owner.page, "Plan")).not.toContainText("Forbidden");
      } finally {
        await agent.close();
      }
    },
    { live: true },
  );
});
