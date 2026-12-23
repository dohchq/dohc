import { GENERAL_CHANNEL_WIRE_ID } from "@dohc/security-contract/chat-wire-ids";
import { afterEach, describe, expect, it } from "vitest";
import { DiscussionActivityHub } from "./discussionActivity";
import type { SyncRelayHandler } from "./server";
import type { SyncRelayStorage } from "./storage";
import {
  RELAY_EXCHANGE_KEY,
  SHARE_WEB_ORIGIN,
  chatChannelCreate,
  chatMessageAppend,
  chatThreadCreate,
  closeTestStorages,
  createShare,
  expectNoDeletedDigest,
  inspect,
  json,
  jsonBody,
  logOp,
  putBlob,
  request,
  resetOpSeq,
  resolveTestActor,
  storagePath,
  testHandler,
  testStorage,
} from "./testing";
import { holdLogReaders } from "./testing/logWakes";

// Moderation: the relay deletes
// a message in a Group or a file's Comments, rewrites every append of it into
// a tombstone, and appends the delete op every copy pulls.

afterEach(closeTestStorages);

const OWNER = "owner";
const WORKSPACE = "workspace-moderation";
const GROUP = "wire-team";
const DM = "wire-dm";
const AGENT = "wire-agent";
const UNKNOWN = "wire-never-created";
const PLAN_OBJECT = "object-docs/plan.md";

function channel(wireId: string, name: string, kind: "channel" | "dm" | "agent" = "channel") {
  return logOp(
    "chat.channel.create",
    chatChannelCreate(wireId, {
      channelId: `chan-${wireId}`,
      name,
      slug: name,
      kind,
      ...(kind === "channel" ? { type: "both", purpose: "", folderPath: name } : {}),
    }).payload,
  );
}

function thread(threadId: string, wireId: string, slug: string) {
  return logOp("chat.thread.create", chatThreadCreate(threadId, wireId, { slug }).payload);
}

function ownerMessage(messageId: string, threadId: string, body: string) {
  return logOp(
    "chat.message.append",
    chatMessageAppend(messageId, threadId, body, { authorUserId: OWNER }).payload,
  );
}

async function ownerAppend(h: SyncRelayHandler, ops: unknown[], originId = "origin-owner") {
  const response = await h(request(OWNER, `/sync/${WORKSPACE}/log`, jsonBody({ originId, ops })));
  expect(response.status, await response.clone().text()).toBe(200);
}

// A pull's author-name lookup waits here while a test holds it.
let heldNames: { hold(): Promise<void> } | null = null;

// The owner's workspace: a Group, General, a direct message, an agent chat, a
// channel the log never created, and a file with a Comment thread.
async function seed(
  activity = new DiscussionActivityHub(),
): Promise<{ storage: SyncRelayStorage; h: SyncRelayHandler }> {
  resetOpSeq();
  const storage = await testStorage();
  const h = testHandler(storage, {
    discussionActivity: activity,
    lookupUserDisplayName: (userId: string) =>
      heldNames ? heldNames.hold().then(() => `Name ${userId}`) : `Name ${userId}`,
    relayExchangeKey: RELAY_EXCHANGE_KEY,
    namedBrowserSessionLimits: {
      maxSessions: 8,
      retentionMs: 60_000,
      maxPendingRequests: 8,
      maxRequestBytes: 100_000,
      maxResponseBytes: 200_000,
      timeoutMs: 1000,
    },
    // A browser call carries the share site's session cookie; the rest sign in.
    resolveActor: (incoming, workspaceId) => {
      const match = /^session=(\w+)$/u.exec(incoming.headers.get("cookie") ?? "");
      return match ? { userId: match[1]!, workspaceId } : resolveTestActor(incoming, workspaceId);
    },
  });
  expect(
    (await h(request(OWNER, "/sync/workspaces", jsonBody({ workspaceId: WORKSPACE })))).status,
  ).toBe(200);
  const sha = await putBlob(h, OWNER, WORKSPACE, "the plan");
  await ownerAppend(h, [
    logOp("moment.append", {
      momentId: "m-plan",
      versionId: "main",
      objectId: PLAN_OBJECT,
      path: "docs/plan.md",
      recordedAtMs: 900,
      operation: "write",
      payloadBeforeBlobSha256: null,
      payloadBeforePath: null,
      payloadAfterBlobSha256: sha,
      payloadAfterPath: "docs/plan.md",
      metadata: { origin: "user" },
      beforePresent: "null",
    }),
    channel(GROUP, "team"),
    thread("t-team", GROUP, "team"),
    ownerMessage("msg-team", "t-team", "welcome to the team"),
    channel(GENERAL_CHANNEL_WIRE_ID, "general"),
    thread("t-general", GENERAL_CHANNEL_WIRE_ID, "general"),
    ownerMessage("msg-general", "t-general", "in general"),
    channel(DM, "someone", "dm"),
    thread("t-dm", DM, "someone"),
    ownerMessage("msg-dm", "t-dm", "a direct message"),
    channel(AGENT, "bot", "agent"),
    thread("t-agent", AGENT, "bot"),
    ownerMessage("msg-agent", "t-agent", "an agent chat"),
    thread("t-unknown", UNKNOWN, "ghost"),
    ownerMessage("msg-unknown", "t-unknown", "in no channel"),
    logOp("chat.thread.create", {
      threadId: "t-comment",
      title: "",
      createdAtMs: 4,
      linkedAtMs: 4,
      linkedObjectId: PLAN_OBJECT,
    }),
    ownerMessage("msg-comment", "t-comment", "a comment on the plan"),
  ]);
  return { storage, h };
}

