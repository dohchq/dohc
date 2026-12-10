import {
  DIRECT_ATTACHMENT_FILENAME_HEADER,
  DIRECT_ATTACHMENT_MAX_BYTES,
  parseDirectAttachment,
  parseDirectConversationList,
  parseDirectMessagePage,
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
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { ApnsClient } from "./apnsClient";
import { DiscussionActivityHub } from "./discussionActivity";
import { createPushSender } from "./pushSender";
import { type SyncRelayHandler } from "./server";
import { maxRequestBodyBytes, streamsRequestBody } from "./relayRoutes";
import {
  fenceAccount,
  initializeAccountDeletion,
  purgeAccountRows,
} from "./storage/accountDeletion";
import type { StorageContext } from "./storage/context";
import { initializeDirectMessageSchema } from "./storage/directMessages";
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
});
