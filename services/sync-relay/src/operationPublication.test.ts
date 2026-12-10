import { afterEach, describe, expect, it, vi } from "vitest";
import {
  decodeOrdinaryPublicationState,
  type JsonValue,
  type Request,
} from "@dohc/workspace-engine-client";
import { type EngineClient } from "@dohc/workspace-engine-client/daemon";
import {
  COULD_NOT_SEND,
  WORKSPACE_CHANGED,
  publishOnce,
  publishOperation,
  settleOperations,
  type PublicationCommand,
  type PublicationCopy,
  type PublicationStage,
  type ReceiptReader,
} from "./operationPublication";
import { publicationStages, type AuthorSnapshot, type WriteCommand } from "./accountChatWrites";
import type { SyncRelayStorage } from "./storage";
import { type OperationRecord, type OperationStage } from "./storage/operationRecords";
import { closeTestStorages, inspectDatabase, storagePath, testStorage } from "./testing";

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await closeTestStorages();
});

const WORKSPACE = "trip";
const OWNER = "ana";
const THREAD = "thread-1";
const ORIGIN = "server-copy";

const replyStage = (id = "reply-1"): PublicationStage => ({
  key: `${id}:reply`,
  role: "reply",
  records: [
    {
      kind: "chat.message.append",
      fields: { messageId: id, threadId: THREAD, body: "Yes", authorUserId: OWNER },
    },
    { kind: "chat.follow.set", fields: { ownerUserId: OWNER, targetId: THREAD }, optional: true },
  ],
});
const decisionStage = (id = "reply-1"): PublicationStage => ({
  key: `${id}:decision`,
  role: "decision",
  records: [
    {
      kind: "chat.decision.set",
      fields: {
        messageId: "question",
        threadId: THREAD,
        state: "resolved",
        resolvedByMessageId: id,
      },
    },
  ],
});
const answer = (id = "reply-1"): PublicationCommand => ({
  stages: [replyStage(id), decisionStage(id)],
});

const messagePayload = (id = "reply-1") => ({
  messageId: id,
  threadId: THREAD,
  authorKind: "human",
  authorDisplayName: "Ana",
  authorUserId: OWNER,
  body: "Yes",
  createdAtMs: 1,
});
const followPayload = {
  ownerUserId: OWNER,
  targetKind: "thread",
  targetId: THREAD,
  state: "following",
  atMs: 1,
};
const decisionPayload = (by = "reply-1") => ({
  threadId: THREAD,
  messageId: "question",
  state: "resolved",
  resolvedByMessageId: by,
  atMs: 2,
});

type Coordinates = Array<[originSeq: number, state: "pushed" | "pending" | "refused"]>;
const written = (stageKey: string, coordinates: Coordinates) => ({
  stageKey,
  state: "present",
  outcome: "written",
  threadId: THREAD,
  coordinates: coordinates.map(([originSeq, state]) => ({ originId: ORIGIN, originSeq, state })),
});
const lost = (stageKey: string, winnerMessageId: string) => ({
  stageKey,
  state: "present",
  outcome: "lost",
  threadId: THREAD,
  winnerMessageId,
  coordinates: [],
});

async function relay() {
  const storage = await testStorage();
  storage.workspaces.claim({ workspaceId: WORKSPACE, ownerUserId: OWNER, createdAtMs: 1 });
  storage.claimWorkspaceIdentity({
    workspaceId: WORKSPACE,
    replicationEpoch: "epoch",
    streamIdentity: "stream",
  });
  const raw = inspectDatabase(storagePath(storage));
  const accepted = (originSeq: number, opKind: string, payload: JsonValue) =>
    raw
      .prepare(
        "INSERT INTO sync_relay_log (workspace_id, origin_id, origin_seq, op_kind, payload_json, recorded_at_ms) VALUES (?, ?, ?, ?, ?, 1)",
      )
      .run(WORKSPACE, ORIGIN, originSeq, opKind, JSON.stringify(payload));
  const refused = (originSeq: number) =>
    raw
      .prepare(
        `INSERT INTO sync_relay_log (workspace_id, origin_id, origin_seq, op_kind, payload_json, recorded_at_ms, relay_admission)
     VALUES (?, ?, ?, 'relay.refused', ?, 1, 'refused')`,
      )
      .run(
        WORKSPACE,
        ORIGIN,
        originSeq,
        JSON.stringify({
          opKind: "chat.message.append",
          payloadSha256: "0".repeat(64),
          reason: "too large",
        }),
      );
  const rotate = () =>
    storage.rotateWorkspaceIdentity({
      workspaceId: WORKSPACE,
      ownerUserId: OWNER,
      replicationEpoch: "epoch-2",
      streamIdentity: "stream-2",
      rotatedAtMs: 2,
    });
  return { storage, accepted, refused, rotate };
}

