import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  LINK_DISCUSSION_BODY_CODE_POINT_LIMIT,
  LINK_DISCUSSION_BODY_INPUT_BYTE_LIMIT,
  LINK_DISCUSSION_IDEMPOTENCY_KEY_LIMIT,
  DISCUSSION_LIFETIME_MESSAGE_LIMIT,
  DISCUSSION_MESSAGE_RATE_LIMIT,
  DISCUSSION_MESSAGE_RATE_WINDOW_MS,
  LINK_DISCUSSION_NAME_BYTE_LIMIT,
  LINK_DISCUSSION_NAME_CODE_POINT_LIMIT,
  LINK_DISCUSSION_PAGE_LIMIT,
  LINK_DISCUSSION_PRINCIPAL_LIMIT,
  DISCUSSION_NON_OWNER_SHARE_ROW_LIMIT,
  type OpenSyncRelayStorageOptions,
  type SyncRelayStorage,
} from "./storage";
import {
  closeTestStorage,
  closeTestStorages,
  countRows,
  inspect,
  inspectDatabase,
  reopenTestStorage,
  seedLinkGrant,
  seedLinkSession,
  storagePath,
  testStorage,
} from "./testing";

const OWNER = "owner";
const RECIPIENT = "recipient";

afterEach(closeTestStorages);
async function openStorage(
  options: OpenSyncRelayStorageOptions = {},
): Promise<{ storage: SyncRelayStorage; dbPath: string }> {
  let id = 0;
  const storage = await testStorage({
    ...options,
    newDiscussionId: options.newDiscussionId ?? (() => `discussion-id-${++id}`),
  });
  return { storage, dbPath: storagePath(storage) };
}

function profileHash(profile: string): string {
  return createHash("sha256").update(`profile:${profile}`).digest("base64url");
}

function capabilityHash(capability: string): string {
  return createHash("sha256").update(`capability:${capability}`).digest("base64url");
}

function seedShare(
  storage: SyncRelayStorage,
  input: { suffix?: string } = {},
): { workspaceId: string; shareId: string; grantId: string; capabilityHash: string } {
  const suffix = input.suffix ?? "a";
  const workspaceId = `workspace-${suffix}`;
  const shareId = `share-${suffix}`;
  const grantId = `link-${suffix}`;
  const createdAtMs = 1_000;
  expect(storage.workspaces.claim({ workspaceId, ownerUserId: OWNER, createdAtMs })).toBe(
    "created",
  );
  storage.createShare({
    share: {
      shareId,
      workspaceId,
      granterUserId: OWNER,
      selectorJson: JSON.stringify({ paths: ["docs"], versionId: null }),
      createdAtMs,
    },
    grant: {
      grantId: `named-${suffix}`,
      shareId,
      principalKind: "user",
      principalUserId: RECIPIENT,
      principalEmail: null,
      access: "comment",
      generation: 1,
      status: "active",
      createdAtMs,
      revokedAtMs: null,
      parentGrantId: null,
    },
  });
  seedLinkGrant(storage, {
    grantId,
    shareId,
    access: "comment",
    createdAtMs: createdAtMs + 1,
    credentialId: `credential-${suffix}`,
    secretSealed: null,
    secretHash: `secret-hash-${suffix}`,
  });
  const hash = capabilityHash(`capability-${suffix}`);
  seedLinkSession(storage, {
    grantId,
    capabilityHash: hash,
    sessionId: `session-${suffix}`,
    mintedAtMs: createdAtMs + 2,
    expiresAtMs: createdAtMs + 1_000_000,
  });
  return { workspaceId, shareId, grantId, capabilityHash: hash };
}

function append(
  storage: SyncRelayStorage,
  seeded: ReturnType<typeof seedShare>,
  input: {
    profile?: string;
    capabilityHash?: string;
    claimedName?: string | null;
    body?: string;
    idempotencyKey?: string;
    createdAtMs?: number;
  } = {},
) {
  return storage.appendLinkDiscussionMessage({
    capabilityHash: input.capabilityHash ?? seeded.capabilityHash,
    profileTokenHash: profileHash(input.profile ?? "profile-a"),
    claimedName: input.claimedName,
    body: input.body ?? "Hello",
    idempotencyKey: input.idempotencyKey ?? "append-1",
    createdAtMs: input.createdAtMs ?? 2_000,
  });
}

