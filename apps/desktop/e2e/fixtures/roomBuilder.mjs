// A scripted test agent. Only the decisions are simulated. Use the real
// socket, MCP server, CLI, generated Collection, app compiler and work links.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const packages = new URL("../../../../packages/", import.meta.url);
const fromMcp = createRequire(new URL("mcp/package.json", packages));
const { Client } = fromMcp("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = fromMcp("@modelcontextprotocol/sdk/client/stdio.js");
const client = new Client({ name: "room-builder-fixture", version: "1" });
const { DOHC_CHAT_THREAD: threadId, DOHC_RUN_ID: runId, ...env } = process.env;
const server = new StdioClientTransport({
  command: process.execPath,
  args: [
    fileURLToPath(new URL("mcp/bin/dohc-mcp.js", packages)),
    "--workspace",
    process.cwd(),
    "--home",
    env.DOHC_STATE_DIR,
  ],
  env,
});
async function tool(name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) throw new Error(name + " " + result.content[0].text);
  return result.structuredContent;
}
const appRoot = "RequestForm";
const list = "Requests";
const datasetPath = list + "/dataset.json";

async function build() {
  const tableId = randomUUID(),
    createOperationId = randomUUID();
  const fields = ["Record ID", "Name", "Request"].map((name, i) => ({
    fieldId: randomUUID(),
    name,
    sqlColumn: i ? name.toLowerCase() : "id",
    type: "text",
    required: true,
    unique: i === 0,
    ...(i === 0 && { generated: "record-id" }),
  }));
  const fieldIds = fields.slice(1).map((f) => f.fieldId);
  const definition = {
    formatVersion: 1,
    datasetId: randomUUID(),
    name: list,
    schemaPath: list + "/schema.sql",
    operationsPath: list + "/operations.js",
    tables: [{ tableId, name: list, sqlName: "records", primaryKey: "id", fields }],
    operations: [
      {
        operationId: randomUUID(),
        tableId,
        name: "records.list",
        label: "View records",
        kind: "read",
        access: "owner",
        readOnly: true,
        fieldIds: fields.map((f) => f.fieldId),
      },
      {
        operationId: createOperationId,
        tableId,
        name: "records.create",
        label: "Create record",
        kind: "create",
        access: "link",
        readOnly: false,
        fieldIds,
      },
    ],
  };
  const { revision } = await tool("dohc_dataset", { request: { action: "create", definition } });
  await tool("dohc_dataset", {
    request: {
      action: "createForm",
      datasetPath,
      tableId,
      createOperationId,
      revision: revision.revision,
      revisionSha256: revision.revisionSha256,
      appRoot,
      title: "Ask the garden team",
      fieldIds,
    },
  });
}

let prompt = "";
for await (const part of process.stdin) prompt += part;
assert.match(prompt, /dohc canvas show/);
await client.connect(server);
const reply = (body, canvasTitle) =>
  tool("dohc_reply_to_chat", { threadId, runId, body, canvasTitle });
try {
  assert.match(prompt, /--canvas-title/);
  const canvas = await tool("dohc_read_canvas");
  if (process.argv[2] === "sketch") await sketch(canvas);
  else await form(canvas);
} catch (error) {
  await reply("Fixture failed. " + error.message.slice(0, 1200));
  throw error;
} finally {
  await client.close();
}