function record(
  storage: SyncRelayStorage,
  command: PublicationCommand = answer(),
  operationId = "operation-1",
  nowMs = 0,
): OperationRecord {
  const claim = storage.recordAccountOperation({
    accountId: OWNER,
    operationId,
    binding: { workspaceId: WORKSPACE, operation: "reply", args: { operationId } },
    incarnation: 1,
    replicationEpoch: "epoch",
    streamIdentity: "stream",
    command,
    writesMessage: true,
    nowMs,
  });
  if (claim.kind !== "recorded") throw new Error(`expected a new record, got ${claim.kind}`);
  return claim.record;
}

const advance = (storage: SyncRelayStorage, stage: OperationStage, message?: "published") =>
  storage.advanceAccountOperation({
    accountId: OWNER,
    operationId: "operation-1",
    stage,
    nowMs: 1,
    ...(message ? { message } : {}),
  })!.record;

const heldUntil = (signal: AbortSignal | undefined) =>
  new Promise<never>((_, reject) => {
    if (signal === undefined) return;
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });

function copy(receipts: Map<string, unknown>) {
  const sent: string[] = [];
  let steps = 0;
  let failStep: Error | null = null;
  let failReceipts = false;
  let holdStep = false,
    holdReceipts = false;
  const signals: Array<AbortSignal | undefined> = [];
  const client = {
    sendRequest: async (request: Request, signal?: AbortSignal) => {
      sent.push(request.method);
      if (request.method !== "sync.ordinary.publicationState")
        throw new Error(`unexpected ${request.method}`);
      if (failReceipts) throw new Error("the engine is busy");
      if (holdReceipts) {
        signals.push(signal);
        return await heldUntil(signal);
      }
      const { stageKeys } = request.params as { stageKeys: string[] };
      return {
        id: request.id,
        result: {
          stages: stageKeys.map(
            (stageKey) => receipts.get(stageKey) ?? { stageKey, state: "absent" },
          ),
        },
      };
    },
  };
  let id = 0;
  const replica: PublicationCopy = {
    workspaceId: WORKSPACE,
    incarnation: 1,
    workspace: "handle",
    signal: new AbortController().signal,
    nextRequestId: () => ++id,
    client: client as unknown as EngineClient,
    // A step that catches up never says what the relay accepted.
    step: async (signal) => {
      steps += 1;
      if (holdStep) {
        signals.push(signal);
        return await heldUntil(signal);
      }
      if (failStep) throw failStep;
      return true;
    },
  };
  return {
    replica,
    sent,
    steps: () => steps,
    signals,
    failStep: (error: Error | null) => {
      failStep = error;
    },
    failReceipts: (fail: boolean) => {
      failReceipts = fail;
    },
    hold: (what: "step" | "receipts") => {
      if (what === "step") holdStep = true;
      else holdReceipts = true;
    },
  };
}

const reader =
  (receipts: Map<string, unknown>): ReceiptReader =>
  async (stageKeys) =>
    decodeOrdinaryPublicationState(
      {
        stages: stageKeys.map(
          (stageKey) => receipts.get(stageKey) ?? { stageKey, state: "absent" },
        ),
      },
      stageKeys,
    );

// A clock that moves only when the driver waits.
function clock() {
  let ms = 0;
  return {
    nowMs: () => ms,
    pause: async (wait: number) => {
      ms += wait;
    },
    set: (at: number) => {
      ms = at;
    },
  };
}

