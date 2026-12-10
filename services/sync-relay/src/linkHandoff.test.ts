import { namedShareOrigin } from "./relayLogInputs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hashLinkHandoffCode as hashHandoffCode } from "./linkSecurity";
import type { SyncRelayHandler } from "./server";
import type { SyncRelayStorage } from "./storage";
import { fenceAccount, initializeAccountDeletion } from "./storage/accountDeletion";
import type { StorageContext } from "./storage/context";
import {
  closeTestStorages,
  inspectDatabase,
  interceptStorage,
  json,
  jsonBody,
  LINK_KEY,
  linkSecret,
  RELAY_EXCHANGE_KEY,
  request,
  storagePath,
  testHandler,
  testStorage,
  type HandlerOverrides,
  type InspectionDatabase as SqliteDatabase,
} from "./testing";

const OWNER = "owner";
const RECIPIENT = "recipient";
const OTHER_ACCOUNT = "other-account";
const WORKSPACE = "workspace-link-handoff";
const SHARE_ID = "share-link-handoff";
const HANDOFF_TTL_MS = 5 * 60 * 1_000;
const GENERIC_REFUSAL = {
  status: 404,
  body: '{"ok":false,"error":"not found"}',
};

afterEach(async () => {
  await closeTestStorages();
  vi.restoreAllMocks();
});

function hashLinkHandoffCode(code: string): string {
  return hashHandoffCode(code, LINK_KEY);
}

function handler(storage: SyncRelayStorage, overrides: HandlerOverrides = {}): SyncRelayHandler {
  return testHandler(storage, {
    nowMs: () => 10_000,
    newShareId: () => SHARE_ID,
    resolveUserIdByEmail: () => null,
    lookupUserEmail: (userId) => `${userId}@example.test`,
    relayExchangeKey: RELAY_EXCHANGE_KEY,
    ...overrides,
  });
}

async function newStorage(): Promise<{ storage: SyncRelayStorage; dbPath: string }> {
  const storage = await testStorage();
  return { storage, dbPath: storagePath(storage) };
}

function inspect(dbPath: string, readOnly = false): SqliteDatabase {
  return inspectDatabase(dbPath, { readOnly, foreignKeys: !readOnly });
}

type Setup = {
  storage: SyncRelayStorage;
  dbPath: string;
  h: SyncRelayHandler;
  now: { value: number };
  link: Record<string, unknown>;
  linkSecret: string;
  capability: string;
};

async function setup(
  overrides: HandlerOverrides = {},
  access: "view" | "comment" | "edit" = "view",
): Promise<Setup> {
  const { storage, dbPath } = await newStorage();
  const now = { value: 10_000 };
  const h = handler(storage, {
    ...overrides,
    nowMs: overrides.nowMs ?? (() => now.value),
  });
  expect(
    (await h(request(OWNER, "/sync/workspaces", jsonBody({ workspaceId: WORKSPACE })))).status,
  ).toBe(200);
  expect(
    (
      await h(
        request(
          OWNER,
          `/sync/${WORKSPACE}/shares`,
          jsonBody({ recipientUserId: "seed-recipient", paths: ["docs"], access: "view" }),
        ),
      )
    ).status,
  ).toBe(200);
  const linkResponse = await h(
    request(OWNER, `/sync/${WORKSPACE}/shares/${SHARE_ID}/links`, jsonBody({ access })),
  );
  expect(linkResponse.status).toBe(200);
  const link = await json(linkResponse);
  const secret = linkSecret(link.url);
  const exchangeResponse = await h(
    request(null, "/sync/link-exchange", {
      ...jsonBody({ secret }),
      headers: {
        "content-type": "application/json",
        "x-dohc-relay-exchange-key": RELAY_EXCHANGE_KEY,
      },
    }),
  );
  expect(exchangeResponse.status).toBe(200);
  const exchange = await json(exchangeResponse);
  return {
    storage,
    dbPath,
    h,
    now,
    link,
    linkSecret: secret,
    capability: String(exchange.capabilityToken),
  };
}

