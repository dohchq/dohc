import { namedShareOrigin } from "./relayLogInputs";
import { GENERAL_CHANNEL_WIRE_ID } from "@dohc/security-contract/chat-wire-ids";
import { afterEach, describe, expect, it } from "vitest";
import type { SyncRelayHandler } from "./server";
import type { SyncRelayStorage } from "./storage";
import {
  chatChannelCreate,
  chatMessageAppend,
  chatThreadCreate,
  closeTestStorages,
  denialBytes,
  interceptStorage,
  json,
  jsonBody,
  logOp,
  putBlob,
  request,
  resetOpSeq,
  testHandler,
  testStorage,
} from "./testing";

afterEach(closeTestStorages);

function handler(storage: SyncRelayStorage): SyncRelayHandler {
  return testHandler(storage, { nowMs: () => 5555 });
}

const OWNER = "owner";
const MEMBER_A = "member-a";
const MEMBER_B = "member-b";
const STRANGER = "stranger";
const WORKSPACE = "workspace-chat";
const SHARED_WIRE = "wire-shared-channel";
const PRIVATE_WIRE = "wire-private-channel";

function channelCreate(wireId: string, name: string, kind: "channel" | "dm" | "agent" = "channel") {
  return logOp(
    "chat.channel.create",
    chatChannelCreate(wireId, {
      channelId: `chan-${wireId}`,
      name,
      slug: name.toLowerCase(),
      kind,
      ...(kind === "channel" ? { type: "both", purpose: "", folderPath: name.toLowerCase() } : {}),
    }).payload,
  );
}

function threadCreate(threadId: string, wireId: string, slug: string) {
  return logOp("chat.thread.create", chatThreadCreate(threadId, wireId, { slug }).payload);
}

function messageAppend(messageId: string, threadId: string, body: string, authorUserId?: string) {
  return logOp(
    "chat.message.append",
    chatMessageAppend(messageId, threadId, body, { authorUserId }).payload,
  );
}

// Seeds the owner bucket with a shared channel (one thread, one message), a
// PRIVATE channel with sentinel content, a sentinel file moment, and a secret
// op — everything a leaking filter would expose.
async function seedOwnerWorkspace(h: SyncRelayHandler): Promise<void> {
  resetOpSeq();
  const create = await h(request(OWNER, "/sync/workspaces", jsonBody({ workspaceId: WORKSPACE })));
  expect(create.status).toBe(200);
  const ops = [
    channelCreate(SHARED_WIRE, "team"),
    threadCreate("thread-shared-1", SHARED_WIRE, "team"),
    messageAppend("msg-owner-1", "thread-shared-1", "welcome to the shared channel", OWNER),
    channelCreate(PRIVATE_WIRE, "SENTINEL-private-channel"),
    threadCreate("thread-private-1", PRIVATE_WIRE, "sentinel-private-channel"),
    messageAppend("msg-private-1", "thread-private-1", "SENTINEL-private-message", OWNER),
    logOp("chat.thread.create", {
      threadId: "thread-file-private",
      title: "",
      createdAtMs: 1,
      linkedObjectId: "object-file-private",
      linkedPathHint: "private/file.md",
      linkedAtMs: 1,
    }),
    logOp("secret.file.put", {
      versionId: "main",
      path: "notes/.env.local",
      metadata: { origin: "user" },
      ivBase64: "AA==",
      authTagBase64: "AA==",
      ciphertextSha256: null,
      byteLength: 0,
    }),
  ];
  const response = await h(
    request(OWNER, `/sync/${WORKSPACE}/log`, jsonBody({ originId: "origin-owner", ops })),
  );
  expect(response.status).toBe(200);
}

async function createChannelShare(
  h: SyncRelayHandler,
  recipient: string,
  access?: "read-write" | "read-only",
): Promise<string> {
  const response = await h(
    request(
      OWNER,
      `/sync/${WORKSPACE}/shares`,
      jsonBody({
        recipientUserId: recipient,
        channelWireId: SHARED_WIRE,
        ...(access ? { access } : {}),
      }),
    ),
  );
  expect(response.status).toBe(200);
  const created = await json(response);
  expect(created).toMatchObject({
    selector: { kind: "chat", channelWireId: SHARED_WIRE },
    access: access ?? "read-write",
    grantId: expect.any(String),
    generation: 1,
  });
  expect(created.selector).not.toHaveProperty("access");
  return created.shareId as string;
}

