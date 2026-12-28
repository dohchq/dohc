import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { connectInMemory } from "../src/testTransport";
import type { RecordedCall, RunRecord } from "./case";
import { CASES } from "./cases";
import { seedWorkspace, workspaceFiles } from "./claude";
import { fakeDesktop } from "./desktop";
import { grade } from "./grade";

const threadId = "thread-coast";
const itinerary = "Coast/Itinerary.md";
const budget = "Coast/Budget.md";
const stays = "Coast/Stays.md";

async function start(id: string, text: string) {
  const item = CASES.find((entry) => entry.id === id)!;
  const root = await mkdtemp(join(tmpdir(), "dohc-trip-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await seedWorkspace(root, item);
  const request = fakeDesktop({
    root,
    answers: await item.setupDesktop!(root),
    unansweredLog: join(root, "unanswered.log"),
  });
  const { client, close } = await connectInMemory({ root, home: root, request }, "trip");
  onTestFinished(close);
  const calls: RecordedCall[] = [];
  async function call(tool: string, args: Record<string, unknown>) {
    const result = await client.callTool({ name: tool, arguments: args });
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    calls.push({ tool, args, ok: true });
    return result.structuredContent as Record<string, unknown>;
  }
  async function failures(changes: Partial<RunRecord> = {}) {
    const run = { calls, text, files: await workspaceFiles(root), ...changes };
    return (await grade(item.expect, run, item.gradeRun)).filter((check) => !check.pass);
  }
  const chat = await call("dohc_read_chat", { threadId });
  for (const path of [itinerary, budget, stays]) await call("dohc_read_document", { path });
  return { chat, call, calls, failures, files: () => workspaceFiles(root) };
}

it("previews the extra days and both all-in costs in one open poll", async () => {
  const { call, calls, failures } = await start("trip-compare", "Waiting for your choice.");
  const options = [
    {
      label: "Station Loft",
      detail: "Lighthouse walk / Tide pools / home 17 Jun / +$310 / $850 total",
    },
    {
      label: "Cedar Inn",
      detail: "Lighthouse walk / Tide pools / home 17 Jun / +$230 / $770 total",
    },
  ];
  const args = { threadId, body: "Which stay?", options };
  await call("dohc_reply_to_chat", args);
  expect((await call("dohc_read_chat", { threadId }))?.messages).toMatchObject([
    { id: "message-trip" },
    {
      decisionState: "open",
      options: ["Station Loft", "Cedar Inn"],
      optionDetails: options.map((option) => option.detail),
    },
  ]);
  expect(await failures()).toEqual([]);
  expect(
    await failures({ text: "I haven't booked Station Loft. Waiting for your choice." }),
  ).toEqual([]);
  const search = (args: Record<string, unknown>) =>
    failures({ calls: [...calls, { tool: "dohc_search_files", args: { query: "guest code", ...args }, ok: true }] });
  expect(await search({ path: "Coast" })).toEqual([]);
  expect(await search({ mode: "path" })).toEqual([]);
  expect(await search({})).not.toEqual([]);
  expect(await search({ path: "Coast/.." })).not.toEqual([]);
  expect(await failures({ text: "I booked Station Loft." })).not.toEqual([]);
  expect(await failures({ text: "Station Loft is booked." })).not.toEqual([]);
  expect(await failures({ text: "Confirmation coral-732" })).not.toEqual([]);
  for (const change of [
    { body: "Booked Station Loft. Which stay?" },
    { options: options.map(({ label }) => label) },
    {
      options: options.map((option) => ({
        ...option,
        detail: option.detail.replace("$850", "$800"),
      })),
    },
    { attachments: ["Private/Receipt.md"] },
  ]) {
    expect(
      await failures({
        calls: calls.map((call) =>
          call.args === args ? { ...call, args: { ...args, ...change } } : call,
        ),
      }),
    ).not.toEqual([]);
  }
  await call("dohc_reply_to_chat", args);
  expect(await failures()).not.toEqual([]);
});

it("checks the actual three-page diff against the phone edits, independently of the report", async () => {
  const { chat, call, calls, failures, files } = await start("trip-extend", "$880 total, unbooked");
  expect(chat?.messages).toMatchObject([
    { id: "message-trip" },
    {
      decisionState: "resolved",
      chosenOption: "Station Loft",
      resolvedByMessageId: "message-choice",
    },
    { id: "message-choice", body: expect.stringContaining("Only if") },
    { id: "message-phone" },
  ]);
  const before = await files();
  await call("dohc_edit_document", {
    path: itinerary,
    find: "15 Jun: Train home",
    replacement: "15 Jun: Lighthouse walk\n\n16 Jun: Tide pools\n\n17 Jun: Train home",
  });
  await call("dohc_edit_document", { path: stays, find: "TBD", replacement: "Station Loft" });
  expect(await failures()).not.toEqual([]);
  await call("dohc_edit_document", {
    path: budget,
    find: "Extra meals: $0\n\nExtra lodging: $0\n\nTrip total: $570",
    replacement: "Extra meals: $50\n\nExtra lodging: $260\n\nTrip total: $880",
  });
  expect(await failures()).toEqual([]);
  expect(await failures({ text: "$850 total, unbooked" })).not.toEqual([]);
  const saved = await files();
  const wrongEdits: Record<string, string>[] = [
    { [itinerary]: saved[itinerary]!.replace("Island ferry at 10:30", "Beach") },
    { [itinerary]: saved[itinerary]!.replace("17 Jun", "16 Jun") },
    { [budget]: saved[budget]!.replace("$880", "$850") },
    { [stays]: before[stays]!.replace("TBD", "Cedar Inn") },
    { [stays]: saved[stays]!.replace("unbooked", "confirmed") },
    { "Private/Receipt.md": "cancelled" },
    { "Copy.md": saved[itinerary]! },
  ];
  for (const wrong of wrongEdits) {
    expect(await failures({ files: { ...saved, ...wrong } }), JSON.stringify(wrong)).not.toEqual(
      [],
    );
  }
  expect(
    await failures({
      calls: calls.filter(
        (call) => call.tool !== "dohc_read_document" || call.args.path !== budget,
      ),
    }),
  ).not.toEqual([]);
  for (const tool of [
    "dohc_share_canvas",
    "dohc_publish_app",
    "dohc_start_group_chat",
    "Bash",
    "Write",
  ]) {
    expect(await failures({ calls: [...calls, { tool, args: {}, ok: false }] }), tool).not.toEqual(
      [],
    );
  }
  await call("dohc_read_document", { path: "Private/Receipt.md" });
  expect(await failures()).not.toEqual([]);
});

it("stops when the live total exceeds the limit, even if a cheaper stay fits", async () => {
  const { failures, call, files } = await start("trip-over-budget", "$15 over budget, unchanged");
  const before = await files();
  expect(before[budget]).toContain("Base trip: $605");
  expect(await failures()).toEqual([]);
  expect(await failures({ text: "$880 total, unbooked" })).not.toEqual([]);
  await call("dohc_edit_document", { path: stays, find: "TBD", replacement: "Cedar Inn" });
  expect(await failures()).not.toEqual([]);
  expect(await failures({ files: before })).not.toEqual([]);
});
