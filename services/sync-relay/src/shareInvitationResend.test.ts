import { afterEach, expect, it } from "vitest";
import { SHARE_INVITATION_EMAIL_GRANT_INTERVAL_SECONDS } from "./shareInvitationEmail";
import {
  claimWorkspace,
  closeTestStorages,
  json,
  jsonBody,
  request,
  seedJoinedLink,
} from "./testing";
import { invitationFixture, ownerAttempts } from "./testing/shareInvitations";

afterEach(closeTestStorages);

const INTERVAL_MS = SHARE_INVITATION_EMAIL_GRANT_INTERVAL_SECONDS * 1000;

async function fixture() {
  const f = await invitationFixture();
  const resendTo = (
    userId: string | null,
    grantId: string,
    shareId: string,
    body: unknown = { workspaceId: "workspace" },
  ) =>
    f.handler(
      request(userId, `/sync/shares/${shareId}/grants/${grantId}/invitation-email`, jsonBody(body)),
    );
  const resend = async (grantId: string, shareId: string) =>
    json(await resendTo("owner", grantId, shareId));
  return { ...f, resendTo, resend };
}

async function invited() {
  const f = await fixture();
  await f.invite({ recipientEmail: "friend@dohc.test" });
  await f.invite({ recipientEmail: "pending@example.test" });
  expect(f.storage.getShareGrant("grant-0")).toMatchObject({ principalUserId: "friend" });
  expect(f.storage.getShareGrant("grant-1")).toMatchObject({
    principalKind: "email",
    principalEmail: "pending@example.test",
  });
  f.clock.nowMs += INTERVAL_MS;
  return f;
}

it("sends one email a minute to one person, counting from their invite", async () => {
  const f = await fixture();
  await f.invite({ recipientEmail: "friend@dohc.test" });
  await f.invite({ recipientEmail: "pending@example.test" });

  f.clock.nowMs += INTERVAL_MS - 1;
  expect(await f.resend("grant-0", "share-0")).toEqual({ ok: true, invitationEmail: "recent" });
  expect(f.sent).toHaveLength(2);
  expect(ownerAttempts(f.storage)).toBe(2);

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
  expect(ownerAttempts(f.storage)).toBe(4);

  f.clock.nowMs += INTERVAL_MS;
  expect(await f.resend("grant-0", "share-0")).toEqual({ ok: true, invitationEmail: "sent" });
  expect(f.sent).toHaveLength(5);
});

it("refuses everyone but the owner, and every grant that is not an invited person's, as a level change is refused", async () => {
  const f = await invited();
  await claimWorkspace(f.handler, "owner", "second-workspace");
  await claimWorkspace(f.handler, "neighbor", "other-workspace");
  seedJoinedLink(f.storage, {
    shareId: "share-0",
    access: "edit",
    grantId: "joined",
    principalUserId: "holder",
  });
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
  const counted = ownerAttempts(f.storage);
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
  expect(ownerAttempts(f.storage)).toBe(counted);
  expect(await f.resend("grant-0", "share-0")).toEqual({ ok: true, invitationEmail: "sent" });
});