function post(h: SyncRelayHandler, as: string, path: string, body: Record<string, unknown> = {}) {
  return h(request(as, path, jsonBody(body)));
}

function deleteMessage(h: SyncRelayHandler, as: string, messageId: string, threadId: string) {
  return post(h, as, `/sync/${WORKSPACE}/chat/messages/${encodeURIComponent(messageId)}/delete`, {
    threadId,
  });
}

function authoredBatch(
  userId: string,
  messageId: string,
  body: string,
  seq: number,
  threadId = "t-team",
) {
  return {
    originId: `origin-${userId}-batch`,
    ops: [
      {
        ...logOp(
          "chat.message.append",
          chatMessageAppend(messageId, threadId, body, { authorUserId: userId }).payload,
        ),
        originSeq: seq,
        recordedAtMs: 7000 + seq,
      },
    ],
  };
}

function push(h: SyncRelayHandler, userId: string, shareId: string, batch: unknown) {
  return h(request(userId, `/sync/shares/${shareId}/log`, jsonBody(batch)));
}

function ownerPush(h: SyncRelayHandler, batch: unknown) {
  return h(request(OWNER, `/sync/${WORKSPACE}/log`, jsonBody(batch)));
}

interface StoredRow {
  relay_seq: number;
  op_kind: string;
  origin_id: string;
  payload_json: string;
}

function rowsOf(storage: SyncRelayStorage, messageId: string): StoredRow[] {
  return inspect(storagePath(storage), (db) =>
    db
      .prepare(
        `SELECT relay_seq, op_kind, origin_id, payload_json FROM sync_relay_log
         WHERE workspace_id = ? AND json_extract(payload_json, '$.messageId') = ?
         ORDER BY relay_seq`,
      )
      .all(WORKSPACE, messageId),
  ) as unknown as StoredRow[];
}

function deletedRows(storage: SyncRelayStorage, messageId: string) {
  return inspect(storagePath(storage), (db) =>
    db
      .prepare(
        `SELECT relay_seq, deleted_by FROM sync_relay_deleted_messages
         WHERE workspace_id = ? AND message_id = ? ORDER BY relay_seq`,
      )
      .all(WORKSPACE, messageId),
  );
}

