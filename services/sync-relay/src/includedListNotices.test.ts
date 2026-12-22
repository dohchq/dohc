import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TokenBucketLimiter } from "@dohc/service-http";
import { NoticeNotSentError } from "@dohc/automation-executor/automation-chat";
import type { DatasetDefinition } from "@dohc/security-contract/dataset";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import { generateDatasetOperations } from "@dohc/security-contract/dataset-operations";
import { replicaNoticePoster } from "./automationChatWrites";
import type { AppBackendAuth } from "./appBackendAuthority";
import type { NoticeListRead } from "./datasetAutomations";
import { createRelayDatasetHost, type RelayDatasetHost } from "./datasetHost";
import { limits } from "./datasetTestFixture";
import type { StorageContext } from "./storage/context";
import {
  appendLog,
  chatChannelCreate,
  claimWorkspace,
  closeTestStorages,
  json,
  jsonBody,
  logOp,
  moment,
  putBlob,
  request,
  resetOpSeq,
  tempRoot,
  testHandler,
  testStorage,
} from "./testing";

// An automation's notice about a list Ben has only through a canvas share's
// operations (ADR 0023). The server checks those operations as it places the
// notice, whatever the run found before.

const hosts: RelayDatasetHost[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close();
  await closeTestStorages();
});
beforeEach(resetOpSeq);

const [OWNER, BEN, WS, ROOM] = ["owner", "ben", "workspace-canvas", "room-wire"];
const CANVAS = "canvas-11111111-2222-4333-8444-555555555555";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [DATASET, TABLE, KEY, ITEM, COST, WHO] = [id(1), id(2), id(3), id(4), id(10), id(11)];
const [READ, READ_ITEM, EDIT, READ_OWN] = [id(6), id(7), id(8), id(9)];
const field = (fieldId: string, name: string, sqlColumn: string, unique = false) => ({
  fieldId,
  name,
  sqlColumn,
  type: "text" as const,
  required: true,
  unique,
});
const read = (operationId: string, name: string, fieldIds: string[]) => ({
  operationId,
  name,
  label: name,
  tableId: TABLE,
  kind: "read" as const,
  access: "helper" as const,
  readOnly: true,
  fieldIds,
});
const definition: DatasetDefinition = {
  formatVersion: 1,
  datasetId: DATASET,
  name: "Stock",
  schemaPath: `${CANVAS}/Stock/schema.sql`,
  operationsPath: `${CANVAS}/Stock/operations.js`,
  tables: [
    {
      tableId: TABLE,
      name: "Stock",
      sqlName: "stock",
      primaryKey: "id",
      fields: [
        field(KEY, "ID", "id", true),
        field(ITEM, "Item", "item"),
        field(COST, "Cost", "cost"),
        { ...field(WHO, "Who", "who"), required: false },
      ],
    },
  ],
  operations: [
    read(READ, "read", [ITEM, COST, WHO]),
    read(READ_ITEM, "names", [ITEM]),
    {
      ...read(READ_OWN, "mine", [ITEM, COST, WHO]),
      rowFilter: { fieldId: WHO, equals: "caller.id" },
    },
    {
      operationId: EDIT,
      name: "edit",
      label: "Edit",
      tableId: TABLE,
      kind: "edit",
      access: "helper",
      readOnly: false,
      fieldIds: [ITEM],
      reversible: true,
    },
  ],
};
const schemaSql =
  'CREATE TABLE stock(id TEXT PRIMARY KEY NOT NULL,item TEXT NOT NULL,cost TEXT NOT NULL,who TEXT,"_record_version" INTEGER NOT NULL DEFAULT 1) STRICT;';
// Row rules need dohc's own operations, so the hand-written rules have none.
const plain = {
  ...definition,
  operations: definition.operations.filter(({ operationId }) => operationId !== READ_OWN),
};
const scope = { workspaceId: WS, datasetId: DATASET };
const ownerAuth: AppBackendAuth = { kind: "named", workspaceId: WS, userId: OWNER };
/** What the executor hands over: every field of every table the run touched. */
const WHOLE: NoticeListRead = {
  datasetId: DATASET,
  tables: [{ tableId: TABLE, fields: [KEY, ITEM, COST, WHO].map((fieldId) => ({ fieldId })) }],
};

