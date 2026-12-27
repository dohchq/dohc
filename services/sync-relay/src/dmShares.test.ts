import { namedShareOrigin } from "./relayLogInputs";
import { afterEach, describe, expect, it } from "vitest";
import type { SyncRelayHandler } from "./server";
import {
  appendLog,
  chatChannelCreate,
  chatMessageAppend,
  chatThreadCreate,
  claimWorkspace,
  closeTestStorages,
  createShare,
  json,
  jsonBody,
  request,
  sequenced,
  testHandler,
  testStorage,
  type ChatOp,
} from "./testing";

afterEach(closeTestStorages);

const OWNER = "alice";
const MEMBER = "bob";
const WORKSPACE = "workspace-dm";
const DM_WIRE = "channel_dm_wire_1";
const OTHER_WIRE = "channel_private_wire_2";

async function dmFixture({
  extraOps = [],
  access = "read-write",
}: { extraOps?: ChatOp[]; access?: "read-write" | "read-only" } = {}) {
  let nextShare = 0;
  const h = testHandler(await testStorage(), {
    nowMs: () => 7777,
    newShareId: () => `dmshare-${nextShare++}`,
  });
  await claimWorkspace(h, OWNER, WORKSPACE);
  const ops = sequenced([
    chatChannelCreate(DM_WIRE, { name: "bob@dohc.test", slug: "bob-dohc-test", kind: "dm" }),
    chatThreadCreate("thread-dm-1", DM_WIRE, { slug: "bob-dohc-test" }),
    ...extraOps,
  ]);
  await appendLog(h, OWNER, WORKSPACE, ops, { originId: "origin-owner" });
  const shareId = await createShare(h, OWNER, WORKSPACE, {
    recipientEmail: `${MEMBER}@dohc.test`,
    channelWireId: DM_WIRE,
    access,
  });
  return { h, shareId };
}

// A member-append op: the client supplies its own originSeq (client-sequenced,
// not a server-owned space). The relay namespaces the origin id.
function memberMessage(
  originSeq: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    originSeq,
    opKind: "chat.message.append",
    payload: {
      messageId: `member-message-${originSeq}`,
      threadId: "thread-dm-1",
      authorKind: "human",
      authorDisplayName: "Bob",
      authorUserId: MEMBER,
      body: "hi alice",
      createdAtMs: 5000,
      ...overrides,
    },
    recordedAtMs: 5000,
  };
}

function memberAppend(h: SyncRelayHandler, shareId: string, ops: unknown[]): Promise<Response> {
  return h(
    request(MEMBER, `/sync/shares/${shareId}/log`, jsonBody({ originId: "origin-member", ops })),
  );
}

async function fetchSharedOps(
  h: SyncRelayHandler,
  shareId: string,
): Promise<Array<Record<string, unknown>>> {
  const response = await h(request(MEMBER, `/sync/shares/${shareId}/log?since=0`));
  expect(response.status).toBe(200);
  return (await json(response)).ops as Array<Record<string, unknown>>;
}

describe("DM grants over the relay", () => {
  it("lets a participant append through the member route under a share-namespaced origin", async () => {
    const { h, shareId } = await dmFixture({
      extraOps: [
        chatMessageAppend("message-2", "thread-dm-1", "hello bob", {
          authorDisplayName: "Alice",
          authorUserId: OWNER,
          createdAtMs: 5,
        }),
      ],
    });

    const post = await memberAppend(h, shareId, [memberMessage(0)]);
    expect(post.status).toBe(200);
    expect((await json(post)).inserted).toBe(1);

    const memberOps = await fetchSharedOps(h, shareId);
    const memberAuthored = memberOps.find(
      (op) => (op.payload as Record<string, unknown>).body === "hi alice",
    )!;
    expect(memberAuthored.originId).toBe(namedShareOrigin(shareId, MEMBER, "origin-member"));
    expect(memberAuthored.originSeq).toBe(0);

    const ownerLog = await json(await h(request(OWNER, `/sync/${WORKSPACE}/log?since=0`)));
    const ownerBodies = (ownerLog.ops as Array<Record<string, unknown>>)
      .filter((op) => op.opKind === "chat.message.append")
      .map((op) => (op.payload as Record<string, unknown>).body);
    expect(ownerBodies).toContain("hi alice");
  });

  it("Rejects member ops outside the granted channel scope, atomically (thread-binding)", async () => {
    // Messages bind through the thread's create, so seed a thread in a second channel.
    const { h, shareId } = await dmFixture({
      extraOps: [
        chatChannelCreate(OTHER_WIRE, { channelId: "channel-other", name: "other", slug: "other" }),
        chatThreadCreate("thread-other", OTHER_WIRE, { slug: "other" }),
      ],
    });

    const cases: Array<Record<string, unknown>> = [
      memberMessage(1, { messageId: "x1", threadId: "thread-other", body: "cross-channel write" }),
      memberMessage(1, { messageId: "x2", threadId: "thread-nowhere", body: "unaddressed write" }),
      // A forged re-bind: thread.create claiming the granted channel for the
      // owner's existing OTHER-channel thread (earliest-binding must win).
      {
        originSeq: 1,
        opKind: "chat.thread.create",
        payload: { threadId: "thread-other", title: "", createdAtMs: 1, channelWireId: DM_WIRE },
        recordedAtMs: 5000,
      },
      {
        originSeq: 1,
        opKind: "chat.thread.create",
        payload: {
          threadId: "evil-thread",
          title: "",
          createdAtMs: 1,
          channelWireId: DM_WIRE,
          linkedObjectId: "object-1",
        },
        recordedAtMs: 5000,
      },
    ];
    for (const op of cases) {
      const response = await memberAppend(h, shareId, [memberMessage(0), op]);
      expect(response.status, JSON.stringify(op)).toBe(403);
      expect((await json(response)).code).toBe("share_op_rejected");
    }
    const ops = await fetchSharedOps(h, shareId);
    expect(ops.filter((op) => op.opKind === "chat.message.append")).toEqual([]);
  });

  it("refuses appends through a read-only chat grant and through a PATH grant", async () => {
    const { h, shareId: readOnlyShareId } = await dmFixture({ access: "read-only" });
    const post = await memberAppend(h, readOnlyShareId, [memberMessage(0)]);
    expect(post.status).toBe(403);
    expect((await json(post)).code).toBe("share_read_only");
    expect((await fetchSharedOps(h, readOnlyShareId)).length).toBe(2);

    const pathShareId = await createShare(h, OWNER, WORKSPACE, {
      recipientEmail: `${MEMBER}@dohc.test`,
      paths: ["docs"],
      access: "view",
    });
    const pathPost = await memberAppend(h, pathShareId, [memberMessage(0)]);
    expect(pathPost.status).toBe(403);
    expect((await json(pathPost)).code).toBe("share_read_only");
  });
});