async function createGroupShare(
  h: SyncRelayHandler,
  recipient: string,
  access?: "read-write" | "read-only",
): Promise<string> {
  const response = await h(
    request(
      OWNER,
      `/sync/${WORKSPACE}/shares`,
      jsonBody({
        recipientUserId: recipient,
        channelWireId: SHARED_WIRE,
        paths: ["team"],
        ...(access ? { access } : {}),
      }),
    ),
  );
  expect(response.status).toBe(200);
  const created = await json(response);
  expect(created).toMatchObject({
    selector: { kind: "group", channelWireId: SHARED_WIRE, paths: ["team"], versionId: null },
    access: access ?? "read-write",
    grantId: expect.any(String),
    generation: 1,
  });
  expect(created.selector).not.toHaveProperty("access");
  return created.shareId as string;
}

async function fetchSharePage(
  h: SyncRelayHandler,
  userId: string,
  shareId: string,
): Promise<Array<{ opKind: string; payload: Record<string, unknown>; originId: string }>> {
  const response = await h(request(userId, `/sync/shares/${shareId}/log?since=0&limit=100`));
  expect(response.status).toBe(200);
  const page = await json(response);
  return page.ops as Array<{ opKind: string; payload: Record<string, unknown>; originId: string }>;
}

describe("a group share is one grant for the channel and its folder", () => {
  it("serves the channel's chat and the folder's files, and nothing else", async () => {
    const storage = await testStorage();
    const h = handler(storage);
    await seedOwnerWorkspace(h);
    const inSha = await putBlob(h, OWNER, WORKSPACE, "the plan");
    const outSha = await putBlob(h, OWNER, WORKSPACE, "SENTINEL body");
    const moment = (momentId: string, path: string, sha: string) =>
      logOp("moment.append", {
        momentId,
        versionId: "main",
        objectId: `object-${momentId}`,
        path,
        recordedAtMs: 1000,
        operation: "write",
        payloadBeforeBlobSha256: null,
        payloadBeforePath: null,
        payloadAfterBlobSha256: sha,
        payloadAfterPath: path,
        metadata: { origin: "user" },
        beforePresent: "null",
      });
    const written = await h(
      request(
        OWNER,
        `/sync/${WORKSPACE}/log`,
        jsonBody({
          originId: "origin-owner",
          ops: [
            moment("m-in", "team/plan.md", inSha),
            moment("m-out", "private/SENTINEL.md", outSha),
          ],
        }),
      ),
    );
    expect(written.status).toBe(200);

    const shareId = await createGroupShare(h, MEMBER_A);
    // The folder half is what a mount pulls: it names no channel.
    const files = await fetchSharePage(h, MEMBER_A, shareId);
    const fileKinds = files.map((op) => op.opKind);
    expect(fileKinds).toContain("moment.append");
    expect(fileKinds.some((kind) => kind.startsWith("chat."))).toBe(false);
    const fileBodies = JSON.stringify(files);
    expect(fileBodies).toContain("team/plan.md");
    expect(fileBodies).not.toContain("SENTINEL");
    expect(fileBodies).not.toContain("private");
    expect(fileBodies).not.toContain(".env.local");
    const chatResponse = await h(
      request(
        MEMBER_A,
        `/sync/shares/${shareId}/log?since=0&limit=100&channelWireId=${SHARED_WIRE}`,
      ),
    );
    expect(chatResponse.status).toBe(200);
    const chat = (await json(chatResponse)).ops as Array<{ opKind: string }>;
    const chatKinds = chat.map((op) => op.opKind);
    expect(chatKinds).toContain("chat.channel.create");
    expect(chatKinds).toContain("chat.message.append");
    expect(chatKinds).not.toContain("moment.append");
    const chatBodies = JSON.stringify(chat);
    expect(chatBodies).toContain("welcome to the shared channel");
    expect(chatBodies).not.toContain("SENTINEL");
    expect(chatBodies).not.toContain("team/plan.md");
    expect(chat.find((op) => op.opKind === "chat.channel.create")).toMatchObject({
      payload: { folderPath: "team" },
    });
    const chatOnly = await createChannelShare(h, MEMBER_B);
    const chatOnlyPage = await fetchSharePage(h, MEMBER_B, chatOnly);
    const create = chatOnlyPage.find((op) => op.opKind === "chat.channel.create");
    expect(create).toBeTruthy();
    expect(create!.payload).not.toHaveProperty("folderPath");
    const other = await h(
      request(MEMBER_A, `/sync/shares/${shareId}/log?since=0&limit=100&channelWireId=wire-other`),
    );
    expect(other.status).toBe(404);

    const append = await h(
      request(
        MEMBER_A,
        `/sync/shares/${shareId}/log`,
        jsonBody({
          originId: "origin-member-a",
          ops: [
            {
              ...messageAppend("msg-member-a", "thread-shared-1", "hello from the group", MEMBER_A),
              originSeq: 0,
            },
          ],
        }),
      ),
    );
    expect(append.status).toBe(200);

    const owner = await json(await h(request(OWNER, "/sync/shares")));
    expect(
      (owner.granted as Array<Record<string, unknown>>).find((row) => row.shareId === shareId)
        ?.selector,
    ).toEqual({ kind: "group", channelWireId: SHARED_WIRE, paths: ["team"], versionId: null });
    const member = await json(await h(request(MEMBER_A, "/sync/shares")));
    expect(
      (member.received as Array<Record<string, unknown>>).find((row) => row.shareId === shareId),
    ).toMatchObject({
      selector: { kind: "group" },
      access: "read-write",
      genericChatWritable: true,
    });

    const revoke = await h(request(OWNER, `/sync/shares/${shareId}/revoke`, { method: "POST" }));
    expect(revoke.status).toBe(200);
    const after = await h(request(MEMBER_A, `/sync/shares/${shareId}/log?since=0&limit=100`));
    expect(after.status).toBe(404);
    const afterChat = await h(
      request(
        MEMBER_A,
        `/sync/shares/${shareId}/log?since=0&limit=100&channelWireId=${SHARED_WIRE}`,
      ),
    );
    expect(afterChat.status).toBe(404);
  });

  it("refuses a group share on a direct message, an unknown channel, the general channel, or an agent channel", async () => {
    const storage = await testStorage();
    const h = handler(storage);
    await seedOwnerWorkspace(h);
    const seed = await h(
      request(
        OWNER,
        `/sync/${WORKSPACE}/log`,
        jsonBody({
          originId: "origin-owner",
          ops: [
            channelCreate("wire-dm", "someone", "dm"),
            channelCreate("wire-bot", "bot", "agent"),
          ],
        }),
      ),
    );
    expect(seed.status).toBe(200);
    const dm = await h(
      request(
        OWNER,
        `/sync/${WORKSPACE}/shares`,
        jsonBody({ recipientUserId: MEMBER_A, channelWireId: "wire-dm", paths: ["people"] }),
      ),
    );
    expect(dm.status).toBe(400);
    expect((await json(dm)).code).toBe("invalid_chat");
    const agent = await h(
      request(
        OWNER,
        `/sync/${WORKSPACE}/shares`,
        jsonBody({ recipientUserId: MEMBER_A, channelWireId: "wire-bot", paths: ["bot"] }),
      ),
    );
    expect(agent.status).toBe(400);
    expect((await json(agent)).code).toBe("invalid_chat");
    // A wire the log has not named yet could become a direct message later
    // and carry the folder grant with it, so a group needs a known channel.
    const unknown = await h(
      request(
        OWNER,
        `/sync/${WORKSPACE}/shares`,
        jsonBody({ recipientUserId: MEMBER_A, channelWireId: "wire-not-yet", paths: ["people"] }),
      ),
    );
    expect(unknown.status).toBe(400);
    expect((await json(unknown)).code).toBe("invalid_chat");
    for (const body of [
      { recipientUserId: MEMBER_A, channelWireId: GENERAL_CHANNEL_WIRE_ID },
      { recipientUserId: MEMBER_A, channelWireId: GENERAL_CHANNEL_WIRE_ID, paths: ["general"] },
    ]) {
      const general = await h(request(OWNER, `/sync/${WORKSPACE}/shares`, jsonBody(body)));
      expect(general.status).toBe(400);
      expect((await json(general)).code).toBe("invalid_chat");
    }
    const empty = await h(
      request(
        OWNER,
        `/sync/${WORKSPACE}/shares`,
        jsonBody({ recipientUserId: MEMBER_A, channelWireId: SHARED_WIRE, paths: [] }),
      ),
    );
    expect(empty.status).toBe(400);
    expect((await json(empty)).code).toBe("empty_selector");
  });
});

