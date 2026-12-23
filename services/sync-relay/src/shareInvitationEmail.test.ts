import type { EmailMessage } from "@dohc/workspace-auth/smtp";
import { afterEach, expect, it, vi } from "vitest";
import {
  SHARE_INVITATION_EMAIL_DAILY_LIMIT,
  SHARE_INVITATION_EMAIL_WINDOW_HOURS,
} from "./shareInvitationEmail";
import type { SyncRelayStorage } from "./storage";
import type { StorageContext } from "./storage/context";
import { SHARE_INVITATION_EMAILS } from "./storage/shareInvitationEmails";
import {
  appendLog,
  chatChannelCreate,
  claimWorkspace,
  closeTestStorages,
  json,
  jsonBody,
  logOp,
  request,
  resetOpSeq,
  testHandler,
  testStorage,
  RELAY_EXCHANGE_KEY,
  SHARE_WEB_ORIGIN,
  type HandlerOverrides,
} from "./testing";

afterEach(() => {
  vi.restoreAllMocks();
  closeTestStorages();
});

const RELAY_ORIGIN = "https://relay.example.test";
const WINDOW_MS = SHARE_INVITATION_EMAIL_WINDOW_HOURS * 60 * 60 * 1000;
const LIMIT = { limit: 50, windowHours: 24, sent: 50 };
const browserSessions = {
  maxSessions: 8,
  retentionMs: 30000,
  maxPendingRequests: 4,
  maxRequestBytes: 16384,
  maxResponseBytes: 16384,
  timeoutMs: 1000,
};

function attempts(storage: SyncRelayStorage, inviter: string): number {
  return Number(
    (storage as StorageContext).db
      .prepare(`SELECT count(*) AS n FROM ${SHARE_INVITATION_EMAILS} WHERE inviter_user_id = ?`)
      .get(inviter)!.n,
  );
}

async function fixture(overrides: HandlerOverrides = {}) {
  resetOpSeq();
  const storage = await testStorage();
  const sent: EmailMessage[] = [];
  const clock = { nowMs: 1_000_000 };
  const handler = testHandler(storage, {
    nowMs: () => clock.nowMs,
    sendShareInvitationEmail: async (message) => {
      sent.push(message);
    },
    relayPublicOrigin: RELAY_ORIGIN,
    relayExchangeKey: RELAY_EXCHANGE_KEY,
    namedBrowserSessionLimits: browserSessions,
    ...overrides,
  });
  await claimWorkspace(handler, "owner", "workspace");
  const invite = async (
    body: Record<string, unknown>,
    inviter = "owner",
    workspace = "workspace",
  ) =>
    json(
      await handler(
        request(
          inviter,
          `/sync/${workspace}/shares`,
          jsonBody({ paths: ["docs"], access: "edit", subjectName: "Trip plan", ...body }),
        ),
      ),
    );
  return { storage, handler, sent, clock, invite };
}

it("emails the typed address the same way whether or not it has an account", async () => {
  const { storage, sent, invite } = await fixture({
    lookupUserDisplayName: (userId) => (userId === "owner" ? "Sam Rivera" : null),
  });

  const account = await invite({ recipientEmail: "friend@dohc.test" });
  const pending = await invite({ recipientEmail: "pending@example.test" });

  expect(storage.getShareGrant("grant-0")).toMatchObject({
    principalKind: "user",
    principalUserId: "friend",
    status: "active",
  });
  expect(storage.getShareGrant("grant-1")).toMatchObject({
    principalKind: "email",
    principalEmail: "pending@example.test",
    status: "active",
  });
  expect(account).toMatchObject({ ok: true, shareId: "share-0", invitationEmail: "sent" });
  expect(pending).toMatchObject({ ok: true, shareId: "share-1", invitationEmail: "sent" });
  expect(Object.keys(account)).toEqual(Object.keys(pending));
  expect(account).not.toHaveProperty("invitationEmailLimit");
  expect(account).not.toHaveProperty("recipientUserId");

  expect(sent).toHaveLength(2);
  const { html, ...first } = sent[0]!;
  expect(first).toEqual({
    to: "friend@dohc.test",
    subject: 'Sam Rivera shared "Trip plan" with you',
    fromName: "Sam Rivera",
    text: [
      'Sam Rivera (owner@dohc.test) shared "Trip plan" with you. You can edit it.',
      "",
      "Open in browser:",
      `${SHARE_WEB_ORIGIN}/s/edit/grant-0`,
      "Sign in or create an account with friend@dohc.test.",
      "",
      "Using the dohc app? Sign in with friend@dohc.test. Choose Sharing, then Shared with me. Or choose Open a share and paste this code:",
      `dohc-share:share-0:${RELAY_ORIGIN}`,
      "",
      "You got this because Sam Rivera (owner@dohc.test) invited friend@dohc.test. If you do not know them, ignore this email. Nothing happens if you do.",
      "",
    ].join("\n"),
  });
  expect(html).toContain(`href="${SHARE_WEB_ORIGIN}/s/edit/grant-0"`);
  expect(sent[1]).toMatchObject({
    to: "pending@example.test",
    subject: first.subject,
    fromName: "Sam Rivera",
    text: first.text
      .replaceAll("friend@dohc.test", "pending@example.test")
      .replace("grant-0", "grant-1")
      .replace("share-0", "share-1"),
  });
});

