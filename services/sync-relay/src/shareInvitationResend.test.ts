import type { EmailMessage } from "@dohc/workspace-auth/smtp";
import { afterEach, expect, it, vi } from "vitest";
import { hashLinkBearer } from "./linkSecurity";
import { SHARE_INVITATION_EMAIL_GRANT_INTERVAL_SECONDS } from "./shareInvitationEmail";
import type { SyncRelayStorage } from "./storage";
import type { StorageContext } from "./storage/context";
import { SHARE_INVITATION_EMAILS } from "./storage/shareInvitationEmails";
import {
  claimWorkspace,
  closeTestStorages,
  json,
  jsonBody,
  LINK_KEY,
  request,
  seedDependentGrant,
  seedLinkGrant,
  testHandler,
  testStorage,
  RELAY_EXCHANGE_KEY,
  type HandlerOverrides,
} from "./testing";

afterEach(() => {
  vi.restoreAllMocks();
  closeTestStorages();
});

const INTERVAL_MS = SHARE_INVITATION_EMAIL_GRANT_INTERVAL_SECONDS * 1000;
const browserSessions = {
  maxSessions: 8,
  retentionMs: 30000,
  maxPendingRequests: 4,
  maxRequestBytes: 16384,
  maxResponseBytes: 16384,
  timeoutMs: 1000,
};

function attempts(storage: SyncRelayStorage, inviter = "owner"): number {
  return Number(
    (storage as StorageContext).db
      .prepare(`SELECT count(*) AS n FROM ${SHARE_INVITATION_EMAILS} WHERE inviter_user_id = ?`)
      .get(inviter)!.n,
  );
}

async function fixture(overrides: HandlerOverrides = {}) {
  const storage = await testStorage();
  const sent: EmailMessage[] = [];
  const clock = { nowMs: 1_000_000 };
  const handler = testHandler(storage, {
    nowMs: () => clock.nowMs,
    sendShareInvitationEmail: async (message) => {
      sent.push(message);
    },
    relayPublicOrigin: "https://relay.example.test",
    relayExchangeKey: RELAY_EXCHANGE_KEY,
    namedBrowserSessionLimits: browserSessions,
    ...overrides,
  });
  await claimWorkspace(handler, "owner", "workspace");
  const invite = async (recipientEmail: string, body: Record<string, unknown> = {}) =>
    json(
      await handler(
        request(
          "owner",
          "/sync/workspace/shares",
          jsonBody({
            paths: ["docs"],
            access: "edit",
            subjectName: "Trip plan",
            recipientEmail,
            ...body,
          }),
        ),
      ),
    );
  const resendTo = (
    userId: string | null,
    grantId: string,
    shareId: string,
    body: unknown = { workspaceId: "workspace" },
  ) =>
    handler(
      request(userId, `/sync/shares/${shareId}/grants/${grantId}/invitation-email`, jsonBody(body)),
    );
  const resend = async (grantId: string, shareId: string) =>
    json(await resendTo("owner", grantId, shareId));
  return { storage, handler, sent, clock, invite, resendTo, resend };
}

async function invited(overrides: HandlerOverrides = {}) {
  const f = await fixture(overrides);
  await f.invite("friend@dohc.test");
  await f.invite("pending@example.test");
  expect(f.storage.getShareGrant("grant-0")).toMatchObject({ principalUserId: "friend" });
  expect(f.storage.getShareGrant("grant-1")).toMatchObject({
    principalKind: "email",
    principalEmail: "pending@example.test",
  });
  f.clock.nowMs += INTERVAL_MS;
  return f;
}

it("sends a signed-in person and a pending address the message their first invite was", async () => {
  const f = await invited();
  const [first, second] = f.sent;
  const before = [f.storage.getShareGrant("grant-0"), f.storage.getShareGrant("grant-1")];

  const account = await f.resend("grant-0", "share-0");
  const pending = await f.resend("grant-1", "share-1");

  expect(account).toEqual({ ok: true, invitationEmail: "sent" });
  expect(pending).toEqual(account);
  expect(first!.to).toBe("friend@dohc.test");
  expect(second!.to).toBe("pending@example.test");
  expect(f.sent.slice(2)).toEqual([first, second]);
  expect(attempts(f.storage)).toBe(4);
  expect([f.storage.getShareGrant("grant-0"), f.storage.getShareGrant("grant-1")]).toEqual(before);
});

