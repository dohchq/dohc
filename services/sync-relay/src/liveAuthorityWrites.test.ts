import { seedCurrentFiles } from "./testing/seedCurrentFiles";
import { constants, type DatabaseSync } from "node:sqlite";
import * as preparedStatements from "./storage/preparedStatements";
import { afterEach, expect, it, vi } from "vitest";
import { binding, fixture as ticketFixture, scope, seedLinkAgent } from "./liveTickets.test-helper";
import { cleanups, fixture as namedLiveFixture } from "./namedLiveRoutes.test-helper";
import { observeRelayWrites } from "./relayWriteChanges";
import type { StorageContext } from "./storage/context";
import { LIVE_AUTHORITY_TABLES } from "./storage/liveAuthorityWrites";
import type { CurrentLiveBindingRequest } from "./storage/types";
import { chatChannelCreate, chatThreadCreate, sequenced } from "./testing";

// Which writes recheck every live connection. A chat append changes nothing
// a live connection's authority is read from, so it rechecks none, unless
// its transaction also wrote one of those tables.

const closes: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of closes.splice(0).reverse()) await close();
  for (const close of cleanups.splice(0).reverse()) await close();
});
const document = {
  workspaceId: binding.workspaceId,
  mainVersionId: binding.mainVersionId,
  objectId: binding.objectId,
  lineageClaimId: binding.lineageClaimId,
};
const channelWireId = "c".repeat(26),
  threadId = "t".repeat(26);

async function community() {
  const f = await ticketFixture();
  closes.push(f.close);
  const storage = f.storage as StorageContext,
    workspaceId = scope.workspaceId;
  storage.claimWorkspaceIdentity({
    workspaceId,
    replicationEpoch: "epoch",
    streamIdentity: "stream",
  });
  const originId = "owner-desktop";
  storage.appendLogBatch({
    workspaceId,
    originId,
    ops: sequenced(
      [
        chatChannelCreate(channelWireId, {
          kind: "channel",
          name: "Events",
          type: "both",
          folderPath: "events",
        }),
        chatThreadCreate(threadId, channelWireId),
      ],
      storage.maxOriginSeq(workspaceId, originId) + 1,
    ).map(({ payload, ...op }) => ({ ...op, payloadJson: JSON.stringify(payload) })),
  });
  const stop = observeRelayWrites(storage, () => {});
  closes.push(async () => stop());
  return { storage, path: f.path };
}

const includeList = (storage: StorageContext) =>
  storage.db
    .prepare(
      "INSERT INTO sync_relay_canvas_share_collections VALUES (?, 'Tasks', 'tasks', 0, NULL)",
    )
    .run(scope.shareId);

// Guard: a table a live check reads that this list misses would let a chat
// append's write to it skip the recheck.
it("lists every table the live checks read, and watches each for writes", async () => {
  // The authorizer observes statement compilation, so each read compiles here.
  vi.spyOn(preparedStatements, "reusePreparedStatements").mockImplementation((db) => db);
  const read = new Set<string>();
  const capture = (storage: StorageContext, actor: CurrentLiveBindingRequest["actor"]) => {
    const db = storage.db as unknown as DatabaseSync;
    db.setAuthorizer((action, table, _column, database) => {
      if (action === constants.SQLITE_READ && database === "main" && table) read.add(table);
      return constants.SQLITE_OK;
    });
    try {
      expect(storage.resolveCurrentLiveDocumentBinding({ document, actor }).kind).toBe("current");
    } finally {
      db.setAuthorizer(null);
    }
  };
  const f = await community();
  capture(f.storage, { kind: "owner", userId: "owner-1" });
  capture(f.storage, { kind: "named", userId: scope.userId, grantId: scope.grantId });
  const link = await namedLiveFixture(undefined, true);
  await link.mint();
  const holder = link.currentScope as Extract<typeof link.currentScope, { kind: "link" }>;
  capture(link.storage as StorageContext, {
    kind: "link",
    sessionId: holder.sessionId,
    profileTokenHash: holder.profileTokenHash,
    grantId: holder.grantId,
    workspaceId: holder.workspaceId,
  });
  const agent = seedLinkAgent(link.raw, {
    connectionId: "agent-connection",
    workspaceId: holder.workspaceId,
    shareId: holder.shareId,
    grantId: holder.grantId,
    generation: 4,
    expiresAtMs: 2000,
  });
  capture(link.storage as StorageContext, agent.actor);
  // A share of a canvas also reads the canvas's list folders.
  const canvas = "canvas-11111111-2222-4333-8444-555555555555";
  f.storage.db.exec(`
    UPDATE sync_relay_object_moments SET path = '${canvas}/a.md' WHERE object_id = '${binding.objectId}';
    UPDATE sync_relay_live_documents SET current_path = '${canvas}/a.md' WHERE object_id = '${binding.objectId}';
    UPDATE sync_relay_shares SET selector_json = '{"paths":["${canvas}"],"versionId":null}'
      WHERE share_id = '${scope.shareId}';`);
  seedCurrentFiles(f.path);
  // One that includes a list also reads the list.
  includeList(f.storage);
  capture(f.storage, { kind: "named", userId: scope.userId, grantId: scope.grantId });
  // Each kind of editor was checked.
  expect([...read]).toEqual(
    expect.arrayContaining([
      "sync_relay_workspaces",
      "sync_relay_share_grants",
      "sync_relay_link_sessions",
      "sync_relay_agent_tokens",
      "sync_relay_canvas_list_folders",
    ]),
  );
  expect(
    [...read]
      .filter((table) => !(LIVE_AUTHORITY_TABLES as readonly string[]).includes(table))
      .sort(),
  ).toEqual([]);
  // Each listed table counts its writes, except the log's new rows.
  const watched = (
    f.storage.db
      .prepare(
        "SELECT tbl_name AS name, sql FROM sqlite_temp_schema WHERE type = 'trigger' AND name LIKE 'sync_relay_live_authority_writes_%'",
      )
      .all() as Array<{ name: string; sql: string }>
  ).map(({ name, sql }) => `${name} ${/AFTER (INSERT|UPDATE|DELETE) ON/u.exec(sql)?.[1]}`);
  const expected = LIVE_AUTHORITY_TABLES.flatMap((table) =>
    ["INSERT", "UPDATE", "DELETE"]
      .filter((event) => table !== "sync_relay_log" || event !== "INSERT")
      .map((event) => `${table} ${event}`),
  );
  expect(watched.sort()).toEqual(expected.sort());
});
