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
  testHandler,
  testStorage,
} from "./testing";

afterEach(closeTestStorages);

const WORKSPACE = "workspace-trip";
const CLOCK = 10_000;

async function relay(): Promise<{ h: SyncRelayHandler; storage: SyncRelayStorage }> {
  const storage = await testStorage();
  const h = testHandler(storage, {
    nowMs: () => CLOCK,
    lookupUserDisplayName: (userId) => `Name ${userId}`,
  });
  await claimWorkspace(h, "owner", WORKSPACE);
  return { h, storage };
}

async function notices(h: SyncRelayHandler, userId: string): Promise<RelayNotice[]> {
  const response = await h(request(userId, "/sync/notices"));
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as RelayNoticePage).notices;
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
    seedWaitingNotice(storage);
    const path = storagePath(storage);
    closeTestStorage(storage);
    const reopened = reopenTestStorage(path);
    const h = testHandler(reopened, {
      nowMs: () => CLOCK,
      lookupUserDisplayName: (userId) => `Name ${userId}`,
    });
    expect((await notices(h, "ana")).map((row) => row.title)).toEqual([
      "Name owner (owner@dohc.test) shared a folder or file with you",
    ]);
    expect(waiting(reopened)).toEqual([]);
  });
});

// The grant and waiting delivery commit together. Nothing delivers it until a pull.
function seedWaitingNotice(storage: SyncRelayStorage): void {
  const shareId = "stored-share";
  storage.createShare({
    share: {
      shareId,
      workspaceId: WORKSPACE,
      granterUserId: "owner",
      selectorJson: JSON.stringify({ versionId: null, paths: ["trip"] }),
      createdAtMs: CLOCK,
    },
    grant: {
      grantId: "stored-grant",
      shareId,
      principalKind: "user",
      principalUserId: "ana",
      principalEmail: null,
      access: "view",
      generation: 1,
      status: "active",
      createdAtMs: CLOCK,
      revokedAtMs: null,
      parentGrantId: null,
    },
  });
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
