import { afterEach, describe, expect, it, vi } from "vitest";
import { CHATS_METHOD, ChatsLiveAdapter } from "@dohc/workspace-engine-client";
import { EngineRequestError, type EngineClient } from "@dohc/workspace-engine-client/daemon";
import { readChat } from "@dohc/workspace-operations/chats";
import {
  phoneWriteIds,
  replayUnfinishedWrites,
  runPhoneWrite,
  type PhoneWrite,
  type PhoneWriteAnswer,
} from "./accountChatWrites";
import { serverChats } from "./accountOperations";
import type { AutomationReplica } from "./automationReplicas";
import { notFound } from "./errors";
import { OPERATION_KEEP_SETTLED_MS } from "./storage/operationRecords";
import { closeTestStorages, inspectDatabase, storagePath, testStorage } from "./testing";
import { PhoneWriteEngine, seedPhoneChats, type PhoneWriteRow } from "./testing/phoneWriteEngine";
import type { RosterListing } from "@dohc/automation-executor/roster-listing";

// The phone's chat writes on a copy whose engine is an in-memory stand-in for
// its chats and files. The stand-in writes a receipt for each keyed stage, as
// the engine does, and the copy's step pushes the receipts' rows to the relay.

afterEach(async () => {
  vi.restoreAllMocks();
  await closeTestStorages();
});

const WORKSPACE = "trip";
const OWNER = "ana";
const ORIGIN = "server-copy";

async function fixture() {
  const storage = await testStorage();
  storage.workspaces.claim({ workspaceId: WORKSPACE, ownerUserId: OWNER, createdAtMs: 1 });
  storage.claimWorkspaceIdentity({
    workspaceId: WORKSPACE,
    replicationEpoch: "epoch",
    streamIdentity: "stream",
  });
  storage.joinAutomationWorkspace({ workspaceId: WORKSPACE, nowMs: 1, reasons: ["account"] });
  const raw = inspectDatabase(storagePath(storage));
  const engine = new PhoneWriteEngine(WORKSPACE, ORIGIN);
  // The copy has files, so its active version exists, which placing a chat's file needs.
  engine.files.seedTextFile({
    workspace: WORKSPACE,
    path: "README.md",
    text: "# Trip\n",
    objectId: "object-readme",
  });
  let relay: "accept" | "refuse" | "hold" = "accept";
  const pushed = (row: PhoneWriteRow) => {
    if (relay === "accept") {
      raw
        .prepare(
          "INSERT INTO sync_relay_log (workspace_id, origin_id, origin_seq, op_kind, payload_json, recorded_at_ms) VALUES (?, ?, ?, ?, ?, 1)",
        )
        .run(WORKSPACE, ORIGIN, row.originSeq, row.kind, JSON.stringify(row.payload));
    } else {
      raw
        .prepare(`INSERT INTO sync_relay_log (workspace_id, origin_id, origin_seq, op_kind, payload_json, recorded_at_ms, relay_admission)
        VALUES (?, ?, ?, 'relay.refused', ?, 1, 'refused')`)
        .run(
          WORKSPACE,
          ORIGIN,
          row.originSeq,
          JSON.stringify({ opKind: row.kind, payloadSha256: "0".repeat(64), reason: "too large" }),
        );
    }
  };
  let requestId = 0;
  let syncError: Error | null = null;
  let heldSync: { reached(): void; open: Promise<void> } | null = null;
  const lifetime = new AbortController();
  const copy: AutomationReplica = {
    workspaceId: WORKSPACE,
    ownerUserId: OWNER,
    incarnation: 1,
    reasons: ["account"],
    startedAtMs: 1,
    pulledHead: 0,
    root: "unused",
    metadataDir: "unused",
    client: engine as unknown as EngineClient,
    workspace: WORKSPACE,
    signal: lifetime.signal,
    nextRequestId: () => ++requestId,
    withRecordWork: (work) => work(),
    busy: () => false,
    sync: async () => {
      if (heldSync !== null) {
        heldSync.reached();
        await heldSync.open;
      }
      if (syncError !== null) throw syncError;
    },
    step: async () => {
      if (relay !== "hold") engine.push(pushed);
      return true;
    },
  };
  const chats = new ChatsLiveAdapter(engine.chats, WORKSPACE, { workspaceId: WORKSPACE });
  let ms = 0;
  const authorize = vi.fn(async () => undefined);
  let roster: RosterListing | null = null;
  const run = (write: PhoneWrite, displayName = "Ana") =>
    runPhoneWrite({
      roster: async () => roster,
      storage,
      copy,
      write,
      authorize,
      writer: { accountId: OWNER, displayName, serverUrl: "https://relay.example.test" },
      nowMs: () => ms,
      pause: async (wait) => {
        ms += wait;
      },
      deadlineMs: 1_000,
    });
  const rows = () =>
    Number(raw.prepare("SELECT count(*) AS n FROM sync_relay_account_operations").get()?.n);
  const operation = (operationId: string) =>
    raw
      .prepare(
        "SELECT stage, message_state, result_json, command_json FROM sync_relay_account_operations WHERE operation_id = ?",
      )
      .get(operationId);
  return {
    storage,
    raw,
    engine,
    copy,
    chats,
    run,
    rows,
    operation,
    authorize,
    relay: (mode: typeof relay) => {
      relay = mode;
    },
    shareGroup: (channelWireId: string, paths: string[]) => {
      roster = {
        grants: [
          {
            status: "active",
            fileScope: "served",
            selector: { kind: "group", channelWireId, paths },
          },
        ],
        links: [],
        formerGrants: [],
        endedGrants: [],
      } as unknown as RosterListing;
    },
    failSync: (error: Error | null) => {
      syncError = error;
    },
    holdSync: () => {
      let reached!: () => void, release!: () => void;
      const waiting = new Promise<void>((resolve) => {
        reached = resolve;
      });
      heldSync = {
        reached,
        open: new Promise<void>((resolve) => {
          release = resolve;
        }),
      };
      return {
        reached: waiting,
        release: () => {
          heldSync = null;
          release();
        },
      };
    },
  };
}

