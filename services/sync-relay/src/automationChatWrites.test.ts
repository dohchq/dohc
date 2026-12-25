import type { StoredRun } from "@dohc/automation-executor/automation-run-store";
import { afterEach, describe, expect, it } from "vitest";
import { TokenBucketLimiter } from "@dohc/service-http";
import {
  NoticeNotSentError,
  type AutomationChatMessage,
  type AutomationNotice,
} from "@dohc/automation-executor/automation-chat";
import {
  replicaAutomationChat,
  replicaNoticePoster,
  type ReplicaChatStore,
} from "./automationChatWrites";
import type { SyncRelayStorage } from "./storage";
import { closeTestStorages, inspectDatabase, storagePath, testStorage } from "./testing";

afterEach(closeTestStorages);

const WORKSPACE = "workspace-trip";
const replica = () => ({
  workspaceId: WORKSPACE,
  ownerUserId: "owner",
  signal: new AbortController().signal,
});
const automation = { automationId: "collection:Tasks#tell", name: "Tell the group", depth: 2 };

const unused = async () => {
  throw new Error("A wake writes no message.");
};
const store: ReplicaChatStore = {
  listChannels: unused,
  getChannelWireId: unused,
  startChannelThread: unused,
  getMessage: unused,
  findThreadChannelId: unused,
};

const message = (target: AutomationChatMessage["target"]): AutomationChatMessage => ({
  target,
  effectId: "claim/hash/0/wake",
  messageId: "message-auto-1",
  threadId: "thread-auto-1",
  automation,
  body: "Packed.",
});

const savedRun = (): StoredRun => ({
  durableEffects: 0,
  version: 13,
  rules: null,
  collections: [],
  undoCalls: [],
  undoCovers: [],
  claimId: "claim",
  automationId: automation.automationId,
  definitionHash: "hash",
  keySeed: "hash",
  startedAtMs: 10_000,
  finishedAtMs: 10_000,
  steps: [],
  applied: [],
  created: [],
  replans: [],
  undoRequests: [],
  readableFields: null,
  superseded: false,
  undo: null,
  undoKept: [],
  settled: true,
  outcome: { state: "done" },
});
const runStore = { supersedeWake: async () => undefined };

describe("an automation's messages on this server", () => {
  it("requires the executor's checked recipient before queueing a personal wake", async () => {
    const storage = await testStorage();
    storage.workspaces.claim({ workspaceId: WORKSPACE, ownerUserId: "owner", createdAtMs: 1 });
    const chat = replicaAutomationChat({
      runStore,
      storage,
      nowMs: () => 10_000,
      replica: replica(),
      store,
      ownerName: async () => "Ice",
    });
    const send = (wakeFor?: string) =>
      chat.write(new AbortController().signal, message({ kind: "agent" }), {
        ...savedRun(),
        wakeFor,
      });
    await expect(send()).rejects.toThrow("workspace owner");
    await expect(send("guest")).rejects.toThrow("workspace owner");
    await send("owner");
    expect(
      storage.readNoticeChanges({
        recipientUserId: "owner",
        cursor: null,
        limit: 10,
        nowMs: 10_000,
      }).notices,
    ).toMatchObject([{ wake: { ...automation, body: "Packed." } }]);
  });
});

describe("an automation's notices on this server", () => {
  let clock = 10_000;
  async function relay() {
    const storage = await testStorage();
    storage.workspaces.claim({ workspaceId: WORKSPACE, ownerUserId: "owner", createdAtMs: clock });
    return storage;
  }
  function share(storage: SyncRelayStorage, recipientUserId: string, paths: string[]) {
    storage.createShare({
      share: {
        shareId: `share-${recipientUserId}`,
        workspaceId: WORKSPACE,
        granterUserId: "owner",
        selectorJson: JSON.stringify({ paths, versionId: null }),
        createdAtMs: clock,
      },
      grant: {
        grantId: `grant-${recipientUserId}`,
        shareId: `share-${recipientUserId}`,
        principalKind: "user",
        principalUserId: recipientUserId,
        principalEmail: null,
        access: "view",
        generation: 1,
        status: "active",
        createdAtMs: clock,
        revokedAtMs: null,
        parentGrantId: null,
      },
    });
    const db = inspectDatabase(storagePath(storage));
    db.prepare("DELETE FROM sync_relay_share_notice_deliveries WHERE grant_id = ?").run(
      `grant-${recipientUserId}`,
    );
    db.close();
  }
  const notice = (recipientUserId: string, noticeId = "automation-notify:1"): AutomationNotice => ({
    noticeId,
    kind: "automation-notify",
    title: "Packed",
    body: "The car is packed.",
    target: { path: "Tasks/one.md", automation: "collection:Tasks#tell", run: "run-1" },
    recipientUserId,
  });
  const poster = (storage: SyncRelayStorage, limiter = new TokenBucketLimiter(10, 1, 100)) =>
    replicaNoticePoster({
      replica: replica(),
      storage,
      noticeLimiter: limiter,
      ownerName: async () => "Ice",
      nowMs: () => clock,
    });
  const received = (storage: SyncRelayStorage, userId: string) =>
    storage.readNoticeChanges({ recipientUserId: userId, cursor: null, limit: 50, nowMs: clock })
      .notices;

  it("sends a notice from the owner to a person who can read what it points to, once", async () => {
    const storage = await relay();
    share(storage, "ana", ["Tasks"]);
    const post = poster(storage);
    await post(notice("ana"), new AbortController().signal);
    await post(notice("ana"), new AbortController().signal);
    expect(received(storage, "ana")).toEqual([
      expect.objectContaining({
        kind: "automation-notify",
        title: "Packed",
        senderUserId: "owner",
        senderLabel: "Ice",
        target: { path: "Tasks/one.md", automation: "collection:Tasks#tell", run: "run-1" },
      }),
    ]);
  });

  it("does not notify a person who cannot read what it points to", async () => {
    const storage = await relay();
    share(storage, "ana", ["Budget"]);
    await expect(poster(storage)(notice("ana"), new AbortController().signal)).rejects.toEqual(
      new NoticeNotSentError("This person can't open what the notice points to."),
    );
    expect(received(storage, "ana")).toEqual([]);
  });
});
