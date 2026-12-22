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
  request,
  sha256,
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

interface OwnerOp {
  originSeq: number;
  opKind: string;
  payload: Record<string, unknown>;
  recordedAtMs: number;
}

// The granter's own log, appended through the owner route in order. One
// counter per test run keeps origin_seq dense, which the append route requires.
class OwnerLog {
  private seq = 0;

  constructor(private readonly h: SyncRelayHandler) {}

  private op(opKind: string, payload: Record<string, unknown>): OwnerOp {
    const originSeq = this.seq++;
    return { originSeq, opKind, payload, recordedAtMs: 1000 + originSeq };
  }

  moment(objectId: string, path: string, overrides: Record<string, unknown> = {}): OwnerOp {
    return this.op("moment.append", {
      momentId: `moment-${objectId}-${this.seq}`,
      versionId: "main",
      objectId,
      path,
      recordedAtMs: 1000 + this.seq,
      operation: "write",
      payloadBeforeBlobSha256: null,
      payloadBeforePath: null,
      // No blob: the relay validates every referenced sha against its own
      // store, and none of these cases is about content. The one case that IS
      // about a blob uploads a real one.
      payloadAfterBlobSha256: null,
      payloadAfterPath: path,
      metadata: { origin: "user" },
      beforePresent: "null",
      ...overrides,
    });
  }

  // A rename carries both ends and keeps the object id, which is exactly why
  // the relay can follow a file without a new op kind.
  rename(objectId: string, before: string, after: string): OwnerOp {
    return this.moment(objectId, after, {
      operation: "rename",
      payloadBeforePath: before,
      beforePath: before,
      payloadAfterPath: after,
    });
  }

  delete(objectId: string, path: string): OwnerOp {
    return this.moment(objectId, path, {
      operation: "delete",
      payloadAfterBlobSha256: null,
      payloadAfterPath: null,
    });
  }

  threadCreate(threadId: string, objectId: string, title: string): OwnerOp {
    return this.op("chat.thread.create", {
      threadId,
      title,
      createdAtMs: 100,
      linkedAtMs: 101,
      linkedObjectId: objectId,
      linkedPathHint: "docs/hint-captured-once.md",
    });
  }

  message(
    messageId: string,
    threadId: string,
    body: string,
    authorDisplayName = "Granter",
  ): OwnerOp {
    return this.op("chat.message.append", {
      messageId,
      threadId,
      authorKind: "human",
      authorDisplayName,
      authorUserId: GRANTER,
      body,
      createdAtMs: 200,
    });
  }

  async append(...ops: OwnerOp[]): Promise<void> {
    const response = await this.h(
      request(GRANTER, `/sync/${WORKSPACE}/log`, jsonBody({ originId: "origin-a", ops })),
    );
    expect(response.status, await response.clone().text()).toBe(200);
  }
}