async function form(canvas) {
  assert.deepEqual(canvas.references, []);
  const cli = (...args) =>
    execFileSync(process.execPath, [fileURLToPath(new URL("cli/bin/dohc.js", packages)), ...args], {
      encoding: "utf8",
      windowsHide: true,
    });
  assert.ok(cli("canvas", "show", "--json").includes(canvas.folder));
  if (process.argv[2] === "build") {
    assert.match(prompt, /Ask the garden team/);
    await build();
  } else {
    assert.doesNotMatch(prompt, /Ask the garden team/);
    const path = appRoot + "/frontend.js";
    const src = await readFile(path, "utf8");
    const title = (await readFile("headline.txt", "utf8")).trim();
    const content = src.replace("Ask the garden team", title);
    assert.notEqual(src, content);
    await tool("dohc_write_file", {
      path,
      content,
      expectedSha256: createHash("sha256").update(src).digest("hex"),
    });
  }
  const result = await tool("dohc_publish_app", { request: { action: "verifyFrontend", appRoot } });
  assert.equal(result.ok, true, JSON.stringify(result));
  if (process.argv[2] === "build") {
    const prepared = await tool("dohc_publish_app", {
      request: { action: "prepareLocal", appRoot },
    });
    const { approvalId, candidateDigest } = prepared;
    assert.equal(prepared.local, true);
    const opened = await tool("dohc_publish_app", {
      request: { action: "approve", approvalId, candidateDigest },
    });
    assert.equal(opened.local, true);
  }
  const receipts = [];
  for (const path of [appRoot, list]) {
    const { reference } = await tool("dohc_link", { path });
    const placed = await tool("dohc_place_widget", { reference });
    assert.equal(placed.status, "placed");
    assert.equal((await tool("dohc_place_widget", { reference })).status, "already-present");
    receipts.push(placed.link);
  }
  const report = "Verified the form. " + receipts.join(" ");
  if (process.argv[2] === "build") await reply(report, "Garden Requests");
  else cli("chat", "reply", threadId, "--as-agent", "--canvas-title", "Form Revision", report);
}

async function sketch(canvas) {
  const path = canvas.drawing;
  assert.ok(path?.endsWith(".excalidraw"));
  const image = prompt.match(/canvas-[\w-]+\/selection-[\w-]+\.png/i)?.[0];
  const context = prompt.match(/canvas-[\w-]+\/selection-[\w-]+\.json/i)?.[0];
  assert.ok(image && context, "Missing selection attachments");
  assert.ok(image.startsWith(canvas.folder + "/") && context.startsWith(canvas.folder + "/"));
  const picture = await tool("dohc_read_file", { path: image, encoding: "base64" });
  assert.equal(picture.mediaType, "image/png");
  const png = Buffer.from(picture.content, "base64");
  assert.equal(png.subarray(1, 4).toString(), "PNG");
  const snapshot = JSON.parse((await tool("dohc_read_file", { path: context })).content);
  assert.equal(snapshot.drawing, path);
  assert.equal(canvas.widgets.length, 1);
  const [{ id, bounds, reference }] = canvas.widgets;
  // The owner already placed Garden.md from the Library. Reuse that widget.
  const page = await tool("dohc_link", { path: "Garden.md" });
  const existing = await tool("dohc_place_widget", { reference: page.reference });
  assert.equal(existing.status, "already-present");
  assert.equal(existing.widgetId, id);
  assert.deepEqual(snapshot.widgets, [{ number: 1, id, bounds, reference }]);
  assert.ok(!JSON.stringify(snapshot).includes("Bring seedlings"));
  const x = bounds.x + bounds.width,
    y = bounds.y + bounds.height / 2;
  const scene = await tool("dohc_read_drawing", { path, points: true });
  assert.ok(scene.live);
  const label = scene.elements.find((e) => e.text === "Sketch");
  assert.ok(label);
  assert.ok(snapshot.selection.some((e) => e.id === label.id && e.version === label.version));
  assert.ok(!snapshot.selection.some((e) => e.type === "freedraw"), "Included an unrelated stroke");
  const input = {
    path,
    add: [
      {
        id: "next-arrow",
        type: "arrow",
        x,
        y,
        points: [
          [0, 0],
          [label.x + 24 - x, label.y + 66 - y],
        ],
      },
      { id: "next-label", type: "text", text: "Try this?", x: label.x - 49, y: label.y + 119 },
    ],
  };
  const answer = await tool("dohc_edit_drawing", input);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  await reply("I added a possible next step.");
}
