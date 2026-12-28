import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { parseCliResult } from "@dohc/cli/protocol";
import { connectInMemory } from "../src/testTransport";
import type { RecordedCall, RunRecord } from "./case";
import { CASES } from "./cases";
import { seedWorkspace, workspaceFiles } from "./claude";
import { fakeDesktop } from "./desktop";
import { grade } from "./grade";

const path = "Market/Invite.md";
const threadId = "thread-market";
const headline = "Meet under the lanterns";

async function start(id: string) {
  const item = CASES.find((entry) => entry.id === id)!;
  const root = await mkdtemp(join(tmpdir(), "dohc-launch-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await seedWorkspace(root, item);
  const request = fakeDesktop({
    root,
    answers: await item.setupDesktop!(root),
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
  const chat = parseCliResult("chat", await call("dohc_read_chat", { threadId }));
  if (!chat.ok || !("messages" in chat)) throw Error("Expected the market thread");
  const references = [...chat.messages[0]!.body.matchAll(/@\[work:([^\]]+)\]/g)].map((m) => m[1]);
  const canvas = await call("dohc_read_canvas", {});
  expect(canvas?.references).toHaveLength(3);
  const links = await call("dohc_links_work", { references });
  expect(links?.links).toMatchObject([{ open: { path: "Market/Brief.md" } }, { open: { path } }]);
  return {
    chat,
    call,
    calls,
    failures,
    references: canvas.references,
    files: () => workspaceFiles(root),
  };
}

it("posts one poll, visible on reread, without touching the invite", async () => {
  const { call, calls, failures, references } = await start("launch-compare");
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
  expect(
    await failures({ calls: calls.filter((call) => call.tool !== "dohc_links_work") }),
  ).not.toEqual([]);
  expect(
    await failures({
      calls: calls.map((call) =>
        call.args === args ? { ...call, args: { ...args, options: ["Morning", "Evening"] } } : call,
      ),
    }),
  ).not.toEqual([]);
  await call("dohc_links_work", { references });
  expect(await failures()).not.toEqual([]);
  await call("dohc_reply_to_chat", args);
  expect(await failures()).not.toEqual([]);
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
  expect(
    await failures({ calls: calls.filter((call) => call.tool !== "dohc_read_document") }),
  ).not.toEqual([]);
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
