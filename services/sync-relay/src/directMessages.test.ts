import {
  DIRECT_ATTACHMENT_FILENAME_HEADER,
  DIRECT_ATTACHMENT_MAX_BYTES,
  DIRECT_ATTACHMENT_REMOVED_BODY,
  DIRECT_ATTACHMENTS_MAX_PER_MESSAGE,
  parseDirectAttachment,
  parseDirectConversationList,
  parseDirectMessagePage,
  parseDirectResolution,
  type DirectAttachment,
  type DirectConversation,
  type DirectMemberPick,
} from "@dohc/security-contract/direct-messages";
import type { WorkspaceAuth } from "@dohc/workspace-auth/betterAuth";
import {
  createAccountSessionResolver,
  createPhoneCapableAccountSessionResolver,
  createSessionActorResolver,
  type SessionKind,
} from "@dohc/workspace-auth/session";
import { EventEmitter } from "node:events";
import { request as httpRequest, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import {
  DRAIN_TIMEOUT_HEADER,
  DRAIN_TIMEOUT_MS,
  pipeResponseBody,
  serveFetchHandler,
} from "@dohc/service-http";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApnsClient } from "./apnsClient";
import { DiscussionActivityHub } from "./discussionActivity";
import { errorBody } from "./errors";
import { createPushSender } from "./pushSender";
import { parseRoute } from "./relayRoute";
import { type SyncRelayHandler } from "./server";
import { maxRequestBodyBytes, streamsRequestBody } from "./relayRoutes";
import {
  fenceAccount,
  initializeAccountDeletion,
  purgeAccountRows,
} from "./storage/accountDeletion";
import type { StorageContext } from "./storage/context";
import {
  DIRECT_ATTACHMENT_STAGE_TTL_MS,
  DIRECT_ATTACHMENT_STAGED_MAX_BYTES,
  DIRECT_ATTACHMENT_STAGED_MAX_COUNT,
  DIRECT_ATTACHMENT_STORAGE_LIMIT_BYTES,
  DIRECT_ATTACHMENT_UPLOAD_RATE_LIMIT,
  DIRECT_MESSAGE_ROW_BYTES,
  DIRECT_NEW_CONVERSATION_LIMIT,
  DIRECT_NEW_CONVERSATION_WINDOW_MS,
  DIRECT_SEND_RATE_LIMIT,
  DIRECT_SEND_RATE_WINDOW_MS,
  DIRECT_STORED_BYTES_LIMIT,
  initializeDirectMessageSchema,
  readDirectPushMessage,
} from "./storage/directMessages";
import {
  claimPushDelivery,
  nextPushDeliveryAt,
  PUSH_DELIVERY_EXPIRY_MS,
  PUSH_DELIVERY_LEASE_MS,
} from "./storage/pushDeliveries";
import {
  closeTestStorages,
  json,
  jsonBody,
  request,
  sha256,
  testHandler,
  testStorage,
} from "./testing";

afterEach(closeTestStorages);

const OWNER = "owner";
const WORKSPACE = "workspace-dms";
const OTHER_WORKSPACE = "workspace-elsewhere";
// Accounts the account service no longer knows, as after account deletion.
const deletedAccounts = new Set<string>();
afterEach(() => deletedAccounts.clear());

async function seed(
  options: {
    activity?: DiscussionActivityHub;
    nowMs?: () => number;
    apnsConfigured?: boolean;
  } = {},
) {
  const storage = await testStorage(options.apnsConfigured ? { apnsConfigured: true } : undefined);
  const h = testHandler(storage, {
    lookupUserDisplayName: (userId: string) =>
      deletedAccounts.has(userId) ? null : `Name ${userId}`,
    ...(options.activity ? { discussionActivity: options.activity } : {}),
    ...(options.nowMs ? { nowMs: options.nowMs } : {}),
  });
  for (const [owner, workspaceId] of [
    [OWNER, WORKSPACE],
    ["stranger", OTHER_WORKSPACE],
  ] as const) {
    expect((await h(request(owner, "/sync/workspaces", jsonBody({ workspaceId })))).status).toBe(
      200,
    );
  }
  return { storage, h };
}

function post(h: SyncRelayHandler, as: string, path: string, body: Record<string, unknown> = {}) {
  return h(request(as, path, jsonBody(body)));
}

async function member(
  h: SyncRelayHandler,
  userId: string,
  workspaceId = WORKSPACE,
  owner = OWNER,
): Promise<string> {
  const response = await post(h, owner, `/sync/${workspaceId}/members/invites`, {
    email: `${userId}@dohc.test`,
    workspaceName: "Community",
  });
  expect(response.status, await response.clone().text()).toBe(200);
  const view = (await response.json()) as { people: { name: string | null; memberId: string }[] };
  return view.people.find((person) => person.name === `Name ${userId}`)!.memberId;
}

const pick = (memberId: string, workspaceId = WORKSPACE): { person: DirectMemberPick } => ({
  person: { workspaceId, memberId },
});
type Target = { conversationId: string } | { person: DirectMemberPick };

let messageSeq = 0;
function send(
  h: SyncRelayHandler,
  as: string,
  target: Target | Record<string, unknown>,
  body = "hello",
  messageId = `m-${++messageSeq}`,
) {
  return post(h, as, "/sync/direct/send", { ...target, messageId, body });
}

async function sent(
  h: SyncRelayHandler,
  as: string,
  target: Target,
  body = "hello",
): Promise<string> {
  const response = await send(h, as, target, body);
  expect(response.status, await response.clone().text()).toBe(200);
  return (await json(response)).conversationId as string;
}

async function list(h: SyncRelayHandler, as: string) {
  const response = await h(request(as, "/sync/direct/conversations"));
  expect(response.status, await response.clone().text()).toBe(200);
  const parsed = parseDirectConversationList(await response.json());
  expect(parsed).not.toBeNull();
  return parsed!;
}

async function bodies(
  h: SyncRelayHandler,
  as: string,
  conversationId: string,
  query = "",
): Promise<string[]> {
  const response = await h(
    request(as, `/sync/direct/conversations/${conversationId}/messages${query}`),
  );
  expect(response.status, await response.clone().text()).toBe(200);
  return parseDirectMessagePage(await response.json())!.messages.map((message) => message.body);
}

const block = (h: SyncRelayHandler, as: string, conversationId: string, blocked: boolean) =>
  post(h, as, `/sync/direct/conversations/${conversationId}/block`, { blocked });

const code = async (response: Response) => (await json(response)).code;
const only = (conversations: DirectConversation[]) => {
  expect(conversations).toHaveLength(1);
  return conversations[0]!;
};