const human = { kind: "human" as const, displayName: "Ana" };
const seed = (chats: ChatsLiveAdapter) => seedPhoneChats(chats, WORKSPACE, OWNER);

const reply = (
  operationId: string,
  threadId: string,
  more: { parentMessageId?: string; resolves?: { messageId: string; chosenOption?: string } } = {},
): PhoneWrite => ({ operation: "reply", args: { operationId, threadId, body: "Alfama", ...more } });
const react = (operationId: string, messageId: string): PhoneWrite => ({
  operation: "react",
  args: { operationId, messageId, emoji: "👍", state: "added" },
});
const missing = (reason: string) => ({ ok: false, reason, refusal: "missing" });
const shape = (answer: PhoneWriteAnswer, id: string) =>
  JSON.stringify(answer).replaceAll(id, "<id>");

describe("a phone's chat write through the server's copy", () => {
  it("saves a post once the relay holds its records, with its row written before the engine changes anything", async () => {
    const f = await fixture();
    const { planning } = await seed(f.chats);
    const rowsAtWrite: number[] = [];
    f.engine.beforeWrite = () => rowsAtWrite.push(f.rows());
    const post: PhoneWrite = {
      operation: "post",
      args: {
        operationId: "op-post",
        groupId: planning.channelId,
        title: "Dinner",
        body: "Where?",
      },
    };
    const ids = phoneWriteIds(OWNER, WORKSPACE, "op-post");
    const answer = await f.run(post);
    expect(answer).toEqual({
      ok: true,
      state: "saved",
      threadId: ids.threadId,
      messageId: ids.messageId("post"),
    });
    expect(rowsAtWrite, "the row came first").toEqual([1]);
    expect(f.engine.writes).toMatchObject([
      {
        method: CHATS_METHOD.threadStart,
        idempotencyKey: ids.key("post"),
        params: {
          channelId: planning.channelId,
          lane: "posts",
          threadId: ids.threadId,
          messageId: ids.messageId("post"),
          title: "Dinner",
          body: "Where?",
          authorKind: "human",
          authorDisplayName: "Ana",
          authorUserId: OWNER,
          stageReceipt: true,
        },
      },
    ]);
    const row = f.operation("op-post");
    expect(row).toMatchObject({ stage: "saved", message_state: "published" });
    expect(JSON.parse(String(row?.command_json))).toMatchObject({
      author: { accountId: OWNER, displayName: "Ana" },
      write: {
        kind: "start",
        lane: "posts",
        channelId: planning.channelId,
        threadId: ids.threadId,
        messageId: ids.messageId("post"),
      },
      stages: [{ key: ids.key("post"), role: "post" }],
    });
    expect(
      f.authorize.mock.calls.length,
      "access is checked before the row, each stage, and the answer",
    ).toBeGreaterThanOrEqual(4);

    expect(await f.run(post, "Ana Maria")).toEqual(answer);
    expect(f.engine.writes).toHaveLength(1);
  });

  it("refuses with only the closed list's words: a relay refusal, an engine refusal, an answer that lost, other arguments, and a write long settled", async () => {
    const f = await fixture();
    const { planning } = await seed(f.chats);

    f.relay("refuse");
    expect(await f.run(reply("op-refused", "thread-stay"))).toEqual({
      ok: false,
      refusal: "refused",
      reason: "Couldn't send",
      threadId: "thread-stay",
    });
    f.relay("accept");

    f.engine.failing.set(
      CHATS_METHOD.messageSend,
      new EngineRequestError(
        1,
        {
          code: "INVALID_PARAMS",
          message: "The engine could not open /srv/dohc/automations/trip/.dohc/engine/engine.db.",
          retry: "no",
        },
        CHATS_METHOD.messageSend,
      ),
    );
    const refusedByEngine = await f.run(reply("op-engine", "thread-stay"));
    expect(refusedByEngine).toEqual({ ok: false, refusal: "refused", reason: "Couldn't send" });
    expect(JSON.stringify(refusedByEngine)).not.toContain("/srv/");
    expect(f.operation("op-engine")).toMatchObject({ stage: "refused" });
    f.engine.failing.clear();

    await f.chats.sendMessage({
      workspaceId: WORKSPACE,
      threadId: "thread-stay",
      messageId: "message-first",
      author: human,
      authorUserId: OWNER,
      authorActorKey: null,
      body: "Baixa",
    });
    await f.chats.resolveChatDecision({
      workspaceId: WORKSPACE,
      threadId: "thread-stay",
      messageId: "message-poll",
      resolvedByMessageId: "message-first",
      chosenOption: "Baixa",
      idempotencyKey: "seed-resolve",
    });
    expect(
      await f.run(
        reply("op-lost", "thread-stay", {
          resolves: { messageId: "message-poll", chosenOption: " Alfama " },
        }),
      ),
    ).toEqual({
      ok: false,
      refusal: "refused",
      reason: "already answered",
      threadId: "thread-stay",
      winnerMessageId: "message-first",
    });
    expect(f.operation("op-lost"), "the reply itself published").toMatchObject({
      message_state: "published",
    });

    const writes = f.engine.writes.length;
    expect(
      await f.run({
        operation: "post",
        args: { operationId: "op-lost", groupId: planning.channelId, body: "Other" },
      }),
      "other arguments",
    ).toEqual({ ok: false, refusal: "refused", reason: "Couldn't send" });
    f.storage.tombstoneSettledAccountOperations(OPERATION_KEEP_SETTLED_MS + 60_000);
    expect(await f.run(reply("op-refused", "thread-stay")), "a tombstone").toEqual({
      ok: false,
      refusal: "refused",
      reason: "too old",
    });
    expect(f.engine.writes).toHaveLength(writes);
  });

  it("refuses a hidden target before any row, exactly as a missing one, as reads answer", async () => {
    const f = await fixture();
    const { onSecret } = await seed(f.chats);
    const cases: Array<
      [
        label: string,
        hidden: PhoneWrite,
        hiddenId: string,
        absent: PhoneWrite,
        absentId: string,
        reason: (id: string) => string,
      ]
    > = [
      [
        "a reply with no parent",
        reply("op-1", onSecret.id),
        onSecret.id,
        reply("op-2", "thread-nowhere"),
        "thread-nowhere",
        (id) => `chat thread not found: ${id}`,
      ],
      [
        "a reply under a parent",
        reply("op-3", "thread-stay", { parentMessageId: "message-secret" }),
        "message-secret",
        reply("op-4", "thread-stay", { parentMessageId: "message-nowhere" }),
        "message-nowhere",
        (id) => `dohc: no such message in this thread: ${id}`,
      ],
      [
        "an answer",
        reply("op-5", onSecret.id, { resolves: { messageId: "message-secret" } }),
        onSecret.id,
        reply("op-6", "thread-nowhere", { resolves: { messageId: "message-secret" } }),
        "thread-nowhere",
        (id) => `chat thread not found: ${id}`,
      ],
      [
        "a reaction",
        react("op-7", "message-secret"),
        "message-secret",
        react("op-8", "message-nowhere"),
        "message-nowhere",
        (id) => `dohc: no such message in this thread: ${id}`,
      ],
    ];
    for (const [label, hidden, hiddenId, absent, absentId, reason] of cases) {
      const answered = await f.run(hidden);
      expect(answered, label).toEqual(missing(reason(hiddenId)));
      expect(shape(answered, hiddenId), label).toBe(shape(await f.run(absent), absentId));
    }
    for (const write of [
      { operation: "post", args: { operationId: "op-9", groupId: "channel-nowhere", body: "Hi" } },
      {
        operation: "send",
        args: { operationId: "op-10", streamId: "channel-nowhere", body: "Hi" },
      },
    ] satisfies PhoneWrite[]) {
      expect(await f.run(write), write.operation).toEqual(
        missing("dohc: no such group: channel-nowhere"),
      );
    }
    expect(f.rows()).toBe(0);
    expect(f.engine.writes).toEqual([]);
  });

  it("replays a stage that never committed when the copy opens, from the stored author, while the account may still publish it", async () => {
    const f = await fixture();
    await seed(f.chats);
    const ids = phoneWriteIds(OWNER, WORKSPACE, "op-replay");
    // The send's answer is lost, so the stage never committed as far as anything knows.
    f.engine.failing.set(CHATS_METHOD.messageSend, new Error("the engine went away"));
    expect(await f.run(reply("op-replay", "thread-stay"))).toMatchObject({
      ok: true,
      state: "pending",
    });
    f.engine.failing.clear();
    const errors: unknown[] = [];
    const replay = async () =>
      await replayUnfinishedWrites({
        storage: f.storage,
        copy: f.copy,
        nowMs: () => 0,
        onError: (error) => errors.push(error),
        records: f.storage.listUnfinishedAccountOperations({
          workspaceId: WORKSPACE,
          incarnation: 1,
        }),
      });

    f.storage.setShowOnPhone({ userId: OWNER, workspaceId: WORKSPACE, showOnPhone: false });
    await replay();
    expect(f.engine.writes, "hidden from the phone, nothing replays").toEqual([]);
    f.storage.setShowOnPhone({ userId: OWNER, workspaceId: WORKSPACE, showOnPhone: true });

    await replay();
    expect(f.engine.writes).toMatchObject([
      {
        method: CHATS_METHOD.messageSend,
        idempotencyKey: ids.key("reply"),
        params: {
          threadId: "thread-stay",
          messageId: ids.messageId("reply"),
          authorDisplayName: "Ana",
          authorUserId: OWNER,
          stageReceipt: true,
        },
      },
    ]);
    await replay();
    expect(f.engine.writes, "a stage with a receipt doesn't replay").toHaveLength(1);
    expect(errors).toEqual([]);
  });

  it("answers as missing, with no row, when access ends before the row", async () => {
    const f = await fixture();
    await seed(f.chats);
    // Before the copy syncs, after it, then as the host admits the write.
    let checks = 0;
    f.authorize.mockImplementation(async () => {
      if (++checks === 3) throw notFound();
    });
    await expect(f.run(reply("op-gone", "thread-stay"))).rejects.toMatchObject({
      code: "not_found",
    });
    expect(f.rows()).toBe(0);
    expect(f.engine.writes).toEqual([]);
  });

  it("replays nothing once access ends while a replay's target read waits, from a retry or in the background", async () => {
    const replies = (f: Awaited<ReturnType<typeof fixture>>) =>
      f.engine.asked.filter((method) => method === CHATS_METHOD.messageSend).length;
    const unsent = async () => {
      const f = await fixture();
      await seed(f.chats);
      f.engine.failing.set(CHATS_METHOD.messageSend, new Error("the engine went away"));
      expect(await f.run(reply("op-replay", "thread-stay"))).toMatchObject({
        ok: true,
        state: "pending",
      });
      f.engine.failing.clear();
      return f;
    };

    const retried = await unsent();
    const held = retried.engine.hold(CHATS_METHOD.threadsList);
    const retrying = retried.run(reply("op-replay", "thread-stay"));
    await held.reached;
    retried.authorize.mockImplementation(async () => {
      throw notFound();
    });
    held.release();
    await expect(retrying).rejects.toMatchObject({ code: "not_found" });
    expect(replies(retried), "only the lost send").toBe(1);

    const background = await unsent();
    const errors: unknown[] = [];
    const replay = () =>
      replayUnfinishedWrites({
        storage: background.storage,
        copy: background.copy,
        nowMs: () => 0,
        onError: (error) => errors.push(error),
        records: background.storage.listUnfinishedAccountOperations({
          workspaceId: WORKSPACE,
          incarnation: 1,
        }),
      });
    const reading = background.engine.hold(CHATS_METHOD.threadsList);
    const replaying = replay();
    await reading.reached;
    background.storage.setShowOnPhone({
      userId: OWNER,
      workspaceId: WORKSPACE,
      showOnPhone: false,
    });
    reading.release();
    await replaying;
    expect(replies(background), "only the lost send").toBe(1);
    background.storage.setShowOnPhone({
      userId: OWNER,
      workspaceId: WORKSPACE,
      showOnPhone: true,
    });
    expect(await replay()).toBe(true);
    expect(replies(background), "replayed once access is back").toBe(2);
    expect(errors).toEqual([]);
  });

  it("reads a visible thread's reactions and decisions through the reads' filter, and never a hidden thread's", async () => {
    const f = await fixture();
    const { onSecret } = await seed(f.chats);
    expect(await f.run(react("op-react", "message-stay"))).toMatchObject({
      ok: true,
      state: "saved",
    });
    const read = await readChat(serverChats(f.storage, f.copy, WORKSPACE), {
      threadId: "thread-stay",
    });
    if (!read.ok || !("thread" in read)) throw new Error("expected a thread");
    expect(read.messages.find((message) => message.id === "message-stay")?.reactions).toEqual([
      expect.objectContaining({
        emoji: "👍",
        authorId: OWNER,
        authorKind: "human",
        authorDisplayName: "Ana",
      }),
    ]);
    expect(read.messages.find((message) => message.id === "message-poll")).toMatchObject({
      needsDecision: true,
      decisionState: "open",
      options: ["Alfama", "Baixa"],
    });

    await f.chats.setReaction({
      workspaceId: WORKSPACE,
      threadId: onSecret.id,
      messageId: "message-secret",
      emoji: "🔑",
      author: { authorId: OWNER, kind: "human", displayName: "Ana" },
      state: "added",
    });
    f.engine.asked.length = 0;
    const hidden = serverChats(f.storage, f.copy, WORKSPACE).store;
    await expect(
      hidden.listReactions({ workspaceId: WORKSPACE, threadId: onSecret.id }),
    ).rejects.toThrow(`chat thread not found: ${onSecret.id}`);
    await expect(hidden.listThreadDecisions(WORKSPACE, onSecret.id)).rejects.toThrow(
      `chat thread not found: ${onSecret.id}`,
    );
    expect(f.engine.asked).not.toContain(CHATS_METHOD.reactionsList);
    expect(f.engine.asked).not.toContain(CHATS_METHOD.decisionsListForThread);
  });
});

