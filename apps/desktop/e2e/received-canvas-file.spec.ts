import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { connectDesktopMcp } from "@dohc/mcp/capability-exposure-fixture";
import type { DohcDesktopBridge } from "../src/ipc/bridgeContract";
import { withReceivedCanvas } from "./helpers/receivedCanvas";

test("@canvas-cutover-shares a recipient's agent saves a text file for review only at Edit, refuses conflicts and stops on revocation", async () => {
  test.setTimeout(300_000);
  await withReceivedCanvas(
    async ({ profileAt, folder, owner, ownerRoot, shared, grantId, cli, page }) => {
      const config = await profileAt("edit");
      const agent = await connectDesktopMcp(config);
      const path = folder + "/Notes.txt";
      const call = (name: string, args: Record<string, unknown>) =>
        agent.callTool({ name, arguments: args });
      const read = () => call("dohc_read_file", { path });
      const digest = ({ structuredContent: data }: Awaited<ReturnType<typeof read>>) => {
        if (
          typeof data !== "object" ||
          !data ||
          !("sha256" in data) ||
          typeof data.sha256 !== "string"
        )
          throw new Error("Missing file hash");
        return data.sha256;
      };
      const write = (expectedSha256?: string, target = path) =>
        call("dohc_write_file", { path: target, content: "Draft", expectedSha256 });
      const ownerText = () => readFile(join(ownerRoot, path), "utf8");
      const proposals = () =>
        owner.page.evaluate(async () =>
          (window as unknown as { dohcDesktop: DohcDesktopBridge }).dohcDesktop.listShareProposals({
            workspaceId: "shared-canvas-owner",
          }),
        );
      try {
        const original = await read();
        expect(original.structuredContent, JSON.stringify(original.content)).toMatchObject({
          content: "Original",
        });
        const hash = digest(original);
        expect((await write()).isError).toBe(true);
        for (const name of [
          "canvas.dohc.json",
          "Plan.md",
          "New.txt",
          "collection.yaml",
          "automations.yaml",
          "dataset.json",
        ])
          expect((await write(hash, folder + "/" + name)).isError).toBe(true);
        for (const level of ["comment", "view"] as const) {
          await profileAt(level);
          expect((await read()).structuredContent).toMatchObject({ content: "Original" });
          expect((await write(hash)).isError).toBe(true);
        }
        await profileAt("edit");
        const saved = await write(hash);
        expect(saved.structuredContent, JSON.stringify(saved.content)).toMatchObject({
          ok: true,
          path,
          recipientCopy: expect.stringContaining("Send changes"),
        });
        const draft = await read();
        expect(draft.structuredContent).toMatchObject({ content: "Draft" });
        const stale = await call("dohc_write_file", {
          path,
          content: "Stale",
          expectedSha256: hash,
        });
        expect(stale.isError).toBe(true);
        expect(stale.structuredContent).toMatchObject({
          currentSha256: digest(draft),
        });
        expect(await readFile(join(config.workspacePath, path), "utf8")).toBe("Draft");
        expect(await ownerText()).toBe("Original");
        expect(await proposals()).toMatchObject({ proposals: [] });
        // Only the recipient's explicit Send changes action should deliver a proposal.
        await page.getByTestId("shared-view-send-changes").click();
        await expect
          .poll(async () => (await proposals()).proposals.length, { timeout: 30_000 })
          .toBe(1);
        expect(await ownerText()).toBe("Original");
        await cli("share", "end", shared.shareId, grantId);
        expect(
          (
            await call("dohc_write_file", {
              path,
              content: "Revoked",
              expectedSha256: digest(draft),
            })
          ).isError,
        ).toBe(true);
        expect(await readFile(join(config.workspacePath, path), "utf8")).toBe("Draft");
        expect(await ownerText()).toBe("Original");
      } finally {
        await agent.close();
      }
    },
    { files: [{ name: "Notes.txt", contents: "Original" }] },
  );
});
