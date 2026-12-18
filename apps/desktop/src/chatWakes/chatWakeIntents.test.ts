import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTestScratch } from "../workspaces/testTemp";
import {
  createChatWakeIntents,
  ChatWakeIntentsUnreadableError,
  type ChatWakeIntent,
} from "./chatWakeIntents";

const intent: ChatWakeIntent = {
  account: "https://dohc.test#https://relay.test#ana",
  userId: "ana",
  installId: "mac",
  wakeId: `wake-${"a".repeat(32)}`,
  generation: 1,
  workspaceId: "ws",
  threadId: "t1",
  messageId: "m1",
  prerequisiteMessageId: null,
  candidate: { installId: "mac", agentId: "default", label: "Mac", matched: { handle: "claude" } },
  phase: "claim-pending",
};

const scratchFile = async () =>
  join(await createTestScratch("chat-wake-intents-"), "state", "chat-wakes.json");

describe("saved chat wakes", () => {
  it("keeps no credentials or message text: a row with another field can't be read", async () => {
    const file = await scratchFile();
    await createChatWakeIntents(file).save(intent);
    const text = JSON.stringify([{ ...intent, body: "hello" }]);
    await writeFile(file, text);
    const intents = createChatWakeIntents(file);
    await expect(intents.list()).rejects.toBeInstanceOf(ChatWakeIntentsUnreadableError);
    await expect(intents.save(intent)).rejects.toBeInstanceOf(ChatWakeIntentsUnreadableError);
    expect(await readFile(file, "utf8")).toBe(text);
  });

  it("never replaces a corrupt file with an empty list", async () => {
    const file = await scratchFile();
    await createChatWakeIntents(file).save(intent);
    await writeFile(file, "{broken");
    const intents = createChatWakeIntents(file);
    await expect(intents.remove(intent)).rejects.toBeInstanceOf(ChatWakeIntentsUnreadableError);
    await expect(intents.save(intent)).rejects.toBeInstanceOf(ChatWakeIntentsUnreadableError);
    expect(await readFile(file, "utf8")).toBe("{broken");
  });
});