describe("deleting a message", () => {
  it("lets the owner delete a message in a Group or a file's Comments; no row then holds its body", async () => {
    const { storage, h } = await seed();
    await ownerAppend(h, [ownerMessage("m-secret", "t-team", "my secret")]);

    const deleted = await deleteMessage(h, OWNER, "m-secret", "t-team");
    expect(deleted.status, await deleted.clone().text()).toBe(200);
    // Every delete door answers the same three fields.
    expect(await deleted.json()).toEqual({
      messageId: "m-secret",
      threadId: "t-team",
      deletedAtMs: 2_000,
    });

    const rows = rowsOf(storage, "m-secret");
    expect(rows.map((row) => row.op_kind)).toEqual([
      "chat.message.tombstone",
      "chat.message.delete",
    ]);
    expect(JSON.stringify(rows)).not.toContain("my secret");
    expect(JSON.parse(rows[1]!.payload_json)).toEqual({
      messageId: "m-secret",
      threadId: "t-team",
      deletedAtMs: 2_000,
    });
    expect(deletedRows(storage, "m-secret")).toEqual([
      expect.objectContaining({ deleted_by: `account:${OWNER}` }),
    ]);
    // Every delete in the workspace comes from one origin, so it does not say who deleted.
    expect((await deleteMessage(h, OWNER, "msg-comment", "t-comment")).status).toBe(200);
    expect(
      inspect(storagePath(storage), (db) =>
        db
          .prepare(
            `SELECT origin_id, origin_seq FROM sync_relay_log
             WHERE workspace_id = ? AND op_kind = 'chat.message.delete' ORDER BY relay_seq`,
          )
          .all(WORKSPACE),
      ),
    ).toEqual([
      { origin_id: "relay:message-delete:workspace", origin_seq: 0 },
      { origin_id: "relay:message-delete:workspace", origin_seq: 1 },
    ]);
  });

  it("refuses everyone but the owner, and the owner in General, a direct message, an agent chat or an unknown channel", async () => {
    const { storage, h } = await seed();
    // A named recipient of the plan comments on it.
    const cara = await createShare(h, OWNER, WORKSPACE, {
      recipientUserId: "cara",
      paths: ["docs/plan.md"],
      access: "comment",
    });
    expect(
      (await push(h, "cara", cara, authoredBatch("cara", "m-cara", "a note", 0, "t-comment")))
        .status,
    ).toBe(200);

    for (const [messageId, threadId, actors] of [
      ["msg-general", "t-general", [OWNER]],
      ["msg-dm", "t-dm", [OWNER]],
      ["msg-agent", "t-agent", [OWNER]],
      ["msg-unknown", "t-unknown", [OWNER]],
      ["msg-missing", "t-team", [OWNER]],
      ["msg-team", "t-team", ["cara", "stranger"]],
      // A share recipient, their own Comment.
      ["m-cara", "t-comment", ["cara", "stranger"]],
    ] as const) {
      for (const as of actors) {
        const refused = await deleteMessage(h, as, messageId, threadId);
        expect(refused.status, `${as} ${messageId}`).toBe(404);
      }
      expect(
        rowsOf(storage, messageId).map((row) => row.op_kind),
        messageId,
      ).not.toContain("chat.message.tombstone");
    }
    // A thread id that does not hold the message finds nothing.
    expect((await deleteMessage(h, OWNER, "msg-comment", "t-team")).status).toBe(404);
    // The owner deletes the recipient's Comment.
    expect((await deleteMessage(h, OWNER, "m-cara", "t-comment")).status).toBe(200);
  });
});

describe("who hears a delete", () => {
  it("wakes every held log reader when an account deletes, and none on a repeat", async () => {
    const activity = new DiscussionActivityHub();
    const { h } = await seed(activity);
    const deleted = holdLogReaders(activity, WORKSPACE);
    expect((await deleteMessage(h, OWNER, "msg-team", "t-team")).status).toBe(200);
    await deleted.expectAllAnswered();

    const repeated = holdLogReaders(activity, WORKSPACE);
    expect((await deleteMessage(h, OWNER, "msg-team", "t-team")).status).toBe(200);
    await repeated.expectNoneAnswered();
  });

  it("wakes every held log reader when the owner deletes in a browser, and none on a repeat", async () => {
    const activity = new DiscussionActivityHub();
    const { h } = await seed(activity);
    const browserDelete = (as: string) =>
      h(
        new Request("http://relay.test/sync/named-chat/messages/delete", {
          ...jsonBody({ shareId: `owner:${WORKSPACE}`, threadId: "t-team", messageId: "msg-team" }),
          headers: {
            "content-type": "application/json",
            authorization: `DohcOwner ${WORKSPACE}`,
            cookie: `session=${as}`,
            origin: SHARE_WEB_ORIGIN,
            "x-dohc-relay-exchange-key": RELAY_EXCHANGE_KEY,
          },
        }),
      );
    expect((await browserDelete("stranger")).status).toBe(404);
    const deleted = holdLogReaders(activity, WORKSPACE);
    const response = await browserDelete(OWNER);
    expect(response.status, await response.clone().text()).toBe(200);
    await deleted.expectAllAnswered();

    const repeated = holdLogReaders(activity, WORKSPACE);
    expect((await browserDelete(OWNER)).status).toBe(200);
    await repeated.expectNoneAnswered();
  });
});

