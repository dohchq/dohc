import { expect, it } from "vitest";
import type { ChatMessage } from "@dohc/workspace-contracts/engine";
import type { WriteCommand } from "./accountChatWrites";
import { resolveWakeTargets, type WakeSources } from "./chatWakes";
import type { ChatRunner } from "./storage/chatWakes";

const runner = (
  installId: string,
  agentId: string,
  displayName: string,
  handle: string,
  memory = false,
): ChatRunner => ({
  installId,
  computerLabel: installId,
  agentId,
  handle,
  displayName,
  enabled: true,
  memory,
});
const agentMessage = (id: string, displayName: string, authorAgentId = "default"): ChatMessage => ({
  id,
  workspaceId: "trip",
  threadId: "thread-1",
  author: { kind: "agent", displayName },
  authorUserId: "ana",
  authorAgentId,
  body: "Done.",
  createdAtMs: 1,
  attachments: [],
});
const sources = (
  runners: ChatRunner[],
  messages: ChatMessage[] = [],
  dm: Pick<WakeSources, "dmAgent" | "latest"> = {
    dmAgent: async () => null,
    latest: async () => ({ complete: true, message: null }),
  },
): WakeSources => ({
  runners,
  message: async (messageId) => messages.find((message) => message.id === messageId) ?? null,
  thread: async (threadId) => ({
    id: threadId,
    workspaceId: "trip",
    title: "Post",
    createdAtMs: 1,
    updatedAtMs: 1,
    lane: "posts",
    channelId: "group",
  }),
  opening: async () => null,
  ...dm,
});
const reply = (body: string, parentMessageId?: string): WriteCommand => ({
  kind: "reply",
  threadId: "thread-1",
  messageId: "reply-1",
  body,
  ...(parentMessageId === undefined ? {} : { parentMessageId }),
});

it("wakes only the computers whose agent remembers, for a mention and for the agent it answers", async () => {
  const installs = (wakes: Awaited<ReturnType<typeof resolveWakeTargets>>) =>
    wakes.targets.map((target) => [
      target.target,
      target.candidates.map((candidate) => candidate.installId),
    ]);
  const mixed = [
    runner("mac", "default", "Nova", "nova", true),
    runner("laptop", "default", "Nova", "nova"),
  ];
  expect(installs(await resolveWakeTargets(sources(mixed), "ana", reply("@nova hi")))).toEqual([
    ["mention:nova", ["mac"]],
  ]);
  const plain = [
    runner("mac", "default", "Nova", "nova"),
    runner("laptop", "default", "Nova", "nova"),
  ];
  expect(installs(await resolveWakeTargets(sources(plain), "ana", reply("@nova hi")))).toEqual([
    ["mention:nova", ["mac", "laptop"]],
  ]);

  const answered = [agentMessage("message-nova", "Nova")];
  expect(
    await resolveWakeTargets(sources(mixed, answered), "ana", reply("thanks", "message-nova")),
  ).toMatchObject({ targets: [{ target: "implicit:mac:default" }], unmatched: false });
  for (const runners of [plain, mixed.map((each) => ({ ...each, memory: true }))])
    expect(
      await resolveWakeTargets(sources(runners, answered), "ana", reply("thanks", "message-nova")),
    ).toEqual({ targets: [], unmatched: true });

  const apart = [
    runner("mac", "default", "Nova", "nova", true),
    runner("laptop", "nova-2", "Nova", "nova"),
  ];
  expect(
    installs(
      await resolveWakeTargets(
        sources(apart, [agentMessage("message-laptop", "Nova", "nova-2")]),
        "ana",
        reply("@nova go on", "message-laptop"),
      ),
    ),
  ).toEqual([["mention:nova", ["mac"]]]);
});