describe("a phone message that links files", () => {
  const send = (operationId: string, streamId: string, body: string): PhoneWrite => ({
    operation: "send",
    args: { operationId, streamId, body },
  });

  it("refuses a link to a file the server's copy doesn't track, writing nothing", async () => {
    const f = await fixture();
    const { planning } = await seed(f.chats);
    await expect(
      f.run(send("op-missing", planning.channelId, "@[planning/gone.png]")),
    ).rejects.toMatchObject({ code: "bad_request" });
    expect(f.rows()).toBe(0);
    expect(f.engine.writes).toHaveLength(0);
  });

  it("refuses a link the Group's share doesn't cover, and takes one it does", async () => {
    const f = await fixture();
    const { planning } = await seed(f.chats);
    for (const path of ["planning/photo.png", "private/plan.pdf"])
      f.engine.files.seedBinaryFile({ workspace: WORKSPACE, path, bytes: [1] });
    f.shareGroup(planning.channelId, ["planning"]);
    await expect(
      f.run(send("op-private", planning.channelId, "@[private/plan.pdf]")),
    ).rejects.toMatchObject({ code: "bad_request" });
    expect(f.rows()).toBe(0);
    expect(
      await f.run(send("op-shared", planning.channelId, "@[planning/photo.png]")),
    ).toMatchObject({ ok: true, state: "saved" });
  });

  it("refuses any file link in a direct message", async () => {
    const f = await fixture();
    f.engine.files.seedBinaryFile({
      workspace: WORKSPACE,
      path: "photo.png",
      bytes: [1],
    });
    const dm = await f.chats.createChannel({
      workspaceId: WORKSPACE,
      name: "Ana",
      kind: "dm",
      type: "chat",
    });
    await expect(f.run(send("op-dm", dm.channelId, "@[photo.png]"))).rejects.toMatchObject({
      code: "bad_request",
    });
  });
});