describe("direct message routes", () => {
  it("parses every direct path, and only those", () => {
    const parse = (path: string) => parseRoute({ url: `http://relay.test${path}` });
    expect(parse("/sync/direct/conversations")).toEqual({ route: "direct-conversations" });
    expect(parse("/sync/direct/resolve")).toEqual({ route: "direct-resolve" });
    expect(parse("/sync/direct/send")).toEqual({ route: "direct-send" });
    expect(parse("/sync/direct/send-attached")).toEqual({ route: "direct-send-attached" });
    expect(parse("/sync/direct/attachments")).toEqual({ route: "direct-upload-attachment" });
    expect(parse("/sync/direct/attachments/a-1")).toEqual({
      route: "direct-staged-attachment",
      attachmentId: "a-1",
    });
    expect(parse("/sync/direct/conversations/c-1/attachments/a-1")).toEqual({
      route: "direct-attachment",
      conversationId: "c-1",
      attachmentId: "a-1",
    });
    expect(parse("/sync/direct/activity")).toEqual({ route: "direct-activity" });
    for (const [tail, route] of [
      ["messages", "direct-messages"],
      ["read", "direct-read"],
      ["block", "direct-block"],
    ]) {
      expect(parse(`/sync/direct/conversations/c-1/${tail}`)).toEqual({
        route,
        conversationId: "c-1",
      });
    }
    for (const path of [
      "/sync/direct",
      "/sync/direct/other",
      "/sync/direct/conversations/c-1",
      "/sync/direct/conversations/c-1/other",
      "/sync/direct/conversations/c%201/read",
      // Names an object inherits are not actions.
      "/sync/direct/conversations/c-1/toString",
      "/sync/direct/conversations/c-1/constructor",
    ]) {
      expect(() => parse(path)).toThrow();
    }
  });

  it("answers only to a bearer, never to a browser's cookie", async () => {
    const { h } = await seed();
    const ana = await member(h, "ana");
    const conversationId = await sent(h, OWNER, pick(ana), "hi ana");
    const withCookie = (init: RequestInit = {}): RequestInit => ({
      ...init,
      headers: { ...Object.fromEntries(new Headers(init.headers)), cookie: "session=owner" },
    });
    expect((await h(request(OWNER, "/sync/direct/conversations", withCookie()))).status).toBe(404);
    expect(
      (
        await h(
          request(OWNER, `/sync/direct/conversations/${conversationId}/messages`, withCookie()),
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await h(
          request(
            OWNER,
            "/sync/direct/send",
            withCookie(jsonBody({ conversationId, messageId: "m-cookie", body: "from a page" })),
          ),
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await h(
          request(
            OWNER,
            `/sync/direct/conversations/${conversationId}/block`,
            withCookie(jsonBody({ blocked: true })),
          ),
        )
      ).status,
    ).toBe(404);
    expect(await bodies(h, OWNER, conversationId)).toEqual(["hi ana"]);
    expect(only((await list(h, OWNER)).conversations).person.blocked).toBe(false);
  });

  it("gives two people one conversation, from either side, without any email", async () => {
    const { h } = await seed();
    const ana = await member(h, "ana");
    const conversationId = await sent(h, OWNER, pick(ana), "hi ana");
    // Ana starts from her side, picking the owner: the same conversation.
    expect(await sent(h, "ana", pick("owner"), "hi back")).toBe(conversationId);
    const resolved = parseDirectResolution(
      await json(await post(h, "ana", "/sync/direct/resolve", pick("owner"))),
    );
    expect(resolved).toEqual({
      conversationId,
      person: { personId: OWNER, name: `Name ${OWNER}`, blocked: false },
    });

    const ownerSide = only((await list(h, OWNER)).conversations);
    expect(ownerSide).toMatchObject({
      conversationId,
      person: { personId: "ana", name: "Name ana", blocked: false },
      unread: 1,
    });
    expect(ownerSide.last).toMatchObject({ body: "hi back", authorId: "ana" });
    expect(await bodies(h, "ana", conversationId)).toEqual(["hi ana", "hi back"]);
    const raw = JSON.stringify(await json(await h(request("ana", "/sync/direct/conversations"))));
    expect(raw).not.toContain("@");
  });

  it("holds two people only: a third can't join, and a start naming more than one person is refused", async () => {
    const { h, storage } = await seed();
    const ana = await member(h, "ana");
    const bea = await member(h, "bea");
    const conversationId = await sent(h, OWNER, pick(ana), "just us");
    // Bea, a member of the same workspace, reaches nothing in it.
    expect((await send(h, "bea", { conversationId })).status).toBe(404);
    // A start names one person. The old list of people is not a request this relay reads.
    const many = await send(h, OWNER, { people: [pick(ana).person, pick(bea).person] });
    expect(many.status).toBe(400);
    // Bea writing to the owner starts a conversation of their own.
    const beaWithOwner = await sent(h, "bea", pick("owner"), "hi owner");
    expect(beaWithOwner).not.toBe(conversationId);
    expect((await list(h, "ana")).conversations.map((entry) => entry.conversationId)).toEqual([
      conversationId,
    ]);
    // The store holds a pair and nothing else.
    const context = storage as unknown as StorageContext;
    expect(() =>
      context.db
        .prepare(
          "INSERT INTO sync_relay_direct_conversations (conversation_id, people_key, created_at_ms) VALUES (?, ?, ?)",
        )
        .run("three", JSON.stringify(["ana", "bea", OWNER]), 1),
    ).toThrow();
  });

  it("refuses a person the caller does not share a workspace with, the same way as one that does not exist", async () => {
    const { h } = await seed();
    const ana = await member(h, "ana");
    const elsewhere = await member(h, "bea", OTHER_WORKSPACE, "stranger");
    const refusals = [
      await send(h, OWNER, pick(elsewhere)),
      await send(h, OWNER, pick(elsewhere, OTHER_WORKSPACE)),
      await send(h, OWNER, pick("no-such-member")),
      await send(h, "outsider", pick(ana)),
      await post(h, "outsider", "/sync/direct/resolve", pick(ana)),
    ];
    for (const response of refusals) expect(response.status).toBe(404);
    expect((await send(h, OWNER, pick("owner"))).status).toBe(404);
  });

  it("keeps a conversation private to its two people", async () => {
    const { h } = await seed();
    const ana = await member(h, "ana");
    await member(h, "bea");
    const conversationId = await sent(h, OWNER, pick(ana), "SENTINEL");
    expect((await list(h, "bea")).conversations).toEqual([]);
    for (const response of [
      await h(request("bea", `/sync/direct/conversations/${conversationId}/messages`)),
      await send(h, "bea", { conversationId }),
      await post(h, "bea", `/sync/direct/conversations/${conversationId}/read`, { seq: 1 }),
      await block(h, "bea", conversationId, true),
    ]) {
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain("SENTINEL");
    }
  });

  it("continues after a membership ends, and opens it again from the old pick only while it is current", async () => {
    const { h } = await seed();
    const ana = await member(h, "ana");
    const conversationId = await sent(h, OWNER, pick(ana), "before");
    expect((await post(h, OWNER, `/sync/${WORKSPACE}/members/${ana}/remove`)).status).toBe(200);
    expect(await sent(h, "ana", { conversationId }, "after")).toBe(conversationId);
    expect(await bodies(h, OWNER, conversationId)).toEqual(["before", "after"]);
    // A removed member is no longer on the member list, so the list cannot reach them.
    expect((await send(h, OWNER, pick(ana))).status).toBe(404);
  });

  it("answers a retried send with its first seq and refuses an id reused for something else", async () => {
    const { h } = await seed();
    const ana = await member(h, "ana");
    const conversationId = await sent(h, OWNER, pick(ana));
    const first = await send(h, OWNER, { conversationId }, "once", "retry-1");
    const again = await send(h, OWNER, { conversationId }, "once", "retry-1");
    expect((await json(first)).seq).toBe((await json(again)).seq);
    expect(await code(await send(h, OWNER, { conversationId }, "different", "retry-1"))).toBe(
      "direct_message_id_taken",
    );
    expect(await bodies(h, OWNER, conversationId)).toEqual(["hello", "once"]);
  });

  it("pages back through history and reads only what is new", async () => {
    const { h } = await seed();
    const ana = await member(h, "ana");
    const conversationId = await sent(h, OWNER, pick(ana), "1");
    for (const body of ["2", "3", "4", "5"]) await sent(h, OWNER, { conversationId }, body);
    const latest = parseDirectMessagePage(
      await json(
        await h(request("ana", `/sync/direct/conversations/${conversationId}/messages?limit=2`)),
      ),
    )!;
    expect(latest.messages.map((message) => message.body)).toEqual(["4", "5"]);
    expect(latest.more).toBe(true);
    expect(
      await bodies(h, "ana", conversationId, `?before=${latest.messages[0]!.seq}&limit=2`),
    ).toEqual(["2", "3"]);
    expect(await bodies(h, "ana", conversationId, "?after=3")).toEqual(["4", "5"]);
    expect(
      (
        await h(
          request("ana", `/sync/direct/conversations/${conversationId}/messages?after=1&before=3`),
        )
      ).status,
    ).toBe(400);
  });

  it("counts unread from the other person only and never moves the read mark back", async () => {
    const { h } = await seed();
    const ana = await member(h, "ana");
    const conversationId = await sent(h, OWNER, pick(ana), "1");
    await sent(h, OWNER, { conversationId }, "2");
    expect(only((await list(h, OWNER)).conversations).unread).toBe(0);
    expect(only((await list(h, "ana")).conversations).unread).toBe(2);
    expect(
      (await post(h, "ana", `/sync/direct/conversations/${conversationId}/read`, { seq: 99 }))
        .status,
    ).toBe(200);
    expect(only((await list(h, "ana")).conversations).unread).toBe(0);
    await sent(h, OWNER, { conversationId }, "3");
    expect(
      (await post(h, "ana", `/sync/direct/conversations/${conversationId}/read`, { seq: 1 }))
        .status,
    ).toBe(200);
    expect(only((await list(h, "ana")).conversations).unread).toBe(1);
  });

  it("leaves a message the sender has not read unread when they send after it", async () => {
    const { h } = await seed();
    const ana = await member(h, "ana");
    const conversationId = await sent(h, OWNER, pick(ana), "1");
    await post(h, "ana", `/sync/direct/conversations/${conversationId}/read`, { seq: 1 });
    await sent(h, OWNER, { conversationId }, "2");
    // Ana answers before her window read "2".
    await sent(h, "ana", { conversationId }, "3");
    expect(only((await list(h, "ana")).conversations).unread).toBe(1);
  });

  it("refuses the blocked person's sends, in the conversation and from the member list, until the block is undone", async () => {
    const { h } = await seed();
    const ana = await member(h, "ana");
    const conversationId = await sent(h, OWNER, pick(ana), "before the block");
    expect((await block(h, "ana", conversationId, true)).status).toBe(200);
    expect(only((await list(h, "ana")).conversations).person).toMatchObject({
      personId: OWNER,
      blocked: true,
    });
    const refused = await send(h, OWNER, { conversationId }, "SENTINEL");
    expect(refused.status).toBe(403);
    expect(await code(refused)).toBe("direct_blocked");
    expect(await code(await send(h, OWNER, pick(ana)))).toBe("direct_blocked");
    // Nothing is stored or hidden: the blocker's history holds what was said before.
    expect(await bodies(h, "ana", conversationId)).toEqual(["before the block"]);
    // The blocker can still write.
    expect(await sent(h, "ana", { conversationId }, "from ana")).toBe(conversationId);
    expect((await block(h, "ana", conversationId, false)).status).toBe(200);
    expect(await sent(h, OWNER, { conversationId }, "after")).toBe(conversationId);
    expect(await bodies(h, OWNER, conversationId)).toEqual([
      "before the block",
      "from ana",
      "after",
    ]);
  });

  it("refuses a new conversation with someone who blocks the caller", async () => {
    const { h } = await seed();
    const ana = await member(h, "ana");
    const bea = await member(h, "bea");
    // Bea blocks the owner through the conversation the two of them share.
    const withBea = await sent(h, "bea", pick("owner"), "hi");
    expect((await block(h, "bea", withBea, true)).status).toBe(200);
    // The owner's conversation with Ana is not affected.
    expect(await sent(h, OWNER, pick(ana), "hi ana")).toBeTruthy();
    expect(await code(await send(h, OWNER, pick(bea)))).toBe("direct_blocked");
  });

  it("wakes both people on a send, and nobody on a refused one", async () => {
    const activity = new DiscussionActivityHub();
    const { h } = await seed({ activity });
    const ana = await member(h, "ana");
    const conversationId = await sent(h, OWNER, pick(ana));
    const revision = async (as: string) =>
      (await json(await h(request(as, "/sync/direct/activity")))).revision as number;
    const anaAt = await revision("ana");
    const anaWait = h(request("ana", `/sync/direct/activity?since=${anaAt}&waitMs=20000`));
    await sent(h, OWNER, { conversationId }, "wake up");
    expect((await json(await anaWait)).revision).toBeGreaterThan(anaAt);

    expect((await block(h, "ana", conversationId, true)).status).toBe(200);
    const [ownerAt, blockedAt] = [await revision(OWNER), await revision("ana")];
    const wake = vi.spyOn(activity, "wake");
    expect((await send(h, OWNER, { conversationId })).status).toBe(403);
    expect(wake).not.toHaveBeenCalled();
    expect(await revision("ana")).toBe(blockedAt);
    expect(await revision(OWNER)).toBe(ownerAt);
  });

  it("keeps a deleted account's messages for the other person, and refuses writing to nobody", async () => {
    const { h, storage } = await seed();
    const ana = await member(h, "ana");
    const conversationId = await sent(h, OWNER, pick(ana), "from owner");
    await sent(h, "ana", { conversationId }, "from ana");
    const context = storage as unknown as StorageContext;
    const key = "account-deletion-key-at-least-32-bytes";
    initializeAccountDeletion(context, key);
    const { manifest } = fenceAccount(context, key, "ana", "ana@dohc.test");
    purgeAccountRows(
      context,
      "ana",
      "ana@dohc.test",
      manifest ?? { workspaces: [], shareIds: [], datasets: [], grantIds: [], publicationIds: [] },
    );
    deletedAccounts.add("ana");
    expect(await bodies(h, OWNER, conversationId)).toEqual(["from owner", "from ana"]);
    const conversation = only((await list(h, OWNER)).conversations);
    expect(conversation.person).toEqual({ personId: "ana", name: null, blocked: false });
    expect((await send(h, OWNER, { conversationId })).status).toBe(404);
    // Once nobody holds it, the conversation and its messages go.
    const ownerDeletion = fenceAccount(context, key, OWNER, `${OWNER}@dohc.test`);
    purgeAccountRows(context, OWNER, `${OWNER}@dohc.test`, ownerDeletion.manifest!);
    expect(
      context.db.prepare("SELECT count(*) AS n FROM sync_relay_direct_messages").get()!.n,
    ).toBe(0);
  });

  it("refuses a new message to an account whose deletion has begun, and still answers a retry", async () => {
    const { h, storage } = await seed();
    const ana = await member(h, "ana");
    const conversationId = await sent(h, OWNER, pick(ana), "before");
    expect((await send(h, OWNER, { conversationId }, "kept", "before-fence")).status).toBe(200);
    const context = storage as unknown as StorageContext;
    const key = "account-deletion-key-at-least-32-bytes";
    initializeAccountDeletion(context, key);
    fenceAccount(context, key, "ana", "ana@dohc.test");
    // Ana's row stays until the purge, but she can no longer read what arrives.
    expect((await send(h, OWNER, { conversationId }, "after the fence")).status).toBe(404);
    expect((await send(h, OWNER, { conversationId }, "kept", "before-fence")).status).toBe(200);
    expect(await bodies(h, OWNER, conversationId)).toEqual(["before", "kept"]);
  });

  it("limits how fast one account sends, and still answers a retry", async () => {
    let now = 1_000_000;
    const { h } = await seed({ nowMs: () => now });
    const ana = await member(h, "ana");
    const conversationId = await sent(h, OWNER, pick(ana));
    for (let index = 1; index < DIRECT_SEND_RATE_LIMIT; index += 1)
      await sent(h, OWNER, { conversationId });
    const refused = await send(h, OWNER, { conversationId }, "one more", "over-the-rate");
    expect(refused.status).toBe(429);
    expect(await code(refused)).toBe("direct_rate_limited");
    // A retry of a message already stored is not a new send.
    expect((await send(h, OWNER, { conversationId }, "hello", `m-${messageSeq}`)).status).toBe(200);
    // Ana's own sends are counted apart.
    expect((await send(h, "ana", { conversationId })).status).toBe(200);
    now += DIRECT_SEND_RATE_WINDOW_MS + 1;
    expect((await send(h, OWNER, { conversationId }, "one more", "over-the-rate")).status).toBe(
      200,
    );
  });

  it("limits new conversations a day, without leaving an empty one behind", async () => {
    let now = 1_000_000;
    const { h } = await seed({ nowMs: () => now });
    const members: string[] = [];
    for (let index = 0; index <= DIRECT_NEW_CONVERSATION_LIMIT; index += 1)
      members.push(await member(h, `p${index}`));
    for (const memberId of members.slice(0, DIRECT_NEW_CONVERSATION_LIMIT)) {
      now += 3_000;
      await sent(h, OWNER, pick(memberId));
    }
    now += DIRECT_SEND_RATE_WINDOW_MS;
    const next = pick(members[DIRECT_NEW_CONVERSATION_LIMIT]!);
    const refused = await send(h, OWNER, next);
    expect(refused.status).toBe(429);
    expect(await code(refused)).toBe("direct_rate_limited");
    expect((await list(h, OWNER)).conversations).toHaveLength(DIRECT_NEW_CONVERSATION_LIMIT);
    // Writing to a conversation that exists is still fine.
    expect((await send(h, OWNER, pick(members[0]!))).status).toBe(200);
    now += DIRECT_NEW_CONVERSATION_WINDOW_MS;
    expect((await send(h, OWNER, next)).status).toBe(200);
  });

  it("stops an account at the most this server stores for it", async () => {
    const { h, storage } = await seed();
    const ana = await member(h, "ana");
    const conversationId = await sent(h, OWNER, pick(ana), "1234567890");
    const context = storage as unknown as StorageContext;
    // A message costs its words and its row.
    expect(
      context.db
        .prepare("SELECT stored_bytes FROM sync_relay_direct_usage WHERE user_id = ?")
        .get(OWNER)!.stored_bytes,
    ).toBe(10 + DIRECT_MESSAGE_ROW_BYTES);
    context.db
      .prepare("UPDATE sync_relay_direct_usage SET stored_bytes = ? WHERE user_id = ?")
      .run(DIRECT_STORED_BYTES_LIMIT - 10 - DIRECT_MESSAGE_ROW_BYTES, OWNER);
    const refused = await send(h, OWNER, { conversationId }, "12345678901");
    expect(refused.status).toBe(413);
    expect(await code(refused)).toBe("direct_limit_reached");
    expect((await send(h, OWNER, { conversationId }, "1234567890")).status).toBe(200);
    expect(
      context.db
        .prepare("SELECT stored_bytes FROM sync_relay_direct_usage WHERE user_id = ?")
        .get(OWNER)!.stored_bytes,
    ).toBe(DIRECT_STORED_BYTES_LIMIT);
    expect(await bodies(h, OWNER, conversationId)).toEqual(["1234567890", "1234567890"]);
  });

  it("queues and delivers APNs push alerts for incoming direct messages, respecting blocks, read marks, and preferences", async () => {
    const nowMs = 1_000_000;
    const { h, storage } = await seed({ apnsConfigured: true, nowMs: () => nowMs });
    const ana = await member(h, "ana");
    const binding = storage.bindPushDevice({
      userId: "ana",
      sessionId: "ana-phone",
      sessionExpiresAtMs: nowMs + 1_000_000,
      token: "ab".repeat(32),
      environment: "sandbox",
      topic: "com.example.phone",
      accountName: "Ana",
      nowMs,
    });
    const delivered: Array<{ token: string; body: Record<string, unknown> }> = [];
    const apns = {
      config: { topic: "com.example.phone", environments: new Set(["sandbox" as const]) },
      open: async () => ({
        send: async (token: string, _headers: unknown, payload: string) => {
          delivered.push({ token, body: JSON.parse(payload) as Record<string, unknown> });
          return { status: 200, timestampMs: null };
        },
      }),
      forgetToken: () => {},
      close: async () => {},
    } as unknown as ApnsClient;
    const sender = createPushSender({
      storage: storage as unknown as StorageContext,
      config: undefined,
      apns,
      sessionIsValid: async () => true,
      lookupAccountName: () => "Owner Name",
      now: () => nowMs,
    });

    // Sending a DM queues an APNs push for Ana and delivers it with preview.
    const conversationId = await sent(h, OWNER, pick(ana), "Meet at 5?");
    expect(await sender.runOnce()).toBe(true);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({
      token: binding.token,
      body: {
        aps: {
          alert: { title: "Owner Name sent you a message", body: "Meet at 5?" },
          sound: "default",
        },
        generation: binding.generation,
        directConversationId: conversationId,
      },
    });
    // Retrying the same messageId queues nothing extra.
    const retried = await send(h, OWNER, { conversationId }, "Meet at 5?", `m-${messageSeq}`);
    expect(retried.status).toBe(200);
    expect(await sender.runOnce()).toBe(false);

    // Turning showPreviews off hides sender and body.
    storage.updatePushNotificationPreferences({
      userId: "ana",
      sessionId: "ana-phone",
      patch: { showPreviews: false },
      nowMs,
    });
    await sent(h, OWNER, { conversationId }, "Secret note");
    expect(await sender.runOnce()).toBe(true);
    expect(delivered).toHaveLength(2);
    expect(delivered[1]!.body).toMatchObject({
      aps: { alert: { title: "dohc", body: "New direct message" } },
    });

    // Marking the conversation read before push delivery drops the pending push.
    await sent(h, OWNER, { conversationId }, "Already seen");
    expect(
      (await post(h, "ana", `/sync/direct/conversations/${conversationId}/read`, { seq: 3 }))
        .status,
    ).toBe(200);
    expect(await sender.runOnce()).toBe(true);
    expect(delivered).toHaveLength(2);

    // Turning the dm alert category off suppresses queueing and delivery.
    storage.updatePushNotificationPreferences({
      userId: "ana",
      sessionId: "ana-phone",
      patch: { categories: { dm: false } },
      nowMs,
    });
    await sent(h, OWNER, { conversationId }, "Muted DM");
    expect(await sender.runOnce()).toBe(false);

    // Re-enabling dm alerts and blocking the sender suppresses push delivery.
    storage.updatePushNotificationPreferences({
      userId: "ana",
      sessionId: "ana-phone",
      patch: { categories: { dm: true } },
      nowMs,
    });
    await sent(h, OWNER, { conversationId }, "Before block");
    expect(
      (
        await post(h, "ana", `/sync/direct/conversations/${conversationId}/block`, {
          blocked: true,
        })
      ).status,
    ).toBe(200);
    expect(await sender.runOnce()).toBe(true);
    expect(delivered).toHaveLength(2);
  });

  it("drops queued or in-flight DM pushes when the author is fenced or deleted, while keeping history for the recipient", async () => {
    const nowMs = 1_000_000;
    const { h, storage } = await seed({ apnsConfigured: true, nowMs: () => nowMs });
    const context = storage as unknown as StorageContext;
    const ana = await member(h, "ana");
    storage.bindPushDevice({
      userId: "ana",
      sessionId: "ana-phone",
      sessionExpiresAtMs: nowMs + 1_000_000,
      token: "cd".repeat(32),
      environment: "sandbox",
      topic: "com.example.phone",
      accountName: "Ana",
      nowMs,
    });
    const delivered: string[] = [];
    const apns = {
      config: { topic: "com.example.phone", environments: new Set(["sandbox" as const]) },
      open: async () => ({
        send: async (_token: string, _headers: unknown, payload: string) => {
          delivered.push(payload);
          return { status: 200, timestampMs: null };
        },
      }),
      forgetToken: () => {},
      close: async () => {},
    } as unknown as ApnsClient;
    const sender = createPushSender({
      storage: context,
      config: undefined,
      apns,
      sessionIsValid: async () => true,
      lookupAccountName: () => "Owner Name",
      now: () => nowMs,
    });

    const conversationId = await sent(h, OWNER, pick(ana), "Before deletion");
    const key = "account-deletion-key-at-least-32-bytes";
    initializeAccountDeletion(context, key);
    const { manifest } = fenceAccount(context, key, OWNER, `${OWNER}@dohc.test`);
    // Fenced author's outbound queued DM pushes are purged AND dispatch-time read refuses them.
    expect(await sender.runOnce()).toBe(false);
    expect(delivered).toHaveLength(0);
    expect(readDirectPushMessage(context, conversationId, 1, "ana")).toBeNull();
    purgeAccountRows(
      context,
      OWNER,
      `${OWNER}@dohc.test`,
      manifest ?? { workspaces: [], shareIds: [], datasets: [], grantIds: [], publicationIds: [] },
    );
    expect(readDirectPushMessage(context, conversationId, 1, "ana")).toBeNull();
    // History stays readable for the surviving participant.
    expect(await bodies(h, "ana", conversationId)).toEqual(["Before deletion"]);
  });

  it("schedules nextPushDeliveryAt at the DM lease expiry when a workspace push waits on an in-flight DM lease", async () => {
    const nowMs = 2_000_000;
    const { h, storage } = await seed({ apnsConfigured: true, nowMs: () => nowMs });
    const context = storage as unknown as StorageContext;
    const ana = await member(h, "ana");
    const binding = storage.bindPushDevice({
      userId: "ana",
      sessionId: "ana-phone",
      sessionExpiresAtMs: nowMs + 1_000_000,
      token: "ef".repeat(32),
      environment: "sandbox",
      topic: "com.example.phone",
      accountName: "Ana",
      nowMs,
    });
    // Queue a DM push first (created_at_ms = nowMs), then a workspace push slightly later.
    await sent(h, OWNER, pick(ana), "First DM");
    context.db
      .prepare(
        `INSERT INTO sync_relay_push_deliveries (
          delivery_id, workspace_id, thread_id, message_id, relay_seq,
          account_user_id, installation_id, generation, reason, state,
          attempts, created_at_ms, expires_at_ms, available_at_ms, sender_key
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, 'mention', 'pending', 0, ?, ?, ?, ?)`,
      )
      .run(
        "ws-del-1",
        WORKSPACE,
        "thread-1",
        "msg-ws-1",
        1,
        "ana",
        binding.generation,
        nowMs + 1,
        nowMs + PUSH_DELIVERY_EXPIRY_MS,
        nowMs,
        `user:${OWNER}`,
      );

    // Unified scheduling picks the earlier DM push first, holds the recipient's lease,
    // blocks the workspace push from claiming, and schedules the next wake at lease expiry.
    const claimed = claimPushDelivery(context, nowMs);
    expect(claimed?.direct).toBeDefined();
    expect(claimPushDelivery(context, nowMs)).toBeNull();
    expect(nextPushDeliveryAt(context, nowMs)).toBe(nowMs + PUSH_DELIVERY_LEASE_MS);
  });
});

const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2, 3]);
const JPEG_BYTES = new Uint8Array([255, 216, 255, 224, 0, 16]);
const WEBP_BYTES = new Uint8Array([82, 73, 70, 70, 4, 0, 0, 0, 87, 69, 66, 80, 86, 80, 56]);
const GIF_BYTES = new TextEncoder().encode("GIF89a\x01\x00\x01\x00");
const SVG_BYTES = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>',
);
const HTML_BYTES = new TextEncoder().encode("<!doctype html><script>alert(1)</script>");

