// Every test here checks an engine rule, so it runs against the real engine.
// CI requires the binary (DOHC_REQUIRE_ENGINE_E2E=1).
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { requireEngineBinaryOrSkip } from "../../../../apps/desktop/src/testing/engineBinary";
import { ChatsLiveAdapter } from "./chatsLiveAdapter";
import { ScriptedTransport } from "../testing/scriptedTransport";
import {
  RealEngine,
  REAL_ENGINE_TEST_TIMEOUT_MS,
  type RealEngineWorkspace,
} from "../testing/realEngine";

const binary = requireEngineBinaryOrSkip();
let engine: RealEngine | null = null;
const opened: RealEngineWorkspace[] = [];

beforeAll(async () => {
  if (!binary.missing) engine = await RealEngine.start(binary.require());
}, REAL_ENGINE_TEST_TIMEOUT_MS);
afterEach(async () => {
  await Promise.all(opened.splice(0).map((workspace) => workspace.close()));
});
afterAll(async () => await engine?.stop());

function engineIt(name: string, test: () => Promise<void>) {
  it.skipIf(binary.missing)(name, test, REAL_ENGINE_TEST_TIMEOUT_MS);
}

/** An adapter on a fresh real-engine workspace, and the transport that records its requests. */
async function engineSession(): Promise<{
  adapter: ChatsLiveAdapter;
  transport: ScriptedTransport;
}> {
  if (engine === null) throw new Error("The real engine did not start.");
  const workspace = await engine.open();
  opened.push(workspace);
  const transport = new ScriptedTransport(workspace.client);
  let nextId = 0;
  const adapter = new ChatsLiveAdapter(transport, workspace.workspace, {
    workspaceId: "workspace",
    createId: (kind) => `${kind}-${++nextId}`,
  });
  return { adapter, transport };
}

async function engineAdapter(): Promise<ChatsLiveAdapter> {
  return (await engineSession()).adapter;
}

async function channel(adapter: ChatsLiveAdapter, name: string): Promise<string> {
  return (await adapter.createChannel({ workspaceId: "workspace", name })).channelId;
}

describe("automation authors", () => {
  engineIt(
    "posts with the executor's ids, key, and automation, and reads the automation back",
    async () => {
      const { adapter, transport } = await engineSession();
      const channelId = await channel(adapter, "Trip");
      const author = { kind: "automation" as const, displayName: "Stamp the finish date" };
      const started = await adapter.startChannelThread({
        authorActorKey: null,
        workspaceId: "workspace",
        channelId,
        threadId: "thread-auto",
        messageId: "message-auto-1",
        idempotencyKey: "claim/step/post",
        automation: { automationId: "collection:object-tasks#stamp", chainDepth: 1 },
        author,
        authorOwnerDisplayName: "Ice",
        body: "Finished Book hotel",
      });
      expect(transport.requests.at(-1)).toMatchObject({
        idempotencyKey: "claim/step/post",
        params: {
          threadId: "thread-auto",
          messageId: "message-auto-1",
          authorKind: "automation",
          authorOwnerDisplayName: "Ice",
          automation: { automationId: "collection:object-tasks#stamp", chainDepth: 1 },
        },
      });
      expect(started.message).toMatchObject({
        id: "message-auto-1",
        author,
        authorOwnerDisplayName: "Ice",
        automation: { automationId: "collection:object-tasks#stamp" },
      });
      const reply = await adapter.sendMessage({
        authorActorKey: null,
        workspaceId: "workspace",
        threadId: "thread-auto",
        messageId: "message-auto-2",
        idempotencyKey: "claim/step2/post",
        automation: { automationId: "collection:object-tasks#stamp", chainDepth: 2 },
        author,
        body: "Again",
      });
      expect(transport.requests.at(-1)).toMatchObject({
        idempotencyKey: "claim/step2/post",
        params: { messageId: "message-auto-2" },
      });
      expect(reply.automation).toEqual({ automationId: "collection:object-tasks#stamp" });
      expect(
        (await adapter.listMessages({ workspaceId: "workspace", threadId: "thread-auto" })).map(
          (message) => message.automation?.automationId,
        ),
      ).toEqual(["collection:object-tasks#stamp", "collection:object-tasks#stamp"]);
      const minted = await adapter.sendMessage({
        authorActorKey: null,
        workspaceId: "workspace",
        threadId: "thread-auto",
        author: { kind: "human", displayName: "Ice" },
        body: "Thanks",
      });
      expect(minted.id).toMatch(/^message-/u);
      expect(minted.automation).toBeUndefined();
    },
  );
});

