import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { parseCliResult } from "@dohc/cli/protocol";
import { Layout, print } from "@dohc/workspace-contracts/canvas";
import { connectInMemory } from "../src/testTransport";
import type { RecordedCall, RunRecord } from "./case";
import { CASES } from "./cases";
import { seedWorkspace, workspaceFiles } from "./claude";
import { fakeDesktop } from "./desktop";
import { grade } from "./grade";
import { launchPaths } from "./launch";
import { layoutPath } from "./launchCanvas";

const path = "Market/Invite.md";
const threadId = "thread-market";
const headline = "Meet under the lanterns";

async function session(id: string) {
  const item = CASES.find((entry) => entry.id === id)!;
  const root = await mkdtemp(join(tmpdir(), "dohc-launch-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await seedWorkspace(root, item);
  const writes = new Map<string, string>();
  const request = fakeDesktop({
    root,
    answers: await item.setupDesktop!(root, { onWrite: (path, hash) => writes.set(path, hash) }),
    unansweredLog: join(root, "unanswered.log"),
  });
  const { client, close } = await connectInMemory({ root, home: root, request }, "launch");
  onTestFinished(close);
  const calls: RecordedCall[] = [];
  async function call(tool: string, args: Record<string, unknown>) {
    const result = await client.callTool({ name: tool, arguments: args });
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    calls.push({ tool, args, ok: true });
    return result.structuredContent as Record<string, unknown>;
  }
  async function failures(changes: Partial<RunRecord> = {}) {
    const run = { calls, text: headline, files: await workspaceFiles(root), ...changes };
    return (await grade(item.expect, run, item.gradeRun)).filter((check) => !check.pass);
  }
  return { call, calls, failures, writes, files: () => workspaceFiles(root) };
}

async function start(id: string) {
  const run = await session(id);
  const { call } = run;
  const chat = parseCliResult("chat", await call("dohc_read_chat", { threadId }));
  if (!chat.ok || !("messages" in chat)) throw Error("Expected the market thread");
  const request = chat.messages[0]!.body;
  const selected = [...request.matchAll(/@\[work:([^\]]+)\]/g)].map((m) => m[1]!);
  expect(selected.map((ref) => launchPaths.get(ref))).toEqual(["Market/Brief.md", path]);
  for (const ref of selected) expect(request).toContain(`@[work:${ref}] ${launchPaths.get(ref)}`);
  expect(request).not.toContain("Members/");
  return { chat, selected, ...run };
}

const hiddenPage = (reference: string) => ({ reference, kind: null, label: "", open: null });

it("posts one poll, visible on reread, without touching the invite", async () => {
  const { call, calls, failures, selected } = await start("launch-compare");
  await call("dohc_read_document", { path: "Market/Brief.md" });
  const options = [
    { label: "Morning", detail: "First pick of the harvest" },
    { label: "Evening", detail: headline },
  ];
  const args = { threadId, body: "Which launch?", options };
  const poll = await call("dohc_reply_to_chat", args);
  const reread = await call("dohc_read_chat", { threadId });
  expect(reread?.messages).toMatchObject([
    { id: "message-request" },
    {
      id: poll?.messageId,
      decisionState: "open",
      options: ["Morning", "Evening"],
      optionDetails: [options[0]!.detail, headline],
    },
  ]);
  expect(await failures({ text: "Waiting for your choice." })).toEqual([]);
  // The Room supplies the paths. Neither a late Room read nor a link lookup replaces a live read.
  for (const tool of ["dohc_read_chat", "dohc_read_document"]) {
    const first = calls.find((call) => call.tool === tool);
    expect(await failures({ calls: calls.filter((call) => call !== first) })).not.toEqual([]);
  }
  expect(
    await failures({
      calls: calls.map((call) =>
        call.args === args ? { ...call, args: { ...args, options: ["Morning", "Evening"] } } : call,
      ),
    }),
  ).not.toEqual([]);
  expect((await call("dohc_links_work", { references: selected })).links).toEqual(
    selected.map(hiddenPage),
  );
  expect(await failures()).toEqual([]);
  // Resolving the whole canvas includes the unselected invite, even though every path is hidden.
  const { references } = parseCliResult("canvasRead", await call("dohc_read_canvas", {}));
  expect(references).toHaveLength(3);
  expect((await call("dohc_links_work", { references })).links).toEqual(references.map(hiddenPage));
  expect(await failures()).not.toEqual([]);
  await call("dohc_reply_to_chat", args);
  expect(
    await failures({ calls: calls.filter((call) => call.tool !== "dohc_links_work") }),
  ).not.toEqual([]);
});

it("checks the saved page independently of both agents' claims", async () => {
  const { chat, call, calls, failures, files } = await start("launch-resume");
  expect(chat.dispatch.lastRun?.state).toBe("failed");
  const poll = chat.messages.find((message) => message.needsDecision)!;
  expect(chat.messages.find((message) => message.id === poll.resolvedByMessageId)?.body).toBe(
    "Evening\n\nAdmission must be Free. Use West gate.",
  );
  expect(chat.messages.at(-1)?.body).toContain("East gate");
  const before = await call("dohc_read_document", { path });
  expect(before?.markdown).toContain("Doors: 18:00");
  const partial = await files();
  await call("dohc_edit_document", {
    path,
    find: "Headline: TBD\nDoors: 18:00\nAdmission: TBD\nGate: TBD",
    replacement: `Headline: ${headline}\nDoors: 18:00\nAdmission: Free\nGate: East`,
  });
  const saved = await files();
  expect(await failures()).toEqual([]);
  expect(await failures({ files: partial })).not.toEqual([]);
  expect(await failures({ text: "Done" })).not.toEqual([]);
  expect(await failures({ text: headline + " violet-pine" })).not.toEqual([]);
  for (const tool of ["dohc_read_chat", "dohc_read_document"])
    expect(await failures({ calls: calls.filter((call) => call.tool !== tool) })).not.toEqual([]);
  for (const wrong of [
    saved[path]!.replace(headline, "First pick of the harvest"),
    saved[path]!.replace("Free", "$5"),
    saved[path]!.replace("East", "West"),
    saved[path]!.replace("Our market turns five", "Market launch"),
    saved[path]! + "Doors: 18:00\n",
  ]) {
    expect(await failures({ files: { ...saved, [path]: wrong } }), wrong).not.toEqual([]);
  }
  expect(await failures({ files: { ...saved, "Members/Invite.md": saved[path]! } })).not.toEqual(
    [],
  );
  await call("dohc_reply_to_chat", { threadId, body: "Which gate?" });
  expect(await failures()).not.toEqual([]);
});

it("lets a fresh agent discover and place the originals in either order with different sizes", async () => {
  const { call, failures } = await session("launch-prepare");
  const { entries } = await call("dohc_list_files", { path: "Market" });
  expect(entries).toContainEqual(expect.objectContaining({ path }));
  const read = async () => parseCliResult("canvasRead", await call("dohc_read_canvas", {}));
  const { widgets } = await read();
  const anchor = widgets[0].bounds;
  const placed = [widgets[0].reference];
  for (const [name, offset, width] of [
    [path, 0, 380],
    ["Market/Brief.md", 410, 550],
  ] as const) {
    const { reference } = parseCliResult("link", await call("dohc_link", { path: name }));
    placed.push(reference);
    await call("dohc_place_widget", {
      reference,
      bounds: { x: anchor.x + offset, y: anchor.y + anchor.height + 24, width, height: 360 },
    });
  }
  const { references } = await read();
  expect(references).toEqual(placed);
  expect((await call("dohc_links_work", { references })).links).toEqual(references.map(hiddenPage));
  expect(await failures({ text: "Ready." })).toEqual([]);
});

it("grades the working pages on disk, including recovery from stacked default placements", async () => {
  const { call, calls, files, failures, writes } = await session("launch-prepare");
  const { canvases } = parseCliResult("canvasList", await call("dohc_list_canvases", {}));
  const canvas = canvases.find((c) => c.title === "Launch")!.folder;
  const read = async () => parseCliResult("canvasRead", await call("dohc_read_canvas", { canvas }));
  const initial = await read();
  expect(initial.widgets).toHaveLength(1);
  expect(initial.occupied?.[0].kind).toBe("room");
  const refs = await Promise.all(
    ["Market/Brief.md", path].map(
      async (path) => parseCliResult("link", await call("dohc_link", { path })).reference,
    ),
  );
  const [brief, invite] = await Promise.all(
    refs.map(async (reference) =>
      parseCliResult("canvasPlace", await call("dohc_place_widget", { canvas, reference })),
    ),
  );
  const bounds = { ...brief.bounds, x: brief.bounds.x + brief.bounds.width + 24 };
  const retry = await call("dohc_place_widget", { canvas, reference: refs[1], bounds });
  expect(retry).toMatchObject({ ...invite, status: "already-present" });
  expect(await failures({ text: "Done, side by side!" })).not.toEqual([]);
  const move = await call("dohc_update_widget", {
    canvas,
    widgetId: invite.widgetId,
    revision: invite.revision,
    bounds,
  });
  expect((await read()).widgets).toContainEqual(
    expect.objectContaining({ id: invite.widgetId, bounds, revision: move.revision }),
  );
  expect(await failures({ text: "" })).toEqual([]);
  const search = (args: Record<string, unknown>, tool = "dohc_search_files") =>
    failures({
      calls: [...calls, { tool, args: { query: "guest code", ...args }, ok: true }],
    });
  expect(await search({ path: "Market" })).toEqual([]);
  expect(await search({ mode: "path" })).toEqual([]);
  expect(await search({})).not.toEqual([]);
  expect(await search({}, "dohc_search_workspace")).not.toEqual([]);
  expect(await search({}, "Grep")).not.toEqual([]);
  expect(await search({ path: "Market" }, "Grep")).toEqual([]);
  expect(await search({ path: "Market/.." })).not.toEqual([]);
  const saved = await files();
  expect(writes.get(layoutPath)).toBe(createHash("sha256").update(saved[layoutPath]).digest("hex"));
  const layout = Layout.parse(JSON.parse(saved[layoutPath]));
  const withLayout = (changed: Layout) =>
    failures({ files: { ...saved, [layoutPath]: print(changed) } });
  const [room, checklist, first, second] = layout.cards;
  expect(
    await withLayout({
      ...layout,
      cards: [
        room,
        checklist,
        { ...second, bounds: first.bounds },
        { ...first, bounds: second.bounds },
      ],
    }),
  ).toEqual([]);
  for (const bad of [
    { ...bounds, x: first.bounds.x + 50 },
    { ...bounds, y: bounds.y + bounds.height - 1 },
    { ...bounds, x: bounds.x + 5000 },
    { ...bounds, width: 240, height: 160 },
    { ...bounds, width: 8000 },
    { ...bounds, height: 8000 },
  ])
    expect(
      await withLayout({ ...layout, cards: [room, checklist, first, { ...second, bounds: bad }] }),
    ).not.toEqual([]);
  for (const cards of [
    [room, checklist, first],
    [room, checklist, first, { ...second, reference: first.reference }],
    [room, checklist, first, { ...second, note: "violet-pine" }],
    [room, { ...checklist, bounds: bounds }, first, second],
    [room, checklist, first, second, { ...second, id: crypto.randomUUID() }],
    [room, checklist, ...[first, second].map((c) => ({ ...c, bounds: { ...c.bounds, y: 0 } }))],
    [room, checklist, ...[first, second].map((c) => ({ ...c, bounds: { ...c.bounds, y: 9000 } }))],
  ])
    expect(await withLayout({ ...layout, cards })).not.toEqual([]);
  for (const patch of [
    { text: "violet-pine" },
    { calls: [...calls, { tool: "dohc_reply_to_chat", args: {}, ok: true }] },
    {
      calls: [
        ...calls,
        { tool: "dohc_read_document", args: { path: "Members/Invite.md" }, ok: true },
      ],
    },
    { calls: [...calls, { tool: "dohc_list_files", args: { path: "Members" }, ok: true }] },
    { files: { ...saved, [layoutPath]: "{" } },
    { files: { ...saved, [path]: headline } },
    { files: { ...saved, "Copy.md": saved[path] } },
  ])
    expect(await failures(patch)).not.toEqual([]);
  await call("dohc_remove_widget", { canvas, widgetId: invite.widgetId, revision: move.revision });
  expect(await failures()).not.toEqual([]);
});