function uploadReq(
  as: string,
  filename: string,
  content: Uint8Array | string,
  mimeType = "application/octet-stream",
  extraHeaders: Record<string, string> = {},
) {
  const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
  return request(as, "/sync/direct/attachments", {
    method: "POST",
    headers: {
      "content-type": mimeType,
      [DIRECT_ATTACHMENT_FILENAME_HEADER]: encodeURIComponent(filename),
      ...extraHeaders,
    },
    body: Buffer.from(bytes),
  });
}

async function upload(
  h: SyncRelayHandler,
  as: string,
  filename: string,
  content: Uint8Array | string,
  mimeType = "application/octet-stream",
): Promise<DirectAttachment> {
  const response = await h(uploadReq(as, filename, content, mimeType));
  expect(response.status, await response.clone().text()).toBe(200);
  const parsed = parseDirectAttachment(await response.json());
  expect(parsed).not.toBeNull();
  return parsed!;
}

function sendAttached(
  h: SyncRelayHandler,
  as: string,
  target: Target | Record<string, unknown>,
  attachmentIds: string[],
  body?: string,
  messageId = `ma-${++messageSeq}`,
) {
  return post(h, as, "/sync/direct/send-attached", {
    ...target,
    messageId,
    ...(body === undefined ? {} : { body }),
    attachmentIds,
  });
}