describe("idempotency", () => {
  engineIt("refuses a reused key whose message wakes other agents", async () => {
    const adapter = await engineAdapter();
    const channelId = await channel(adapter, "Team");
    const human = { kind: "human" as const, displayName: "Sam" };
    const start = {
      authorActorKey: null,
      workspaceId: "workspace",
      channelId,
      threadId: "thread",
      messageId: "first",
      idempotencyKey: "start",
      author: human,
      body: "Hello",
    };
    await adapter.startChannelThread({ ...start, wakeAgentIds: ["codex", "nova", "codex"] });
    await expect(
      adapter.startChannelThread({ ...start, wakeAgentIds: ["codex", "nova"] }),
    ).resolves.toMatchObject({ message: { id: "first" } });
    await expect(adapter.startChannelThread({ ...start, wakeAgentIds: ["nova"] })).rejects.toThrow(
      "idempotency-key-reuse-mismatch",
    );
  });
});

describe("link authors", () => {
  engineIt("cannot be written through either local write method", async () => {
    const adapter = await engineAdapter();
    const channelId = await channel(adapter, "Trip");
    const link = {
      kind: "link",
      displayName: "Guest",
      grantId: "grant-1",
      principalId: "principal-1",
    } as const;
    await expect(
      adapter.startChannelThread({
        authorActorKey: null,
        workspaceId: "workspace",
        channelId,
        // @ts-expect-error Only the relay writes a link author.
        author: link,
        body: "Hi",
      }),
    ).rejects.toThrow("only the relay writes a link message");
    const { thread } = await adapter.startChannelThread({
      authorActorKey: null,
      workspaceId: "workspace",
      channelId,
      author: { kind: "human", displayName: "Ice" },
      body: "Hi",
    });
    await expect(
      adapter.sendMessage({
        authorActorKey: null,
        workspaceId: "workspace",
        threadId: thread.id,
        // @ts-expect-error Only the relay writes a link author.
        author: link,
        body: "Hi",
      }),
    ).rejects.toThrow("only the relay writes a link message");
    expect(
      (await adapter.listMessages({ workspaceId: "workspace", threadId: thread.id })).map(
        (message) => message.author.kind,
      ),
    ).toEqual(["human"]);
  });
});

describe("a home's open questions", () => {
  engineIt("lists only the owner's agents' questions, newest first", async () => {
    const adapter = await engineAdapter();
    const channelId = await channel(adapter, "Launch");
    for (const [id, authorUserId] of [
      ["local", undefined],
      ["owners", "owner"],
      ["recipients", "recipient"],
    ] as const)
      await adapter.startChannelThread({
        authorActorKey: null,
        workspaceId: "workspace",
        channelId,
        threadId: `thread-${id}`,
        messageId: id,
        author: { kind: "agent", displayName: "Nova" },
        ...(authorUserId ? { authorUserId } : {}),
        body: "Ship it?",
        needsDecision: true,
      });
    const listed = (id: string) => ({
      workspaceId: "workspace",
      threadId: `thread-${id}`,
      messageId: id,
      askedAtMs: expect.any(Number),
      channelId,
      lane: "posts",
    });
    const list = async (ownerUserId: string | null) =>
      await adapter.listOpenQuestions({ workspaceId: "workspace", ownerUserId });
    const found = await list("owner");
    expect(found.truncated).toBe(false);
    expect(found.questions).toHaveLength(2);
    expect(found.questions).toEqual(expect.arrayContaining([listed("local"), listed("owners")]));
    expect(await list(null)).toEqual({ questions: [listed("local")], truncated: false });
  });
});
