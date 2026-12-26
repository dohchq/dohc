import { chatNoticeReached } from "./chatMessageInterest";
import { createReceivedIdentity } from "./receivedIdentity";
import { afterEach, describe, expect, it } from "vitest";
import type { SyncRelayHandler } from "./server";
import type { SyncRelayStorage } from "./storage";
import type { StorageContext } from "./storage/context";
import {
  LINK_KEY,
  claimWorkspace as claim,
  closeTestStorages,
  createShare as mint,
  json,
  jsonBody,
  putBlob,
  request,
  appendLog,
  logOp,
  moment,
  nextOpSeq,
  resetOpSeq,
  type LogOp,
  testHandler,
  testStorage,
} from "./testing";

// Chat follows the file share, driven through the real routes.
//
// Everything here goes through HTTP: the granter appends real moments and real
// chat ops to its own log, the recipient reads and writes through its share,
// and the assertions are on response bodies. A test that faked the resolving
// would prove nothing — the resolvers are the boundary, and the log is the
// only thing that knows where a file is now.
//
// The file layout every case is built on:
//   docs/in.md -> object-in inside the selector ["docs"]
//   notes/out.md -> object-out outside it
// and two threads, one on each.

afterEach(closeTestStorages);

function handler(storage: SyncRelayStorage): SyncRelayHandler {
  return testHandler(storage, { nowMs: () => 4242 });
}

const GRANTER = "granter";
const RECIPIENT = "recipient";
const WORKSPACE = "workspace-a";
const CONTENT = "what each file says";

function fileMoment(objectId: string, path: string, beforePath?: string) {
  const originSeq = nextOpSeq();
  return moment(path, CONTENT, {
    originSeq,
    momentId: `moment-${objectId}-${originSeq}`,
    objectId,
    operation: beforePath ? "rename" : "write",
    beforePath: beforePath ?? null,
    beforeContent: beforePath ? CONTENT : null,
    payload: beforePath ? { beforePath, beforePresent: "null" } : {},
  });
}

function threadCreate(threadId: string, objectId: string, title: string) {
  return logOp("chat.thread.create", {
    threadId,
    title,
    createdAtMs: 100,
    linkedAtMs: 101,
    linkedObjectId: objectId,
    linkedPathHint: "docs/hint-captured-once.md",
  });
}

function message(messageId: string, threadId: string, body: string, authorDisplayName = "Granter") {
  return logOp("chat.message.append", {
    messageId,
    threadId,
    authorKind: "human",
    authorDisplayName,
    authorUserId: GRANTER,
    body,
    createdAtMs: 200,
  });
}

function pushOps(
  h: SyncRelayHandler,
  shareId: string,
  ops: LogOp[],
  originId = "recipient-origin",
) {
  return h(request(RECIPIENT, `/sync/shares/${shareId}/log`, jsonBody({ originId, ops })));
}

function recipientThread(threadId = "thread-recipient"): LogOp {
  return {
    originSeq: 0,
    opKind: "chat.thread.create",
    recordedAtMs: 5000,
    payload: {
      threadId,
      title: "A question",
      createdAtMs: 5000,
      linkedAtMs: 5000,
      linkedPath: "docs/in.md",
    },
  };
}

function recipientMessage(
  originSeq: number,
  messageId: string,
  threadId: string,
  body: string,
): LogOp {
  const recordedAtMs = 5000 + originSeq;
  return {
    originSeq,
    opKind: "chat.message.append",
    recordedAtMs,
    payload: {
      messageId,
      threadId,
      authorKind: "human",
      authorDisplayName: "Recipient",
      authorUserId: RECIPIENT,
      body,
      createdAtMs: recordedAtMs,
    },
  };
}

async function claimWorkspace(h: SyncRelayHandler): Promise<void> {
  await claim(h, GRANTER, WORKSPACE);
  await putBlob(h, GRANTER, WORKSPACE, CONTENT);
}

async function createShare(
  h: SyncRelayHandler,
  access: "view" | "comment" | "edit",
  paths: string[] = ["docs"],
  versionId?: string,
): Promise<string> {
  return mint(h, GRANTER, WORKSPACE, { recipientUserId: RECIPIENT, paths, access, versionId });
}