async function setup(byHand = false, folder = `${CANVAS}/Stock`) {
  const rules = {
    ...(byHand ? plain : definition),
    schemaPath: `${folder}/schema.sql`,
    operationsPath: `${folder}/operations.js`,
  };
  const operationSource = generateDatasetOperations(rules) + (byHand ? "\n" : "");
  const storage = (await testStorage()) as StorageContext;
  const directory = await tempRoot("included-list-notices");
  const host = await createRelayDatasetHost({
    publicEditRelease: undefined,
    storage,
    directory,
    blobDirectory: join(directory, "blobs"),
    limits,
    onShutdownError: (error) => {
      throw error;
    },
  });
  hosts.push(host);
  const h = testHandler(storage, { datasetHost: host });
  await claimWorkspace(h, OWNER, WS);
  const room = chatChannelCreate(ROOM, { folderPath: CANVAS });
  // The canvas share leaves out a folder that holds a list, so Ben has no path to Stock.
  const marker = JSON.stringify({ name: "Stock" });
  await putBlob(h, OWNER, WS, marker);
  await appendLog(h, OWNER, WS, [
    logOp(room.opKind, room.payload),
    moment(`${folder}/dataset.json`, marker, { objectId: "object-stock" }),
  ]);
  const revision = describeDatasetRevision({
    definition: rules,
    revision: 1,
    schemaSql,
    operationSource,
  });
  await host.activate(ownerAuth, {
    ...scope,
    revision,
    schemaSql,
    operationSource,
    capacityBytes: 1 << 20,
  });
  const post = async (path: string, body?: unknown) => {
    const init = body === undefined ? { method: "POST" } : jsonBody(body);
    const response = await h(request(OWNER, path, init));
    expect(response.status, await response.clone().text()).toBe(200);
    return await json(response);
  };
  const share = async (operationIds: string[], access = "edit") =>
    (await post(`/sync/${WS}/canvas-shares`, {
      canvasFolder: CANVAS,
      channelWireId: ROOM,
      recipientEmail: `${BEN}@dohc.test`,
      subjectName: "Print fair",
      access,
      lists: operationIds.length
        ? [
            {
              datasetId: DATASET,
              operationIds,
              revision: 1,
              revisionSha256: revision.revisionSha256,
            },
          ]
        : [],
    })) as { shareId: string; grantId: string };
  const grant = (grantId: string, operationIds: string[], discover = true) =>
    host.setDataGrant(ownerAuth, {
      ...scope,
      grantId,
      grant: { revision: 1, revisionSha256: revision.revisionSha256, operationIds, discover },
    });
  const reads = (userId = BEN, list = WHOLE) => host.automations.noticeShare(WS, userId, list);
  let sent = 0;
  const send = async (list: NoticeListRead | null = WHOLE, recipientUserId = BEN) => {
    sent += 1;
    await replicaNoticePoster({
      replica: { workspaceId: WS, ownerUserId: OWNER, signal: new AbortController().signal },
      storage,
      noticeLimiter: new TokenBucketLimiter(10, 1, 100),
      noticeShare: (userId, asked) => host.automations.noticeShare(WS, userId, asked),
      ownerName: async () => "Ice",
      nowMs: () => 10_000,
    })(
      {
        noticeId: `automation-notify:${sent}`,
        kind: "automation-notify",
        title: "Tell Ben",
        body: "Ink came in",
        target: {
          path: folder,
          record: "a",
          automation: `collection:${DATASET}#tell`,
          run: "run-1",
        },
        recipientUserId,
      },
      new AbortController().signal,
      list,
    );
  };
  const received = (recipientUserId = BEN) =>
    storage
      .readNoticeChanges({ recipientUserId, cursor: null, limit: 50, nowMs: 10_000 })
      .notices.filter((notice) => notice.kind === "automation-notify");
  return { storage, host, share, grant, reads, send, received, post };
}
const refused = new NoticeNotSentError("This person can't open what the notice points to.");

