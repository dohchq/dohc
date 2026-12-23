import { expect, test } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { connectDesktopMcp } from "@dohc/mcp/capability-exposure-fixture";
import { withReceivedCanvas } from "./helpers/receivedCanvas";

// The app reads the list through the window's channel and shows the first record.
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

test("@canvas-cutover-shares a recipient builds a Personal app on a list the canvas share includes, runs only what it grants, and loses it when the list or the share goes", async ({
  browser,
}) => {
  test.setTimeout(300_000);
  await withReceivedCanvas(
    async ({
      profileAt,
      reopenRecipient,
      principalKey,
      stock,
      prices,
      dataset,
      cli,
      shared,
      grantId,
    }) => {
      const { dataset: owned } = await dataset<{
        dataset: { operations: Array<{ kind: string; name: string }> };
      }>({ action: "describe", datasetPath: stock.datasetPath });
      const named = (kind: string) => owned.operations.find((op) => op.kind === kind)!.name;
      let agent = await connectDesktopMcp(await profileAt("edit"));
      const publish = async (request: Record<string, unknown>) => {
        const result = await agent.callTool({ name: "dohc_publish_app", arguments: { request } });
        const answer = result.structuredContent as Record<string, unknown> | undefined;
        if (result.isError && !answer) throw new Error(JSON.stringify(result.content));
        return answer!;
      };
      try {
        // An empty Personal app folder, outside the shared copy.
        const empty = await publish({ action: "personalFolder" });
        expect(empty).toMatchObject({ kind: "personalFolder", apps: [] });
        const folder = empty.path as string;
        const write = async (appRoot: string, dataset: Record<string, unknown>) => {
          await mkdir(join(folder, appRoot), { recursive: true });
          await writeFile(
            join(folder, appRoot, "app.publish.json"),
            JSON.stringify({
              version: 1,
              entryPath: "main.ts",
              inputs: ["main.ts"],
              packageMap: {},
              dataset: { kind: "dataset", ...dataset },
            }),
          );
          await writeFile(join(folder, appRoot, "main.ts"), appSource(named("read")));
        };
        // Create isn't granted on Stock, and Prices isn't in the share at all.
        for (const [appRoot, list, kind, refusal] of [
          ["stock-create", stock, "create", /is not an action you can use in Stock/],
          ["prices", prices, "read", /access|not found/i],
        ] as const) {
          await write(appRoot, {
            datasetId: list.datasetId,
            operationIds: [list.op(kind).operationId],
          });
          const refused = await agent.callTool({
            name: "dohc_publish_app",
            arguments: { request: { action: "prepareLocal", appRoot } },
          });
          expect(refused.isError, JSON.stringify(refused.content)).toBe(true);
          expect(JSON.stringify(refused.content)).toMatch(refusal);
        }
        await write("stock-board", {
          datasetId: stock.datasetId,
          operationIds: [stock.op("read").operationId, stock.op("edit").operationId],
        });
        // The list's rule files never reach a recipient, so there is no empty copy to check on.
        expect(
          await publish({ action: "verifyFrontend", appRoot: "stock-board", personal: true }),
        ).toMatchObject({
          ok: false,
          diagnostics: [{ code: "collection_rules_unavailable" }],
        });
        const prepared = await publish({ action: "prepareLocal", appRoot: "stock-board" });
        expect(prepared).toMatchObject({ kind: "prepared" });
        const approved = await publish({
          action: "approve",
          approvalId: prepared.approvalId,
          candidateDigest: prepared.candidateDigest,
        });
        const publicationId = approved.publicationId as string;

        const launch = async () =>
          new URL((await publish({ action: "launchLocal", publicationId })).url as string);
        const app = await browser.newContext();
        try {
          const shown = await app.newPage();
          await shown.goto((await launch()).href);
          await expect(shown.frameLocator("iframe").locator("#stock")).toContainText("Lanterns", {
            timeout: 60_000,
          });
        } finally {
          await app.close();
        }
        // Each launch hands one session to whoever opens it, as the browser above did.
        const session = async () => {
          const url = await launch();
          const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
            fetch(url.origin + path, {
              method: "POST",
              headers: { origin: url.origin, "content-type": "application/json", ...headers },
              body: JSON.stringify(body),
            });
          const { proof } = (await (
            await post("/session", { handoff: url.hash.slice(1) })
          ).json()) as { proof: string };
          return async (kind: string, input: object = { limit: 10 }) => {
            const response = await post(
              "/backend",
              {
                id: crypto.randomUUID(),
                op: "backend.invoke",
                operation: named(kind),
                idempotencyKey: crypto.randomUUID(),
                input,
              },
              { "x-dohc-app-proof": proof },
            );
            return { status: response.status, body: await response.text() };
          };
        };
        type Rows = { result: { rows: Array<{ id: string; version: number }> } };
        let run = await session();
        const read = await run("read");
        expect(read.status, read.body).toBe(200);
        const [row] = (JSON.parse(read.body) as Rows).result.rows;
        const edit = (value: string, version: number) =>
          run("edit", { id: row!.id, expectedVersion: version, values: { [stock.field]: value } });
        const changed = await edit("Candles", row!.version);
        expect(changed.status, changed.body).toBe(200);
        const ownerRead = async () =>
          JSON.stringify(
            await dataset({
              action: "invoke",
              datasetPath: stock.datasetPath,
              revision: stock.revision,
              revisionSha256: stock.revisionSha256,
              operationId: stock.op("read").operationId,
              input: { limit: 10 },
              idempotencyKey: crypto.randomUUID(),
            }),
          );
        await expect.poll(ownerRead).toContain("Candles");

        // At View the app still reads, and changes nothing.
        await agent.close();
        agent = await connectDesktopMcp(await profileAt("view"));
        run = await session();
        expect((await run("read")).status).toBe(200);
        expect((await edit("Forbidden", row!.version + 1)).status).not.toBe(200);
        expect(await ownerRead()).not.toContain("Forbidden");

        // Reopened, the approved app is still there and still reads.
        await agent.close();
        const reopened = await reopenRecipient();
        agent = await connectDesktopMcp(await profileAt("view"));
        expect(await publish({ action: "listLocal", appRoot: "stock-board" })).toMatchObject({
          publications: [{ publicationId, active: true }],
        });
        run = await session();
        expect((await run("read")).status).toBe(200);

        // Taking the list out of the share stops the app; putting it back brings it back.
        await dataset({ action: "removeGrant", datasetPath: stock.datasetPath, principalKey });
        expect((await run("read")).status).not.toBe(200);
        await dataset({
          action: "setGrant",
          datasetPath: stock.datasetPath,
          grantId,
          grant: {
            revision: stock.revision,
            revisionSha256: stock.revisionSha256,
            operationIds: [stock.op("read").operationId],
            discover: true,
          },
        });
        run = await session();
        expect((await run("read")).status).toBe(200);
        // Ending the share stops it for good.
        await cli("share", "end", shared.shareId, grantId);
        expect((await run("read")).status).not.toBe(200);
        expect(reopened.logs.filter((entry) => entry.level === "pageerror")).toEqual([]);
      } finally {
        await agent.close();
      }
    },
  );
});