async function readShareLog(
  h: SyncRelayHandler,
  shareId: string,
): Promise<Array<{ opKind: string; payload: Record<string, unknown> }>> {
  const response = await h(request(RECIPIENT, `/sync/shares/${shareId}/log?since=0&limit=500`));
  expect(response.status).toBe(200);
  const body = await json(response);
  return body.ops as Array<{ opKind: string; payload: Record<string, unknown> }>;
}

function chatOps(
  ops: Array<{ opKind: string; payload: Record<string, unknown> }>,
): Array<{ opKind: string; payload: Record<string, unknown> }> {
  return ops.filter((op) => op.opKind.startsWith("chat."));
}

async function seedWorkspace(h: SyncRelayHandler) {
  await claimWorkspace(h);
  resetOpSeq();
  const append = (...ops: LogOp[]) => appendLog(h, GRANTER, WORKSPACE, ops);
  await append(
    fileMoment("object-in", "docs/in.md"),
    fileMoment("object-out", "notes/out.md"),
    threadCreate("thread-in", "object-in", "About the shared file"),
    threadCreate("thread-out", "object-out", "SENTINEL-OUT-OF-SELECTOR"),
    message("m-in", "thread-in", "inside"),
    message("m-out", "thread-out", "SENTINEL-OUT-OF-SELECTOR-BODY"),
  );
  return append;
}