it("sends nothing and counts nothing for an inviter whose own address is not verified", async () => {
  const { storage, sent, invite } = await fixture({ lookupVerifiedUserEmail: () => null });

  const reply = await invite({ recipientEmail: "friend@dohc.test" });

  expect(reply).toMatchObject({ ok: true, invitationEmail: "unavailable" });
  expect(sent).toHaveLength(0);
  expect(attempts(storage, "owner")).toBe(0);
});

it("stops emailing at 50 invitations in 24 hours, and deleting shares gives none back", async () => {
  const f = await fixture();
  const start = f.clock.nowMs;
  for (let index = 0; index < SHARE_INVITATION_EMAIL_DAILY_LIMIT; index += 1) {
    f.clock.nowMs = start + index * 1000;
    const reply = await f.invite({ recipientEmail: `guest-${index}@example.test` });
    expect(reply).toMatchObject({ invitationEmail: "sent" });
  }
  expect(f.sent).toHaveLength(50);

  f.clock.nowMs = start + 50_000;
  const refused = await f.invite({ recipientEmail: "guest-50@example.test" });
  expect(refused).toMatchObject({
    ok: true,
    shareId: "share-50",
    invitationEmail: "limit",
    invitationEmailLimit: LIMIT,
  });
  expect(f.storage.getShareGrant("grant-50")).toMatchObject({
    principalKind: "email",
    principalEmail: "guest-50@example.test",
    status: "active",
  });
  const withAccount = await f.invite({ recipientEmail: "friend@dohc.test" });
  expect(withAccount).toMatchObject({ invitationEmail: "limit", invitationEmailLimit: LIMIT });
  expect(Object.keys(withAccount)).toEqual(Object.keys(refused));

  for (const shareId of ["share-0", "share-1", "share-2", "share-50"]) {
    const removed = await f.handler(
      request("owner", `/sync/shares/${shareId}/revoke`, { method: "POST" }),
    );
    expect(removed.status, await removed.clone().text()).toBe(200);
  }
  expect(f.storage.getShareGrant("grant-0")).toMatchObject({ status: "revoked" });
  expect(await f.invite({ recipientEmail: "guest-51@example.test" })).toMatchObject({
    invitationEmail: "limit",
    invitationEmailLimit: LIMIT,
  });
  expect(f.sent).toHaveLength(50);
  expect(attempts(f.storage, "owner")).toBe(50);

  await claimWorkspace(f.handler, "neighbor", "other-workspace");
  expect(
    await f.invite({ recipientEmail: "guest-0@example.test" }, "neighbor", "other-workspace"),
  ).toMatchObject({ invitationEmail: "sent" });
  expect(f.sent).toHaveLength(51);

  f.clock.nowMs = start + WINDOW_MS - 1;
  expect(await f.invite({ recipientEmail: "guest-52@example.test" })).toMatchObject({
    invitationEmail: "limit",
    invitationEmailLimit: LIMIT,
  });

  f.clock.nowMs = start + WINDOW_MS;
  expect(await f.invite({ recipientEmail: "guest-53@example.test" })).toMatchObject({
    invitationEmail: "sent",
  });
  expect(f.sent).toHaveLength(52);
  expect(f.sent.at(-1)!.to).toBe("guest-53@example.test");
  expect(await f.invite({ recipientEmail: "guest-54@example.test" })).toMatchObject({
    invitationEmail: "limit",
    invitationEmailLimit: LIMIT,
  });
});