function handoffRequest(capability: string, exchangeKey = RELAY_EXCHANGE_KEY): Request {
  return request(null, "/sync/link-handoff", {
    method: "POST",
    headers: {
      authorization: `LinkCapability ${capability}`,
      "x-dohc-relay-exchange-key": exchangeKey,
    },
  });
}

async function mint(setupState: Setup): Promise<Record<string, unknown>> {
  const response = await setupState.h(handoffRequest(setupState.capability));
  expect(response.status).toBe(200);
  return json(response);
}

function redeemRequest(
  userId: string | null,
  code: unknown,
  extra: Record<string, unknown> = {},
): Request {
  return request(userId, "/sync/link-redeem", jsonBody({ code, ...extra }));
}

async function serialized(response: Response): Promise<{ status: number; body: string }> {
  return { status: response.status, body: await response.text() };
}

async function expectGeneric(response: Response): Promise<void> {
  expect(await serialized(response)).toEqual(GENERIC_REFUSAL);
}

function codeCount(database: SqliteDatabase, grantId?: string): number {
  const row = grantId
    ? database
        .prepare("SELECT COUNT(*) AS count FROM sync_relay_link_handoff_codes WHERE grant_id = ?")
        .get(grantId)
    : database.prepare("SELECT COUNT(*) AS count FROM sync_relay_link_handoff_codes").get();
  return Number(row?.count ?? 0);
}

function dependentRows(
  database: SqliteDatabase,
  parentGrantId: string,
  principalUserId?: string,
): Array<Record<string, unknown>> {
  return principalUserId === undefined
    ? database
        .prepare(
          `SELECT * FROM sync_relay_share_grants
           WHERE parent_grant_id = ? ORDER BY grant_id`,
        )
        .all(parentGrantId)
    : database
        .prepare(
          `SELECT * FROM sync_relay_share_grants
           WHERE parent_grant_id = ? AND principal_user_id = ? ORDER BY grant_id`,
        )
        .all(parentGrantId, principalUserId);
}

async function ownerInventory(setupState: Setup): Promise<Array<Record<string, unknown>>> {
  const response = await setupState.h(request(OWNER, `/sync/${WORKSPACE}/shares/links`));
  expect(response.status).toBe(200);
  return (await json(response)).links as Array<Record<string, unknown>>;
}

