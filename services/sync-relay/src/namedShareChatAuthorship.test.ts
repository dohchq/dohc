import { afterEach, describe, expect, it } from "vitest";
import { namedShareOrigin, type LogAuthorNameLookup } from "./relayLogInputs";
import {
  chatChannelCreate,
  chatMessageAppend,
  chatThreadCreate,
  claimWorkspace,
  closeTestStorage,
  closeTestStorages,
  json,
  jsonBody,
  reopenTestStorage,
  request,
  sequenced,
  storagePath,
  testHandler,
  testStorage,
} from "./testing";

afterEach(closeTestStorages);

async function fixture(lookupUserDisplayName: LogAuthorNameLookup = () => "Recipient") {
  const storage = await testStorage();
  const h = testHandler(storage, { lookupUserDisplayName });
  await claimWorkspace(h, "owner", "workspace");
  expect(
    (
      await h(
        request(
          "owner",
          "/sync/workspace/log",
          jsonBody({
            originId: "owner-device",
            ops: sequenced([
              chatChannelCreate("wire", { name: "Team", slug: "team", type: "chat" }),
              chatThreadCreate("thread", "wire"),
            ]),
          }),
        ),
      )
    ).status,
  ).toBe(200);
  const share = await h(
    request(
      "owner",
      "/sync/workspace/shares",
      jsonBody({ recipientUserId: "recipient", channelWireId: "wire", access: "read-write" }),
    ),
  );
  expect(share.status).toBe(200);
  const { shareId } = (await json(share)) as { shareId: string };
  const push = (ops: ReturnType<typeof sequenced>) =>
    h(
      request(
        "recipient",
        "/sync/shares/" + shareId + "/log",
        jsonBody({ originId: "device", ops }),
      ),
    );
  const coordinate = (originSeq: number) =>
    storage.fetchLogCoordinate({
      workspaceId: "workspace",
      originId: namedShareOrigin(shareId, "recipient", "device"),
      originSeq,
    });
  return { storage, h, shareId, push, coordinate };
}

function message(
  authorKind: "human" | "agent" | "automation",
  extra: Record<string, unknown> = {},
) {
  return chatMessageAppend("message", "thread", "hello", {
    authorKind,
    authorUserId: "recipient",
    authorDisplayName: authorKind === "human" ? "Owner" : "Writer",
    authorOwnerDisplayName: "Owner",
    ...extra,
  });
}