it("sends one email a minute to one person, counting from their invite", async () => {
  const f = await fixture();
  await f.invite("friend@dohc.test");
  await f.invite("pending@example.test");

  f.clock.nowMs += INTERVAL_MS - 1;
  expect(await f.resend("grant-0", "share-0")).toEqual({ ok: true, invitationEmail: "recent" });
  expect(f.sent).toHaveLength(2);
  expect(attempts(f.storage)).toBe(2);

  f.clock.nowMs += 1;
  expect(await f.resend("grant-0", "share-0")).toEqual({ ok: true, invitationEmail: "sent" });
  expect(await f.resend("grant-0", "share-0")).toEqual({ ok: true, invitationEmail: "recent" });
  expect(await f.resend("grant-1", "share-1")).toEqual({ ok: true, invitationEmail: "sent" });
  expect(f.sent.map((message) => message.to)).toEqual([
    "friend@dohc.test",
    "pending@example.test",
    "friend@dohc.test",
    "pending@example.test",
  ]);
  expect(attempts(f.storage)).toBe(4);

  f.clock.nowMs += INTERVAL_MS;
  expect(await f.resend("grant-0", "share-0")).toEqual({ ok: true, invitationEmail: "sent" });
  expect(f.sent).toHaveLength(5);
});

it("refuses everyone but the owner, and every grant that is not an invited person's, as a level change is refused", async () => {
  const f = await invited();
  await claimWorkspace(f.handler, "owner", "second-workspace");
  await claimWorkspace(f.handler, "neighbor", "other-workspace");
  seedLinkGrant(f.storage, {
    shareId: "share-0",
    grantId: "link",
    secretHash: hashLinkBearer("a".repeat(43), LINK_KEY),
    access: "edit",
  });
  expect(
    seedDependentGrant(f.storage, {
      shareId: "share-0",
      parentGrantId: "link",
      grantId: "joined",
      principalUserId: "holder",
      createdAtMs: 3,
    }).ok,
  ).toBe(true);
  f.storage.createShare({
    share: {
      ...f.storage.getShare("share-0")!,
      shareId: "chat",
      selectorJson: JSON.stringify({ kind: "chat", channelWireId: "channel_wire_team" }),
    },
    grant: {
      ...f.storage.getShareGrant("grant-0")!,
      shareId: "chat",
      grantId: "chatter",
      access: "read-only",
    },
  });
  const revoked = await f.handler(
    request(
      "owner",
      "/sync/shares/share-1/grants/grant-1/revoke",
      jsonBody({ workspaceId: "workspace" }),
    ),
  );
  expect(revoked.status).toBe(200);
  const counted = attempts(f.storage);
  const here = { workspaceId: "workspace" };
  const refused: Array<[string | null, string, string, unknown, number]> = [
    ["stranger", "grant-0", "share-0", here, 404],
    ["friend", "grant-0", "share-0", here, 404],
    ["neighbor", "grant-0", "share-0", { workspaceId: "other-workspace" }, 404],
    [null, "grant-0", "share-0", here, 401],
    ["owner", "grant-0", "share-0", { workspaceId: "second-workspace" }, 404],
    ["owner", "grant-0", "share-1", here, 404],
    ["owner", "missing", "share-0", here, 404],
    ["owner", "link", "share-0", here, 404],
    ["owner", "joined", "share-0", here, 404],
    ["owner", "grant-1", "share-1", here, 404],
    ["owner", "chatter", "chat", here, 404],
    ["owner", "grant-0", "share-0", { ...here, recipientEmail: "other@example.test" }, 400],
    ["owner", "grant-0", "share-0", {}, 400],
  ];
  for (const [userId, grantId, shareId, body, status] of refused) {
    const label = `${userId} ${shareId} ${grantId} ${JSON.stringify(body)}`;
    const response = await f.resendTo(userId, grantId, shareId, body);
    expect(response.status, label).toBe(status);
    if (status !== 404) continue;
    const levelChange = await f.handler(
      request(
        "stranger",
        "/sync/shares/share-0/grants/grant-0/retune",
        jsonBody({ workspaceId: "workspace", access: "view" }),
      ),
    );
    expect(await response.text(), label).toBe(await levelChange.text());
  }
  const read = await f.handler(
    request("owner", "/sync/shares/share-0/grants/grant-0/invitation-email"),
  );
  expect(read.status).toBe(405);

  expect(f.sent).toHaveLength(2);
  expect(attempts(f.storage)).toBe(counted);
  expect(await f.resend("grant-0", "share-0")).toEqual({ ok: true, invitationEmail: "sent" });
});