describe("chat over a file share", () => {
  it("serves the in-selector thread with a token and path hint and leaks no sentinel from the outside one", async () => {
    const storage = await testStorage();
    const h = handler(storage);
    await seedWorkspace(h);
    const shareId = await createShare(h, "view");

    const response = await h(request(RECIPIENT, `/sync/shares/${shareId}/log?since=0&limit=500`));
    expect(response.status).toBe(200);
    const body = await response.text();
    for (const sentinel of [
      "SENTINEL-OUT-OF-SELECTOR",
      "SENTINEL-OUT-OF-SELECTOR-BODY",
      "notes/out.md",
      "thread-out",
      "object-in",
      "docs/hint-captured-once.md",
    ]) {
      expect(body, sentinel).not.toContain(sentinel);
    }

    const served = chatOps(JSON.parse(body).ops);
    expect(served.map((op) => op.opKind)).toEqual(["chat.thread.create", "chat.message.append"]);
    expect(served[0]?.payload).toEqual({
      threadId: "thread-in",
      title: "About the shared file",
      createdAtMs: 100,
      linkedAtMs: 101,
      linkedObjectId: createReceivedIdentity(LINK_KEY).object(
        ["user", RECIPIENT],
        WORKSPACE,
        "object-in",
      ),
      linkedPathHint: "docs/in.md",
    });
  });

  it("stops serving a file's threads the moment it is renamed out of the selector", async () => {
    const storage = await testStorage();
    const h = handler(storage);
    const append = await seedWorkspace(h);
    const shareId = await createShare(h, "view");
    expect(chatOps(await readShareLog(h, shareId))).toHaveLength(2);

    await append(fileMoment("object-in", "notes/moved.md", "docs/in.md"));

    const after = await readShareLog(h, shareId);
    expect(
      chatOps(after),
      "a file renamed out of the selector must stop serving its threads",
    ).toHaveLength(0);
  });

  it("accepts a comment recipient's own thread and message, and serves them back", async () => {
    const storage = await testStorage();
    const h = handler(storage);
    await seedWorkspace(h);
    const shareId = await createShare(h, "comment");

    // A recipient names the file by PATH: its own object ids are local and
    // mean nothing to the granter.
    const push = await pushOps(h, shareId, [
      recipientThread(),
      recipientMessage(1, "m-recipient", "thread-recipient", "why this line?"),
    ]);
    expect(push.status, await push.clone().text()).toBe(200);
    expect(await json(push)).toMatchObject({ ok: true, accepted: 2, inserted: 2 });

    // A later batch on the same thread, resolved from the log rather than from
    // the batch: without the path binding this is where a recipient's own
    // thread would go dead.
    const second = await pushOps(h, shareId, [
      recipientMessage(2, "m-recipient-2", "thread-recipient", "and this one"),
    ]);
    expect(second.status, "a recipient's own thread must still resolve in a later batch").toBe(200);

    const served = chatOps(await readShareLog(h, shareId));
    expect(served.map((op) => op.payload.messageId).filter(Boolean)).toContain("m-recipient");
    expect(served.map((op) => op.payload.messageId).filter(Boolean)).toContain("m-recipient-2");
  });

  it("names each comment's author by their account, never as the owner's computer named them", async () => {
    const storage = await testStorage();
    const names: Record<string, string | null> = { [GRANTER]: "Sam", [RECIPIENT]: null };
    const h = testHandler(storage, {
      nowMs: () => 4242,
      lookupUserDisplayName: (userId) => names[userId] ?? null,
    });
    const append = await seedWorkspace(h);
    // A computer with no profile name calls its own person "You".
    await append(message("m-you", "thread-in", "from a computer with no name", "You"));
    const shareId = await createShare(h, "comment");

    const served = chatOps(await readShareLog(h, shareId));
    const byId = (messageId: string) =>
      served.find((op) => op.payload.messageId === messageId)?.payload.authorDisplayName;
    expect(byId("m-in")).toBe("Sam");
    expect(byId("m-you")).toBe("Sam");

    names[GRANTER] = null;
    const unnamed = chatOps(await readShareLog(h, shareId));
    expect(unnamed.find((op) => op.payload.messageId === "m-you")?.payload.authorDisplayName).toBe(
      "No name",
    );
  });

  it("rejects the whole batch when one op names a thread outside the selector", async () => {
    const storage = await testStorage();
    const h = handler(storage);
    await seedWorkspace(h);
    const shareId = await createShare(h, "comment");

    const push = await pushOps(h, shareId, [
      recipientMessage(0, "m-ok", "thread-in", "fine"),
      recipientMessage(1, "m-bad", "thread-out", "should never land"),
    ]);
    expect(push.status).toBe(403);
    expect((await json(push)).code).toBe("share_op_rejected");
    const served = chatOps(await readShareLog(h, shareId));
    expect(served.map((op) => op.payload.messageId)).not.toContain("m-ok");
  });

  it("refuses a view recipient's append and lands nothing", async () => {
    const storage = await testStorage();
    const h = handler(storage);
    await seedWorkspace(h);
    const shareId = await createShare(h, "view");

    const push = await pushOps(h, shareId, [
      recipientMessage(0, "m-view", "thread-in", "not allowed"),
    ]);
    expect(push.status).toBe(403);
    expect((await json(push)).code).toBe("share_read_only");
    const served = chatOps(await readShareLog(h, shareId));
    expect(served.map((op) => op.payload.messageId)).not.toContain("m-view");
  });

  // A share of one version carries its files as they were saved and no
  // comments, with or without paths: comments follow the live files.
  it("serves no chat at all through a version share, at any level", async () => {
    const storage = await testStorage();
    const h = handler(storage);
    await seedWorkspace(h);

    const created = await json(
      await h(
        request(
          GRANTER,
          `/sync/${WORKSPACE}/shares`,
          jsonBody({ recipientUserId: RECIPIENT, versionId: "v1", access: "comment" }),
        ),
      ),
    );
    const shareId = created.shareId as string;
    const body = await (
      await h(request(RECIPIENT, `/sync/shares/${shareId}/log?since=0&limit=500`))
    ).text();

    expect(
      chatOps(JSON.parse(body).ops),
      "a version share must carry no conversation about any file",
    ).toHaveLength(0);
    for (const sentinel of ["thread-in", "About the shared file", "docs/in.md"]) {
      expect(body, sentinel).not.toContain(sentinel);
    }

    // And it accepts none either: chat is the only thing that is appendable,
    // so a version share is not appendable at all.
    const push = await pushOps(h, shareId, []);
    expect(push.status).toBe(403);
    expect((await json(push)).code).toBe("share_read_only");
  });

  // Comments follow the live files, so a share of one version that names paths
  // carries none of them, whenever they were written, and no Notice reaches
  // through it. A share of main carries them all.
  for (const [versionId, access] of [
    [null, "view"],
    ["v1", "edit"],
  ] as const) {
    const shape =
      versionId === null ? "a share of main" : `pinned to the id "${versionId}" at ${access}`;
    it(`serves comments only through a share of main: ${shape}`, async () => {
      const storage = await testStorage();
      const h = handler(storage);
      const append = await seedWorkspace(h);
      const shareId = await createShare(h, access, ["docs"], versionId ?? undefined);
      await append(
        message("m-later", "thread-in", "later"),
        threadCreate("thread-later", "object-in", "Another thread"),
      );

      const ops = await readShareLog(h, shareId);
      const served = chatOps(ops).map((op) => op.payload.body ?? op.payload.title);
      if (versionId !== null) {
        expect(JSON.stringify(ops)).not.toContain("About the shared file");
        expect(JSON.stringify(ops)).not.toContain("thread-later");
      }
      expect(served).toEqual(
        versionId === null ? ["About the shared file", "inside", "later", "Another thread"] : [],
      );
      for (const threadId of ["thread-in", "thread-later"]) {
        const reached = chatNoticeReached(
          storage as unknown as StorageContext,
          RECIPIENT,
          shareId,
          WORKSPACE,
          threadId,
        );
        expect(reached, threadId).toBe(versionId === null);
      }
    });
  }

  // Comments follow the live files, so only a share of main takes them: the
  // same rule the desktop and the engine apply to a received share.
  it("takes a comment, reply or reaction only through a share of main", async () => {
    const storage = await testStorage();
    const h = handler(storage);
    await seedWorkspace(h);
    const pinned = await createShare(h, "comment", ["docs"], "v1");
    const live = await createShare(h, "comment", ["docs"]);
    const writes = {
      comment: recipientThread("thread-new"),
      reply: recipientMessage(0, "m-reply", "thread-in", "a reply"),
      reaction: {
        originSeq: 0,
        recordedAtMs: 5000,
        opKind: "chat.reaction.set",
        payload: {
          reactionId: "reaction-resolve",
          messageId: "m-in",
          threadId: "thread-in",
          emoji: "✅",
          authorId: RECIPIENT,
          authorKind: "human",
          authorDisplayName: "Recipient",
          state: "added",
          atMs: 5000,
        },
      },
    };
    const push = (shareId: string, write: LogOp) =>
      pushOps(h, shareId, [write], `origin-${write.opKind}`);

    for (const [name, write] of Object.entries(writes)) {
      const refused = await push(pinned, write);
      expect(refused.status, name).toBe(403);
      expect((await json(refused)).code, name).toBe("share_read_only");
      const accepted = await push(live, write);
      expect(accepted.status, `${name}: ${await accepted.clone().text()}`).toBe(200);
      expect(await json(accepted), name).toMatchObject({ accepted: 1, inserted: 1 });
    }
  });

  it("stores a recipient's create bound to the granter's object, not to a path", async () => {
    const storage = await testStorage();
    const h = handler(storage);
    await seedWorkspace(h);
    const shareId = await createShare(h, "comment");

    const push = await pushOps(h, shareId, [recipientThread()]);
    expect(push.status, await push.clone().text()).toBe(200);

    const binding = storage.findThreadCreateFileBinding(WORKSPACE, "thread-recipient");
    expect(binding, "persisting the path leaves the thread unable to follow its file").toEqual({
      kind: "object",
      objectId: "object-in",
    });
  });
});

