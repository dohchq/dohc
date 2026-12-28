import { afterEach, describe, expect, it } from "vitest";
import type { LiveAuthorSnapshot } from "@dohc/live-session-contract/live-authorship";
import { parseAuthenticatedLogOps } from "./relayLogInputs";
import { stableJsonStringify } from "./canonicalJson";
import {
  claimWorkspace,
  closeTestStorage,
  closeTestStorages,
  inspectDatabase,
  jsonBody,
  reopenTestStorage,
  request,
  storagePath,
  testHandler,
  testStorage,
} from "./testing";

afterEach(closeTestStorages);

function update(payload: Record<string, unknown>) {
  return { originSeq: 0, opKind: "ydoc.update", payload, recordedAtMs: 1 };
}
const context = { kind: "account", accountId: "alice" };
const snapshot: LiveAuthorSnapshot = [{ kind: "human", humanId: "alice", humanName: "Alice" }];

describe("ordinary admitted authorship", () => {
  it("refuses a ydoc.update whose recording context declares a personal agent", async () => {
    const agent = { agentId: `p-${"a".repeat(26)}`, agentName: "Helper" };
    await expect(
      parseAuthenticatedLogOps(
        [update({ authorContext: { ...context, agent } })],
        "alice",
        () => "Alice",
      ),
    ).rejects.toMatchObject({ code: "authorship_mismatch" });
    await expect(
      parseAuthenticatedLogOps(
        [update({ authorContext: { ...context, agent: { ...agent, agentId: "helper" } } })],
        "alice",
        () => "Alice",
      ),
    ).resolves.toHaveLength(1);
  });

  it("keeps the first admitted snapshot through renamed account retries, restart and every owner retrieval path", async () => {
    const storage = await testStorage();
    let name = "Alice";
    const handler = testHandler(storage, { lookupUserDisplayName: () => name });
    await claimWorkspace(handler, "alice", "workspace");
    const payload = { authorContext: context, attribution: { humanName: "Client name" } };
    const body = { originId: "device", ops: [update(payload)] };
    expect((await handler(request("alice", "/sync/workspace/log", jsonBody(body)))).status).toBe(
      200,
    );
    name = "Renamed";
    const retry = await handler(request("alice", "/sync/workspace/log", jsonBody(body)));
    expect(await retry.json()).toMatchObject({ inserted: 0, skipped: 1 });
    for (const row of [
      storage.fetchLogPage({ workspaceId: "workspace", sinceRelaySeq: 0, limit: 10 }).rows[0],
      storage.fetchLogPageDescending({
        workspaceId: "workspace",
        afterRelaySeq: 0,
        beforeRelaySeq: null,
        limit: 10,
      })[0],
      storage.fetchLogPageDescending({
        workspaceId: "workspace",
        afterRelaySeq: 0,
        beforeRelaySeq: 2,
        limit: 10,
      })[0],
      storage.fetchLogCoordinate({ workspaceId: "workspace", originId: "device", originSeq: 0 }),
    ]) {
      expect(row?.admittedAuthorSnapshot).toEqual(snapshot);
      expect(row?.payloadJson).toBe(stableJsonStringify(payload));
    }
    const page = await (await handler(request("alice", "/sync/workspace/log"))).json();
    expect(page.ops[0]).toMatchObject({ admittedAuthorSnapshot: snapshot, payload });
    const coordinate = await (
      await handler(request("alice", "/sync/workspace/log/device/0"))
    ).json();
    expect(coordinate).toMatchObject({
      status: "present",
      op: { admittedAuthorSnapshot: snapshot, payload },
    });
    const db = inspectDatabase(storagePath(storage));
    expect(
      db.prepare("SELECT admitted_author_snapshot_json FROM sync_relay_log").get()
        ?.admitted_author_snapshot_json,
    ).toBe(JSON.stringify(snapshot));
    db.close();
    const path = storagePath(storage);
    closeTestStorage(storage);
    const reopened = reopenTestStorage(path);
    expect(
      reopened.fetchLogCoordinate({ workspaceId: "workspace", originId: "device", originSeq: 0 })
        ?.admittedAuthorSnapshot,
    ).toEqual(snapshot);
    expect(
      reopened.appendLogBatch({
        workspaceId: "workspace",
        originId: "device",
        ops: await parseAuthenticatedLogOps(body.ops, "bob", () => "Bob"),
      }),
    ).toMatchObject({ inserted: 0, skipped: 1 });
    expect(
      reopened.fetchLogCoordinate({ workspaceId: "workspace", originId: "device", originSeq: 0 })
        ?.admittedAuthorSnapshot,
    ).toEqual(snapshot);
  });
});