describe("retries after a delete", () => {
  it("holds an exact retry, refuses a changed one, and stores a later append of the message as a tombstone", async () => {
    const { storage, h } = await seed();
    const batch = authoredBatch(OWNER, "m-owner", "my secret", 0);
    // The acknowledgement is lost, so the owner's engine will send it again.
    expect((await ownerPush(h, batch)).status).toBe(200);
    expect((await deleteMessage(h, OWNER, "m-owner", "t-team")).status).toBe(200);

    const retried = await ownerPush(h, batch);
    expect(retried.status, await retried.clone().text()).toBe(200);
    const changed = await ownerPush(h, authoredBatch(OWNER, "m-owner", "edited", 0));
    expect(changed.status).toBe(409);

    const later = await ownerPush(h, authoredBatch(OWNER, "m-owner", "my secret", 1));
    expect(later.status, await later.clone().text()).toBe(200);
    const rows = rowsOf(storage, "m-owner");
    expect(rows.map((row) => row.op_kind)).toEqual([
      "chat.message.tombstone",
      "chat.message.delete",
      "chat.message.tombstone",
    ]);
    expect(JSON.stringify(rows)).not.toContain("my secret");
    expect(deletedRows(storage, "m-owner")).toHaveLength(2);
  });
});

describe("what only the relay writes", () => {
  it("refuses a client push of a tombstone or a delete op", async () => {
    const { h } = await seed();
    const cara = await createShare(h, OWNER, WORKSPACE, {
      recipientUserId: "cara",
      paths: ["docs/plan.md"],
      access: "comment",
    });
    for (const opKind of ["chat.message.tombstone", "chat.message.delete"]) {
      const payload = { messageId: "msg-comment", threadId: "t-comment", deletedAtMs: 1 };
      const owner = await ownerPush(h, {
        originId: "origin-owner-forged",
        ops: [{ ...logOp(opKind, payload), originSeq: 0 }],
      });
      expect(owner.ok, opKind).toBe(false);
      const recipientPush = await push(h, "cara", cara, {
        originId: "origin-cara-forged",
        ops: [{ ...logOp(opKind, payload), originSeq: 0 }],
      });
      expect(recipientPush.ok, opKind).toBe(false);
    }
    const forgedOrigin = await ownerPush(h, {
      originId: "relay:message-delete:abc",
      ops: [ownerMessage("m-x", "t-team", "x")],
    });
    expect(forgedOrigin.status).toBe(400);
  });

  it("serves a new recipient the tombstone and the delete, with no body and no attachment", async () => {
    const { storage, h } = await seed();
    await ownerAppend(h, [
      ownerMessage("m-pic", "t-comment", "look at this"),
      logOp("chat.attachment.add", {
        attachmentId: "att-1",
        messageId: "m-pic",
        threadId: "t-comment",
        targetKind: "file",
        targetPath: "docs/plan.md",
        createdAtMs: 5,
      }),
    ]);
    expect((await deleteMessage(h, OWNER, "m-pic", "t-comment")).status).toBe(200);
    const ana = await createShare(h, OWNER, WORKSPACE, {
      recipientUserId: "ana",
      paths: ["docs/plan.md"],
      access: "comment",
    });
    const pulled = await h(request("ana", `/sync/shares/${ana}/log?since=0&limit=500`));
    expect(pulled.status, await pulled.clone().text()).toBe(200);
    const ops = (await json(pulled)).ops as Array<{
      opKind: string;
      payload: Record<string, unknown>;
    }>;
    const about = ops.filter((op) => op.payload.messageId === "m-pic");
    expect(about.map((op) => op.opKind)).toEqual(["chat.message.tombstone", "chat.message.delete"]);
    expect(JSON.stringify(ops)).not.toContain("look at this");
    expectNoDeletedDigest(storagePath(storage), ops);
  });
});
