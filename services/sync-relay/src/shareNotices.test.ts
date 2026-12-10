import { afterEach, describe, expect, it } from "vitest";
import { type RelayNotice, type RelayNoticePage } from "@dohc/workspace-contracts/relay";
import type { SyncRelayHandler } from "./server";
import type { SyncRelayStorage } from "./storage";
import {
  closeTestStorage,
  inspectDatabase,
  reopenTestStorage,
  storagePath,
  claimWorkspace,
  closeTestStorages,
  createShare,
  json,
  jsonBody,
  request,
  resetOpSeq,
  seedDependentGrant,
  seedLinkGrant,
  sha256,
  testHandler,
  testStorage,
  type HandlerOverrides,
} from "./testing";

afterEach(closeTestStorages);

const WORKSPACE = "workspace-trip";
const CLOCK = 10_000;

async function relay(
  overrides: HandlerOverrides = {},
): Promise<{ h: SyncRelayHandler; storage: SyncRelayStorage }> {
  resetOpSeq();
  const storage = await testStorage();
  const h = testHandler(storage, {
    nowMs: () => CLOCK,
    lookupUserDisplayName: (userId) => `Name ${userId}`,
    ...overrides,
  });
  await claimWorkspace(h, "owner", WORKSPACE);
  return { h, storage };
}

async function notices(h: SyncRelayHandler, userId: string): Promise<RelayNotice[]> {
  const response = await h(request(userId, "/sync/notices"));
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as RelayNoticePage).notices;
}

async function titles(h: SyncRelayHandler, userId: string): Promise<string[]> {
  return (await notices(h, userId)).map((row) => row.title);
}

describe("a notice when a share reaches a person", () => {
  it("comes from the granter and names what was shared", async () => {
    const { h } = await relay();
    const shareId = await createShare(h, "owner", WORKSPACE, {
      paths: ["trip"],
      recipientUserId: "ana",
    });

    expect(await notices(h, "ana")).toEqual([
      expect.objectContaining({
        noticeId: "from:owner:share-received:grant-0",
        kind: "share-received",
        senderKind: "person",
        senderUserId: "owner",
        senderLabel: "Name owner (owner@dohc.test)",
        title: "Name owner (owner@dohc.test) shared a folder or file with you",
        body: "View access · From Name owner (owner@dohc.test)",
        target: { share: shareId },
        workspaceId: null,
        recipientShareId: shareId,
        originInstallId: "relay",
        createdAtMs: CLOCK,
      }),
    ]);
    expect(await notices(h, "owner")).toEqual([]);
  });

  it("sends nothing for a grant opened from a public link", async () => {
    const { h, storage } = await relay();
    const shareId = await createShare(h, "owner", WORKSPACE, {
      paths: ["trip"],
      recipientUserId: "ana",
    });
    seedLinkGrant(storage, { grantId: "link-1", shareId, secretHash: sha256("secret") });
    seedDependentGrant(storage, {
      shareId,
      parentGrantId: "link-1",
      grantId: "from-link-lee",
      principalUserId: "lee",
      createdAtMs: CLOCK,
    });
    storage.noticeShareReceived({
      grantId: "from-link-lee",
      senderLabel: "Owner",
      senderEmail: null,
      nowMs: CLOCK,
    });
    storage.noticeShareReceived({
      grantId: "link-1",
      senderLabel: "Owner",
      senderEmail: null,
      nowMs: CLOCK,
    });
    expect(await notices(h, "lee")).toEqual([]);
  });

  it("keeps the notice and drops its target when the share ends", async () => {
    const { h, storage } = await relay();
    const shareId = await createShare(h, "owner", WORKSPACE, {
      paths: ["trip"],
      recipientUserId: "ana",
    });
    expect((await notices(h, "ana"))[0]?.target).toEqual({ share: shareId });
    expect(storage.revokeShare(shareId, CLOCK)).toBe(true);
    expect(await notices(h, "ana")).toEqual([
      expect.objectContaining({
        title: "Name owner (owner@dohc.test) shared a folder or file with you",
        target: null,
      }),
    ]);
  });

  it("is written only by the relay", async () => {
    const { h } = await relay();
    const response = await h(
      request(
        "ana",
        "/sync/notices",
        jsonBody({
          noticeId: "share-received:x",
          recipientUserId: "ana",
          workspaceId: "ana-work",
          kind: "share-received",
          title: "Someone shared a folder or file with you",
          body: "",
          target: {},
          originInstallId: "install-a",
        }),
      ),
    );
    expect(response.status).toBe(400);
    expect(await json(response)).toMatchObject({ code: "bad_request" });
  });

  it("delivers a notice the relay stopped before writing, on the recipient's next pull", async () => {
    const { storage } = await relay();
    made(storage, { paths: ["trip"] }, "ana");
    const path = storagePath(storage);
    closeTestStorage(storage);
    const reopened = reopenTestStorage(path);
    const h = testHandler(reopened, {
      nowMs: () => CLOCK,
      lookupUserDisplayName: (userId) => `Name ${userId}`,
    });
    expect(await titles(h, "ana")).toEqual([
      "Name owner (owner@dohc.test) shared a folder or file with you",
    ]);
    expect(waiting(reopened)).toEqual([]);
  });
});

let made_ = 0;
// A named share made in storage: the grant and its waiting delivery commit
// together, and nothing delivers it until a pull.
function made(
  storage: SyncRelayStorage,
  selector: Record<string, unknown>,
  recipientUserId: string,
  access = "view",
): string {
  made_ += 1;
  const shareId = `stored-share-${made_}`;
  storage.createShare({
    share: {
      shareId,
      workspaceId: WORKSPACE,
      granterUserId: "owner",
      selectorJson: JSON.stringify(
        "kind" in selector ? selector : { versionId: null, ...selector },
      ),
      createdAtMs: CLOCK,
    },
    grant: {
      grantId: `stored-grant-${made_}`,
      shareId,
      principalKind: "user",
      principalUserId: recipientUserId,
      principalEmail: null,
      access,
      generation: 1,
      status: "active",
      createdAtMs: CLOCK,
      revokedAtMs: null,
      parentGrantId: null,
    },
  });
  return shareId;
}

function waiting(storage: SyncRelayStorage): string[] {
  const db = inspectDatabase(storagePath(storage), { readOnly: true });
  try {
    return db
      .prepare(
        "SELECT grant_id FROM sync_relay_share_notice_deliveries ORDER BY created_at_ms, grant_id",
      )
      .all()
      .map((row) => String(row.grant_id));
  } finally {
    db.close();
  }
}

it("uses the account sender and states the shared subject and access in Notices", async () => {
  const { h } = await relay();
  await createShare(h, "owner", WORKSPACE, {
    paths: ["trip"],
    recipientUserId: "ana",
    subjectName: "Summer trip",
    access: "edit",
  });
  expect(await notices(h, "ana")).toEqual([
    expect.objectContaining({
      senderLabel: "Name owner (owner@dohc.test)",
      title: "Name owner (owner@dohc.test) shared Summer trip with you",
      body: "Edit access · From Name owner (owner@dohc.test)",
    }),
  ]);
});