describe("an answer whose decision the engine refused", () => {
  it("starts a file comment bound to expectedObjectId, refuses stale replacements and secret files, and replays idempotently", async () => {
    const f = await fixture();
    const comment = (
      operationId: string,
      path: string,
      expectedObjectId: string,
      body: string,
    ): PhoneWrite => ({
      operation: "comment",
      args: { operationId, path, expectedObjectId, body },
    });

    const first = await f.run(comment("op-comment-1", "README.md", "object-readme", "Check intro"));
    const ids = phoneWriteIds(OWNER, WORKSPACE, "op-comment-1");
    expect(first).toEqual({
      ok: true,
      state: "saved",
      threadId: ids.threadId,
      messageId: ids.messageId("post"),
    });
    expect(
      await readChat(serverChats(f.storage, f.copy, WORKSPACE), {
        threadId: ids.threadId,
      }),
    ).toMatchObject({
      ok: true,
      thread: { id: ids.threadId },
      messages: [expect.objectContaining({ id: ids.messageId("post"), body: "Check intro" })],
    });

    const beforeRetry = f.engine.writes.length;
    expect(
      await f.run(comment("op-comment-1", "README.md", "object-readme", "Check intro")),
    ).toEqual(first);
    expect(f.engine.writes.length).toBe(beforeRetry);

    const beforeStale = f.engine.writes.length;
    expect(
      await f.run(comment("op-comment-stale", "README.md", "object-old", "Wrong target")),
    ).toEqual({
      ok: false,
      refusal: "refused",
      reason: "This file changed or was replaced",
    });
    expect(f.engine.writes.length).toBe(beforeStale);

    expect(await f.run(comment("op-comment-secret", ".env", "object-env", "Leak"))).toEqual({
      ok: false,
      refusal: "missing",
      reason: "No document at .env.",
    });
    expect(await f.run(comment("op-comment-missing", "missing.md", "object-x", "Gone"))).toEqual({
      ok: false,
      refusal: "missing",
      reason: "No document at missing.md.",
    });
    expect(f.engine.writes.length).toBe(beforeStale);

    // An interrupted comment recorded before thread creation refuses cleanly if the file is replaced before replay.
    f.engine.failing.set(CHATS_METHOD.threadCreate, new Error("interrupted before thread create"));
    expect(
      await f.run(
        comment("op-comment-replay-stale", "README.md", "object-readme", "Before replace"),
      ),
    ).toMatchObject({ ok: true, state: "pending" });
    f.engine.failing.clear();
    f.engine.files.seedTextFile({
      workspace: WORKSPACE,
      path: "README.md",
      text: "# Replaced\n",
      objectId: "object-readme-v2",
    });
    const writesBeforeReplay = f.engine.writes.length;
    expect(
      await f.run(
        comment("op-comment-replay-stale", "README.md", "object-readme", "Before replace"),
      ),
    ).toEqual({
      ok: false,
      refusal: "refused",
      reason: "This file changed or was replaced",
    });
    expect(f.engine.writes.length).toBe(writesBeforeReplay);

    f.engine.failing.set(CHATS_METHOD.threadCreate, new Error("interrupted again"));
    expect(
      await f.run(comment("op-comment-stale-replay", "README.md", "object-readme-v2", "Race")),
    ).toMatchObject({ ok: true, state: "pending" });
    f.engine.failing.clear();
    f.engine.files.seedTextFile({
      workspace: WORKSPACE,
      path: "README.md",
      text: "# V3\n",
      objectId: "object-readme-v3",
    });
    let fresh = true;
    const realSend = f.engine.sendRequest.bind(f.engine);
    vi.spyOn(f.engine, "sendRequest").mockImplementation(async (request) => {
      if (request.method === "files.resolve") fresh = false;
      return await realSend(request);
    });
    const errors: unknown[] = [];
    const done = await replayUnfinishedWrites({
      storage: f.storage,
      copy: f.copy,
      records: f.storage.listUnfinishedAccountOperations({ workspaceId: WORKSPACE }),
      nowMs: () => 50,
      onError: (e) => errors.push(e),
      current: () => fresh,
    });
    expect(done).toBe(false);
    expect(errors).toEqual([]);
    expect(f.operation("op-comment-stale-replay")).toMatchObject({ stage: "publishing" });
  });
});