describe("a phone write's publication", () => {
  it("saves a write once the relay accepted every record its receipts list, as the command expects them", async () => {
    const { storage, accepted } = await relay();
    const write = record(storage);
    const receipts = new Map<string, unknown>([
      [
        "reply-1:reply",
        written("reply-1:reply", [
          [1, "pushed"],
          [2, "pushed"],
        ]),
      ],
      ["reply-1:decision", written("reply-1:decision", [[3, "pushed"]])],
    ]);
    accepted(1, "chat.message.append", messagePayload());
    accepted(2, "chat.follow.set", followPayload);
    accepted(3, "chat.decision.set", decisionPayload());
    const engine = copy(receipts);
    const authorize = vi.fn(async () => undefined);
    const time = clock();
    const answered = await publishOperation({
      storage,
      copy: engine.replica,
      record: write,
      authorize,
      ...time,
    });
    expect(answered).toMatchObject({
      state: "saved",
      record: { stage: "saved", messageState: "published", result: { threadId: THREAD } },
    });
    expect(engine.steps()).toBe(1);
    expect(
      authorize,
      "the caller is checked again after the step and before the answer",
    ).toHaveBeenCalledTimes(2);
    const again = await publishOperation({
      storage,
      copy: engine.replica,
      record: answered.record!,
      ...time,
    });
    expect(again.state).toBe("saved");
    expect(engine.steps()).toBe(1);
    expect(engine.sent).toEqual(["sync.ordinary.publicationState"]);
  });

  it("refuses a write whose coordinate carries a recorded refusal, or whose row the relay refused", async () => {
    const { storage, refused } = await relay();
    const first = record(storage, { stages: [replyStage()] });
    const refusedAtCopy = copy(
      new Map([["reply-1:reply", written("reply-1:reply", [[1, "refused"]])]]),
    );
    expect(
      await publishOperation({ storage, copy: refusedAtCopy.replica, record: first, ...clock() }),
    ).toMatchObject({
      state: "refused",
      record: {
        stage: "refused",
        messageState: "pending",
        result: { threadId: THREAD, reason: COULD_NOT_SEND },
      },
    });

    const second = record(storage, { stages: [replyStage("reply-2")] }, "operation-2");
    refused(5);
    const refusedAtRelay = copy(
      new Map([["reply-2:reply", written("reply-2:reply", [[5, "pushed"]])]]),
    );
    expect(
      await publishOperation({ storage, copy: refusedAtRelay.replica, record: second, ...clock() }),
    ).toMatchObject({ state: "refused", record: { result: { reason: COULD_NOT_SEND } } });
  });

  it("checks the caller after each step and each wait, and rejects without an answer or more work once access is gone", async () => {
    for (const [lostAt, reads] of [
      [1, 0],
      [2, 1],
    ] as const) {
      const { storage } = await relay();
      const write = record(storage, { stages: [replyStage()] });
      const engine = copy(new Map([["reply-1:reply", written("reply-1:reply", [[1, "pending"]])]]));
      // The first check follows the first step; the second follows the wait after that attempt.
      let checks = 0;
      const authorize = vi.fn(async () => {
        if (++checks === lostAt) throw new Error("access ended");
      });
      await expect(
        publishOperation({
          storage,
          copy: engine.replica,
          record: write,
          authorize,
          deadlineMs: 1_000,
          ...clock(),
        }),
        `check ${lostAt}`,
      ).rejects.toThrow("access ended");
      expect(engine.steps(), `check ${lostAt}: no step after it`).toBe(1);
      expect(engine.sent, `check ${lostAt}: receipt reads`).toHaveLength(reads);
      expect(authorize).toHaveBeenCalledTimes(lostAt);
    }
  });

  it("finishes from the record after a crash at each step, without writing a stage again", async () => {
    const { storage, accepted } = await relay();
    const receipts = new Map<string, unknown>([
      ["reply-1:reply", written("reply-1:reply", [[1, "pushed"]])],
      ["reply-1:decision", written("reply-1:decision", [[2, "pending"]])],
    ]);
    const engine = copy(receipts);
    // A crash after both engine stages, before the write host recorded either: their receipts show they committed.
    let current = record(storage);
    accepted(1, "chat.message.append", messagePayload());
    [current] = (await publishOnce(storage, engine.replica, [current], () => 1)) as [
      OperationRecord,
    ];
    expect(current).toMatchObject({ stage: "recorded", messageState: "published" });
    // A crash after the relay accepted the decision, before the verdict was recorded.
    receipts.set("reply-1:decision", written("reply-1:decision", [[2, "pushed"]]));
    accepted(2, "chat.decision.set", decisionPayload());
    current = advance(storage, "answer-written");
    expect(
      await publishOperation({ storage, copy: engine.replica, record: current, ...clock() }),
    ).toMatchObject({ state: "saved" });
    // A crash after the verdict: a retry answers from the record alone.
    const steps = engine.steps(),
      reads = engine.sent.length;
    expect(
      (await publishOperation({ storage, copy: engine.replica, record: current, ...clock() }))
        .state,
    ).toBe("saved");
    expect([engine.steps(), engine.sent.length]).toEqual([steps, reads]);
    expect(new Set(engine.sent)).toEqual(new Set(["sync.ordinary.publicationState"]));
  });
});