describe("the append gate accepts chat only", () => {
  async function ownerLog(h: SyncRelayHandler): Promise<unknown[]> {
    const response = await h(request(GRANTER, `/sync/${WORKSPACE}/log?since=0&limit=500`));
    expect(response.status, await response.clone().text()).toBe(200);
    return (await json(response)).ops as unknown[];
  }

  // A moment shaped exactly like one the granter's own engine writes, so the
  // read filter admits it: every path it names is inside the selector and its
  // version matches. Only the append filter can refuse this.
  const DELETE_MOMENT: LogOp = {
    originSeq: 0,
    opKind: "moment.append",
    recordedAtMs: 5000,
    payload: {
      momentId: "moment-forged",
      versionId: "main",
      objectId: "object-in",
      path: "docs/in.md",
      recordedAtMs: 5000,
      operation: "delete",
      payloadBeforeBlobSha256: null,
      payloadBeforePath: "docs/in.md",
      payloadAfterBlobSha256: null,
      payloadAfterPath: null,
      metadata: { origin: "user" },
      beforePresent: "null",
    },
  };

  it("refuses an edit recipient's delete moment and lands nothing", async () => {
    const storage = await testStorage();
    const h = handler(storage);
    await seedWorkspace(h);
    const shareId = await createShare(h, "edit");
    const before = await ownerLog(h);

    const push = await pushOps(h, shareId, [DELETE_MOMENT]);

    expect(push.status, await push.clone().text()).toBe(403);
    expect((await json(push)).code).toBe("share_op_rejected");
    expect(await ownerLog(h), "a recipient's delete must never reach the granter's log").toEqual(
      before,
    );
    expect(storage.objectCurrentPath(WORKSPACE, "object-in")).toBe("docs/in.md");
  });
});