it("sends nothing, counts nothing and answers as a level change does when the person is removed while their address is read", async () => {
  let held = false;
  let waiting: () => void = () => undefined;
  const reading = new Promise<void>((resolve) => {
    waiting = resolve;
  });
  let answerLookup: (email: string) => void = () => undefined;
  const f = await invited({
    lookupVerifiedUserEmail: (userId) => {
      if (!held || userId !== "friend") return `${userId}@dohc.test`;
      waiting();
      return new Promise<string>((resolve) => {
        answerLookup = resolve;
      });
    },
  });
  const counted = attempts(f.storage);

  held = true;
  const resending = f.resendTo("owner", "grant-0", "share-0");
  await reading;
  held = false;
  const removed = await f.handler(
    request(
      "owner",
      "/sync/shares/share-0/grants/grant-0/revoke",
      jsonBody({ workspaceId: "workspace" }),
    ),
  );
  expect(removed.status).toBe(200);
  answerLookup("friend@dohc.test");
  const response = await resending;

  const levelChange = await f.handler(
    request(
      "owner",
      "/sync/shares/share-0/grants/grant-0/retune",
      jsonBody({ workspaceId: "workspace", access: "view" }),
    ),
  );
  expect(response.status).toBe(404);
  expect(await response.text()).toBe(await levelChange.text());
  expect(f.sent).toHaveLength(2);
  expect(attempts(f.storage)).toBe(counted);
});

it("sends nothing and counts nothing when the person is removed while the inviter's name is read", async () => {
  let held = false;
  let waiting: () => void = () => undefined;
  const reading = new Promise<void>((resolve) => {
    waiting = resolve;
  });
  let answerName: (name: string) => void = () => undefined;
  const f = await invited({
    lookupUserDisplayName: (userId) => {
      if (!held || userId !== "owner") return null;
      waiting();
      return new Promise<string>((resolve) => {
        answerName = resolve;
      });
    },
  });
  const counted = attempts(f.storage);

  held = true;
  const resending = f.resendTo("owner", "grant-0", "share-0");
  await reading;
  held = false;
  const removed = await f.handler(
    request(
      "owner",
      "/sync/shares/share-0/grants/grant-0/revoke",
      jsonBody({ workspaceId: "workspace" }),
    ),
  );
  expect(removed.status).toBe(200);
  answerName("Sam Rivera");

  expect((await resending).status).toBe(404);
  expect(f.sent).toHaveLength(2);
  expect(attempts(f.storage)).toBe(counted);
});

it("emails a person who joined through a link once the owner has made them independent", async () => {
  const f = await invited();
  seedLinkGrant(f.storage, {
    shareId: "share-0",
    grantId: "link",
    secretHash: hashLinkBearer("a".repeat(43), LINK_KEY),
    access: "edit",
  });
  expect(
    seedDependentGrant(f.storage, {
      shareId: "share-0",
      parentGrantId: "link",
      grantId: "joined",
      principalUserId: "holder",
      createdAtMs: 3,
    }).ok,
  ).toBe(true);
  expect((await f.resendTo("owner", "joined", "share-0")).status).toBe(404);

  const promoted = await f.handler(
    request(
      "owner",
      "/sync/shares/share-0/grants/joined/promote",
      jsonBody({
        workspaceId: "workspace",
        expectedParentGrantId: "link",
        expectedParentGeneration: 1,
      }),
    ),
  );
  expect(promoted.status).toBe(200);
  expect(f.storage.getShareGrant("joined")).toMatchObject({ parentGrantId: null });

  expect(await f.resend("joined", "share-0")).toEqual({ ok: true, invitationEmail: "sent" });
  expect(f.sent).toHaveLength(3);
  expect(f.sent[2]).toMatchObject({
    to: "holder@dohc.test",
    subject: 'owner@dohc.test shared "Trip plan" with you',
  });
  expect(f.sent[2]!.text).toContain("Sign in with holder@dohc.test.");
});