describe("named share chat author names", () => {
  it("refuses a recipient-context moment without storing any of its batch", async () => {
    const f = await fixture();
    const before = f.storage.fetchLogPage({
      workspaceId: "workspace",
      sinceRelaySeq: 0,
      limit: 100,
    });
    const response = await f.push(
      sequenced([
        message("human"),
        {
          opKind: "moment.append",
          payload: {
            authorContext: { kind: "account", accountId: "recipient" },
            momentId: "forbidden",
            versionId: "main",
            objectId: "doc",
            path: "doc.md",
            operation: "write",
          },
        },
      ]),
    );
    expect(response.status).toBe(403);
    expect(await json(response)).toMatchObject({ code: "share_op_rejected" });
    expect(
      f.storage.fetchLogPage({ workspaceId: "workspace", sinceRelaySeq: 0, limit: 100 }),
    ).toEqual(before);
    expect(f.coordinate(0)).toBeNull();
    expect(f.coordinate(1)).toBeNull();
  });

  it("stores and serves the account behind an agent post", async () => {
    const f = await fixture();
    const payload = message("agent", {}).payload;
    const ops = sequenced([{ opKind: "chat.message.append", payload }]);
    expect(await json(await f.push(ops))).toMatchObject({ inserted: 1, skipped: 0 });
    const expected = {
      ...payload,
      authorDisplayName: "Writer",
      authorOwnerDisplayName: "Recipient",
    };
    expect(JSON.parse(f.coordinate(0)!.payloadJson)).toEqual(expected);
    expect(f.coordinate(0)?.admittedAuthorSnapshot).toEqual([
      { kind: "human", humanId: "recipient", humanName: "Recipient" },
    ]);
    for (const [userId, path] of [
      ["owner", "/sync/workspace/log"],
      ["recipient", "/sync/shares/" + f.shareId + "/log"],
    ]) {
      const page = (await json(await f.h(request(userId!, path!)))) as {
        ops: Array<{ opKind: string; payload: Record<string, unknown> }>;
      };
      expect(page.ops.find((op) => op.opKind === "chat.message.append")?.payload).toEqual(expected);
    }
  });

  it("names an agent's reaction through a share for its account, and serves no id of an agent a desktop runs", async () => {
    const f = await fixture();
    const payload = {
      reactionId: "reaction",
      messageId: "message",
      threadId: "thread",
      emoji: "👍",
      authorId: "recipient",
      authorKind: "agent",
      authorAgentId: "codex",
      authorDisplayName: "Owner",
      state: "added",
      atMs: 4,
    };
    const ops = sequenced([message("human"), { opKind: "chat.reaction.set", payload }]);
    expect(await json(await f.push(ops))).toMatchObject({ inserted: 2, skipped: 0 });
    const { authorAgentId: _kept, ...shared } = payload;
    expect(JSON.parse(f.coordinate(1)!.payloadJson)).toEqual({
      ...shared,
      authorDisplayName: "Recipient",
    });
    const page = (await json(
      await f.h(request("recipient", "/sync/shares/" + f.shareId + "/log")),
    )) as { ops: Array<{ opKind: string; payload: Record<string, unknown> }> };
    const served = page.ops.find((op) => op.opKind === "chat.reaction.set")?.payload;
    expect(served).toMatchObject({ authorKind: "agent", authorDisplayName: "Recipient" });
    expect(served).not.toHaveProperty("authorAgentId");
  });

  it("refuses a reaction that names a personal agent", async () => {
    const f = await fixture();
    const payload = {
      reactionId: "reaction",
      messageId: "message",
      threadId: "thread",
      emoji: "👍",
      authorId: "recipient",
      authorKind: "agent",
      authorAgentId: `p-${"a".repeat(26)}`,
      authorDisplayName: "Helper",
      state: "added",
      atMs: 4,
    };
    const response = await f.push(
      sequenced([message("human"), { opKind: "chat.reaction.set", payload }]),
    );
    expect(response.status).toBe(403);
    expect(f.coordinate(1)).toBeNull();
  });

  it.each(["automation"] as const)(
    "reuses the original %s name after a rename, restart, and overlapping batch retry",
    async (authorKind) => {
      let name = "Recipient";
      const f = await fixture(() => name);
      const ops = sequenced([
        chatThreadCreate("new-thread", "wire"),
        message(authorKind, { threadId: "new-thread" }),
      ]);
      expect(await json(await f.push(ops))).toMatchObject({ inserted: 2, skipped: 0 });
      const original = f.coordinate(1)!;
      name = "Renamed recipient";
      const dbPath = storagePath(f.storage);
      closeTestStorage(f.storage);
      const reopened = reopenTestStorage(dbPath);
      const h = testHandler(reopened, { lookupUserDisplayName: () => name });
      const push = (next: ReturnType<typeof sequenced>) =>
        h(
          request(
            "recipient",
            "/sync/shares/" + f.shareId + "/log",
            jsonBody({ originId: "device", ops: next }),
          ),
        );
      expect(await json(await push(ops))).toMatchObject({ inserted: 0, skipped: 2 });
      expect(await json(await push(ops))).toMatchObject({ inserted: 0, skipped: 2 });
      const next = sequenced(
        [message(authorKind, { messageId: "new-message", threadId: "new-thread" })],
        2,
      );
      expect(await json(await push([...ops, ...next]))).toMatchObject({ inserted: 1, skipped: 2 });
      const row = reopened.fetchLogCoordinate({
        workspaceId: "workspace",
        originId: original.originId,
        originSeq: 1,
      });
      expect(row).toEqual(original);
      const newPayload = JSON.parse(
        reopened.fetchLogCoordinate({
          workspaceId: "workspace",
          originId: original.originId,
          originSeq: 2,
        })!.payloadJson,
      ) as Record<string, unknown>;
      expect(newPayload.authorOwnerDisplayName).toBe(name);
      expect(
        reopened
          .fetchLogPage({ workspaceId: "workspace", sinceRelaySeq: 0, limit: 20 })
          .rows.filter((row) => row.originId === original.originId),
      ).toHaveLength(3);
      const changed = ops.map((op) =>
        op.opKind === "chat.message.append"
          ? { ...op, payload: { ...op.payload, body: "changed" } }
          : op,
      );
      expect((await push(changed)).status).toBe(409);
      const renamedAgent = ops.map((op) =>
        op.opKind === "chat.message.append"
          ? { ...op, payload: { ...op.payload, authorDisplayName: "Another writer" } }
          : op,
      );
      expect((await push(renamedAgent)).status).toBe(409);
      const forged = ops.map((op) =>
        op.opKind === "chat.message.append"
          ? { ...op, payload: { ...op.payload, authorUserId: "owner" } }
          : op,
      );
      expect((await push(forged)).status).toBe(403);
      expect(
        reopened.fetchLogCoordinate({
          workspaceId: "workspace",
          originId: original.originId,
          originSeq: 1,
        }),
      ).toEqual(original);
    },
  );

  it("ignores client snapshots and person names, including malformed owner names", async () => {
    const f = await fixture();
    const ops = sequenced([
      message("human", { authorDisplayName: { name: "Owner" }, authorOwnerDisplayName: ["Owner"] }),
    ]);
    const forgedSnapshot = [{ kind: "human", humanId: "owner", humanName: "Owner" }];
    expect(
      await json(
        await f.push(ops.map((op) => ({ ...op, admittedAuthorSnapshot: forgedSnapshot }))),
      ),
    ).toMatchObject({ inserted: 1 });
    expect(JSON.parse(f.coordinate(0)!.payloadJson)).toMatchObject({
      authorDisplayName: "Recipient",
      authorUserId: "recipient",
    });
    expect(JSON.parse(f.coordinate(0)!.payloadJson)).not.toHaveProperty("authorOwnerDisplayName");
    const retry = ops.map((op) => ({
      ...op,
      payload: { ...op.payload, authorDisplayName: "Another claim", authorOwnerDisplayName: null },
    }));
    expect(await json(await f.push(retry))).toMatchObject({ inserted: 0, skipped: 1 });
  });
});