function discussionUsageBytes(dbPath: string): number {
  return inspect(dbPath, (db) => {
    const messageBytes = Number(
      db
        .prepare(
          "SELECT COALESCE(SUM(storage_bytes), 0) AS bytes FROM sync_relay_share_discussion_messages",
        )
        .get()?.bytes ?? 0,
    );
    const principalBytes = Number(
      db
        .prepare(
          `SELECT COALESCE(SUM(storage_bytes), 0) AS bytes
           FROM sync_relay_link_principals`,
        )
        .get()?.bytes ?? 0,
    );
    return messageBytes + principalBytes;
  });
}

describe("durable link discussion storage", () => {
  it("stamps one durable revision per current-state change and pages newest-first toward older messages", async () => {
    const { storage, dbPath } = await openStorage();
    const seeded = seedShare(storage, { suffix: "activity" });

    const first = append(storage, seeded, {
      body: "first",
      idempotencyKey: "activity-first",
      createdAtMs: 2_000,
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const second = storage.appendAuthenticatedDiscussionMessage({
      shareId: seeded.shareId,
      authorUserId: RECIPIENT,
      displayName: "Recipient",
      body: "second",
      idempotencyKey: "activity-second",
      createdAtMs: 2_001,
      readGuard: () => "recipient",
      appendGuard: () => "recipient",
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    const third = storage.appendAuthenticatedDiscussionMessage({
      shareId: seeded.shareId,
      authorUserId: OWNER,
      displayName: "Owner",
      body: "third",
      idempotencyKey: "activity-third",
      createdAtMs: 2_002,
      readGuard: () => "owner",
      appendGuard: () => "owner",
    });
    expect(third.ok).toBe(true);
    if (!third.ok) return;

    const newest = storage.listShareDiscussionMessages({
      shareId: seeded.shareId,
      direction: "newest-first",
      limit: 2,
    });
    expect(newest.activityRevision).toBe(3);
    expect(newest.messages.map((message) => message.body)).toEqual(["third", "second"]);
    expect(newest.nextCursor).toEqual({
      createdAtMs: second.message.createdAtMs,
      messageId: second.message.messageId,
    });
    expect(
      storage
        .listShareDiscussionMessages({
          shareId: seeded.shareId,
          direction: "newest-first",
          before: newest.nextCursor,
          limit: 2,
        })
        .messages.map((message) => message.body),
    ).toEqual(["first"]);

    expect(
      storage.setLinkPrincipalBlocked({
        shareId: seeded.shareId,
        workspaceId: seeded.workspaceId,
        principalId: first.principal.principalId,
        actorUserId: OWNER,
        blockedAtMs: 2_100,
      }),
    ).toBe(true);
    expect(
      storage.setShareLinkWritesPaused({
        shareId: seeded.shareId,
        workspaceId: seeded.workspaceId,
        actorUserId: OWNER,
        pausedAtMs: 2_101,
      }),
    ).toBe(true);
    expect(
      storage.deleteShareDiscussionMessage({
        shareId: seeded.shareId,
        workspaceId: seeded.workspaceId,
        messageId: second.message.messageId,
        deletedAtMs: 2_102,
        actorUserId: OWNER,
      }),
    ).toMatchObject({ messageId: second.message.messageId });

    const bounded = storage.listShareDiscussionActivity({
      shareId: seeded.shareId,
      sinceRevision: 3,
      limit: 1,
    });
    expect(bounded).toMatchObject({
      latestRevision: 6,
      cursorRevision: 4,
      hasMore: true,
      messages: [],
      linkCommentsPaused: true,
    });
    expect(bounded.principals).toEqual([
      expect.objectContaining({
        principalId: first.principal.principalId,
        blockedAtMs: 2_100,
        discussionRevision: 4,
      }),
    ]);
    expect(
      storage.listShareDiscussionActivity({
        shareId: seeded.shareId,
        sinceRevision: bounded.cursorRevision,
        limit: 1,
      }),
    ).toMatchObject({
      latestRevision: 6,
      cursorRevision: 6,
      hasMore: false,
      messages: [
        expect.objectContaining({
          messageId: second.message.messageId,
          discussionRevision: 6,
        }),
      ],
      principals: [],
    });

    const stateOnly = seedShare(storage, { suffix: "activity-state-only" });
    expect(
      storage.setShareLinkWritesPaused({
        shareId: stateOnly.shareId,
        workspaceId: stateOnly.workspaceId,
        actorUserId: OWNER,
        pausedAtMs: 2_200,
      }),
    ).toBe(true);
    expect(
      storage.listShareDiscussionActivity({
        shareId: stateOnly.shareId,
        sinceRevision: 0,
        limit: 1,
      }),
    ).toMatchObject({
      latestRevision: 1,
      cursorRevision: 1,
      hasMore: false,
      messages: [],
      principals: [],
      linkCommentsPaused: true,
    });

    const capped = seedShare(storage, { suffix: "activity-capped" });
    const writable = inspectDatabase(dbPath);
    try {
      writable
        .prepare("UPDATE sync_relay_shares SET discussion_revision = ? WHERE share_id = ?")
        .run(Number.MAX_SAFE_INTEGER, capped.shareId);
    } finally {
      writable.close();
    }
    expect(
      storage.setShareLinkWritesPaused({
        shareId: capped.shareId,
        workspaceId: capped.workspaceId,
        actorUserId: OWNER,
        pausedAtMs: 2_201,
      }),
    ).toBe(false);
    expect(storage.getShareDiscussionRevision(capped.shareId)).toBe(Number.MAX_SAFE_INTEGER);

    const delta = storage.listShareDiscussionActivity({
      shareId: seeded.shareId,
      sinceRevision: 3,
      limit: 100,
    });
    expect(delta).toMatchObject({
      latestRevision: 6,
      cursorRevision: 6,
      hasMore: false,
      linkCommentsPaused: true,
    });
    expect(delta.messages).toHaveLength(1);
    expect(delta.messages[0]).toMatchObject({
      messageId: second.message.messageId,
      deletedAtMs: 2_102,
      discussionRevision: 6,
    });
    expect(delta.principals).toEqual([
      expect.objectContaining({
        principalId: first.principal.principalId,
        blockedAtMs: 2_100,
        discussionRevision: 4,
      }),
    ]);

    const db = inspectDatabase(dbPath, { readOnly: true });
    try {
      expect(
        db
          .prepare("SELECT discussion_revision FROM sync_relay_shares WHERE share_id = ?")
          .get(seeded.shareId)?.discussion_revision,
      ).toBe(6);
      expect(
        db
          .prepare(
            "SELECT discussion_revision FROM sync_relay_share_discussion_messages WHERE message_id = ?",
          )
          .get(second.message.messageId)?.discussion_revision,
      ).toBe(6);
      expect(
        db
          .prepare(
            "SELECT discussion_revision FROM sync_relay_link_principals WHERE principal_id = ?",
          )
          .get(first.principal.principalId)?.discussion_revision,
      ).toBe(4);
    } finally {
      db.close();
    }

    closeTestStorage(storage);
    const reopened = reopenTestStorage(dbPath);
    expect(
      reopened.listShareDiscussionActivity({
        shareId: seeded.shareId,
        sinceRevision: 6,
        limit: 100,
      }),
    ).toMatchObject({
      latestRevision: 6,
      cursorRevision: 6,
      hasMore: false,
      messages: [],
      principals: [],
    });
  });

  it("enforces each durable budget and validates normalized names, bodies, and keys", async () => {
    expect({
      bodyCodePoints: LINK_DISCUSSION_BODY_CODE_POINT_LIMIT,
      bodyBytes: LINK_DISCUSSION_BODY_INPUT_BYTE_LIMIT,
      nameCodePoints: LINK_DISCUSSION_NAME_CODE_POINT_LIMIT,
      nameBytes: LINK_DISCUSSION_NAME_BYTE_LIMIT,
      keyBytes: LINK_DISCUSSION_IDEMPOTENCY_KEY_LIMIT,
      principals: LINK_DISCUSSION_PRINCIPAL_LIMIT,
      rollingMessages: DISCUSSION_MESSAGE_RATE_LIMIT,
      rollingWindowMs: DISCUSSION_MESSAGE_RATE_WINDOW_MS,
      lifetimeMessages: DISCUSSION_LIFETIME_MESSAGE_LIMIT,
      shareRows: DISCUSSION_NON_OWNER_SHARE_ROW_LIMIT,
      page: LINK_DISCUSSION_PAGE_LIMIT,
    }).toEqual({
      bodyCodePoints: 2_000,
      bodyBytes: 8_000,
      nameCodePoints: 40,
      nameBytes: 160,
      keyBytes: 64,
      principals: 100,
      rollingMessages: 10,
      rollingWindowMs: 60_000,
      lifetimeMessages: 500,
      shareRows: 5_000,
      page: 100,
    });

    const { storage, dbPath } = await openStorage({
      linkDiscussionPrincipalLimit: 2,
      discussionMessageRateLimit: 2,
      discussionLifetimeMessageLimit: 3,
      discussionNonOwnerShareRowLimit: 4,
    });
    const seeded = seedShare(storage);
    const normalized = append(storage, seeded, {
      profile: "one",
      claimedName: "  A\u0000\u202Eme\u0301   User  ",
      body: "e\u0301",
      idempotencyKey: "one-1",
      createdAtMs: 2_000,
    });
    expect(normalized).toMatchObject({
      ok: true,
      principal: { displayName: "Amé User" },
      message: { body: "é", displayNameSnapshot: "Amé User" },
    });
    expect(
      append(storage, seeded, {
        profile: "one",
        claimedName: "Different",
        idempotencyKey: "rename",
        createdAtMs: 2_001,
      }),
    ).toMatchObject({ ok: false, reason: "name-already-set" });
    expect(
      append(storage, seeded, {
        profile: "one",
        body: "second",
        idempotencyKey: "one-2",
        createdAtMs: 2_001,
      }),
    ).toMatchObject({ ok: true });
    expect(
      append(storage, seeded, {
        profile: "one",
        body: "rate",
        idempotencyKey: "one-rate",
        createdAtMs: 2_002,
      }),
    ).toMatchObject({ ok: false, reason: "rate-limit" });
    expect(
      append(storage, seeded, {
        profile: "one",
        body: "lifetime third",
        idempotencyKey: "one-3",
        createdAtMs: 62_001,
      }),
    ).toMatchObject({ ok: true });
    expect(
      append(storage, seeded, {
        profile: "one",
        body: "lifetime fourth",
        idempotencyKey: "one-lifetime",
        createdAtMs: 123_000,
      }),
    ).toMatchObject({ ok: false, reason: "lifetime-limit" });

    expect(
      storage.mintLinkSession({
        session: {
          sessionId: "session-two",
          capabilityHash: capabilityHash("capability-two"),
          grantId: seeded.grantId,
          generation: 1,
          mintedAtMs: 2_100,
          expiresAtMs: 1_000_000,
        },
      }),
    ).toBe(true);
    expect(
      append(storage, seeded, {
        profile: "two",
        capabilityHash: capabilityHash("capability-two"),
        body: "share row four",
        idempotencyKey: "two-1",
        createdAtMs: 62_002,
      }),
    ).toMatchObject({ ok: true });
    expect(
      storage.mintLinkSession({
        session: {
          sessionId: "session-three",
          capabilityHash: capabilityHash("capability-three"),
          grantId: seeded.grantId,
          generation: 1,
          mintedAtMs: 2_200,
          expiresAtMs: 1_000_000,
        },
      }),
    ).toBe(true);
    expect(
      append(storage, seeded, {
        profile: "three",
        capabilityHash: capabilityHash("capability-three"),
        idempotencyKey: "three-1",
        createdAtMs: 62_003,
      }),
    ).toMatchObject({ ok: false, reason: "principal-limit" });
    expect(
      append(storage, seeded, {
        profile: "two",
        capabilityHash: capabilityHash("capability-two"),
        idempotencyKey: "two-share-limit",
        createdAtMs: 123_001,
      }),
    ).toMatchObject({ ok: false, reason: "share-limit" });

    for (const [input, reason] of [
      [{ body: "", idempotencyKey: "empty-body" }, "invalid-input"],
      [{ body: "🙂".repeat(2_001), idempotencyKey: "large-body" }, "invalid-input"],
      [{ claimedName: "x".repeat(41), idempotencyKey: "large-name" }, "invalid-input"],
      [{ idempotencyKey: "\n" }, "invalid-input"],
      [{ idempotencyKey: "x".repeat(65) }, "invalid-input"],
    ] as const) {
      expect(append(storage, seeded, { profile: "invalid", ...input })).toMatchObject({
        ok: false,
        reason,
      });
    }
    expect(countRows(dbPath, "sync_relay_share_discussion_messages")).toBe(4);
    expect(countRows(dbPath, "sync_relay_link_principals")).toBe(2);

    const boundsStore = await openStorage();
    const boundsSeed = seedShare(boundsStore.storage, { suffix: "bounds" });
    expect(
      append(boundsStore.storage, boundsSeed, {
        claimedName: "x".repeat(40),
        body: "🙂".repeat(2_000),
        idempotencyKey: "k".repeat(64),
      }),
    ).toMatchObject({
      ok: true,
      principal: { displayName: "x".repeat(40) },
      message: { body: "🙂".repeat(2_000) },
    });
    const cfCapability = capabilityHash("bounds-cf");
    expect(
      boundsStore.storage.mintLinkSession({
        session: {
          sessionId: "bounds-cf-session",
          capabilityHash: cfCapability,
          grantId: boundsSeed.grantId,
          generation: 1,
          mintedAtMs: 1_500,
          expiresAtMs: 1_000_000,
        },
      }),
    ).toBe(true);
    expect(
      append(boundsStore.storage, boundsSeed, {
        profile: "cf",
        capabilityHash: cfCapability,
        claimedName: "A\u200dB",
        idempotencyKey: "cf-name",
      }),
    ).toMatchObject({ ok: true, principal: { displayName: "A\u200dB" } });

    const populationStore = await openStorage({ linkDiscussionPrincipalLimit: 1 });
    const populationSeed = seedShare(populationStore.storage, { suffix: "population" });
    expect(append(populationStore.storage, populationSeed, { profile: "first" })).toMatchObject({
      ok: true,
    });
    const secondGenerationOneCapability = capabilityHash("population-second-one");
    expect(
      populationStore.storage.mintLinkSession({
        session: {
          sessionId: "population-second-one",
          capabilityHash: secondGenerationOneCapability,
          grantId: populationSeed.grantId,
          generation: 1,
          mintedAtMs: 2_100,
          expiresAtMs: 1_000_000,
        },
      }),
    ).toBe(true);
    expect(
      append(populationStore.storage, populationSeed, {
        profile: "second",
        capabilityHash: secondGenerationOneCapability,
        createdAtMs: 2_101,
      }),
    ).toMatchObject({ ok: false, reason: "principal-limit" });
    expect(
      populationStore.storage.rotateLinkGrant({
        shareId: populationSeed.shareId,
        grantId: populationSeed.grantId,
        rotatedAtMs: 3_000,
        expectedDependentGrantIds: [],
        guard: () => {},
        mintCredential: () => ({
          credentialId: "population-generation-two",
          secretSealed: null,
          secretHash: "population-generation-two-secret",
        }),
      }),
    ).toMatchObject({ ok: true, grant: { generation: 2 } });
    const secondGenerationTwoCapability = capabilityHash("population-second-two");
    expect(
      populationStore.storage.mintLinkSession({
        session: {
          sessionId: "population-second-two",
          capabilityHash: secondGenerationTwoCapability,
          grantId: populationSeed.grantId,
          generation: 2,
          mintedAtMs: 3_001,
          expiresAtMs: 1_000_000,
        },
      }),
    ).toBe(true);
    expect(
      append(populationStore.storage, populationSeed, {
        profile: "second",
        capabilityHash: secondGenerationTwoCapability,
        idempotencyKey: "generation-two",
        createdAtMs: 3_002,
      }),
    ).toMatchObject({ ok: true, principal: { mintGeneration: 2 } });

    const debtStore = await openStorage({ discussionLifetimeMessageLimit: 2 });
    const debtSeed = seedShare(debtStore.storage, { suffix: "debt" });
    const debtFirst = append(debtStore.storage, debtSeed, {
      body: "debt one",
      idempotencyKey: "debt-1",
      createdAtMs: 2_000,
    });
    expect(debtFirst.ok).toBe(true);
    expect(
      append(debtStore.storage, debtSeed, {
        body: "debt two",
        idempotencyKey: "debt-2",
        createdAtMs: 2_001,
      }),
    ).toMatchObject({ ok: true });
    if (!debtFirst.ok) return;
    expect(
      debtStore.storage.deleteShareDiscussionMessage({
        shareId: debtSeed.shareId,
        workspaceId: debtSeed.workspaceId,
        messageId: debtFirst.message.messageId,
        deletedAtMs: 2_100,
        actorUserId: OWNER,
      }),
    ).toMatchObject({ messageId: debtFirst.message.messageId });
    expect(
      debtStore.storage.rotateLinkGrant({
        shareId: debtSeed.shareId,
        grantId: debtSeed.grantId,
        rotatedAtMs: 3_000,
        expectedDependentGrantIds: [],
        guard: () => {},
        mintCredential: () => ({
          credentialId: "debt-generation-two",
          secretSealed: null,
          secretHash: "debt-generation-two-secret",
        }),
      }),
    ).toMatchObject({ ok: true, grant: { generation: 2 } });
    const debtGenerationTwoCapability = capabilityHash("debt-generation-two");
    expect(
      debtStore.storage.mintLinkSession({
        session: {
          sessionId: "debt-generation-two",
          capabilityHash: debtGenerationTwoCapability,
          grantId: debtSeed.grantId,
          generation: 2,
          mintedAtMs: 3_001,
          expiresAtMs: 1_000_000,
        },
      }),
    ).toBe(true);
    expect(
      append(debtStore.storage, debtSeed, {
        capabilityHash: debtGenerationTwoCapability,
        body: "debt survives rotation and delete",
        idempotencyKey: "debt-3",
        createdAtMs: 70_000,
      }),
    ).toMatchObject({ ok: false, reason: "lifetime-limit" });

    const quotaProbe = await openStorage();
    const quotaProbeSeed = seedShare(quotaProbe.storage, { suffix: "quota" });
    expect(
      append(quotaProbe.storage, quotaProbeSeed, {
        body: "quota body",
        idempotencyKey: "quota-a",
      }),
    ).toMatchObject({ ok: true });
    expect(
      append(quotaProbe.storage, quotaProbeSeed, {
        body: "quota body",
        idempotencyKey: "quota-b",
        createdAtMs: 2_001,
      }),
    ).toMatchObject({ ok: true });
    const twoRowUsage = discussionUsageBytes(quotaProbe.dbPath);
    const quotaStore = await openStorage({ workspaceQuotaBytes: twoRowUsage - 1 });
    const quotaSeed = seedShare(quotaStore.storage, { suffix: "quota" });
    expect(
      append(quotaStore.storage, quotaSeed, {
        body: "quota body",
        idempotencyKey: "quota-a",
      }),
    ).toMatchObject({ ok: true });
    expect(
      append(quotaStore.storage, quotaSeed, {
        body: "quota body",
        idempotencyKey: "quota-b",
        createdAtMs: 2_001,
      }),
    ).toMatchObject({
      ok: false,
      reason: "workspace-quota",
    });
    expect(countRows(quotaStore.dbPath, "sync_relay_link_principals")).toBe(1);
    expect(countRows(quotaStore.dbPath, "sync_relay_share_discussion_messages")).toBe(1);
  });
});
