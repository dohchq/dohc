import { expect, test } from "@playwright/test";
import { launchDesktopApp } from "./helpers/desktopApp";
import { runDohcCli, waitForCliEndpoint, type DohcCliFailure } from "./helpers/dohcCli";
import {
  cleanupDesktopWorkspace,
  createCanvas,
  createTempWorkspace,
  openWorkspaceFromFirstRun,
  waitForWorkspaceFile,
  writeWorkspaceFiles,
} from "./helpers/workspace";

const operation = (name: string, kind: string, more: object = {}) => ({
  ...{ name, label: name, table: "orders", kind, access: "owner", readOnly: kind === "read" },
  ...{ fields: kind === "read" ? ["id", "item"] : kind === "create" ? ["item"] : [], ...more },
});
const field = (name: string, sqlColumn: string) => ({
  ...{ name, sqlColumn, type: "text", required: true, unique: sqlColumn === "id" },
});
const rules = (needsApproval: object) => ({
  ...{ formatVersion: 2, datasetId: "6f1d1c1e-6a55-4b0c-9a56-3f1f4f3b2a10", name: "Orders" },
  tables: [
    {
      ...{ name: "Orders", sqlName: "orders", primaryKey: "id" },
      fields: [field("ID", "id"), field("Item", "item")],
    },
  ],
  operations: [
    operation("addOrder", "create"),
    operation("listOrders", "read"),
    operation("clearOrders", "action", { label: "Clear orders", ...needsApproval }),
  ],
});

test("@canvas-cutover-home an action that needs a yes saves once a person runs the command's call", async ({}, info) => {
  test.setTimeout(150_000);
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;
  try {
    const save = (needsApproval: object) =>
      writeWorkspaceFiles(temp, [
        { path: "Orders/dataset.json", contents: JSON.stringify(rules(needsApproval), null, 2) },
        {
          path: "Orders/schema.sql",
          contents:
            'CREATE TABLE orders(\n  id TEXT PRIMARY KEY NOT NULL,\n  item TEXT NOT NULL,\n  "_record_version" INTEGER NOT NULL DEFAULT 1\n);\n',
        },
        {
          path: "Orders/operations.js",
          contents: `globalThis.operations = {
  clearOrders(ctx, input) {
    const { changes } = ctx.db.execute("DELETE FROM orders WHERE item=?", [input.item]);
    if (changes === 0) ctx.refuse("none", "There are no such orders.");
    return { cleared: changes };
  },
};
`,
        },
      ]);
    await save({ needsApproval: true });
    desktop = await launchDesktopApp({ workspace: temp });
    const { page } = desktop;
    const { workspaceId } = await openWorkspaceFromFirstRun(page, temp);
    await waitForWorkspaceFile(page, workspaceId, "Orders/operations.js");
    await waitForCliEndpoint(temp.homeDir);
    await createCanvas(page);

    const dataset = async (verb: string, input: object) => {
      const request = JSON.stringify({ workspaceId, ...input });
      const { stdout, stderr } = await runDohcCli(temp, [
        ...["dataset", verb, request, "--json"],
      ]).catch((failure: DohcCliFailure) => failure);
      return stdout ? JSON.parse(stdout) : { error: stderr };
    };
    const { preparationId, revision } = await dataset("prepare", {
      descriptorPath: "Orders/dataset.json",
    });
    const { revisionSha256 } = revision;
    expect(await dataset("approve", { preparationId, revisionSha256 })).toMatchObject({
      kind: "approved",
    });
    const call = (name: string, input: object, idempotencyKey: string) =>
      dataset("call", {
        ...{ datasetPath: "Orders/dataset.json", operation: name, input, idempotencyKey },
      });
    const items = async () =>
      (await call("listOrders", {}, crypto.randomUUID())).result.rows.map(
        (row: { values: { Item: string } }) => row.values.Item,
      );
    for (const Item of ["Tea", "Jam"]) await call("addOrder", { values: { Item } }, Item);

    // Nobody is asked about a call the action itself refuses.
    expect(await call("clearOrders", { item: "Milk" }, "milk")).toMatchObject({ code: "none" });
    const toast = page.getByTestId("action-request-toast");
    await expect(toast).toBeHidden();

    const tea = (key: string) => call("clearOrders", { item: "Tea" }, key);
    expect(await tea("first")).toMatchObject({ kind: "refused", code: "needs_approval" });
    const request = page.getByTestId("action-request");
    await toast.getByRole("button", { name: "Review" }).click();
    await expect(request.getByRole("heading")).toHaveText("Run “Clear orders” in Orders?");
    await expect(request.getByLabel("Input")).toContainText('"item": "Tea"');
    await page.screenshot({ path: info.outputPath("action-request.png"), animations: "disabled" });
    await request.getByRole("button", { name: "Don’t run" }).click();
    await expect(request).toBeHidden();
    expect(await tea("first")).toMatchObject({ kind: "refused", code: "declined" });
    expect(await items()).toEqual(["Tea", "Jam"]);

    // A command can't take the wait out of the rules.
    await save({});
    const change = await dataset("prepareMigration", { datasetPath: "Orders/dataset.json" });
    expect(change.warnings).toEqual([
      'An agent can run these without asking a person first from now on: "Clear orders".',
    ]);
    const approved = await dataset("approveMigration", {
      preparationId: change.preparationId,
      revisionSha256: change.revision.revisionSha256,
      approvalDigest: change.approvalDigest,
    });
    expect(approved.error).toContain("needs a person's yes each time");

    expect(await tea("second")).toMatchObject({ code: "needs_approval" });
    await toast.getByRole("button", { name: "Review" }).click();
    await request.getByRole("button", { name: "Run", exact: true }).click();
    await expect(page.getByText("Ran “Clear orders” in Orders.")).toBeVisible();
    await page.screenshot({ path: info.outputPath("action-ran.png") });
    expect(await tea("second")).toMatchObject({ replayed: true, result: { cleared: 1 } });
    expect(await items()).toEqual(["Jam"]);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
