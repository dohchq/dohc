// A note the server's own copy of a workspace opens first is written in format 2 when the server
// runs every format-2 setting, as a self-hosted server does.
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "@playwright/test";
import { RELAY_API_VERSION_HEADER } from "@dohc/workspace-contracts/relay-values";
import * as Y from "yjs";
import { mintLocalhostCa } from "../../../../services/share-web/src/testing/localhostCa";
import { resolveEngineBinary } from "../../src/testing/engineBinary";
import { waitForPathMoments } from "../../src/workspaces/waitForPathMoments";
import { createWorkspaceEngineCapture } from "../../src/workspaces/workspaceEngineCapture";
import { openLiveDaemonWorkspace } from "../helpers/daemonSeed";
import { startServerProxy } from "../helpers/selfHostOnboarding";
import { spawnSyncRelay } from "../helpers/syncRelay";

const WORKSPACE_ID = "server-seeded";
const OWNER = "server-seeded-owner";
const TOKEN = `test:${OWNER}`;
const FORMAT_TWO = {
  DOHC_RELAY_ENGINE_API_MIN: "2",
  DOHC_RELAY_BODY_SEQUENCE_NOTES: "1",
  DOHC_ENGINE_NOTE_BODY_SEQUENCE: "1",
  DOHC_ENGINE_NEW_NOTE_BODY_SEQUENCE: "1",
};
const NOTE = "Projects/Alpha.md";

test("the server's copy writes a note it opens first in format 2", async () => {
  test.setTimeout(300_000);
  const root = await mkdtemp(join(tmpdir(), "dohc-server-seeded-"));
  const closers: Array<() => Promise<unknown>> = [];
  try {
    const ca = await mintLocalhostCa(root);
    const proxy = await startServerProxy(ca);
    closers.push(() => proxy.close());
    const relay = await spawnSyncRelay({
      dbPath: join(root, "relay", "relay.sqlite"),
      editLinks: {
        engineExecutable: resolveEngineBinary(),
        publicOrigin: proxy.origin,
        trustEnv: {
          NODE_EXTRA_CA_CERTS: ca.caPath,
          DOHC_ENGINE_TEST_RELAY_CA_MODE: "1",
          DOHC_ENGINE_TEST_RELAY_CA_FILE: ca.caPath,
        },
      },
      linkBoundary: {
        linkKey: randomBytes(32).toString("base64url"),
        relayExchangeKey: randomBytes(32).toString("base64url"),
        publicViewerOrigin: "https://viewer.example.com",
      },
      env: FORMAT_TWO,
    });
    closers.push(() => relay.stop());
    proxy.routeRelayTo(relay.baseUrl);
    const relayRows = <Row>(sql: string, ...values: string[]): Row[] => {
      const db = new DatabaseSync(relay.dbPath, { readOnly: true });
      try {
        return db.prepare(sql).all(...values) as Row[];
      } finally {
        db.close();
      }
    };

    // The owner's computer sends a Collection and one of its records as text, and never opens the record.
    const workspaceRoot = join(root, "workspace");
    await mkdir(join(workspaceRoot, "Projects"), { recursive: true });
    const daemon = await openLiveDaemonWorkspace({
      workspaceId: WORKSPACE_ID,
      rootPath: workspaceRoot,
    });
    const capture = createWorkspaceEngineCapture({
      ...daemon.workspace,
      rustEngineSessions: daemon.sessions,
    });
    try {
      const sync = daemon.relay.bind({
        ...daemon.workspace,
        relay: { baseUrl: relay.baseUrl, token: TOKEN },
      });
      const push = async () => {
        let pushed = await sync.push();
        while (pushed.hasMore) pushed = await sync.push();
      };
      await sync.claim();
      await push();
      const owner = { kind: "human", humanId: OWNER } as const;
      await capture.writeAuthoredFile(
        join(workspaceRoot, "Projects/collection.yaml"),
        "name: Projects\nfields:\n  Status:\n    type: select\n    options: [Todo, Done]\n",
        owner,
        { createOnly: true },
      );
      await capture.writeAuthoredFile(
        join(workspaceRoot, NOTE),
        "---\nid: rec_cccccccccccccccccccccccccc\nStatus: Todo\n---\nFirst written on a computer.\n",
        owner,
        { createOnly: true },
      );
      await waitForPathMoments(capture, NOTE, 1);
      await push();
    } finally {
      await capture.stop();
      await daemon.close();
    }

    const objectId = relayRows<{ object_id: string }>(
      `SELECT moment.object_id FROM sync_relay_current_files current
       JOIN sync_relay_object_moments moment
         ON moment.workspace_id = current.workspace_id AND moment.version_id = current.version_id
        AND moment.path = current.path AND moment.relay_seq = current.state_relay_seq
       WHERE current.workspace_id = ? AND current.version_id = 'main' AND current.path = ?`,
      WORKSPACE_ID,
      NOTE,
    )[0]?.object_id;
    expect(objectId, `The relay has no ${NOTE}.`).toBeTruthy();
    const baseStates = () =>
      relayRows<{ payload_json: string }>(
        `SELECT payload_json FROM sync_relay_log WHERE workspace_id = ? AND op_kind = 'ydoc.update'
           AND json_extract(payload_json, '$.objectId') = ? AND json_extract(payload_json, '$.isBaseState') = 1`,
        WORKSPACE_ID,
        objectId!,
      ).map((row) => JSON.parse(row.payload_json) as { updateBlobSha256: string });
    expect(baseStates()).toEqual([]);

    // A phone changes the record's field. The server's copy opens the note for the first time to write it.
    const edited = await fetch(
      `${relay.baseUrl}/sync/${WORKSPACE_ID}/ops/editDocumentRecordFields`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({
          path: NOTE,
          expectedObjectId: objectId,
          fields: { Status: "Done" },
          requestId: "server-seeded-status",
        }),
      },
    );
    const answer = await edited.text();
    expect(edited.status, answer).toBe(200);
    expect(JSON.parse(answer)).toMatchObject({ ok: true, result: { ok: true, path: NOTE } });

    await expect
      .poll(() => baseStates().length, {
        message: "The server's copy sent no first state of the note.",
      })
      .toBe(1);
    const [base] = baseStates();
    const blob = await fetch(
      `${relay.baseUrl}/sync/${WORKSPACE_ID}/blobs/${base!.updateBlobSha256}`,
      {
        headers: { authorization: `Bearer ${TOKEN}`, [RELAY_API_VERSION_HEADER]: "2" },
      },
    );
    expect(blob.status).toBe(200);
    const doc = new Y.Doc();
    try {
      Y.applyUpdate(doc, new Uint8Array(await blob.arrayBuffer()));
      expect(doc.getMap("meta").get("schemaVersion")).toBe(2);
      expect(doc.getText("sequence").toString()).toContain("First written on a computer.");
    } finally {
      doc.destroy();
    }
  } finally {
    for (const close of closers.reverse()) await close().catch(() => undefined);
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }).catch(
      () => undefined,
    );
  }
});