describe("shared channels (MU-C4)", () => {
  it("serves a member only the granted channel's ops — private channels, files, and secrets never leak", async () => {
    const storage = await testStorage();
    const h = handler(storage);
    await seedOwnerWorkspace(h);
    const shareId = await createChannelShare(h, MEMBER_A);

    const response = await h(request(MEMBER_A, `/sync/shares/${shareId}/log?since=0&limit=100`));
    expect(response.status).toBe(200);
    const page = await json(response);
    const ops = page.ops as Array<{ opKind: string; payload: Record<string, unknown> }>;
    expect(ops.map((op) => op.opKind)).toEqual([
      "chat.channel.create",
      "chat.thread.create",
      "chat.message.append",
    ]);
    expect(ops[0]!.payload.wireId).toBe(SHARED_WIRE);
    expect(ops[2]!.payload.body).toBe("welcome to the shared channel");
    const serialized = JSON.stringify(page);
    expect(serialized).not.toContain("SENTINEL-private-channel");
    expect(serialized).not.toContain("SENTINEL-private-message");
    expect(serialized).not.toContain("thread-private-1");
    expect(serialized).not.toContain(PRIVATE_WIRE);
    expect(serialized).not.toContain(".env");
  });

  it("denies non-members byte-identically to a share that never existed (read and append)", async () => {
    const storage = await testStorage();
    const h = handler(storage);
    await seedOwnerWorkspace(h);
    const shareId = await createChannelShare(h, MEMBER_A);

    const missingRead = await denialBytes(
      await h(request(STRANGER, "/sync/shares/share-404/log?since=0")),
    );
    expect(
      await denialBytes(await h(request(STRANGER, `/sync/shares/${shareId}/log?since=0`))),
    ).toBe(missingRead);
    expect(await denialBytes(await h(request(OWNER, `/sync/shares/${shareId}/log?since=0`)))).toBe(
      missingRead,
    );

    const appendBody = jsonBody({
      originId: "origin-x",
      ops: [messageAppend("msg-x", "thread-shared-1", "intrusion", STRANGER)],
    });
    const missingAppend = await denialBytes(
      await h(request(STRANGER, "/sync/shares/share-404/log", appendBody)),
    );
    expect(
      await denialBytes(await h(request(STRANGER, `/sync/shares/${shareId}/log`, appendBody))),
    ).toBe(missingAppend);
    const ownerLog = await json(
      await h(request(OWNER, `/sync/${WORKSPACE}/log?since=0&limit=100`)),
    );
    expect(JSON.stringify(ownerLog)).not.toContain("intrusion");
  });

  it("lets a read-write member append channel ops that then reach the owner and every other member", async () => {
    const storage = await testStorage();
    const h = handler(storage);
    await seedOwnerWorkspace(h);
    const shareA = await createChannelShare(h, MEMBER_A);
    const shareB = await createChannelShare(h, MEMBER_B);

    const append = await h(
      request(
        MEMBER_A,
        `/sync/shares/${shareA}/log`,
        jsonBody({
          originId: "origin-member-a",
          ops: [
            { ...threadCreate("thread-by-a", SHARED_WIRE, "team"), originSeq: 0 },
            {
              ...messageAppend("msg-a-1", "thread-by-a", "hello from member A", MEMBER_A),
              originSeq: 1,
            },
            {
              ...messageAppend("msg-a-2", "thread-shared-1", "replying to the owner", MEMBER_A),
              originSeq: 2,
            },
          ],
        }),
      ),
    );
    expect(append.status).toBe(200);
    expect(await json(append)).toMatchObject({ ok: true, accepted: 3, inserted: 3 });

    const ownerLog = await json(
      await h(request(OWNER, `/sync/${WORKSPACE}/log?since=0&limit=100`)),
    );
    const ownerOps = ownerLog.ops as Array<{ originId: string; payload: Record<string, unknown> }>;
    const fromA = ownerOps.filter(
      (op) => op.originId === namedShareOrigin(shareA, MEMBER_A, "origin-member-a"),
    );
    expect(fromA).toHaveLength(3);
    const ownPage = await json(
      await h(
        request(
          MEMBER_A,
          `/sync/shares/${shareA}/log?channelWireId=${SHARED_WIRE}&originId=origin-member-a&userId=attacker`,
        ),
      ),
    );
    expect(ownPage.ownOriginId).toBe(fromA[0]!.originId);

    expect(JSON.stringify(ownerLog)).toContain("hello from member A");

    const opsForB = await fetchSharePage(h, MEMBER_B, shareB);
    const bodies = opsForB
      .filter((op) => op.opKind === "chat.message.append")
      .map((op) => op.payload.body);
    expect(bodies).toEqual([
      "welcome to the shared channel",
      "hello from member A",
      "replying to the owner",
    ]);
    const opsForA = await fetchSharePage(h, MEMBER_A, shareA);
    expect(opsForA.map((op) => op.opKind)).toEqual(opsForB.map((op) => op.opKind));
    const decision = (messageId: string, fields: Record<string, unknown>) =>
      logOp("chat.decision.set", {
        threadId: "thread-by-a",
        messageId,
        state: "resolved",
        resolvedByMessageId: "msg-a-1",
        atMs: 5,
        ...fields,
      });
    const badChoice = await h(
      request(
        MEMBER_A,
        `/sync/shares/${shareA}/log`,
        jsonBody({
          originId: "origin-member-a",
          ops: [
            {
              ...decision("msg-a-1", { options: ["Friday", "Monday"], chosenOption: "Sunday" }),
              originSeq: 3,
            },
          ],
        }),
      ),
    );
    expect(badChoice.status).toBe(403);
    expect((await json(badChoice)).code).toBe("share_op_rejected");
    // The engine refuses a line break inside a choice, and trims with
    // Rust's whitespace set, which leaves U+FEFF alone.
    const lineBreak = await h(
      request(
        MEMBER_A,
        `/sync/shares/${shareA}/log`,
        jsonBody({
          originId: "origin-member-a",
          ops: [
            {
              ...decision("msg-a-1", {
                options: ["Friday\nMonday", "Sunday"],
                chosenOption: "Sunday",
              }),
              originSeq: 3,
            },
          ],
        }),
      ),
    );
    expect(lineBreak.status).toBe(403);
    const carriage = await h(
      request(
        MEMBER_A,
        `/sync/shares/${shareA}/log`,
        jsonBody({
          originId: "origin-member-a",
          ops: [
            {
              ...decision("msg-a-1", {
                options: ["Friday\rMonday", "Sunday"],
                chosenOption: "Sunday",
              }),
              originSeq: 3,
            },
          ],
        }),
      ),
    );
    expect(carriage.status).toBe(403);
    const bom = await h(
      request(
        MEMBER_A,
        `/sync/shares/${shareA}/log`,
        jsonBody({
          originId: "origin-member-a",
          ops: [
            {
              ...decision("msg-a-1", {
                options: ["\uFEFFFriday", "Monday"],
                chosenOption: "Monday",
              }),
              originSeq: 3,
            },
          ],
        }),
      ),
    );
    expect(bom.status).toBe(200);
    for (const optionDetails of [
      ["only one"],
      ["x".repeat(301), null],
      ["two\nlines", null],
      [7, null],
      ["\uD800", null],
    ]) {
      const badDetails = await h(
        request(
          MEMBER_A,
          `/sync/shares/${shareA}/log`,
          jsonBody({
            originId: "origin-member-a",
            ops: [
              {
                ...decision("msg-a-1", {
                  options: ["Friday", "Monday"],
                  optionDetails,
                  chosenOption: "Monday",
                }),
                originSeq: 4,
              },
            ],
          }),
        ),
      );
      expect(badDetails.status, JSON.stringify(optionDetails)).toBe(403);
    }
    const padded = await h(
      request(
        MEMBER_A,
        `/sync/shares/${shareA}/log`,
        jsonBody({
          originId: "origin-member-a",
          ops: [
            {
              ...decision("msg-a-1", { options: ["Friday"], chosenOption: " Friday " }),
              originSeq: 4,
            },
          ],
        }),
      ),
    );
    expect(padded.status).toBe(403);
    const nullPick = await h(
      request(
        MEMBER_A,
        `/sync/shares/${shareA}/log`,
        jsonBody({
          originId: "origin-member-a",
          ops: [{ ...decision("msg-a-1", { options: null, chosenOption: null }), originSeq: 4 }],
        }),
      ),
    );
    expect(nullPick.status).toBe(403);
    const bare = await h(
      request(
        MEMBER_A,
        `/sync/shares/${shareA}/log`,
        jsonBody({
          originId: "origin-member-a",
          ops: [{ ...decision("msg-a-1", { options: null }), originSeq: 4 }],
        }),
      ),
    );
    expect(bare.status).toBe(200);
    const noChoice = await h(
      request(
        MEMBER_A,
        `/sync/shares/${shareA}/log`,
        jsonBody({
          originId: "origin-member-a",
          ops: [{ ...decision("msg-a-1", { options: ["Friday", "Monday"] }), originSeq: 5 }],
        }),
      ),
    );
    expect(noChoice.status).toBe(200);
    const goodChoice = await h(
      request(
        MEMBER_A,
        `/sync/shares/${shareA}/log`,
        jsonBody({
          originId: "origin-member-a",
          ops: [
            {
              ...decision("msg-a-1", { options: ["Friday", "Monday"], chosenOption: "Friday" }),
              originSeq: 6,
            },
          ],
        }),
      ),
    );
    expect(goodChoice.status).toBe(200);
  });

  it("refuses a read-only member's append but keeps serving them reads", async () => {
    const storage = await testStorage();
    const h = handler(storage);
    await seedOwnerWorkspace(h);
    const shareId = await createChannelShare(h, MEMBER_A, "read-only");

    const ops = await fetchSharePage(h, MEMBER_A, shareId);
    expect(ops).toHaveLength(3);

    const append = await h(
      request(
        MEMBER_A,
        `/sync/shares/${shareId}/log`,
        jsonBody({
          originId: "origin-member-a",
          ops: [messageAppend("msg-ro", "thread-shared-1", "broadcast reply", MEMBER_A)],
        }),
      ),
    );
    expect(append.status).toBe(403);
    expect((await json(append)).code).toBe("share_read_only");
    const ownerLog = await json(
      await h(request(OWNER, `/sync/${WORKSPACE}/log?since=0&limit=100`)),
    );
    expect(JSON.stringify(ownerLog)).not.toContain("broadcast reply");
  });

  it("rejects a member's forged authorship — a message or reaction claiming another user (MU-C0 gate)", async () => {
    const storage = await testStorage();
    const h = handler(storage);
    await seedOwnerWorkspace(h);
    const shareId = await createChannelShare(h, MEMBER_A);

    const forgedMessage = await h(
      request(
        MEMBER_A,
        `/sync/shares/${shareId}/log`,
        jsonBody({
          originId: "origin-member-a",
          ops: [messageAppend("msg-forged", "thread-shared-1", "forged as B", MEMBER_B)],
        }),
      ),
    );
    expect(forgedMessage.status).toBe(403);
    expect((await json(forgedMessage)).code).toBe("authorship_mismatch");

    const forgedReaction = await h(
      request(
        MEMBER_A,
        `/sync/shares/${shareId}/log`,
        jsonBody({
          originId: "origin-member-a",
          ops: [
            logOp("chat.reaction.set", {
              reactionId: "r-forged",
              messageId: "msg-owner-1",
              threadId: "thread-shared-1",
              emoji: "👍",
              authorId: OWNER,
              authorKind: "human",
              authorDisplayName: "Owner",
              state: "added",
              atMs: 1,
            }),
          ],
        }),
      ),
    );
    expect(forgedReaction.status).toBe(403);
    expect((await json(forgedReaction)).code).toBe("authorship_mismatch");

    const missingAuthor = await h(
      request(
        MEMBER_A,
        `/sync/shares/${shareId}/log`,
        jsonBody({
          originId: "origin-member-a",
          ops: [{ ...messageAppend("msg-anon", "thread-shared-1", "anonymous"), originSeq: 0 }],
        }),
      ),
    );
    expect(missingAuthor.status).toBe(403);
    expect((await json(missingAuthor)).code).toBe("authorship_mismatch");
    const ownerLog = await json(
      await h(request(OWNER, `/sync/${WORKSPACE}/log?since=0&limit=100`)),
    );
    const missingOp = (ownerLog.ops as Array<{ payload: Record<string, unknown> }>).find(
      (op) => op.payload.messageId === "msg-anon",
    );
    expect(missingOp).toBeUndefined();
  });

  it("rejects a batch containing any op outside the shared channel, atomically", async () => {
    const storage = await testStorage();
    const h = handler(storage);
    await seedOwnerWorkspace(h);
    const shareId = await createChannelShare(h, MEMBER_A);

    const attempts: Array<Record<string, unknown>> = [
      messageAppend("msg-leak-1", "thread-private-1", "SNEAK-private-post", MEMBER_A),
      threadCreate("thread-sneak", PRIVATE_WIRE, "sentinel-private-channel"),
      channelCreate("wire-else", "SNEAK-new-channel"),
      {
        originSeq: 0,
        opKind: "moment.append",
        payload: {
          versionId: "main",
          path: "docs/SNEAK.md",
          operation: "write",
          payloadAfterPath: "docs/SNEAK.md",
        },
        recordedAtMs: 1,
      },
      messageAppend("msg-leak-2", "thread-nowhere", "SNEAK-unknown", MEMBER_A),
      // A prototype-chain probe. `toString` lives on Object.prototype, so an
      // `opKind in SERVED_CHAT_FIELDS` test reads a FUNCTION as this kind's
      // field list and throws — a 500 where the refusal belongs. Every kind the
      // allowlist does not own must answer the same 403.
      {
        originSeq: 0,
        opKind: "toString",
        payload: { threadId: "thread-shared-1" },
        recordedAtMs: 1,
      },
      logOp("chat.thread.create", {
        threadId: "thread-private-1",
        title: "",
        createdAtMs: 1,
        channelSlug: "team",
        channelWireId: SHARED_WIRE,
      }),
    ];
    for (const op of attempts) {
      const response = await h(
        request(
          MEMBER_A,
          `/sync/shares/${shareId}/log`,
          jsonBody({
            originId: "origin-member-a",
            ops: [
              { ...messageAppend("msg-ok", "thread-shared-1", "fine", MEMBER_A), originSeq: 0 },
              { ...op, originSeq: 1 },
            ],
          }),
        ),
      );
      expect(response.status, JSON.stringify(op)).toBe(403);
      expect((await json(response)).code).toBe("share_op_rejected");
    }
    const ownerLog = await json(
      await h(request(OWNER, `/sync/${WORKSPACE}/log?since=0&limit=100`)),
    );
    const serialized = JSON.stringify(ownerLog);
    expect(serialized).not.toContain("SNEAK");
    expect(serialized).not.toContain("msg-ok");

    const memberView = JSON.stringify(
      await json(await h(request(MEMBER_A, `/sync/shares/${shareId}/log?since=0&limit=100`))),
    );
    expect(memberView).not.toContain("SENTINEL-private-message");
  });

  it("refuses a member's create under General's or an agent chat's id and accepts the Group's own", async () => {
    const storage = await testStorage();
    const h = handler(storage);
    await seedOwnerWorkspace(h);
    const share = await createGroupShare(h, MEMBER_A);
    const push = (channelId: string) =>
      h(
        request(
          MEMBER_A,
          `/sync/shares/${share}/log`,
          jsonBody({
            originId: "origin-member-a",
            ops: [
              {
                ...channelCreate(SHARED_WIRE, "team"),
                payload: { ...channelCreate(SHARED_WIRE, "team").payload, channelId },
                originSeq: 0,
              },
            ],
          }),
        ),
      );
    for (const channelId of [
      "channel-general",
      "channel-agent-default",
      `personal-dm:p-${"a".repeat(26)}`,
    ]) {
      const refused = await push(channelId);
      expect(refused.status, channelId).toBe(403);
      expect((await json(refused)).code).toBe("share_op_rejected");
    }
    const accepted = await push(`chan-${SHARED_WIRE}`);
    expect(accepted.status).toBe(200);
    expect(await json(accepted)).toMatchObject({ ok: true, accepted: 1, inserted: 1 });
  });

  it("serves chat ops rebuilt from an explicit allowlist — unexpected payload fields never leak", async () => {
    const storage = await testStorage();
    const h = handler(storage);
    await seedOwnerWorkspace(h);
    const extra = await h(
      request(
        OWNER,
        `/sync/${WORKSPACE}/log`,
        jsonBody({
          originId: "origin-owner",
          ops: [
            logOp("chat.message.append", {
              messageId: "msg-extra",
              threadId: "thread-shared-1",
              authorKind: "human",
              authorDisplayName: "Owner",
              authorUserId: OWNER,
              body: "public body",
              createdAtMs: 9,
              SENTINELInternalDeviceId: "device-123",
            }),
          ],
        }),
      ),
    );
    expect(extra.status).toBe(200);
    const shareId = await createChannelShare(h, MEMBER_A);
    const served = JSON.stringify(await fetchSharePage(h, MEMBER_A, shareId));
    expect(served).toContain("public body");
    expect(served).not.toContain("SENTINELInternalDeviceId");
    expect(served).not.toContain("device-123");
  });

  it("explains removal to a revoked member on the next fetch and append while refusing strangers opaquely", async () => {
    const storage = await testStorage();
    const h = handler(storage);
    await seedOwnerWorkspace(h);
    const shareId = await createChannelShare(h, MEMBER_A);
    expect((await h(request(MEMBER_A, `/sync/shares/${shareId}/log?since=0`))).status).toBe(200);

    const revoke = await h(request(OWNER, `/sync/shares/${shareId}/revoke`, { method: "POST" }));
    expect(revoke.status).toBe(200);

    const missing = await denialBytes(
      await h(request(MEMBER_A, "/sync/shares/share-404/log?since=0")),
    );
    const removed = `404:${JSON.stringify({ ok: false, error: "The owner removed your access.", code: "share_access_removed" })}`;
    expect(
      await denialBytes(await h(request(MEMBER_A, `/sync/shares/${shareId}/log?since=0`))),
    ).toBe(removed);
    expect(
      await denialBytes(await h(request(MEMBER_B, `/sync/shares/${shareId}/log?since=0`))),
    ).toBe(missing);
    const appendBody = jsonBody({
      originId: "origin-member-a",
      ops: [messageAppend("msg-late", "thread-shared-1", "after revoke", MEMBER_A)],
    });
    const missingAppend = await denialBytes(
      await h(request(MEMBER_A, "/sync/shares/share-404/log", appendBody)),
    );
    expect(
      await denialBytes(await h(request(MEMBER_A, `/sync/shares/${shareId}/log`, appendBody))),
    ).toBe(removed);
    expect(
      await denialBytes(await h(request(MEMBER_B, `/sync/shares/${shareId}/log`, appendBody))),
    ).toBe(missingAppend);
    const received = (await json(await h(request(MEMBER_A, "/sync/shares")))).received as unknown[];
    expect(received).toEqual([]);
  });

  it("rejects a member append when the revoke lands after every route-level check, inside the write transaction (TOCTOU)", async () => {
    const storage = await testStorage();
    // The revoke commits at the last possible instant: after the route's
    // final shareForRecipient re-check, immediately before the transactional
    // insert. Only the in-transaction guard (running under appendLogBatch's
    // BEGIN IMMEDIATE write lock) can still stop the write.
    const raced = interceptStorage(storage, {
      appendLogBatch: (target, input) => {
        target.revokeShare("share-0", 6000);
        return target.appendLogBatch(input);
      },
    });
    const h = handler(raced);
    await seedOwnerWorkspace(h);
    const shareId = await createChannelShare(h, MEMBER_A);
    expect(shareId).toBe("share-0");

    const response = await h(
      request(
        MEMBER_A,
        `/sync/shares/${shareId}/log`,
        jsonBody({
          originId: "origin-member-a",
          ops: [messageAppend("msg-toctou", "thread-shared-1", "toctou append", MEMBER_A)],
        }),
      ),
    );
    expect(response.status).toBe(404);
    const ownerLog = await json(
      await h(request(OWNER, `/sync/${WORKSPACE}/log?since=0&limit=100`)),
    );
    expect(JSON.stringify(ownerLog)).not.toContain("toctou append");

    // The guard is not a one-way trip: an honest member on an UNREVOKED share
    // still appends end-to-end through the same transactional path.
    const otherShare = await createChannelShare(h, MEMBER_B);
    const honest = await h(
      request(
        MEMBER_B,
        `/sync/shares/${otherShare}/log`,
        jsonBody({
          originId: "origin-member-b",
          ops: [
            {
              ...messageAppend("msg-honest", "thread-shared-1", "honest append", MEMBER_B),
              originSeq: 0,
            },
          ],
        }),
      ),
    );
    expect(honest.status).toBe(200);
    const afterLog = await json(
      await h(request(OWNER, `/sync/${WORKSPACE}/log?since=0&limit=100`)),
    );
    expect(JSON.stringify(afterLog)).toContain("honest append");
  });

  it("keeps member origins namespaced so a member can never extend or collide with an owner origin", async () => {
    const storage = await testStorage();
    const h = handler(storage);
    await seedOwnerWorkspace(h);
    const shareId = await createChannelShare(h, MEMBER_A);

    const hijack = await h(
      request(
        MEMBER_A,
        `/sync/shares/${shareId}/log`,
        jsonBody({
          originId: "origin-owner",
          ops: [
            {
              ...messageAppend("msg-hijack", "thread-shared-1", "hijack attempt", MEMBER_A),
              originSeq: 0,
            },
          ],
        }),
      ),
    );
    // Accepted under the authenticated member's namespace, not the owner's
    // real origin, whose sequence space stays untouched.
    expect(hijack.status).toBe(200);
    const ownerLog = await json(
      await h(request(OWNER, `/sync/${WORKSPACE}/log?since=0&limit=100`)),
    );
    const ops = ownerLog.ops as Array<{ originId: string; originSeq: number }>;
    const ownerOps = ops.filter((op) => op.originId === "origin-owner");
    const hijacked = ops.filter(
      (op) => op.originId === namedShareOrigin(shareId, MEMBER_A, "origin-owner"),
    );
    expect(hijacked).toHaveLength(1);
    const nextSeq = Math.max(...ownerOps.map((op) => op.originSeq)) + 1;
    const ownerAppend = await h(
      request(
        OWNER,
        `/sync/${WORKSPACE}/log`,
        jsonBody({
          originId: "origin-owner",
          ops: [
            {
              ...messageAppend("msg-owner-2", "thread-shared-1", "owner continues", OWNER),
              originSeq: nextSeq,
            },
          ],
        }),
      ),
    );
    expect(ownerAppend.status).toBe(200);
  });
});
