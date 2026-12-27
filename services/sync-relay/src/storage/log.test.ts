import { afterEach, expect, it, vi } from "vitest";
import { closeTestStorages, testStorage } from "../testing/index.js";
import type { StorageContext } from "./context";

afterEach(closeTestStorages);

it("finds a chat message among its sender's rows, not the whole workspace log", async () => {
  const storage = await testStorage();
  for (const workspaceId of ["home", "other"])
    storage.workspaces.claim({ workspaceId, ownerUserId: "owner", createdAtMs: 1 });
  const { db } = storage as StorageContext;
  const insert = db.prepare(`INSERT INTO sync_relay_log
    (workspace_id, origin_id, origin_seq, op_kind, payload_json, recorded_at_ms)
    VALUES (?, ?, ?, ?, ?, 1) RETURNING relay_seq`);
  const add = (
    workspaceId: string,
    originId: string,
    originSeq: number,
    messageId: string,
    kind = "append",
  ) =>
    insert.get(
      workspaceId,
      originId,
      originSeq,
      `chat.message.${kind}`,
      JSON.stringify({ messageId }),
    )!.relay_seq;
  const find = (messageId: string) =>
    storage.fetchChatMessage({ workspaceId: "home", originId: "ana", messageId });

  for (const messageId of ["twice", "elsewhere"]) {
    const seq = messageId === "twice" ? 0 : 1;
    add("other", "ana", seq, messageId);
    add("home", "ben", seq, messageId);
  }
  // Saved first, though its sender numbered it later.
  const first = add("home", "ana", 1, "twice");
  add("home", "ana", 0, "twice");
  const deleted = add("home", "ana", 2, "deleted", "tombstone");

  const prepared = vi.spyOn(db, "prepare");
  expect(find("twice")?.relaySeq).toBe(first);
  const query = prepared.mock.calls[0]![0];
  prepared.mockRestore();
  expect(find("deleted")?.relaySeq).toBe(deleted);
  expect(find("elsewhere")).toBeNull();

  const plan = db
    .prepare("EXPLAIN QUERY PLAN " + query)
    .all("home", "ana", "twice")
    .map(({ detail }) => String(detail))
    .join("\n");
  expect(plan).toContain("(workspace_id=? AND origin_id=?)");
  expect(plan).not.toContain("idx_sync_relay_log_page");
});