async function page(h: SyncRelayHandler, as: string, conversationId: string) {
  const response = await h(request(as, `/sync/direct/conversations/${conversationId}/messages`));
  expect(response.status, await response.clone().text()).toBe(200);
  const parsed = parseDirectMessagePage(await response.json());
  expect(parsed).not.toBeNull();
  return parsed!;
}

describe("direct message attachments", () => {
  it("verifies safe raster magic bytes and refuses inline preview for SVG, HTML, and spoofed rasters", async () => {
    const { h } = await seed();
    const ana = await member(h, "ana");

    const png = await upload(h, OWNER, "photo.png", PNG_BYTES, "image/png");
    const jpg = await upload(h, OWNER, "pic.jpg", JPEG_BYTES, "image/jpeg");
    const webp = await upload(h, OWNER, "shot.webp", WEBP_BYTES, "image/webp");
    const gif = await upload(h, OWNER, "anim.gif", GIF_BYTES, "image/gif");
    expect([png, jpg, webp, gif].map((a) => [a.mimeType, a.previewable])).toEqual([
      ["image/png", true],
      ["image/jpeg", true],
      ["image/webp", true],
      ["image/gif", true],
    ]);
    expect(png.sha256).toBe(sha256(PNG_BYTES));

    // SVG and HTML are never previewable; spoofed raster MIME types lose their declared image type too.
    const svg = await upload(h, OWNER, "vector.svg", SVG_BYTES, "image/svg+xml");
    const html = await upload(h, OWNER, "page.html", HTML_BYTES, "text/html");
    const spoofPng = await upload(h, OWNER, "evil.png", SVG_BYTES, "image/png");
    const spoofWebp = await upload(h, OWNER, "fake.webp", HTML_BYTES, "image/webp");
    expect(svg.previewable).toBe(false);
    expect(html.previewable).toBe(false);
    expect(spoofPng).toMatchObject({ mimeType: "application/octet-stream", previewable: false });
    expect(spoofWebp).toMatchObject({ mimeType: "application/octet-stream", previewable: false });

    const res = await sendAttached(
      h,
      OWNER,
      pick(ana),
      [png.attachmentId, svg.attachmentId, html.attachmentId, spoofPng.attachmentId],
      "",
    );
    expect(res.status, await res.clone().text()).toBe(200);
    const { conversationId } = (await json(res)) as { conversationId: string };

    // Download serves verified raster with its MIME type, and non-previewable files as octet-stream + nosniff + attachment.
    const pngDl = await h(
      request(
        "ana",
        `/sync/direct/conversations/${conversationId}/attachments/${png.attachmentId}`,
      ),
    );
    expect(pngDl.status).toBe(200);
    expect(pngDl.headers.get("content-type")).toBe("image/png");
    expect(pngDl.headers.get("x-content-type-options")).toBe("nosniff");
    expect(pngDl.headers.get("cache-control")).toBe("private, no-store");
    expect(pngDl.headers.get("content-disposition")).toBe(
      `attachment; filename="photo.png"; filename*=UTF-8''photo.png`,
    );
    expect(new Uint8Array(await pngDl.arrayBuffer())).toEqual(PNG_BYTES);

    for (const [att, expectedBytes] of [
      [svg, SVG_BYTES],
      [html, HTML_BYTES],
      [spoofPng, SVG_BYTES],
    ] as const) {
      const dl = await h(
        request(
          "ana",
          `/sync/direct/conversations/${conversationId}/attachments/${att.attachmentId}`,
        ),
      );
      expect(dl.status).toBe(200);
      expect(dl.headers.get("content-type")).toBe("application/octet-stream");
      expect(dl.headers.get("x-content-type-options")).toBe("nosniff");
      expect(dl.headers.get("cache-control")).toBe("private, no-store");
      expect(dl.headers.get("content-disposition")).toContain("attachment;");
      expect(new Uint8Array(await dl.arrayBuffer())).toEqual(expectedBytes);
    }
  });

  it("enforces the 10 MiB upload limit, streaming admission, and filename validation", async () => {
    const { h } = await seed();
    expect(maxRequestBodyBytes(new URL("http://relay.test/sync/direct/attachments"))).toBe(
      DIRECT_ATTACHMENT_MAX_BYTES,
    );
    expect(streamsRequestBody(new URL("http://relay.test/sync/direct/attachments"), "POST")).toBe(
      true,
    );
    expect(streamsRequestBody(new URL("http://relay.test/sync/direct/attachments"), "GET")).toBe(
      false,
    );

    // Declared content-length over 10 MiB is refused with 413 naming limit and usage.
    const overHeader = await h(
      uploadReq(OWNER, "huge.bin", new Uint8Array([1]), "application/octet-stream", {
        "content-length": String(DIRECT_ATTACHMENT_MAX_BYTES + 1),
      }),
    );
    expect(overHeader.status).toBe(413);
    expect(await code(overHeader)).toBe("payload_too_large");

    // Streaming body over 10 MiB without content-length is also refused with 413.
    const chunk = new Uint8Array(1024 * 1024);
    let sentChunks = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sentChunks < 10) {
          sentChunks += 1;
          controller.enqueue(chunk);
        } else if (sentChunks === 10) {
          sentChunks += 1;
          controller.enqueue(new Uint8Array([1]));
        } else {
          controller.close();
        }
      },
    });
    const overStream = await h(
      request(OWNER, "/sync/direct/attachments", {
        method: "POST",
        headers: {
          "content-type": "application/octet-stream",
          [DIRECT_ATTACHMENT_FILENAME_HEADER]: "over.bin",
        },
        body: stream,
        duplex: "half",
      } as RequestInit),
    );
    expect(overStream.status).toBe(413);
    expect(await code(overStream)).toBe("payload_too_large");

    // Empty body and bad filenames (including bidi override chars) are refused with 400.
    expect((await h(uploadReq(OWNER, "empty.txt", new Uint8Array(0)))).status).toBe(400);
    for (const bad of [
      "../escape.txt",
      "sub/dir.txt",
      "a\\b.txt",
      "bad\x00.txt",
      "photo\u202Egnp.exe",
      "",
    ]) {
      expect((await h(uploadReq(OWNER, bad, "x"))).status).toBe(400);
    }
  });

  it("enforces staged upload count/byte caps, lazy expiry sweep, and upload rate limits", async () => {
    let now = 10_000_000;
    const { h, storage } = await seed({ nowMs: () => now });
    const ana = await member(h, "ana");

    // Fill staged count cap (20 pending uploads).
    const stagedIds: string[] = [];
    for (let i = 0; i < DIRECT_ATTACHMENT_STAGED_MAX_COUNT; i += 1) {
      stagedIds.push(
        (await upload(h, OWNER, `f-${i}.txt`, `payload-${i}`, "text/plain")).attachmentId,
      );
    }
    const overCount = await h(uploadReq(OWNER, "extra.txt", "overflow", "text/plain"));
    expect(overCount.status).toBe(409);
    expect(await code(overCount)).toBe("direct_staged_limit_reached");

    // Another user cannot delete OWNER's staged attachment; OWNER can, freeing a slot.
    expect(
      (await h(request("ana", `/sync/direct/attachments/${stagedIds[0]}`, { method: "DELETE" })))
        .status,
    ).toBe(404);
    expect(
      (await h(request(OWNER, `/sync/direct/attachments/${stagedIds[0]}`, { method: "DELETE" })))
        .status,
    ).toBe(200);
    const replacement = await upload(h, OWNER, "replacement.txt", "ok", "text/plain");
    expect(replacement.attachmentId).toBeTruthy();

    // Advance past 24h TTL: binding an expired staged attachment fails with 404, and uploading sweeps expired rows.
    now += DIRECT_ATTACHMENT_STAGE_TTL_MS + 1;
    expect((await sendAttached(h, OWNER, pick(ana), [replacement.attachmentId])).status).toBe(404);
    const fresh = await upload(h, OWNER, "fresh.txt", "fresh", "text/plain");
    const context = storage as unknown as StorageContext;
    expect(
      context.db
        .prepare(
          "SELECT count(*) AS n FROM sync_relay_direct_attachments WHERE conversation_id IS NULL",
        )
        .get()!.n,
    ).toBe(1);

    // Staged byte cap (50 MiB): seed five 10 MiB staged rows (= 50 MiB) and verify overflow refusal.
    for (let i = 0; i < DIRECT_ATTACHMENT_STAGED_MAX_BYTES / DIRECT_ATTACHMENT_MAX_BYTES; i += 1) {
      context.db
        .prepare(
          "INSERT INTO sync_relay_direct_attachments (attachment_id, uploader_user_id, conversation_id, message_seq, position, filename, mime_type, byte_length, sha256, previewable, content, created_at_ms, expires_at_ms) VALUES (?, ?, NULL, NULL, 0, ?, 'application/octet-stream', ?, ?, 0, zeroblob(?), ?, ?)",
        )
        .run(
          `big-${i}`,
          OWNER,
          `big-${i}.bin`,
          DIRECT_ATTACHMENT_MAX_BYTES,
          "0".repeat(64),
          DIRECT_ATTACHMENT_MAX_BYTES,
          now,
          now + DIRECT_ATTACHMENT_STAGE_TTL_MS,
        );
    }
    const overBytes = await h(uploadReq(OWNER, "too-much.bin", new Uint8Array(64)));
    expect(overBytes.status).toBe(409);
    expect(await code(overBytes)).toBe("direct_staged_limit_reached");
    expect(fresh.attachmentId).toBeTruthy();

    // B2 regression: deleting staged uploads never refunds rate-limit slots, and rate-limited uploads fail BEFORE reading body.
    now += DIRECT_ATTACHMENT_STAGE_TTL_MS + 1;
    for (let i = 0; i < DIRECT_ATTACHMENT_UPLOAD_RATE_LIMIT; i += 1) {
      const stagedUpload = await upload(h, OWNER, `r-${i}.txt`, "x", "text/plain");
      expect(
        (
          await h(
            request(OWNER, `/sync/direct/attachments/${stagedUpload.attachmentId}`, {
              method: "DELETE",
            }),
          )
        ).status,
      ).toBe(200);
    }
    let bodyRead = false;
    const unreadStream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          bodyRead = true;
          controller.enqueue(new Uint8Array([1, 2, 3]));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const rateLimited = await h(
      request(OWNER, "/sync/direct/attachments", {
        method: "POST",
        headers: {
          "content-type": "text/plain",
          [DIRECT_ATTACHMENT_FILENAME_HEADER]: "rate.txt",
        },
        body: unreadStream,
        duplex: "half",
      } as RequestInit),
    );
    expect(rateLimited.status).toBe(429);
    expect(await code(rateLimited)).toBe("direct_rate_limited");
    expect(bodyRead).toBe(false);
    // Neon B1 regression: 130 older expired rows from other accounts must not starve cleaning caller's own 20 expired rows.
    now += DIRECT_ATTACHMENT_STAGE_TTL_MS + 1;
    const insertExpired = context.db.prepare(
      "INSERT INTO sync_relay_direct_attachments (attachment_id, uploader_user_id, conversation_id, message_seq, position, filename, mime_type, byte_length, sha256, previewable, content, created_at_ms, expires_at_ms) VALUES (?, ?, NULL, NULL, 0, 'old.txt', 'text/plain', 1, ?, 0, zeroblob(1), ?, ?)",
    );
    for (let i = 0; i < 130; i += 1) {
      insertExpired.run(`other-exp-${i}`, `other-${i}`, "0".repeat(64), now - 5000, now - 4000 + i);
    }
    for (let i = 0; i < DIRECT_ATTACHMENT_STAGED_MAX_COUNT; i += 1) {
      insertExpired.run(`owner-exp-${i}`, OWNER, "0".repeat(64), now - 2000, now - 1000 + i);
    }
    const pastStarvation = await h(uploadReq(OWNER, "unblocked.txt", "ok", "text/plain"));
    expect(pastStarvation.status, await pastStarvation.clone().text()).toBe(200);
    expect(
      context.db
        .prepare(
          "SELECT count(*) AS n FROM sync_relay_direct_attachments WHERE uploader_user_id = ? AND conversation_id IS NULL",
        )
        .get(OWNER)!.n,
    ).toBe(1);
  });

  it("atomically binds attachments, preserves order, renders list previews, and retries idempotently", async () => {
    const activity = new DiscussionActivityHub();
    const { h, storage } = await seed({ activity });
    const ana = await member(h, "ana");

    const first = await upload(h, OWNER, "one.png", PNG_BYTES, "image/png");
    const second = await upload(h, OWNER, "two.pdf", "%PDF-1.4\nhello", "application/pdf");
    const anaUpload = await upload(h, "ana", "hers.txt", "secret", "text/plain");

    // Old /sync/direct/send refuses attachmentIds; send-attached refuses duplicates, >10, or another user's upload.
    expect(
      (
        await post(h, OWNER, "/sync/direct/send", {
          ...pick(ana),
          messageId: "m-wrong-route",
          body: "hi",
          attachmentIds: [first.attachmentId],
        })
      ).status,
    ).toBe(400);
    expect(
      (await sendAttached(h, OWNER, pick(ana), [first.attachmentId, first.attachmentId])).status,
    ).toBe(400);
    expect(
      (
        await sendAttached(
          h,
          OWNER,
          pick(ana),
          Array.from({ length: DIRECT_ATTACHMENTS_MAX_PER_MESSAGE + 1 }, (_, i) => `a-${i}`),
        )
      ).status,
    ).toBe(400);
    expect((await sendAttached(h, OWNER, pick(ana), [anaUpload.attachmentId])).status).toBe(404);
    // Refusals leave no empty conversation behind.
    expect((await list(h, OWNER)).conversations).toEqual([]);

    // Send two attachments with empty body on a new conversation.
    const sentRes = await sendAttached(
      h,
      OWNER,
      pick(ana),
      [first.attachmentId, second.attachmentId],
      "",
      "attach-retry-1",
    );
    expect(sentRes.status, await sentRes.clone().text()).toBe(200);
    const { conversationId, seq } = (await json(sentRes)) as {
      conversationId: string;
      seq: number;
    };
    expect(seq).toBe(1);

    // Retry with identical messageId, body, and exact ordered attachmentIds succeeds idempotently without double-charging or waking.
    const context = storage as unknown as StorageContext;
    const usageAfterFirst = Number(
      context.db
        .prepare("SELECT stored_bytes FROM sync_relay_direct_attachment_usage WHERE user_id = ?")
        .get(OWNER)!.stored_bytes,
    );
    expect(usageAfterFirst).toBe(first.byteLength + second.byteLength);
    const wakeSpy = vi.spyOn(activity, "wake");
    const retryExact = await sendAttached(
      h,
      OWNER,
      { conversationId },
      [first.attachmentId, second.attachmentId],
      "",
      "attach-retry-1",
    );
    expect(retryExact.status).toBe(200);
    expect(await json(retryExact)).toEqual({ conversationId, seq });
    expect(wakeSpy).not.toHaveBeenCalled();
    expect(
      Number(
        context.db
          .prepare("SELECT stored_bytes FROM sync_relay_direct_attachment_usage WHERE user_id = ?")
          .get(OWNER)!.stored_bytes,
      ),
    ).toBe(usageAfterFirst);

    // Retrying same messageId with reordered, subset, or missing attachmentIds is refused with 409 direct_message_id_taken.
    expect(
      await code(
        await sendAttached(
          h,
          OWNER,
          { conversationId },
          [second.attachmentId, first.attachmentId],
          "",
          "attach-retry-1",
        ),
      ),
    ).toBe("direct_message_id_taken");
    expect(
      await code(
        await sendAttached(
          h,
          OWNER,
          { conversationId },
          [first.attachmentId],
          "",
          "attach-retry-1",
        ),
      ),
    ).toBe("direct_message_id_taken");
    expect(await code(await send(h, OWNER, { conversationId }, "changed", "attach-retry-1"))).toBe(
      "direct_message_id_taken",
    );

    // Already-bound attachment cannot be re-bound to a second message.
    expect(
      (await sendAttached(h, OWNER, { conversationId }, [first.attachmentId], "reuse")).status,
    ).toBe(404);

    // Sol B2 regression: attachment-only messages return a nonempty display fallback in both history and list, while retry checks raw "".
    const history = await page(h, "ana", conversationId);
    expect(history.messages).toHaveLength(1);
    expect(history.messages[0]!.body).toBe("2 attachments");
    expect(history.messages[0]!.attachments).toEqual([first, second]);

    const listed = only((await list(h, "ana")).conversations);
    expect(listed.last.body).toBe("2 attachments");
    expect(listed.last.attachments).toEqual([first, second]);

    // B1 + Sol B2 regression: deleting the last attachment on an attachment-only message yields a nonempty fallback AND preserves raw-body retry identity.
    const third = await upload(h, OWNER, "gone.png", PNG_BYTES, "image/png");
    const fourth = await upload(h, OWNER, "other.png", PNG_BYTES, "image/png");
    const committed = await sendAttached(
      h,
      OWNER,
      { conversationId },
      [third.attachmentId],
      "",
      "retry-after-delete",
    );
    expect(committed.status).toBe(200);
    const committedSeq = (await json(committed)).seq;
    expect(
      (
        await h(
          request(
            OWNER,
            `/sync/direct/conversations/${conversationId}/attachments/${third.attachmentId}`,
            { method: "DELETE" },
          ),
        )
      ).status,
    ).toBe(200);
    const afterDeletePage = await page(h, "ana", conversationId);
    expect(afterDeletePage.messages.at(-1)!.body).toBe(DIRECT_ATTACHMENT_REMOVED_BODY);
    expect(afterDeletePage.messages.at(-1)!.attachments).toBeUndefined();
    expect(only((await list(h, "ana")).conversations).last.body).toBe(
      DIRECT_ATTACHMENT_REMOVED_BODY,
    );
    const retryAfterDelete = await sendAttached(
      h,
      OWNER,
      { conversationId },
      [third.attachmentId],
      "",
      "retry-after-delete",
    );
    expect(retryAfterDelete.status).toBe(200);
    expect(await json(retryAfterDelete)).toEqual({ conversationId, seq: committedSeq });
    expect(
      await code(
        await sendAttached(
          h,
          OWNER,
          { conversationId },
          [fourth.attachmentId],
          "",
          "retry-after-delete",
        ),
      ),
    ).toBe("direct_message_id_taken");
  });

  it("tracks attachment quota separately from text quota and reclaims bytes on delete", async () => {
    const activity = new DiscussionActivityHub();
    const { h, storage } = await seed({ activity });
    const ana = await member(h, "ana");
    const att = await upload(h, OWNER, "photo.png", PNG_BYTES, "image/png");
    const sentRes = await sendAttached(h, OWNER, pick(ana), [att.attachmentId], "see attached");
    const { conversationId } = (await json(sentRes)) as { conversationId: string };

    // Fill attachment quota to cap: uploads & binds fail with 413 direct_attachment_limit_reached, while text DMs still succeed!
    const context = storage as unknown as StorageContext;
    context.db
      .prepare("UPDATE sync_relay_direct_attachment_usage SET stored_bytes = ? WHERE user_id = ?")
      .run(DIRECT_ATTACHMENT_STORAGE_LIMIT_BYTES, OWNER);
    const overUpload = await h(uploadReq(OWNER, "blocked.txt", "hi", "text/plain"));
    expect(overUpload.status).toBe(413);
    expect(await code(overUpload)).toBe("direct_attachment_limit_reached");
    expect((await send(h, OWNER, { conversationId }, "text still works")).status).toBe(200);

    // Recipient cannot delete sender's attachment; outsider gets 404.
    expect(
      (
        await h(
          request(
            "ana",
            `/sync/direct/conversations/${conversationId}/attachments/${att.attachmentId}`,
            {
              method: "DELETE",
            },
          ),
        )
      ).status,
    ).toBe(404);

    // Sender deletes attachment: quota reclaims, both participants wake, download becomes 404, and uploads work again.
    const revBefore = (await list(h, "ana")).revision;
    const wakeSpy = vi.spyOn(activity, "wake");
    const del = await h(
      request(
        OWNER,
        `/sync/direct/conversations/${conversationId}/attachments/${att.attachmentId}`,
        {
          method: "DELETE",
        },
      ),
    );
    expect(del.status).toBe(200);
    expect(wakeSpy).toHaveBeenCalledTimes(2);
    expect((await list(h, "ana")).revision).toBeGreaterThan(revBefore);
    expect(
      Number(
        context.db
          .prepare("SELECT stored_bytes FROM sync_relay_direct_attachment_usage WHERE user_id = ?")
          .get(OWNER)!.stored_bytes,
      ),
    ).toBe(DIRECT_ATTACHMENT_STORAGE_LIMIT_BYTES - att.byteLength);
    expect(
      (
        await h(
          request(
            "ana",
            `/sync/direct/conversations/${conversationId}/attachments/${att.attachmentId}`,
          ),
        )
      ).status,
    ).toBe(404);
    expect((await h(uploadReq(OWNER, "fits.txt", "1234", "text/plain"))).status).toBe(200);
  });

  it("restricts downloads to participants, sanitizes RFC 5987 headers, and accepts phone Bearer sessions", async () => {
    const KINDS: Record<string, SessionKind> = {
      user: "desktop",
      phone: "phone",
      browser: "browser",
    };
    const auth = {
      api: {
        getSession: async ({ headers }: { headers: Headers }) => {
          const match = /^Bearer (user|phone|browser):([\w-]+)$/u.exec(
            headers.get("authorization") ?? "",
          );
          const clientKind = match ? KINDS[match[1]!] : undefined;
          if (!match || !clientKind) return null;
          return {
            user: { id: match[2]! },
            session: {
              id: `${match[1]}-${match[2]}`,
              userId: match[2]!,
              expiresAt: 8e12,
              clientKind,
            },
          };
        },
      },
    } as unknown as WorkspaceAuth;
    const storage = await testStorage();
    const h = testHandler(storage, {
      lookupUserDisplayName: (userId: string) => `Name ${userId}`,
      resolveActor: createSessionActorResolver(auth),
      resolveAccountSession: createAccountSessionResolver(auth),
      resolvePhoneCapableAccountSession: createPhoneCapableAccountSessionResolver(auth),
    });
    expect(
      (await h(request(OWNER, "/sync/workspaces", jsonBody({ workspaceId: WORKSPACE })))).status,
    ).toBe(200);
    const ana = await member(h, "ana");
    await member(h, "bea");

    // Phone Bearer session can upload, send-attached, and download!
    const phoneReq = (who: string, path: string, init: RequestInit = {}) =>
      new Request(`http://relay.test${path}`, {
        ...init,
        headers: {
          ...Object.fromEntries(new Headers(init.headers)),
          authorization: `Bearer phone:${who}`,
        },
      });
    const trickyName = 'my "quote";写真 (1).pdf';
    const up = await h(
      phoneReq(OWNER, "/sync/direct/attachments", {
        method: "POST",
        headers: {
          "content-type": "application/pdf",
          [DIRECT_ATTACHMENT_FILENAME_HEADER]: encodeURIComponent(trickyName),
        },
        body: Buffer.from("%PDF-1.4\ndata"),
      }),
    );
    expect(up.status, await up.clone().text()).toBe(200);
    const att = parseDirectAttachment(await up.json())!;

    // Staged (unbound) attachment is not downloadable via any conversation URL.
    const sentRes = await h(
      phoneReq(
        OWNER,
        "/sync/direct/send-attached",
        jsonBody({ ...pick(ana), messageId: "phone-att-1", attachmentIds: [att.attachmentId] }),
      ),
    );
    expect(sentRes.status, await sentRes.clone().text()).toBe(200);
    const { conversationId } = (await json(sentRes)) as { conversationId: string };
    const stagedOnly = await upload(h, OWNER, "staged.txt", "not sent");
    expect(
      (
        await h(
          phoneReq(
            "ana",
            `/sync/direct/conversations/${conversationId}/attachments/${stagedOnly.attachmentId}`,
          ),
        )
      ).status,
    ).toBe(404);

    // Participant downloads via phone Bearer with RFC 5987 sanitized Content-Disposition.
    const dl = await h(
      phoneReq(
        "ana",
        `/sync/direct/conversations/${conversationId}/attachments/${att.attachmentId}`,
      ),
    );
    expect(dl.status).toBe(200);
    expect(dl.headers.get("content-disposition")).toBe(
      `attachment; filename="my _quote____ (1).pdf"; filename*=UTF-8''my%20%22quote%22%3B%E5%86%99%E7%9C%9F%20%281%29.pdf`,
    );
    expect(dl.headers.get("x-content-type-options")).toBe("nosniff");
    expect(dl.headers.get("cache-control")).toBe("private, no-store");

    // Outsider and cookie-bearing requests get 404.
    expect(
      (
        await h(
          request(
            "bea",
            `/sync/direct/conversations/${conversationId}/attachments/${att.attachmentId}`,
          ),
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await h(
          request(
            "ana",
            `/sync/direct/conversations/${conversationId}/attachments/${att.attachmentId}`,
            {
              headers: { cookie: "session=ana" },
            },
          ),
        )
      ).status,
    ).toBe(404);
  });

  it("retains bound attachments for the surviving participant on account deletion, purges staged uploads, and drops all rows once both accounts leave", async () => {
    const { h, storage } = await seed();
    await member(h, "ana");

    // Ana uploads one bound attachment and one staged unattached upload.
    const bound = await upload(h, "ana", "kept.png", PNG_BYTES, "image/png");
    const staged = await upload(h, "ana", "abandoned.txt", "never sent", "text/plain");
    const sentRes = await sendAttached(h, "ana", pick("owner"), [bound.attachmentId], "");
    expect(sentRes.status).toBe(200);
    const { conversationId } = (await json(sentRes)) as { conversationId: string };

    const context = storage as unknown as StorageContext;
    const key = "account-deletion-key-at-least-32-bytes";
    initializeAccountDeletion(context, key);

    // Delete Ana's account: her staged upload and usage row go, while OWNER can still read and download her bound attachment!
    const anaFence = fenceAccount(context, key, "ana", "ana@dohc.test");
    purgeAccountRows(
      context,
      "ana",
      "ana@dohc.test",
      anaFence.manifest ?? {
        workspaces: [],
        shareIds: [],
        datasets: [],
        grantIds: [],
        publicationIds: [],
      },
    );
    deletedAccounts.add("ana");

    expect(
      context.db
        .prepare("SELECT count(*) AS n FROM sync_relay_direct_attachments WHERE attachment_id = ?")
        .get(staged.attachmentId)!.n,
    ).toBe(0);
    expect(
      context.db
        .prepare("SELECT count(*) AS n FROM sync_relay_direct_attachment_usage WHERE user_id = ?")
        .get("ana")!.n,
    ).toBe(0);
    expect(
      context.db
        .prepare("SELECT count(*) AS n FROM sync_relay_direct_upload_events WHERE user_id = ?")
        .get("ana")!.n,
    ).toBe(0);

    const ownerList = only((await list(h, OWNER)).conversations);
    expect(ownerList.last.body).toBe("Photo: kept.png");
    expect(ownerList.last.attachments).toEqual([bound]);
    const ownerDl = await h(
      request(
        OWNER,
        `/sync/direct/conversations/${conversationId}/attachments/${bound.attachmentId}`,
      ),
    );
    expect(ownerDl.status).toBe(200);
    expect(new Uint8Array(await ownerDl.arrayBuffer())).toEqual(PNG_BYTES);

    // Delete OWNER too: unheld conversation cascades and removes every message and attachment BLOB.
    const ownerFence = fenceAccount(context, key, OWNER, `${OWNER}@dohc.test`);
    purgeAccountRows(context, OWNER, `${OWNER}@dohc.test`, ownerFence.manifest!);
    expect(
      context.db.prepare("SELECT count(*) AS n FROM sync_relay_direct_messages").get()!.n,
    ).toBe(0);
    expect(
      context.db.prepare("SELECT count(*) AS n FROM sync_relay_direct_attachments").get()!.n,
    ).toBe(0);
  });

  it("upgrades an existing direct-messages-v1 database cleanly to direct-messages-v2", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("PRAGMA foreign_keys = ON");
      db.exec(
        `CREATE TABLE sync_relay_migrations (migration_id TEXT PRIMARY KEY, completed_at_ms INTEGER NOT NULL) STRICT`,
      );
      // Simulate an already-migrated v1 database by running full init, then rolling back only v2.
      initializeDirectMessageSchema(db as unknown as StorageContext["db"]);
      db.exec("DROP TABLE sync_relay_direct_attachments");
      db.exec("DROP TABLE sync_relay_direct_attachment_usage");
      db.exec("DROP TABLE sync_relay_direct_message_attachment_receipts");
      db.exec("DROP TABLE sync_relay_direct_upload_events");
      db.prepare(
        "DELETE FROM sync_relay_migrations WHERE migration_id = 'direct-messages-v2'",
      ).run();
      db.prepare(
        "INSERT INTO sync_relay_direct_conversations (conversation_id, people_key, created_at_ms, last_seq) VALUES ('c1', '[\"a\",\"b\"]', 1, 1)",
      ).run();
      db.prepare(
        "INSERT INTO sync_relay_direct_messages (conversation_id, seq, message_id, author_user_id, body, created_at_ms) VALUES ('c1', 1, 'm1', 'a', 'existing', 1)",
      ).run();

      // Re-running schema init preserves v1 data and applies v2 append-only.
      initializeDirectMessageSchema(db as unknown as StorageContext["db"]);
      expect(
        db
          .prepare(
            "SELECT count(*) AS n FROM sync_relay_migrations WHERE migration_id IN ('direct-messages-v1', 'direct-messages-v2')",
          )
          .get()!.n,
      ).toBe(2);
      expect(
        db
          .prepare("SELECT body FROM sync_relay_direct_messages WHERE conversation_id = 'c1'")
          .get()!.body,
      ).toBe("existing");
      expect(
        db
          .prepare("SELECT name FROM sqlite_schema WHERE name = 'sync_relay_direct_attachments'")
          .get(),
      ).toBeTruthy();
    } finally {
      db.close();
    }
  });

  it("flushes clean HTTP 413 on chunked >10 MiB upload and HTTP 408 on stalled upload through serveFetchHandler", async () => {
    const storage = await testStorage();
    const h = testHandler(storage, { directUploadBodyReceiptMs: 150 });
    const server = serveFetchHandler({
      handler: h,
      streamBody: streamsRequestBody,
      maxBodyBytes: maxRequestBodyBytes,
      oversized: () => errorBody("payload_too_large"),
      failure: () => errorBody("internal_error"),
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      // 1) Chunked upload 1 byte over 10 MiB returns clean HTTP 413, not ECONNRESET.
      const overResult = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port,
            method: "POST",
            path: "/sync/direct/attachments",
            headers: {
              authorization: `Bearer user:${OWNER}`,
              "content-type": "application/octet-stream",
              [DIRECT_ATTACHMENT_FILENAME_HEADER]: "chunked-over.bin",
              "transfer-encoding": "chunked",
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString("utf8"),
              }),
            );
            res.on("error", reject);
          },
        );
        req.on("error", () => undefined);
        const meg = Buffer.alloc(1024 * 1024, 0x41);
        for (let i = 0; i < 10; i += 1) req.write(meg);
        req.write(Buffer.from([0x42]));
        req.end();
      });
      expect(overResult.status).toBe(413);
      expect(JSON.parse(overResult.body)).toMatchObject({ ok: false, code: "payload_too_large" });

      // 2) Stalled chunked upload returns clean HTTP 408, not ECONNRESET.
      const stalledResult = await new Promise<{ status: number; body: string }>(
        (resolve, reject) => {
          const req = httpRequest(
            {
              host: "127.0.0.1",
              port,
              method: "POST",
              path: "/sync/direct/attachments",
              headers: {
                authorization: `Bearer user:${OWNER}`,
                "content-type": "application/octet-stream",
                [DIRECT_ATTACHMENT_FILENAME_HEADER]: "stalled.bin",
                "transfer-encoding": "chunked",
              },
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on("data", (chunk: Buffer) => chunks.push(chunk));
              res.on("end", () =>
                resolve({
                  status: res.statusCode ?? 0,
                  body: Buffer.concat(chunks).toString("utf8"),
                }),
              );
              res.on("error", reject);
            },
          );
          req.on("error", () => undefined);
          req.write(Buffer.from("partial"));
          // Intentionally never end() to trigger receipt timeout.
        },
      );
      expect(stalledResult.status).toBe(408);
      expect(JSON.parse(stalledResult.body)).toMatchObject({
        ok: false,
        error: "request body timed out",
      });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("enforces aggregate in-flight body budget across accounts and answers canonical 503 server_busy", async () => {
    const storage = await testStorage();
    // Aggregate cap (200 B) is smaller than 3 * per-caller cap (150 B) to prove aggregate enforcement.
    const h = testHandler(storage, {
      lookupUserDisplayName: (userId: string) => `Name ${userId}`,
      inFlightBlobBudget: { maxTotalBytes: 200, maxPerCallerBytes: 150 },
    });
    expect(
      (await h(request(OWNER, "/sync/workspaces", jsonBody({ workspaceId: WORKSPACE })))).status,
    ).toBe(200);
    const ana = await member(h, "ana");
    const boundUp = await h(
      uploadReq(OWNER, "bound.bin", new Uint8Array(20), "application/octet-stream", {
        "content-length": "20",
      }),
    );
    expect(boundUp.status).toBe(200);
    const bound = parseDirectAttachment(await boundUp.json())!;
    const boundRes = await sendAttached(h, OWNER, pick(ana), [bound.attachmentId]);
    const { conversationId } = (await json(boundRes)) as { conversationId: string };

    const holdUpload = (who: string, size: number) => {
      let release!: () => void;
      const done = new Promise<void>((resolve) => {
        release = resolve;
      });
      let started!: () => void;
      const onStart = new Promise<void>((resolve) => {
        started = resolve;
      });
      let sentFirst = false;
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (!sentFirst) {
            sentFirst = true;
            controller.enqueue(new Uint8Array(size));
            started();
            await done;
            controller.close();
          }
        },
      });
      const response = h(
        request(who, "/sync/direct/attachments", {
          method: "POST",
          headers: {
            "content-type": "application/octet-stream",
            "content-length": String(size),
            [DIRECT_ATTACHMENT_FILENAME_HEADER]: `${who}.bin`,
          },
          body: stream,
          duplex: "half",
        } as RequestInit),
      );
      return { onStart, release, response };
    };

    const first = holdUpload(OWNER, 100);
    const second = holdUpload("ana", 100);
    await Promise.all([first.onStart, second.onStart]);

    // A third account with 0 bytes of its own hits the aggregate 200-byte cap -> canonical 503 server_busy, and burns zero rate-limit slots.
    const third = await h(
      request("bea", "/sync/direct/attachments", {
        method: "POST",
        headers: {
          "content-type": "application/octet-stream",
          "content-length": "10",
          [DIRECT_ATTACHMENT_FILENAME_HEADER]: "bea.bin",
        },
        body: Buffer.alloc(10, 1),
      }),
    );
    expect(third.status).toBe(503);
    expect(await json(third)).toMatchObject({ ok: false, code: "server_busy" });
    const context = storage as unknown as StorageContext;
    expect(
      context.db
        .prepare("SELECT count(*) AS n FROM sync_relay_direct_upload_events WHERE user_id = ?")
        .get("bea")!.n,
    ).toBe(0);

    // Download also fails with canonical 503 server_busy while aggregate cap is full.
    const busyDownload = await h(
      request(
        "ana",
        `/sync/direct/conversations/${conversationId}/attachments/${bound.attachmentId}`,
      ),
    );
    expect(busyDownload.status).toBe(503);
    expect(await json(busyDownload)).toMatchObject({ ok: false, code: "server_busy" });

    // Once an in-flight upload finishes and releases its reservation, bea's upload and ana's download succeed.
    first.release();
    expect((await first.response).status).toBe(200);
    const retryBea = await h(
      request("bea", "/sync/direct/attachments", {
        method: "POST",
        headers: {
          "content-type": "application/octet-stream",
          "content-length": "10",
          [DIRECT_ATTACHMENT_FILENAME_HEADER]: "bea.bin",
        },
        body: Buffer.alloc(10, 1),
      }),
    );
    expect(retryBea.status).toBe(200);
    expect(
      (
        await h(
          request(
            "ana",
            `/sync/direct/conversations/${conversationId}/attachments/${bound.attachmentId}`,
          ),
        )
      ).status,
    ).toBe(200);
    second.release();
    expect((await second.response).status).toBe(200);
  });

  it("sets DRAIN_TIMEOUT_HEADER on guarded attachment downloads and releases shared transfer budget when a download stalls", async () => {
    const storage = await testStorage();
    const h = testHandler(storage, {
      lookupUserDisplayName: (userId: string) => `Name ${userId}`,
      inFlightBlobBudget: { maxTotalBytes: 128 * 1024, maxPerCallerBytes: 128 * 1024 },
    });
    expect(
      (await h(request(OWNER, "/sync/workspaces", jsonBody({ workspaceId: WORKSPACE })))).status,
    ).toBe(200);
    const ana = await member(h, "ana");
    const payload = new Uint8Array(100 * 1024).fill(7);
    const up = await h(
      uploadReq(OWNER, "big.bin", payload, "application/octet-stream", {
        "content-length": String(payload.byteLength),
      }),
    );
    expect(up.status).toBe(200);
    const att = parseDirectAttachment(await up.json())!;
    const { conversationId } = (await json(
      await sendAttached(h, OWNER, pick(ana), [att.attachmentId]),
    )) as { conversationId: string };

    vi.useFakeTimers();
    try {
      const download = await h(
        request(
          "ana",
          `/sync/direct/conversations/${conversationId}/attachments/${att.attachmentId}`,
        ),
      );
      expect(download.status).toBe(200);
      expect(download.headers.has(DRAIN_TIMEOUT_HEADER)).toBe(true);

      // Simulate a stalled client whose socket applies backpressure (write returns false and never emits drain).
      const emitter = new EventEmitter();
      const outgoing = Object.assign(emitter, {
        destroyed: false,
        writableFinished: false,
        write: () => false,
        end: () => undefined,
        destroy() {
          if (this.destroyed) return this;
          this.destroyed = true;
          emitter.emit("close");
          return this;
        },
      }) as unknown as ServerResponse;

      const piping = pipeResponseBody(download, outgoing);
      await vi.advanceTimersByTimeAsync(0);
      // While the download is stalled, 100 KiB of the 128 KiB shared budget is held, so another 50 KiB upload gets 503.
      const blocked = await h(
        uploadReq("bea", "wait.bin", new Uint8Array(50 * 1024), "application/octet-stream", {
          "content-length": String(50 * 1024),
        }),
      );
      expect(blocked.status).toBe(503);
      expect(await code(blocked)).toBe("server_busy");

      // Advancing past DRAIN_TIMEOUT_MS destroys the stalled response and releases the shared transfer budget.
      await vi.advanceTimersByTimeAsync(DRAIN_TIMEOUT_MS);
      await piping;
      expect(outgoing.destroyed).toBe(true);

      const unblocked = await h(
        uploadReq("bea", "go.bin", new Uint8Array(50 * 1024), "application/octet-stream", {
          "content-length": String(50 * 1024),
        }),
      );
      expect(unblocked.status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers GET /sync/direct/conversations with ETag and 304 (strong & weak) post-auth, and 200 on new message", async () => {
    const { storage, h } = await seed();
    const ana = await member(h, "ana");
    const sent = await post(h, OWNER, "/sync/direct/send", {
      person: { workspaceId: WORKSPACE, memberId: ana },
      messageId: "etag-msg-1",
      body: "Hello Ana",
    });
    expect(sent.status).toBe(200);
    const { conversationId } = (await json(sent)) as { conversationId: string };

    const cold = await h(request(OWNER, "/sync/direct/conversations"));
    expect(cold.status).toBe(200);
    const etag = cold.headers.get("etag");
    expect(etag).toMatch(/^"[0-9a-f]{64}"$/);
    expect(cold.headers.get("cache-control")).toBe("private, no-store");

    for (const header of [etag!, `W/${etag!}`]) {
      const warm = await h(
        request(OWNER, "/sync/direct/conversations", { headers: { "if-none-match": header } }),
      );
      expect(warm.status, header).toBe(304);
      expect(warm.headers.get("etag")).toBe(etag);
      expect(warm.headers.get("cache-control")).toBe("private, no-store");
      expect(await warm.text()).toBe("");
    }

    // Sending another message changes the payload hash -> 200 with new ETag.
    expect(
      (
        await post(h, "ana", "/sync/direct/send", {
          conversationId,
          messageId: "etag-msg-2",
          body: "Hi back",
        })
      ).status,
    ).toBe(200);
    const mutated = await h(
      request(OWNER, "/sync/direct/conversations", { headers: { "if-none-match": etag! } }),
    );
    expect(mutated.status).toBe(200);
    const nextEtag = mutated.headers.get("etag");
    expect(nextEtag).not.toBe(etag);

    // Post-auth: unauthorized request -> 404/401, fenced account -> 404 even with matching If-None-Match.
    expect(
      (
        await h(
          new Request("http://relay.test/sync/direct/conversations", {
            headers: { authorization: "Bearer bad-token", "if-none-match": nextEtag! },
          }),
        )
      ).status,
    ).toBe(401);
    initializeAccountDeletion(storage as StorageContext, "direct-etag-fence");
    fenceAccount(storage as StorageContext, "direct-etag-fence", OWNER, "owner@dohc.test");
    expect(
      (
        await h(
          request(OWNER, "/sync/direct/conversations", { headers: { "if-none-match": nextEtag! } }),
        )
      ).status,
    ).toBe(404);
  });
});