it("leads a canvas invitation with the dohc app, and gives its browser link second at Edit", async () => {
  const CANVAS = "canvas-11111111-2222-4333-8444-555555555555";
  const { handler, sent, clock } = await fixture({
    lookupUserDisplayName: (userId) => (userId === "owner" ? "Sam Rivera" : null),
  });
  await appendLog(
    handler,
    "owner",
    "workspace",
    [chatChannelCreate("room-wire", { folderPath: CANVAS })].map((op) =>
      logOp(op.opKind, op.payload),
    ),
  );
  const shared = await json(
    await handler(
      request(
        "owner",
        "/sync/workspace/canvas-shares",
        jsonBody({
          canvasFolder: CANVAS,
          channelWireId: "room-wire",
          recipientEmail: "friend@dohc.test",
          subjectName: "Print fair",
          access: "edit",
        }),
      ),
    ),
  );
  expect(shared).toMatchObject({
    invitationEmail: "sent",
    browserInvitationUrl: `${SHARE_WEB_ORIGIN}/s/edit/${shared.grantId as string}`,
  });
  const link = shared.browserInvitationUrl as string;
  const code = `dohc-share:${shared.shareId as string}:${RELAY_ORIGIN}`;
  const atEdit = [
    'Sam Rivera (owner@dohc.test) shared "Print fair" with you. You can edit it.',
    "",
    "Open in the dohc app: Sign in with friend@dohc.test. Choose Sharing, then Shared with me. Or choose Open a share and paste this code:",
    code,
    "",
    "Or open its files in a browser:",
    link,
    "This shows the canvas's files only, without its layout or Room. Sign in or create an account with friend@dohc.test.",
    "",
    "You got this because Sam Rivera (owner@dohc.test) invited friend@dohc.test. If you do not know them, ignore this email. Nothing happens if you do.",
    "",
  ].join("\n");
  expect(sent).toHaveLength(1);
  expect(sent[0]!.text).toBe(atEdit);
  // The app comes first in the page too; the browser button follows the share code.
  const html = sent[0]!.html ?? "";
  expect(html.indexOf("Open in the dohc app")).toBeGreaterThan(-1);
  expect(html.indexOf("Open in the dohc app")).toBeLessThan(html.indexOf(code));
  expect(html.indexOf(code)).toBeLessThan(html.indexOf("Open files in browser"));
  expect(html).not.toContain("Using the dohc app?");
  expect(html).toContain("Open it in the dohc app.");

  const grant = `/sync/shares/${shared.shareId as string}/grants/${shared.grantId as string}`;
  const resend = async () => {
    clock.nowMs += 61_000;
    const resent = await handler(
      request("owner", `${grant}/invitation-email`, jsonBody({ workspaceId: "workspace" })),
    );
    expect(await json(resent)).toMatchObject({ invitationEmail: "sent" });
    return sent.at(-1)!;
  };
  // A resend says the same.
  expect((await resend()).text).toBe(atEdit);
  // At View there is no browser link to give.
  const retuned = await handler(
    request("owner", `${grant}/retune`, jsonBody({ workspaceId: "workspace", access: "view" })),
  );
  expect(retuned.status, await retuned.clone().text()).toBe(200);
  const atView = await resend();
  expect(atView.text).toContain("You can view it.");
  expect(atView.text).toContain("Open in the dohc app:");
  expect(atView.text).not.toContain(link);
  expect(atView.html).not.toContain("Open files in browser");
});

it("sends the canvas's own address when the server has one, and answers Copy invitation with it", async () => {
  const CANVAS = "canvas-11111111-2222-4333-8444-555555555555";
  const { handler, sent } = await fixture({ relayPublicOrigin: SHARE_WEB_ORIGIN });
  await appendLog(
    handler,
    "owner",
    "workspace",
    [chatChannelCreate("room-wire", { folderPath: CANVAS })].map((op) =>
      logOp(op.opKind, op.payload),
    ),
  );
  const shared = await json(
    await handler(
      request(
        "owner",
        "/sync/workspace/canvas-shares",
        jsonBody({
          canvasFolder: CANVAS,
          channelWireId: "room-wire",
          recipientEmail: "friend@dohc.test",
          subjectName: "Print fair",
          access: "view",
        }),
      ),
    ),
  );
  const { shareId, grantId } = shared as { shareId: string; grantId: string };
  const address = `${SHARE_WEB_ORIGIN}/s/canvas/${shareId}`;
  expect(shared).toMatchObject({ invitationEmail: "sent", canvasInvitationUrl: address });
  expect(sent[0]!.text).toContain(`Open canvas:\n${address}\n`);
  const copied = await handler(
    request("owner", `/sync/workspace/shares/${shareId}/grants/${grantId}/copy`),
  );
  expect(await json(copied)).toMatchObject({ canvasInvitationUrl: address });
});
