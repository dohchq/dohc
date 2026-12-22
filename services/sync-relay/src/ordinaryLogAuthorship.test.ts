import { afterEach, describe, expect, it, vi } from "vitest";
import type { LiveAuthorSnapshot } from "@dohc/live-session-contract/live-authorship";
import { parseAuthenticatedLogOps } from "./relayLogInputs";
import { stableJsonStringify } from "./canonicalJson";
import { createShareReadQueries } from "./shareReadQueries";
import {
  claimWorkspace,
  closeTestStorage,
  closeTestStorages,
  inspectDatabase,
  jsonBody,
  putBlob,
  reopenTestStorage,
  request,
  storagePath,
  testHandler,
  testStorage,
} from "./testing";

afterEach(closeTestStorages);

function update(payload: Record<string, unknown>, originSeq = 0) {
  return { originSeq, opKind: "ydoc.update", payload, recordedAtMs: 1 };
}
const context = { kind: "account", accountId: "alice" };
const snapshot: LiveAuthorSnapshot = [{ kind: "human", humanId: "alice", humanName: "Alice" }];

describe("ordinary admitted authorship", () => {
  it.each(["moment.append"])(
    "names solo owner typing on %s without trusting a client name",
    async (opKind) => {
      const storage = await testStorage();
      const handler = testHandler(storage, { lookupUserDisplayName: () => "Alice" });
      await claimWorkspace(handler, "alice", "workspace");
      const sha = await putBlob(handler, "alice", "workspace", "Owner typing");
      const payload = {
        authorContext: context,
        ...(opKind === "moment.append"
          ? {
              momentId: "solo-moment",
              versionId: "main",
              objectId: "doc",
              path: "doc.md",
              operation: "write",
              payloadAfterPath: "doc.md",
              payloadAfterBlobSha256: sha,
            }
          : {}),
      };
      expect(
        (
          await handler(
            request(
              "alice",
              "/sync/workspace/log",
              jsonBody({ originId: "solo-device", ops: [{ ...update(payload), opKind }] }),
            ),
          )
        ).status,
      ).toBe(200);
      expect(
        storage.fetchLogCoordinate({
          workspaceId: "workspace",
          originId: "solo-device",
          originSeq: 0,
        })?.admittedAuthorSnapshot,
      ).toEqual(snapshot);
      if (opKind === "moment.append") {
        const queries = createShareReadQueries(storage, 500);
        for (const audience of ["authenticated", "accountless"] as const) {
          const page = queries.filteredLogPage(
            "workspace",
            "share",
            () => ({ paths: ["doc.md"], versionId: null, access: "view" }),
            0,
            10,
            audience,
          );
          expect(page.ops).toHaveLength(1);
          expect(page.ops[0]!.payload).not.toHaveProperty("authorContext");
          if (audience === "authenticated")
            expect(page.ops[0]!.payload).toHaveProperty("authors", snapshot);
          else expect(page.ops[0]!.payload).not.toHaveProperty("authors");
        }
      }
    },
  );

  it("uses the authenticated account and trusted name while retaining declared agent fields and payload bytes", async () => {
    const payload = {
      authorContext: {
        ...context,
        agent: { agentId: "codex", agentName: "Codex", onBehalfOf: "alice", depth: 1 },
      },
      attribution: { humanId: "forged", humanName: "Forged" },
    };
    const op = {
      ...update(payload),
      admittedAuthorSnapshot: [{ kind: "human", humanId: "forged", humanName: "Forged" }],
    };
    const lookup = vi.fn(async () => "Alice");
    const [admitted] = await parseAuthenticatedLogOps([op], "alice", lookup);
    expect(admitted?.admittedAuthorSnapshot).toEqual([
      ...snapshot,
      { kind: "agent", agentId: "codex", agentName: "Codex", onBehalfOf: "alice", depth: 1 },
    ]);
    expect(admitted?.payloadJson).toBe(stableJsonStringify(payload));
    expect(lookup).toHaveBeenCalledExactlyOnceWith("alice");
  });

  it("ignores author-shaped fields on other op kinds and rejects malformed new context", async () => {
    const lookup = vi.fn(() => "Alice");
    const [admitted] = await parseAuthenticatedLogOps(
      [{ ...update({ authorContext: context }), opKind: "opaque" }],
      "alice",
      lookup,
    );
    expect(admitted?.admittedAuthorSnapshot).toBeUndefined();
    expect(lookup).not.toHaveBeenCalled();
    await expect(
      parseAuthenticatedLogOps(
        [update({ authorContext: { ...context, humanName: "Forged" } })],
        "alice",
        lookup,
      ),
    ).rejects.toThrow("invalid ydoc.update authorContext");
    await expect(
      parseAuthenticatedLogOps(
        [
          {
            ...update({ authorContext: { ...context, humanName: "Forged" } }),
            opKind: "moment.append",
          },
        ],
        "alice",
        lookup,
      ),
    ).rejects.toThrow("invalid moment.append authorContext");
  });

  it.each(["ydoc.update"])(
    "refuses a %s whose recording context declares a personal agent",
    async (opKind) => {
      const agent = { agentId: `p-${"a".repeat(26)}`, agentName: "Helper" };
      await expect(
        parseAuthenticatedLogOps(
          [{ ...update({ authorContext: { ...context, agent } }), opKind }],
          "alice",
          () => "Alice",
        ),
      ).rejects.toMatchObject({ code: "authorship_mismatch" });
      await expect(
        parseAuthenticatedLogOps(
          [
            {
              ...update({ authorContext: { ...context, agent: { ...agent, agentId: "helper" } } }),
              opKind,
            },
          ],
          "alice",
          () => "Alice",
        ),
      ).resolves.toHaveLength(1);
    },
  );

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