describe("settling a write whose folder goes", () => {
  it("saves a write the relay already holds, answers a lost decision, and refuses one with the reason it was given", async () => {
    const { storage, accepted } = await relay();
    const done = record(storage, answer(), "done");
    const beaten = record(storage, answer("reply-2"), "beaten");
    const unpushed = record(storage, { stages: [replyStage("reply-3")] }, "unpushed");
    accepted(1, "chat.message.append", messagePayload());
    accepted(2, "chat.decision.set", decisionPayload());
    accepted(3, "chat.message.append", messagePayload("reply-2"));
    const receipts = new Map<string, unknown>([
      ["reply-1:reply", written("reply-1:reply", [[1, "pushed"]])],
      ["reply-1:decision", written("reply-1:decision", [[2, "pushed"]])],
      ["reply-2:reply", written("reply-2:reply", [[3, "pushed"]])],
      ["reply-2:decision", lost("reply-2:decision", "reply-1")],
      ["reply-3:reply", written("reply-3:reply", [[4, "pending"]])],
    ]);
    await settleOperations(
      storage,
      [done, beaten, unpushed],
      reader(receipts),
      WORKSPACE_CHANGED,
      5,
    );
    const final = (operationId: string) =>
      storage.advanceAccountOperation({ accountId: OWNER, operationId, stage: "saved", nowMs: 6 })!
        .record;
    expect(final("done")).toMatchObject({
      stage: "saved",
      messageState: "published",
      result: { threadId: THREAD },
    });
    expect(final("beaten")).toMatchObject({
      stage: "refused",
      messageState: "published",
      result: { reason: "already answered", winnerMessageId: "reply-1" },
    });
    expect(final("unpushed")).toMatchObject({
      stage: "refused",
      messageState: "pending",
      result: { threadId: THREAD, reason: WORKSPACE_CHANGED },
    });
  });

  it("throws, and changes nothing, when the receipts can't be read; a folder already gone leaves none", async () => {
    const { storage } = await relay();
    const write = record(storage);
    await expect(
      settleOperations(
        storage,
        [write],
        async () => {
          throw new Error("the engine is busy");
        },
        COULD_NOT_SEND,
        5,
      ),
    ).rejects.toThrow("the engine is busy");
    expect(storage.listUnfinishedAccountOperations({ workspaceId: WORKSPACE })).toMatchObject([
      { stage: "recorded" },
    ]);
    await settleOperations(storage, [write], null, COULD_NOT_SEND, 5);
    expect(advance(storage, "saved")).toMatchObject({
      stage: "refused",
      messageState: "pending",
      result: { threadId: null, reason: COULD_NOT_SEND },
    });
  });
});

describe("what a phone chat write must publish", () => {
  const author: AuthorSnapshot = { accountId: OWNER, displayName: "Ana", actorKey: null };
  const keyOf = (role: string) => `operation-1:${role}`;
  function recordWrite(storage: SyncRelayStorage, write: WriteCommand): OperationRecord {
    const command = JSON.parse(
      JSON.stringify({ stages: publicationStages(write, author, keyOf), write, author }),
    ) as JsonValue;
    const claim = storage.recordAccountOperation({
      accountId: OWNER,
      operationId: "operation-1",
      binding: { workspaceId: WORKSPACE, operation: "send", args: { operationId: "operation-1" } },
      incarnation: 1,
      replicationEpoch: "epoch",
      streamIdentity: "stream",
      command,
      writesMessage: write.kind !== "react",
      nowMs: 0,
    });
    if (claim.kind !== "recorded") throw new Error(`expected a new record, got ${claim.kind}`);
    return claim.record;
  }
  const at = (stageKey: string, threadId: string, originSeqs: number[]) => ({
    stageKey,
    state: "present",
    outcome: "written",
    threadId,
    coordinates: originSeqs.map((originSeq) => ({ originId: ORIGIN, originSeq, state: "pushed" })),
  });
  const message = (threadId: string, body = "Lunch?") => ({
    messageId: "message-1",
    threadId,
    authorKind: "human",
    authorDisplayName: "Ana",
    authorUserId: OWNER,
    body,
    createdAtMs: 1,
  });

  it("saves a send the engine put in its group's running conversation, with the thread's structure, the follow, and the open question", async () => {
    const { storage, accepted } = await relay();
    const write = recordWrite(storage, {
      kind: "start",
      lane: "chat",
      channelId: "channel-1",
      threadId: "thread-proposed",
      messageId: "message-1",
      body: "Lunch?",
      needsDecision: true,
    });
    accepted(1, "chat.thread.create", {
      threadId: "thread-running",
      title: "",
      createdAtMs: 1,
      lane: "chat",
      channelSlug: "planning",
    });
    accepted(2, "chat.message.append", message("thread-running"));
    accepted(3, "chat.follow.set", { ...followPayload, targetId: "thread-running" });
    accepted(4, "chat.decision.set", {
      threadId: "thread-running",
      messageId: "message-1",
      state: "open",
      atMs: 1,
    });
    const engine = copy(
      new Map([[keyOf("post"), at(keyOf("post"), "thread-running", [1, 2, 3, 4])]]),
    );
    expect(
      await publishOperation({ storage, copy: engine.replica, record: write, ...clock() }),
    ).toMatchObject({
      state: "saved",
      record: { messageState: "published", result: { threadId: "thread-running" } },
    });
  });
});