describe("single-use authenticated link handoff", () => {
  it("mints only with capability and exchange-key auth, with five-minute domain-separated state", async () => {
    const state = await setup();
    const database = inspect(state.dbPath, true);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await expectGeneric(
      await state.h(
        request(null, "/sync/link-handoff", {
          method: "POST",
          headers: { "x-dohc-relay-exchange-key": RELAY_EXCHANGE_KEY },
        }),
      ),
    );
    await expectGeneric(await state.h(handoffRequest(state.capability, "wrong-key")));
    await expectGeneric(await state.h(handoffRequest("x".repeat(43))));
    await expectGeneric(
      await state.h(
        request(null, "/sync/link-handoff", {
          ...jsonBody({ url: state.link.url, viewerSessionId: "viewer-session" }),
          headers: {
            authorization: `LinkCapability ${state.capability}`,
            "content-type": "application/json",
            "x-dohc-relay-exchange-key": RELAY_EXCHANGE_KEY,
          },
        }),
      ),
    );
    expect(codeCount(database)).toBe(0);

    const before = await ownerInventory(state);
    expect(before).toHaveLength(1);
    expect(before[0]?.dependents).toEqual([]);
    expect(JSON.stringify(before)).not.toContain(RECIPIENT);

    const response = await state.h(handoffRequest(state.capability));
    expect(response.status).toBe(200);
    const responseText = await response.text();
    const body = JSON.parse(responseText) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["code", "expiresAtMs", "ok"]);
    expect(body).toMatchObject({ ok: true, expiresAtMs: state.now.value + HANDOFF_TTL_MS });
    const code = String(body.code);
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(Buffer.from(code, "base64url")).toHaveLength(32);
    expect(responseText).not.toContain(state.capability);
    expect(responseText).not.toContain(state.linkSecret);
    expect(responseText).not.toContain(String(state.link.grantId));
    expect(responseText).not.toContain(SHARE_ID);

    const row = database.prepare("SELECT * FROM sync_relay_link_handoff_codes").get();
    expect(row).toMatchObject({
      code_hash: hashLinkHandoffCode(code),
      grant_id: state.link.grantId,
      generation: 1,
      minted_at_ms: state.now.value,
      expires_at_ms: state.now.value + HANDOFF_TTL_MS,
      result_grant_id: null,
    });
    expect(row?.code_hash).not.toBe(code);
    const columns = database
      .prepare("PRAGMA table_info(sync_relay_link_handoff_codes)")
      .all()
      .map((column) => String(column.name));
    expect(columns).toEqual([
      "code_id",
      "code_hash",
      "grant_id",
      "generation",
      "minted_at_ms",
      "expires_at_ms",
      "result_grant_id",
    ]);
    expect(
      columns.some((column) => /user|redeem|identity|session|secret|plain|ip/iu.test(column)),
    ).toBe(false);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("revalidates the exact capability and generation inside the mint transaction", async () => {
    const base = await setup();
    const database = inspect(base.dbPath);
    let armed = true;
    const raced = interceptStorage(base.storage, {
      mintLinkHandoffCode: (storage, input) => {
        if (armed) {
          armed = false;
          database
            .prepare(
              "UPDATE sync_relay_share_grants SET generation = generation + 1 WHERE grant_id = ?",
            )
            .run(String(base.link.grantId));
        }
        return storage.mintLinkHandoffCode(input);
      },
    });
    const h = handler(base.storage, { storage: raced });

    await expectGeneric(await h(handoffRequest(base.capability)));
    expect(armed).toBe(false);
    expect(codeCount(database)).toBe(0);
  });

  it("shows no redeemer identity before redeem and one server-derived View dependent after success", async () => {
    const state = await setup();
    const before = await ownerInventory(state);
    expect(before[0]?.dependents).toEqual([]);
    expect(JSON.stringify(before)).not.toContain(RECIPIENT);

    const minted = await mint(state);
    const response = await state.h(redeemRequest(RECIPIENT, minted.code));
    expect(response.status).toBe(200);
    const redeemed = await json(response);
    expect(Object.keys(redeemed).sort()).toEqual(["access", "grantId", "ok", "shareId"]);
    expect(redeemed).toMatchObject({ ok: true, shareId: SHARE_ID, access: "view" });

    const after = await ownerInventory(state);
    expect(after[0]?.dependents).toEqual([
      {
        grantId: redeemed.grantId,
        recipientUserId: RECIPIENT,
        recipientEmail: `${RECIPIENT}@example.test`,
        access: "view",
        generation: 1,
        createdAtMs: state.now.value,
      },
    ]);
  });

  it("hands off Comment access and gives the named recipient the current link level", async () => {
    const state = await setup({}, "comment");
    expect(state.link).toMatchObject({ access: "comment", generation: 1 });

    const minted = await mint(state);
    const response = await state.h(redeemRequest(RECIPIENT, minted.code));
    expect(response.status).toBe(200);
    const redeemed = await json(response);
    expect(redeemed).toMatchObject({
      ok: true,
      shareId: SHARE_ID,
      access: "comment",
    });
    expect(state.storage.getShareGrant(String(redeemed.grantId))).toMatchObject({
      access: "comment",
      generation: 1,
      parentGrantId: state.link.grantId,
    });
  });

  it("keeps Comment handoff dependents in discussion without granting share-log append authority", async () => {
    const state = await setup({}, "comment");
    const redeemed = await json(await state.h(redeemRequest(RECIPIENT, (await mint(state)).code)));
    expect(redeemed).toMatchObject({ ok: true, access: "comment" });

    const dependentExact = await json(
      await state.h(request(RECIPIENT, `/sync/shares/${SHARE_ID}`)),
    );
    const dependentList = await json(await state.h(request(RECIPIENT, "/sync/shares")));
    expect(dependentExact.genericChatWritable).toBe(false);
    expect(dependentList.received).toEqual([
      expect.objectContaining({
        shareId: SHARE_ID,
        genericChatWritable: false,
      }),
    ]);

    const discussion = await state.h(
      request(
        RECIPIENT,
        `/sync/shares/${SHARE_ID}/discussion`,
        jsonBody({
          body: "A named handoff comment",
          idempotencyKey: "handoff-comment-1",
        }),
      ),
    );
    expect(discussion.status, await discussion.clone().text()).toBe(200);
    expect(await json(discussion)).toMatchObject({
      ok: true,
      message: {
        body: "A named handoff comment",
        author: { kind: "named" },
      },
    });

    const seeded = await state.h(
      request(
        OWNER,
        `/sync/${WORKSPACE}/log`,
        jsonBody({
          originId: "owner-origin",
          ops: [
            {
              originSeq: 0,
              opKind: "moment.append",
              recordedAtMs: 11_000,
              payload: {
                momentId: "moment-handoff-file",
                versionId: "main",
                objectId: "object-handoff-file",
                path: "docs/handoff.md",
                recordedAtMs: 11_000,
                operation: "write",
                payloadBeforeBlobSha256: null,
                payloadBeforePath: null,
                payloadAfterBlobSha256: null,
                payloadAfterPath: "docs/handoff.md",
                metadata: { origin: "user" },
                beforePresent: "null",
              },
            },
          ],
        }),
      ),
    );
    expect(seeded.status, await seeded.clone().text()).toBe(200);

    const batch = {
      originId: "recipient-origin",
      ops: [
        {
          originSeq: 0,
          opKind: "chat.thread.create",
          recordedAtMs: 12_000,
          payload: {
            threadId: "thread-handoff",
            title: "Handoff question",
            createdAtMs: 12_000,
            linkedAtMs: 12_000,
            linkedPath: "docs/handoff.md",
          },
        },
        {
          originSeq: 1,
          opKind: "chat.message.append",
          recordedAtMs: 12_001,
          payload: {
            messageId: "message-handoff",
            threadId: "thread-handoff",
            authorKind: "human",
            authorDisplayName: "Recipient",
            authorUserId: RECIPIENT,
            body: "Does this need a change?",
            createdAtMs: 12_001,
          },
        },
      ],
    };
    const database = inspect(state.dbPath);
    const durableRecipientRows = (): number =>
      Number(
        database
          .prepare(
            "SELECT COUNT(*) AS count FROM sync_relay_log WHERE workspace_id = ? AND origin_id = ?",
          )
          .get(WORKSPACE, namedShareOrigin(SHARE_ID, RECIPIENT, batch.originId))?.count ?? 0,
      );

    database
      .prepare(
        `INSERT INTO sync_relay_share_grants (
           grant_id, share_id, principal_kind, principal_user_id, principal_email,
           access, generation, status, created_at_ms, revoked_at_ms, parent_grant_id
         ) VALUES (?, ?, 'user', ?, NULL, 'comment', 1, 'active', ?, NULL, NULL)`,
      )
      .run("owner-issued-other-comment", SHARE_ID, OTHER_ACCOUNT, 9_000);
    const independentExact = await json(
      await state.h(request(OTHER_ACCOUNT, `/sync/shares/${SHARE_ID}`)),
    );
    const independentList = await json(await state.h(request(OTHER_ACCOUNT, "/sync/shares")));
    expect(independentExact.genericChatWritable).toBe(true);
    expect(independentList.received).toEqual([
      expect.objectContaining({
        shareId: SHARE_ID,
        genericChatWritable: true,
      }),
    ]);

    const refused = await state.h(
      request(RECIPIENT, `/sync/shares/${SHARE_ID}/log`, jsonBody(batch)),
    );
    expect(await serialized(refused)).toEqual({
      status: 403,
      body: '{"ok":false,"error":"this share does not accept appends","code":"share_read_only"}',
    });
    expect(durableRecipientRows()).toBe(0);

    database
      .prepare(
        `INSERT INTO sync_relay_share_grants (
           grant_id, share_id, principal_kind, principal_user_id, principal_email,
           access, generation, status, created_at_ms, revoked_at_ms, parent_grant_id
         ) VALUES (?, ?, 'user', ?, NULL, 'comment', 1, 'active', ?, NULL, NULL)`,
      )
      .run("owner-issued-recipient-comment", SHARE_ID, RECIPIENT, 10_000);
    expect(
      state.storage
        .listActiveShareGrantsForRecipient(SHARE_ID, RECIPIENT)
        .map((grant) => grant.grantId),
    ).toEqual([redeemed.grantId, "owner-issued-recipient-comment"]);

    const mixedExact = await json(await state.h(request(RECIPIENT, `/sync/shares/${SHARE_ID}`)));
    const mixedList = await json(await state.h(request(RECIPIENT, "/sync/shares")));
    expect(mixedExact.genericChatWritable).toBe(true);
    expect(mixedList.received).toEqual([
      expect.objectContaining({
        shareId: SHARE_ID,
        genericChatWritable: true,
      }),
    ]);

    const accepted = await state.h(
      request(RECIPIENT, `/sync/shares/${SHARE_ID}/log`, jsonBody(batch)),
    );
    expect(accepted.status, await accepted.clone().text()).toBe(200);
    expect(await json(accepted)).toMatchObject({
      ok: true,
      accepted: 2,
      inserted: 2,
    });
    expect(durableRecipientRows()).toBe(2);
  });

  it.each(["retune", "revoke"] as const)(
    "resolves a Comment handoff after %s wins before the storage commit",
    async (transition) => {
      const state = await setup({}, "comment");
      const minted = await mint(state);
      let armed = true;
      const racedStorage = interceptStorage(state.storage, {
        redeemLinkHandoffCode: (target, input) => {
          if (armed) {
            armed = false;
            if (transition === "retune") {
              expect(
                target.retuneShareGrant({
                  shareId: SHARE_ID,
                  grantId: String(state.link.grantId),
                  access: "view",
                  changedAtMs: state.now.value + 1,
                  expectedDependentGrantIds: [],
                  guard: () => undefined,
                }),
              ).toMatchObject({ ok: true });
            } else {
              expect(
                target.revokeShareGrant({
                  shareId: SHARE_ID,
                  grantId: String(state.link.grantId),
                  revokedAtMs: state.now.value + 1,
                }),
              ).toMatchObject({ ok: true });
            }
          }
          return target.redeemLinkHandoffCode(input);
        },
      });
      const racedHandler = handler(state.storage, {
        storage: racedStorage,
        nowMs: () => state.now.value,
        newGrantId: () => `raced-${transition}-dependent`,
      });

      const response = await racedHandler(redeemRequest(RECIPIENT, minted.code));
      expect(armed).toBe(false);
      const dependents = dependentRows(
        inspect(state.dbPath, true),
        String(state.link.grantId),
        RECIPIENT,
      );
      if (transition === "retune") {
        expect(response.status).toBe(200);
        expect(await json(response)).toMatchObject({
          ok: true,
          access: "view",
        });
        expect(dependents).toEqual([
          expect.objectContaining({
            access: "view",
            parent_grant_id: state.link.grantId,
          }),
        ]);
      } else {
        await expectGeneric(response);
        expect(dependents).toEqual([]);
      }
    },
  );

  it("refuses a handoff when the redeeming account's deletion starts before the storage commit", async () => {
    const state = await setup();
    const minted = await mint(state);
    const deletionKey = "link-handoff-deletion-key-at-least-32-bytes";
    initializeAccountDeletion(state.storage as StorageContext, deletionKey);
    let armed = true;
    const racedStorage = interceptStorage(state.storage, {
      redeemLinkHandoffCode: (target, input) => {
        if (armed) {
          armed = false;
          fenceAccount(
            target as StorageContext,
            deletionKey,
            RECIPIENT,
            `${RECIPIENT}@example.test`,
          );
        }
        return target.redeemLinkHandoffCode(input);
      },
    });
    const racedHandler = handler(state.storage, {
      storage: racedStorage,
      nowMs: () => state.now.value,
      newGrantId: () => "deleted-account-dependent",
    });

    await expectGeneric(await racedHandler(redeemRequest(RECIPIENT, minted.code)));
    expect(armed).toBe(false);
    const database = inspect(state.dbPath, true);
    expect(dependentRows(database, String(state.link.grantId), RECIPIENT)).toEqual([]);
    expect(codeCount(database)).toBe(0);
  });

  it("returns the same receipt to the same account and refuses another account", async () => {
    const state = await setup();
    const database = inspect(state.dbPath, true);
    const minted = await mint(state);
    const first = await serialized(await state.h(redeemRequest(RECIPIENT, minted.code)));
    expect(first.status).toBe(200);
    const firstBody = JSON.parse(first.body) as Record<string, unknown>;
    expect(firstBody).toMatchObject({ ok: true, access: "view" });

    const retry = await serialized(await state.h(redeemRequest(RECIPIENT, minted.code)));
    expect(retry).toEqual(first);
    expect(dependentRows(database, String(state.link.grantId), RECIPIENT)).toHaveLength(1);
    expect(codeCount(database)).toBe(1);
    expect(
      database
        .prepare("SELECT result_grant_id FROM sync_relay_link_handoff_codes WHERE code_hash = ?")
        .get(hashLinkHandoffCode(String(minted.code))),
    ).toEqual({ result_grant_id: firstBody.grantId });

    expect(await serialized(await state.h(redeemRequest(OTHER_ACCOUNT, minted.code)))).toEqual(
      GENERIC_REFUSAL,
    );

    state.now.value = Number(minted.expiresAtMs);
    await expectGeneric(await state.h(redeemRequest(RECIPIENT, minted.code)));
    expect(codeCount(database)).toBe(0);
  });

  it("stops a raced redeem when the conditional receipt update changes zero rows", async () => {
    const state = await setup();
    const database = inspect(state.dbPath);
    const minted = await mint(state);
    const codeHash = hashLinkHandoffCode(String(minted.code));
    database.exec(`
      CREATE TRIGGER consume_handoff_before_redeem
      BEFORE UPDATE OF result_grant_id ON sync_relay_link_handoff_codes
      WHEN OLD.code_hash = '${codeHash}'
      BEGIN
        DELETE FROM sync_relay_link_handoff_codes WHERE code_id = OLD.code_id;
      END;
    `);

    await expectGeneric(await state.h(redeemRequest(RECIPIENT, minted.code)));
    expect(codeCount(database)).toBe(0);
    expect(dependentRows(database, String(state.link.grantId), RECIPIENT)).toEqual([]);
  });

  it("makes a separately revoked dependent durable and consumes owner self-redeem", async () => {
    const state = await setup();
    const database = inspect(state.dbPath, true);
    const firstCode = await mint(state);
    const first = await json(await state.h(redeemRequest(RECIPIENT, firstCode.code)));
    expect(
      state.storage.revokeShareGrant({
        shareId: SHARE_ID,
        grantId: String(first.grantId),
        revokedAtMs: state.now.value + 1,
      }),
    ).toMatchObject({ ok: true });
    await expectGeneric(await state.h(redeemRequest(RECIPIENT, firstCode.code)));

    const freshCode = await mint(state);
    await expectGeneric(await state.h(redeemRequest(RECIPIENT, freshCode.code)));
    expect(dependentRows(database, String(state.link.grantId), RECIPIENT)).toMatchObject([
      { status: "revoked" },
    ]);

    const ownerCode = await mint(state);
    await expectGeneric(await state.h(redeemRequest(OWNER, ownerCode.code)));
    expect(codeCount(database)).toBe(0);
    expect(dependentRows(database, String(state.link.grantId), OWNER)).toEqual([]);
  });

  it.each(["rotation", "storage retune generation change"] as const)(
    "refuses a stale code after %s",
    async (transition) => {
      const state = await setup();
      const database = inspect(state.dbPath);
      const minted = await mint(state);
      if (transition === "rotation") {
        const rotated = await state.h(
          request(
            OWNER,
            `/sync/shares/${SHARE_ID}/links/${String(state.link.grantId)}/rotate`,
            jsonBody({ workspaceId: WORKSPACE, expectedDependentGrantIds: [] }),
          ),
        );
        expect(rotated.status).toBe(200);
      } else {
        database
          .prepare(
            "UPDATE sync_relay_share_grants SET generation = generation + 1 WHERE grant_id = ?",
          )
          .run(String(state.link.grantId));
      }

      await expectGeneric(await state.h(redeemRequest(RECIPIENT, minted.code)));
      expect(codeCount(database)).toBe(0);
      expect(dependentRows(database, String(state.link.grantId), RECIPIENT)).toEqual([]);
    },
  );

  it("keeps link secrets, live capabilities, malformed values, and unknown codes in separate credential families", async () => {
    const state = await setup();
    const minted = await mint(state);
    for (const candidate of [
      state.linkSecret,
      state.capability,
      "not-base64url",
      "u".repeat(43),
      "",
      null,
    ]) {
      await expectGeneric(await state.h(redeemRequest(RECIPIENT, candidate)));
    }
    await expectGeneric(
      await state.h(redeemRequest(RECIPIENT, minted.code, { accountId: "victim" })),
    );
    expect((await state.h(redeemRequest(null, minted.code))).status).toBe(404);

    const redeemed = await state.h(redeemRequest(RECIPIENT, minted.code));
    expect(redeemed.status).toBe(200);
    const database = inspect(state.dbPath, true);
    expect(dependentRows(database, String(state.link.grantId), RECIPIENT)).toHaveLength(1);
    expect(dependentRows(database, String(state.link.grantId), "victim")).toEqual([]);
  });
});

describe("released Edit handoff", () => {
  it("preserves Edit dependency authority and refuses mint/replay after release is removed", async () => {
    const state = await setup(
      {
        publicEditRelease: { version: 1 },
        namedBrowserSessionLimits: {
          maxSessions: 8,
          retentionMs: 60_000,
          maxPendingRequests: 4,
          maxRequestBytes: 8192,
          maxResponseBytes: 16384,
          timeoutMs: 1000,
        },
      },
      "edit",
    );
    const handoff = await mint(state);
    const response = await state.h(redeemRequest(RECIPIENT, handoff.code));
    expect(response.status).toBe(200);
    const redeemed = await json(response);
    expect(redeemed.access).toBe("edit");
    const dependent = state.storage.getShareGrant(String(redeemed.grantId));
    expect(dependent?.parentGrantId).toBe(state.link.grantId);
    expect(dependent?.access).toBe("edit");
    const closed = handler(state.storage);
    expect((await closed(handoffRequest(state.capability))).status).not.toBe(200);
    expect((await closed(redeemRequest(RECIPIENT, handoff.code))).status).not.toBe(200);
  });
});

it.each(["view", "comment", "edit"] as const)(
  "rechecks parent generation before replaying a redeemed %s handoff",
  async (access) => {
    const state = await setup(
      access === "edit"
        ? {
            publicEditRelease: { version: 1 },
            namedBrowserSessionLimits: {
              maxSessions: 8,
              retentionMs: 60_000,
              maxPendingRequests: 4,
              maxRequestBytes: 8192,
              maxResponseBytes: 16384,
              timeoutMs: 1000,
            },
          }
        : {},
      access,
    );
    const code = await mint(state);
    const accepted = await serialized(await state.h(redeemRequest(RECIPIENT, code.code)));
    expect(accepted.status).toBe(200);
    expect(await serialized(await state.h(redeemRequest(RECIPIENT, code.code)))).toEqual(accepted);
    const database = inspect(state.dbPath);
    expect(codeCount(database)).toBe(1);
    const before = dependentRows(database, String(state.link.grantId));
    database
      .prepare("UPDATE sync_relay_share_grants SET generation = generation + 1 WHERE grant_id = ?")
      .run(String(state.link.grantId));
    await expectGeneric(await state.h(redeemRequest(RECIPIENT, code.code)));
    expect(codeCount(database)).toBe(0);
    expect(dependentRows(database, String(state.link.grantId))).toEqual(before);
  },
);