async function claimWorkspace(h: SyncRelayHandler): Promise<void> {
  await claim(h, GRANTER, WORKSPACE);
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

async function seedWorkspace(h: SyncRelayHandler): Promise<OwnerLog> {
  await claimWorkspace(h);
  const log = new OwnerLog(h);
  await log.append(
    log.moment("object-in", "docs/in.md"),
    log.moment("object-out", "notes/out.md"),
    log.threadCreate("thread-in", "object-in", "About the shared file"),
    log.threadCreate("thread-out", "object-out", "SENTINEL-OUT-OF-SELECTOR"),
    log.message("m-in", "thread-in", "inside"),
    log.message("m-out", "thread-out", "SENTINEL-OUT-OF-SELECTOR-BODY"),
  );
  return log;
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
    const log = await seedWorkspace(h);
    const shareId = await createShare(h, "view");
    expect(chatOps(await readShareLog(h, shareId))).toHaveLength(2);

    await log.append(log.rename("object-in", "docs/in.md", "notes/moved.md"));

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
    const push = await h(
      request(
        RECIPIENT,
        `/sync/shares/${shareId}/log`,
        jsonBody({
          originId: "recipient-origin",
          ops: [
            {
              originSeq: 0,
              opKind: "chat.thread.create",
              recordedAtMs: 5000,
              payload: {
                threadId: "thread-recipient",
                title: "A question",
                createdAtMs: 5000,
                linkedAtMs: 5000,
                linkedPath: "docs/in.md",
              },
            },
            {
              originSeq: 1,
              opKind: "chat.message.append",
              recordedAtMs: 5001,
              payload: {
                messageId: "m-recipient",
                threadId: "thread-recipient",
                authorKind: "human",
                authorDisplayName: "Recipient",
                authorUserId: RECIPIENT,
                body: "why this line?",
                createdAtMs: 5001,
              },
            },
          ],
        }),
      ),
    );
    expect(push.status, await push.clone().text()).toBe(200);
    expect(await json(push)).toMatchObject({ ok: true, accepted: 2, inserted: 2 });

    // A later batch on the same thread, resolved from the log rather than from
    // the batch: without the path binding this is where a recipient's own
    // thread would go dead.
    const second = await h(
      request(
        RECIPIENT,
        `/sync/shares/${shareId}/log`,
        jsonBody({
          originId: "recipient-origin",
          ops: [
            {
              originSeq: 2,
              opKind: "chat.message.append",
              recordedAtMs: 5002,
              payload: {
                messageId: "m-recipient-2",
                threadId: "thread-recipient",
                authorKind: "human",
                authorDisplayName: "Recipient",
                authorUserId: RECIPIENT,
                body: "and this one",
                createdAtMs: 5002,
              },
            },
          ],
        }),
      ),
    );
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
    const log = await seedWorkspace(h);
    // A computer with no profile name calls its own person "You".
    await log.append(log.message("m-you", "thread-in", "from a computer with no name", "You"));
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

    const push = await h(
      request(
        RECIPIENT,
        `/sync/shares/${shareId}/log`,
        jsonBody({
          originId: "recipient-origin",
          ops: [
            {
              originSeq: 0,
              opKind: "chat.message.append",
              recordedAtMs: 5000,
              payload: {
                messageId: "m-ok",
                threadId: "thread-in",
                authorKind: "human",
                authorDisplayName: "Recipient",
                authorUserId: RECIPIENT,
                body: "fine",
                createdAtMs: 5000,
              },
            },
            {
              originSeq: 1,
              opKind: "chat.message.append",
              recordedAtMs: 5001,
              payload: {
                messageId: "m-bad",
                threadId: "thread-out",
                authorKind: "human",
                authorDisplayName: "Recipient",
                authorUserId: RECIPIENT,
                body: "should never land",
                createdAtMs: 5001,
              },
            },
          ],
        }),
      ),
    );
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

    const push = await h(
      request(
        RECIPIENT,
        `/sync/shares/${shareId}/log`,
        jsonBody({
          originId: "recipient-origin",
          ops: [
            {
              originSeq: 0,
              opKind: "chat.message.append",
              recordedAtMs: 5000,
              payload: {
                messageId: "m-view",
                threadId: "thread-in",
                authorKind: "human",
                authorDisplayName: "Recipient",
                authorUserId: RECIPIENT,
                body: "not allowed",
                createdAtMs: 5000,
              },
            },
          ],
        }),
      ),
    );
    expect(push.status).toBe(403);
    expect((await json(push)).code).toBe("share_read_only");
    const served = chatOps(await readShareLog(h, shareId));
    expect(served.map((op) => op.payload.messageId)).not.toContain("m-view");
  });

  // A version share has no paths, and `pathVisibleThroughShare` reads an
  // empty path list as "every tracked path". For files that is bounded by the
  // version check; chat has no version to check, so the same rule would serve
  // the live discussion about every file on main, including files created
  // long after the version and never in it. Chat follows paths, and only
  // paths.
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
    const push = await h(
      request(
        RECIPIENT,
        `/sync/shares/${shareId}/log`,
        jsonBody({ originId: "recipient-origin", ops: [] }),
      ),
    );
    expect(push.status).toBe(403);
    expect((await json(push)).code).toBe("share_read_only");
  });

  // Comments follow the live files, so a share of one version that names paths
  // carries none of them, whenever they were written, and no Notice reaches
  // through it. A share of main carries them all.
  for (const [versionId, access] of [
    [null, "view"],
    ...["v1", "main"].flatMap((pin) =>
      (["view", "comment", "edit"] as const).map((level) => [pin, level] as const),
    ),
  ] as const) {
    const shape =
      versionId === null ? "a share of main" : `pinned to the id "${versionId}" at ${access}`;
    it(`serves comments only through a share of main: ${shape}`, async () => {
      const storage = await testStorage();
      const h = handler(storage);
      const log = await seedWorkspace(h);
      const shareId = await createShare(h, access, ["docs"], versionId ?? undefined);
      await log.append(
        log.message("m-later", "thread-in", "later"),
        log.threadCreate("thread-later", "object-in", "Another thread"),
      );

      const served = chatOps(await readShareLog(h, shareId)).map(
        (op) => op.payload.body ?? op.payload.title,
      );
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
      comment: {
        opKind: "chat.thread.create",
        payload: {
          threadId: "thread-new",
          title: "A question",
          createdAtMs: 5000,
          linkedAtMs: 5000,
          linkedPath: "docs/in.md",
        },
      },
      reply: {
        opKind: "chat.message.append",
        payload: {
          messageId: "m-reply",
          threadId: "thread-in",
          authorKind: "human",
          authorDisplayName: "Recipient",
          authorUserId: RECIPIENT,
          body: "a reply",
          createdAtMs: 5000,
        },
      },
      reaction: {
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
    const push = (shareId: string, write: { opKind: string; payload: object }) =>
      h(
        request(
          RECIPIENT,
          `/sync/shares/${shareId}/log`,
          jsonBody({
            originId: `origin-${write.opKind}`,
            ops: [{ originSeq: 0, recordedAtMs: 5000, ...write }],
          }),
        ),
      );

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

    await h(
      request(
        RECIPIENT,
        `/sync/shares/${shareId}/log`,
        jsonBody({
          originId: "recipient-origin",
          ops: [
            {
              originSeq: 0,
              opKind: "chat.thread.create",
              recordedAtMs: 5000,
              payload: {
                threadId: "thread-recipient",
                title: "A question",
                createdAtMs: 5000,
                linkedAtMs: 5000,
                linkedPath: "docs/in.md",
              },
            },
          ],
        }),
      ),
    );

    const binding = storage.findThreadCreateFileBinding(WORKSPACE, "thread-recipient");
    expect(binding, "persisting the path leaves the thread unable to follow its file").toEqual({
      kind: "object",
      objectId: "object-in",
    });
  });

  it("makes no blob reachable through a chat op", async () => {
    // Chat decisions carry `blobSha256s: []`, and the share-blob route reads
    // exactly that to decide reachability. The outside file has a real blob on
    // the relay and a thread of its own; a chat branch that exposed a hash
    // would make that blob fetchable through a share that covers neither.
    const storage = await testStorage();
    const h = handler(storage);
    const log = await seedWorkspace(h);
    const content = "the outside file's content";
    const sha = sha256(content);
    const upload = await h(
      request(GRANTER, `/sync/${WORKSPACE}/blobs/${sha}`, { method: "PUT", body: content }),
    );
    expect(upload.status).toBe(200);
    await log.append(log.moment("object-out", "notes/out.md", { payloadAfterBlobSha256: sha }));
    const shareId = await createShare(h, "comment");
    const response = await h(request(RECIPIENT, `/sync/shares/${shareId}/blobs/${sha}`));
    expect(response.status).toBe(404);
  });
});