describe("an automation's notice about an included list", () => {
  it("reaches Ben through the canvas share, naming no file or record", async () => {
    const f = await setup();
    const { shareId } = await f.share([READ], "view");
    // Without a list to check, the server refuses it as before.
    await expect(f.send(null)).rejects.toEqual(refused);
    await f.send();
    expect(f.received()).toEqual([
      expect.objectContaining({
        workspaceId: null,
        recipientShareId: shareId,
        title: "Tell Ben",
        body: "Ink came in",
        target: { automation: `collection:${DATASET}#tell`, run: "run-1" },
      }),
    ]);
  });

  it("reaches Ben about a list kept in the Library, outside the canvas folder", async () => {
    const f = await setup(false, "Library/Stock");
    const { shareId, grantId } = await f.share([READ]);
    await expect(f.send(null)).rejects.toEqual(refused);
    await f.send();
    expect(f.received()).toMatchObject([
      { workspaceId: null, recipientShareId: shareId, target: { run: "run-1" } },
    ]);
    f.grant(grantId, [READ_ITEM]);
    await expect(f.send()).rejects.toEqual(refused);
  });

  it.each([
    ["no list", []],
    ["only a write", [EDIT]],
    ["a read that hides a field", [READ_ITEM, EDIT]],
    ["only their own records", [READ_OWN]],
  ])("refuses Ben with %s", async (_name, operationIds) => {
    const f = await setup();
    await f.share(operationIds);
    expect(f.reads()).toBeNull();
    await expect(f.send()).rejects.toEqual(refused);
    expect(f.received()).toEqual([]);
  });

  it("follows the grant as it is when each notice goes", async () => {
    const f = await setup();
    const { shareId, grantId } = await f.share([READ, EDIT]);
    await f.send();
    f.grant(grantId, [READ_ITEM, EDIT]);
    await expect(f.send()).rejects.toEqual(refused);
    f.grant(grantId, [READ]);
    await f.send();
    expect(f.received()).toHaveLength(2);
    await f.post(`/sync/shares/${shareId}/revoke`);
    await expect(f.send()).rejects.toEqual(refused);
  });

  it("refuses a table or field the rules do not have, and a run that read nothing", async () => {
    const f = await setup();
    await f.share([READ]);
    expect(f.reads()).not.toBeNull();
    expect(f.reads(BEN, { datasetId: DATASET, tables: [] })).toBeNull();
    expect(
      f.reads(BEN, { datasetId: DATASET, tables: [{ tableId: id(99), fields: [] }] }),
    ).toBeNull();
    expect(
      f.reads(BEN, {
        datasetId: DATASET,
        tables: [{ tableId: TABLE, fields: [{ fieldId: id(99) }] }],
      }),
    ).toBeNull();
    expect(f.reads("stranger")).toBeNull();
  });

  it("refuses rules someone wrote, whatever they say they read", async () => {
    const f = await setup(true);
    await f.share([READ]);
    expect(f.reads()).toBeNull();
    await expect(f.send()).rejects.toEqual(refused);
  });

  it("gives none to someone who opened the canvas from a share link", async () => {
    const f = await setup();
    const { shareId } = await f.share([READ]);
    const add = f.storage.db.prepare(
      `INSERT INTO sync_relay_share_grants(grant_id,share_id,principal_kind,principal_user_id,principal_email,access,generation,status,created_at_ms,revoked_at_ms,parent_grant_id)
        VALUES(?,?,?,?,NULL,'edit',1,'active',?,NULL,?)`,
    );
    add.run("link-grant", shareId, "link", null, 1, null);
    add.run("cara-grant", shareId, "user", "cara", 2, null);
    f.grant("cara-grant", [READ]);
    expect(f.reads("cara")).toBe(shareId);
    // The same grant, once it comes from the link, reads no list.
    f.storage.db
      .prepare(
        "UPDATE sync_relay_share_grants SET parent_grant_id='link-grant' WHERE grant_id='cara-grant'",
      )
      .run();
    expect(f.reads("cara")).toBeNull();
    await expect(f.send(WHOLE, "cara")).rejects.toEqual(refused);
    expect(f.received("cara")).toEqual([]);
  });

  it("refuses a list that stopped here, one that is gone, and one the grant hides", async () => {
    const f = await setup();
    const { grantId } = await f.share([READ]);
    const gone = { ...WHOLE, datasetId: id(99) };
    expect(f.reads(BEN, gone)).toBeNull();
    await expect(f.send(gone)).rejects.toEqual(refused);
    f.grant(grantId, [READ], false);
    expect(f.reads()).toBeNull();
    f.grant(grantId, [READ]);
    expect(f.reads()).not.toBeNull();
    f.storage.db.prepare("UPDATE dohc_dataset_journals SET active=0").run();
    await expect(f.send()).rejects.toEqual(refused);
  });

  it("refuses while the list is archived, and once it is deleted", async () => {
    const f = await setup();
    await f.share([READ]);
    f.host.archiveDataset(ownerAuth, scope);
    expect(f.reads()).toBeNull();
    await expect(f.send()).rejects.toEqual(refused);
    // And once it is permanently deleted.
    const preview = f.host.deletePreview(ownerAuth, scope);
    await f.host.deleteDataset(ownerAuth, {
      ...scope,
      expected: preview.cursor,
      reviewToken: preview.reviewToken,
      acknowledge: true,
    });
    expect(f.reads()).toBeNull();
    await expect(f.send()).rejects.toEqual(refused);
  });
});