describe("the append gate accepts chat only", () => {
  const LEVELS = ["comment", "edit"] as const;

  async function ownerLog(h: SyncRelayHandler): Promise<unknown[]> {
    const response = await h(request(GRANTER, `/sync/${WORKSPACE}/log?since=0&limit=500`));
    expect(response.status, await response.clone().text()).toBe(200);
    return (await json(response)).ops as unknown[];
  }

  function pushOp(
    h: SyncRelayHandler,
    shareId: string,
    opKind: string,
    payload: Record<string, unknown>,
  ): Promise<Response> {
    return h(
      request(
        RECIPIENT,
        `/sync/shares/${shareId}/log`,
        jsonBody({
          originId: "recipient-origin",
          ops: [{ originSeq: 0, opKind, recordedAtMs: 5000, payload }],
        }),
      ),
    );
  }

  // A moment shaped exactly like one the granter's own engine writes, so the
  // read filter admits it: every path it names is inside the selector and its
  // version matches. Only the append filter can refuse this.
  function forgedMoment(overrides: Record<string, unknown>): Record<string, unknown> {
    return {
      momentId: "moment-forged",
      versionId: "main",
      objectId: "object-in",
      path: "docs/in.md",
      recordedAtMs: 5000,
      operation: "write",
      payloadBeforeBlobSha256: null,
      payloadBeforePath: null,
      payloadAfterBlobSha256: null,
      payloadAfterPath: "docs/in.md",
      metadata: { origin: "user" },
      beforePresent: "null",
      ...overrides,
    };
  }

  const DELETE_MOMENT = forgedMoment({
    operation: "delete",
    payloadBeforePath: "docs/in.md",
    payloadAfterPath: null,
  });

  const RENAME_MOMENT = forgedMoment({
    operation: "rename",
    path: "docs/renamed.md",
    payloadBeforePath: "docs/in.md",
    beforePath: "docs/in.md",
    payloadAfterPath: "docs/renamed.md",
  });

  for (const access of LEVELS) {
    it(`refuses a ${access} recipient's delete moment and lands nothing`, async () => {
      const storage = await testStorage();
      const h = handler(storage);
      await seedWorkspace(h);
      const shareId = await createShare(h, access);
      const before = await ownerLog(h);

      const push = await pushOp(h, shareId, "moment.append", DELETE_MOMENT);

      expect(push.status, await push.clone().text()).toBe(403);
      expect((await json(push)).code).toBe("share_op_rejected");
      expect(await ownerLog(h), "a recipient's delete must never reach the granter's log").toEqual(
        before,
      );
      expect(storage.objectCurrentPath(WORKSPACE, "object-in")).toBe("docs/in.md");
    });

    it(`refuses a ${access} recipient's rename moment and lands nothing`, async () => {
      const storage = await testStorage();
      const h = handler(storage);
      await seedWorkspace(h);
      const shareId = await createShare(h, access);
      const before = await ownerLog(h);

      const push = await pushOp(h, shareId, "moment.append", RENAME_MOMENT);

      expect(push.status, await push.clone().text()).toBe(403);
      expect((await json(push)).code).toBe("share_op_rejected");
      expect(await ownerLog(h), "a recipient's rename must never reach the granter's log").toEqual(
        before,
      );
      expect(storage.objectCurrentPath(WORKSPACE, "object-in")).toBe("docs/in.md");
    });

    it(`refuses a ${access} recipient's workspace.init and lands nothing`, async () => {
      const storage = await testStorage();
      const h = handler(storage);
      await seedWorkspace(h);
      const shareId = await createShare(h, access);
      const before = await ownerLog(h);

      const push = await pushOp(h, shareId, "workspace.init", {});

      expect(push.status, await push.clone().text()).toBe(403);
      expect((await json(push)).code).toBe("share_op_rejected");
      expect(
        await ownerLog(h),
        "the payload-free bootstrap op is a read op and must not append",
      ).toEqual(before);
    });

    it(`refuses a ${access} recipient's version.create and lands nothing`, async () => {
      const storage = await testStorage();
      const h = handler(storage);
      await seedWorkspace(h);
      // The read filter admits a version.create matching a share's pinned id,
      // so only the append side stands between this op and the owner's log.
      const shareId = await createShare(h, access, ["docs"], "v-shared");
      const before = await ownerLog(h);

      const push = await pushOp(h, shareId, "version.create", {
        versionId: "v-shared",
        forkSnapshots: [],
      });

      expect(push.status, await push.clone().text()).toBe(403);
      expect((await json(push)).code).toBe("share_read_only");
      expect(
        await ownerLog(h),
        "a recipient must not create a version in the granter's workspace",
      ).toEqual(before);
    });

    it(`still accepts a ${access} recipient's chat, unchanged`, async () => {
      const storage = await testStorage();
      const h = handler(storage);
      await seedWorkspace(h);
      const shareId = await createShare(h, access);

      const push = await h(
        request(
          RECIPIENT,
          `/sync/shares/${shareId}/log`,
          jsonBody({
            originId: "recipient-origin",
            ops: [
              {
                originSeq: 0,
                opKind: "chat.thread.create",
                recordedAtMs: 5000,
                payload: {
                  threadId: `thread-${access}`,
                  title: "Still fine",
                  createdAtMs: 5000,
                  linkedAtMs: 5000,
                  linkedPath: "docs/in.md",
                },
              },
              {
                originSeq: 1,
                opKind: "chat.message.append",
                recordedAtMs: 5001,
                payload: {
                  messageId: `m-${access}`,
                  threadId: `thread-${access}`,
                  authorKind: "human",
                  authorDisplayName: "Recipient",
                  authorUserId: RECIPIENT,
                  body: "the gate must not close on chat",
                  createdAtMs: 5001,
                },
              },
            ],
          }),
        ),
      );

      expect(push.status, await push.clone().text()).toBe(200);
      expect(await json(push)).toMatchObject({ ok: true, accepted: 2, inserted: 2 });
      const served = chatOps(await readShareLog(h, shareId));
      expect(served.map((op) => op.payload.messageId).filter(Boolean)).toContain(`m-${access}`);
    });
  }

  it("refuses the same bytes at comment and at edit", async () => {
    // A level-specific refusal would tell a probing recipient which level it
    // holds. Both levels answer with the identical status and body.
    const refusals: string[] = [];
    for (const access of LEVELS) {
      const storage = await testStorage();
      const h = handler(storage);
      await seedWorkspace(h);
      const shareId = await createShare(h, access);
      const push = await pushOp(h, shareId, "moment.append", DELETE_MOMENT);
      refusals.push(`${push.status} ${await push.text()}`);
    }
    for (const refusal of refusals) {
      expect(refusal, "identical is only meaningful if both refuse").toContain("403");
      expect(refusal).toContain("share_op_rejected");
    }
    expect(refusals[0]).toBe(refusals[1]);
  });
});
