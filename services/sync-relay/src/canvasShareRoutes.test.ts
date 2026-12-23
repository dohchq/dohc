import { resolveAppDatasetCapability } from "@dohc/security-contract/dataset-authorization";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  datasetPrincipalKey,
  describeDatasetRevision,
} from "@dohc/security-contract/dataset-artifacts";
import type { DatasetDefinition } from "@dohc/security-contract/dataset";
import type { AppBackendAuth } from "./appBackendAuthority";
import { createRelayDatasetHost, type RelayDatasetHost } from "./datasetHost";
import { DiscussionActivityHub } from "./discussionActivity";
import { appBuild, limits } from "./datasetTestFixture";
import { relayError } from "./errors";
import { authorizeShareAction } from "./shareAuthorization";
import type { SyncRelayHandler } from "./server";
import type { StorageContext } from "./storage/context";
import { readAccountUsage, writeAccountPlan } from "./storage/accountPlans";
import { pendingCanvasDataKey } from "./storage/canvasShares";
import {
  appendLog,
  chatChannelCreate,
  chatMessageAppend,
  chatThreadCreate,
  claimWorkspace,
  closeTestStorages,
  createShare,
  json,
  jsonBody,
  logOp,
  moment,
  putBlob,
  resolveTestAccountSession,
  request,
  RELAY_EXCHANGE_KEY,
  resetOpSeq,
  SHARE_WEB_ORIGIN,
  tempRoot,
  testHandler,
  testStorage,
  type HandlerOverrides,
} from "./testing";

// Sharing a canvas with one person by email (ADR 0023) gives them its folder,
// its Room and the lists the owner includes, through one relay operation. Level
// changes, ending, Undo and leaving move all three together.

const hosts: RelayDatasetHost[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close();
  await closeTestStorages();
});
beforeEach(resetOpSeq);

const OWNER = "owner";
const BEN = "ben";
const WS = "workspace-canvas";
const CANVAS = "canvas-11111111-2222-4333-8444-555555555555";
const OTHER_CANVAS = "canvas-66666666-2222-4333-8444-555555555555";
const ROOM = "room-wire";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [SUBMIT, READ, EDIT, TALLY, HOOK] = [id(5), id(6), id(7), id(8), id(9)];
const definition: DatasetDefinition = {
  formatVersion: 1,
  datasetId: id(1),
  name: "Stock",
  schemaPath: `${CANVAS}/stock/schema.sql`,
  operationsPath: `${CANVAS}/stock/operations.js`,
  tables: [
    {
      tableId: id(2),
      name: "Stock",
      sqlName: "stock",
      primaryKey: "id",
      fields: [
        { fieldId: id(3), name: "ID", sqlColumn: "id", type: "text", required: true, unique: true },
        {
          fieldId: id(4),
          name: "Item",
          sqlColumn: "item",
          type: "text",
          required: true,
          unique: false,
        },
        {
          fieldId: id(10),
          name: "Ticket",
          sqlColumn: "ticket",
          type: "attachment",
          required: false,
          unique: false,
        },
      ],
    },
  ],
  operations: [
    {
      operationId: SUBMIT,
      name: "submit",
      label: "Submit",
      tableId: id(2),
      kind: "create",
      access: "link",
      readOnly: false,
      fieldIds: [id(4)],
    },
    {
      operationId: READ,
      name: "read",
      label: "Read",
      tableId: id(2),
      kind: "read",
      access: "helper",
      readOnly: true,
      fieldIds: [id(3), id(4)],
    },
    {
      operationId: EDIT,
      name: "edit",
      label: "Edit",
      tableId: id(2),
      kind: "edit",
      access: "helper",
      readOnly: false,
      fieldIds: [id(4)],
    },
    {
      operationId: TALLY,
      name: "tally",
      label: "Tally",
      tableId: id(2),
      kind: "read",
      access: "owner",
      readOnly: true,
      fieldIds: [id(3), id(4)],
    },
    {
      operationId: HOOK,
      name: "hook",
      label: "Hook",
      tableId: id(2),
      kind: "action",
      access: "webhook",
      readOnly: false,
      fieldIds: [id(4)],
    },
  ],
} as DatasetDefinition;
const schemaSql =
  "CREATE TABLE stock(id TEXT PRIMARY KEY NOT NULL,item TEXT NOT NULL,ticket TEXT);";
const operationSource = `globalThis.operations={
  submit(ctx,input){ctx.db.execute('INSERT INTO stock(id,item) VALUES(?,?)',[ctx.requestId,input.item]);return true;},
  read(ctx,input){
    if(input.fileId) return {fileId:ctx.db.query('SELECT ticket FROM stock WHERE ticket=?',[input.fileId])[0]?.ticket};
    return ctx.db.query('SELECT item FROM stock ORDER BY item');
  },
  edit(ctx,input){
    if(input.fileId){
      ctx.files.attach(input.fileId);
      ctx.db.execute('INSERT INTO stock VALUES(?,?,?)',[input.id,input.item,input.fileId]);
    }else ctx.db.execute('UPDATE stock SET item=? WHERE id=?',[input.item,input.id]);
    return true;
  },
  tally(ctx){return ctx.db.query('SELECT count(*) AS n FROM stock');},
  hook(ctx,input){ctx.db.execute('INSERT INTO stock(id,item) VALUES(?,?)',[ctx.requestId,input.item]);return true;}
};`;
const revision = describeDatasetRevision({ definition, revision: 1, schemaSql, operationSource });
const scope = { workspaceId: WS, datasetId: definition.datasetId };
const ownerAuth: AppBackendAuth = { kind: "named", workspaceId: WS, userId: OWNER };
const list = (operationIds: string[], overrides: Record<string, unknown> = {}) => ({
  datasetId: definition.datasetId,
  operationIds,
  revision: 1,
  revisionSha256: revision.revisionSha256,
  ...overrides,
});

type Setup = { storage: StorageContext; host: RelayDatasetHost; h: SyncRelayHandler };

async function setup(overrides: HandlerOverrides = {}): Promise<Setup> {
  const storage = (await testStorage()) as StorageContext;
  const directory = await tempRoot("canvas-share-datasets");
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
  // Closed before the storage under it.
  hosts.push(host);
  const h = testHandler(storage, { datasetHost: host, ...overrides });
  await claimWorkspace(h, OWNER, WS);
  await appendLog(
    h,
    OWNER,
    WS,
    [
      chatChannelCreate(ROOM, { folderPath: CANVAS, type: "chat" }),
      chatChannelCreate("dm-wire", { kind: "dm" }),
      chatChannelCreate("other-room", { folderPath: OTHER_CANVAS }),
    ].map((op) => logOp(op.opKind, op.payload)),
  );
  await host.activate(ownerAuth, {
    ...scope,
    revision,
    schemaSql,
    operationSource,
    capacityBytes: 1 << 20,
  });
  return { storage, host, h };
}

const share = (h: SyncRelayHandler, body: Record<string, unknown>, as = OWNER) =>
  h(
    request(
      as,
      `/sync/${WS}/canvas-shares`,
      jsonBody({
        canvasFolder: CANVAS,
        channelWireId: ROOM,
        recipientEmail: `${BEN}@dohc.test`,
        subjectName: "Print fair",
        access: "comment",
        lists: [list([READ])],
        ...body,
      }),
    ),
  );

async function shared(h: SyncRelayHandler, body: Record<string, unknown>) {
  const response = await share(h, body);
  expect(response.status, await response.clone().text()).toBe(200);
  return (await json(response)) as {
    shareId: string;
    grantId: string;
    roomShareId: string;
    roomGrantId: string;
  };
}

// What Ben reaches: the canvas files' level, the Room's level, and the list operations he can run.
async function reach(f: Setup, ids: { shareId: string; grantId: string; roomShareId: string }) {
  const level = async (shareId: string) => {
    const response = await f.h(request(BEN, `/sync/shares/${shareId}`));
    if (response.status === 404) return null;
    expect(response.status, await response.clone().text()).toBe(200);
    return (await json(response)).access;
  };
  const canvas = await level(ids.shareId);
  const room = await level(ids.roomShareId);
  let operations: string[] | null;
  try {
    operations = f.host
      .describe({ kind: "named", workspaceId: WS, userId: BEN, grantId: ids.grantId }, scope)
      .operations.map((operation) => operation.name);
  } catch {
    operations = null;
  }
  return { canvas, room, operations };
}

const post = (h: SyncRelayHandler, as: string, path: string, body?: unknown) =>
  h(request(as, path, body === undefined ? { method: "POST" } : jsonBody(body)));

const shareCount = (storage: StorageContext) =>
  Number(storage.db.prepare("SELECT count(*) AS n FROM sync_relay_shares").get()!.n);
const dataGrantCount = (storage: StorageContext) =>
  Number(storage.db.prepare("SELECT count(*) AS n FROM dohc_dataset_data_grants").get()!.n);

describe("sharing a canvas", () => {
  async function phoneRoom() {
    let pending: (() => Promise<void>) | undefined;
    const { h, storage } = await setup({
      resolvePhoneCapableAccountSession: resolveTestAccountSession,
      lookupUserDisplayName: async (userId) => {
        const run = pending;
        pending = undefined;
        await run?.();
        return userId === OWNER ? "Ada" : "Ben";
      },
    });
    await appendLog(
      h,
      OWNER,
      WS,
      [
        chatThreadCreate("fair", ROOM, { lane: "chat" }),
        chatMessageAppend("announcement", "fair", "Bring @[private/stock.csv]", {
          authorUserId: OWNER,
        }),
        chatThreadCreate("outside", "other-room"),
        chatMessageAppend("not-for-ben", "outside", "Private", { authorUserId: OWNER }),
      ].map((op) => logOp(op.opKind, op.payload)),
    );
    const { shareId, roomShareId, grantId } = await shared(h, {});
    const root = "/sync/account/received-canvases/" + shareId + "/room";
    const call = (body?: unknown, url = root, user = BEN) =>
      h(
        request(null, url, {
          ...(body === undefined ? {} : jsonBody(body)),
          headers: { authorization: "Bearer phone:" + user, "content-type": "application/json" },
        }),
      );
    const change = async (access: string) => {
      expect(
        (
          await post(h, OWNER, `/sync/shares/${shareId}/grants/${grantId}/retune`, {
            workspaceId: WS,
            access,
          })
        ).status,
      ).toBe(200);
    };
    return {
      call,
      change,
      root,
      h,
      storage,
      roomShareId,
      shareId,
      duringLookup: (run: () => Promise<void>) => {
        pending = run;
      },
    };
  }

  it("reads and posts only to the linked phone Room under the current person's name", async () => {
    const { call, root, h, storage, shareId, roomShareId, change } = await phoneRoom();
    const first = await call();
    expect(first.status, await first.clone().text()).toBe(200);
    expect(first.headers.get("cache-control")).toContain("no-store");
    const page = await json(first);
    expect(page).toMatchObject({
      canPost: true,
      olderCursor: null,
      messages: [{ authorDisplayName: "Ada", messageId: "announcement" }],
    });
    for (const privateField of [
      roomShareId,
      "private/stock",
      "threadId",
      "channelWireId",
      "authorUserId",
      "not-for-ben",
    ])
      expect(JSON.stringify(page)).not.toContain(privateField);
    expect((await call(undefined, root, "cara")).status).toBe(404);
    expect((await call(undefined, root, OWNER)).status).toBe(404);
    expect((await h(request(BEN, root))).status).toBe(404);
    expect((await call(undefined, root.replace(shareId, roomShareId))).status).toBe(404);
    expect((await call(undefined, root + "?since=1")).status).toBe(400);
    const draft = { id: "first", body: "I'll bring ink" };
    for (const extra of [
      { authorUserId: OWNER },
      { channelWireId: "other-room" },
      { threadId: "outside" },
    ])
      expect((await call({ ...draft, ...extra })).status).toBe(400);
    const sent = await call(draft);
    expect(sent.status, await sent.clone().text()).toBe(200);
    const receipt = await json(sent);
    expect(await json(await call(draft))).toEqual(receipt);
    expect((await call({ ...draft, body: "changed" })).status).toBeGreaterThanOrEqual(400);
    const latest = await json(await call());
    expect(latest.messages).toMatchObject([
      {
        messageId: receipt.messageId,
        body: draft.body,
        authorDisplayName: "Ben",
        authorKind: "human",
      },
      { messageId: "announcement" },
    ]);
    expect(
      (
        await json(
          await call(
            undefined,
            root + "?before=" + (latest.messages as { relaySeq: number }[])[0]!.relaySeq,
          ),
        )
      ).messages,
    ).toMatchObject([{ messageId: "announcement" }]);
    expect(storage.members.roleOf(WS, BEN)).toBeNull();
    await change("view");
    expect((await json(await call())).canPost).toBe(false);
    expect((await call(draft)).status).toBe(404);
    await change("edit");
    expect((await call({ ...draft, id: "second" })).status).toBe(200);
    await post(h, OWNER, "/sync/shares/" + shareId + "/revoke");
    expect((await call()).status).toBe(404);
  });

  it("rechecks phone Room rights and deleted text after account name lookups", async () => {
    const { call, h, change, duringLookup, shareId } = await phoneRoom();
    duringLookup(async () => {
      expect(
        (
          await post(h, OWNER, `/sync/${WS}/chat/messages/announcement/delete`, {
            threadId: "fair",
          })
        ).status,
      ).toBe(200);
    });
    expect((await json(await call())).messages).toMatchObject([
      { body: null, deletedAtMs: expect.any(Number) },
    ]);
    duringLookup(() => change("view"));
    expect((await call({ id: "too-late", body: "Too late" })).status).toBe(404);
    expect(JSON.stringify(await json(await call()))).not.toContain("Too late");
    duringLookup(async () => {
      await post(h, OWNER, "/sync/shares/" + shareId + "/revoke");
    });
    expect((await call()).status).toBe(404);
  });

  it("opens only the named canvas on a phone without joining another workspace", async () => {
    const f = await setup({
      resolvePhoneCapableAccountSession: resolveTestAccountSession,
      resolveUserIdByEmail: () => null,
    });
    const ids = await shared(f.h, {});
    const other = await createShare(f.h, OWNER, WS, {
      paths: ["unrelated"],
      recipientEmail: `${BEN}@dohc.test`,
    });
    expect(
      f.storage.members.invite({
        workspaceId: WS,
        actorUserId: OWNER,
        workspaceName: "Shop",
        email: `${BEN}@dohc.test`,
        recipientUserId: null,
        newMemberId: () => "member-ben",
        newGrantId: () => "grant-member-ben",
        newShareId: () => "share-member-ben",
        nowMs: 1,
      }),
    ).toMatchObject({ ok: true });
    const paths = ["notes.md", "canvas.dohc.json", "stock/dataset.json", "stock/private.md"];
    for (const path of paths) await putBlob(f.h, OWNER, WS, path);
    await appendLog(
      f.h,
      OWNER,
      WS,
      paths.map((path) => moment(`${CANVAS}/${path}`, path)),
    );
    const root = "/sync/account/received-canvases";
    const phone = (suffix = "", user = BEN) =>
      f.h(request(null, root + suffix, { headers: { authorization: `Bearer phone:${user}` } }));
    const listed = await phone();
    expect(listed.status).toBe(200);
    expect(listed.headers.get("cache-control")).toContain("no-store");
    expect((await json(listed)).canvases).toEqual([
      { shareId: ids.shareId, title: "Print fair", access: "comment", sender: expect.any(String) },
    ]);
    expect(f.storage.members.roleOf(WS, BEN)).toBeNull();
    expect(f.storage.claimPendingCanvasesForEmail(`${BEN}@dohc.test`, BEN)).toBe(0);
    expect(
      f.storage.db
        .prepare("SELECT principal_email FROM sync_relay_share_grants WHERE share_id=?")
        .get(other)?.principal_email,
    ).toBe(`${BEN}@dohc.test`);
    expect(f.storage.getShareGrant(ids.roomGrantId)?.principalUserId).toBe(BEN);
    expect(
      f.storage.db.prepare("SELECT principal_key FROM dohc_dataset_data_grants").get()
        ?.principal_key,
    ).toBe(datasetPrincipalKey(WS, ids.grantId, BEN));
    const canvas = "/" + ids.shareId;
    expect((await json(await phone(canvas))).files).toEqual([
      {
        path: "notes.md",
        contentKind: "text",
        fileId: expect.any(String),
        revision: expect.any(String),
      },
    ]);
    expect((await phone("/" + ids.roomShareId)).status).toBe(404);
    expect((await phone(canvas, OWNER)).status).toBe(404);
    expect((await phone(canvas, "cara")).status).toBe(404);
    expect((await f.h(request(BEN, root))).status).toBe(404);
    expect(
      (
        await f.h(
          request(null, root, {
            headers: { authorization: "Bearer phone:ben", cookie: "session=ignored" },
          }),
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await post(f.h, OWNER, `/sync/shares/${ids.shareId}/grants/${ids.grantId}/retune`, {
          workspaceId: WS,
          access: "view",
        })
      ).status,
    ).toBe(200);
    expect((await json(await phone(canvas))).access).toBe("view");
    // A grant that came through another grant, as a link's copy does, is not a named invitation.
    const parent = f.storage.db.prepare(
      "UPDATE sync_relay_share_grants SET parent_grant_id=? WHERE grant_id=?",
    );
    parent.run(ids.roomGrantId, ids.grantId);
    expect((await phone(canvas)).status).toBe(404);
    parent.run(null, ids.grantId);
    expect((await phone(canvas)).status).toBe(200);
    await post(f.h, OWNER, `/sync/shares/${ids.shareId}/revoke`);
    expect((await phone(canvas)).status).toBe(404);
    expect((await json(await phone())).canvases).toEqual([]);
  });

  it("lists no file kept in parts on the phone of someone the canvas is shared with", async () => {
    const { h, storage } = await setup({
      resolvePhoneCapableAccountSession: resolveTestAccountSession,
    });
    const { shareId } = await shared(h, {});
    const large = await putBlob(h, OWNER, WS, "in parts");
    await putBlob(h, OWNER, WS, "note");
    await appendLog(h, OWNER, WS, [
      moment(CANVAS + "/video.mov", "in parts"),
      moment(CANVAS + "/note.md", "note"),
    ]);
    vi.spyOn(storage.largeFiles, "stored").mockImplementation(
      (_, sha256s) => new Set([...sha256s].filter((sha256) => sha256 === large)),
    );
    const response = await h(
      request(null, "/sync/account/received-canvases/" + shareId, {
        headers: { authorization: "Bearer phone:" + BEN },
      }),
    );
    expect((await json(response)).files).toMatchObject([{ path: "note.md" }]);
  });

  it("keeps a renamed layout off the phone but opens a separate file with the same bytes", async () => {
    const { h } = await setup({
      resolvePhoneCapableAccountSession: resolveTestAccountSession,
      linkCurrentFileLimit: 1,
    });
    const { shareId } = await shared(h, {});
    const phone = (suffix = "") =>
      h(
        request(null, "/sync/account/received-canvases/" + shareId + suffix, {
          headers: { authorization: "Bearer phone:" + BEN },
        }),
      );
    const files = async () => {
      const response = await phone();
      expect(response.status).toBe(200);
      return (await json(response)).files as { path: string; revision: string }[];
    };
    const layout = "x".repeat(150000);
    const layoutPath = CANVAS + "/canvas.dohc.json";
    await putBlob(h, OWNER, WS, layout);
    await appendLog(h, OWNER, WS, [
      moment(layoutPath, layout, { objectId: "layout" }),
      moment(CANVAS + "/copy.json", layout, { objectId: "copy" }),
    ]);
    expect((await files()).map((file) => file.path)).toEqual(["copy.json"]);
    await appendLog(h, OWNER, WS, [
      moment(CANVAS + "/backup.json", layout, {
        objectId: "layout",
        operation: "rename",
        beforePath: layoutPath,
        beforeContent: layout,
      }),
    ]);
    const listed = await files();
    expect(listed.map((file) => file.path)).toEqual(["copy.json"]);
    const url = "/files/" + listed[0]!.revision;
    const reader = (await phone(url)).body!.getReader();
    expect((await reader.read()).value!.length).toBe(64 * 1024);
    // One save removes the separate file and moves the layout to its path, with the same bytes.
    await appendLog(h, OWNER, WS, [
      moment(CANVAS + "/copy.json", layout, {
        objectId: "copy",
        operation: "delete",
        beforePath: CANVAS + "/copy.json",
        beforeContent: layout,
        afterPath: null,
        afterContent: null,
      }),
      moment(CANVAS + "/copy.json", layout, {
        objectId: "layout",
        operation: "rename",
        beforePath: CANVAS + "/backup.json",
        beforeContent: layout,
      }),
    ]);
    await expect(reader.read()).rejects.toThrow();
    expect(await files()).toEqual([]);
    expect((await phone(url)).status).toBe(404);
  });

  it("guards every chunk of a named phone preview and refreshes its revision on a save", async () => {
    const { h } = await setup({ resolvePhoneCapableAccountSession: resolveTestAccountSession });
    const ids = await shared(h, {});
    const root = "/sync/account/received-canvases/" + ids.shareId;
    const phone = (suffix = "", user = BEN) =>
      h(request(null, root + suffix, { headers: { authorization: "Bearer phone:" + user } }));
    const path = CANVAS + "/plan.txt";
    const write = async (text: string, beforeContent?: string) => {
      await putBlob(h, OWNER, WS, text);
      await appendLog(h, OWNER, WS, [
        moment(path, text, {
          objectId: "file",
          beforePath: beforeContent ? path : null,
          beforeContent,
        }),
      ]);
      return ((await json(await phone())).files as { fileId: string; revision: string }[])[0]!;
    };
    const first = await write("First");
    const url = "/files/" + first.revision;
    const response = await phone(url);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.text()).toBe("First");
    expect((await phone(url, "cara")).status).toBe(404);
    const saved = await write("x".repeat(150000), "First");
    expect(saved.fileId).toBe(first.fileId);
    expect(saved.revision).not.toBe(first.revision);
    expect((await phone(url)).status).toBe(404);
    const next = "/files/" + saved.revision;
    const stream = await phone(next);
    const reader = stream.body!.getReader();
    expect((await reader.read()).value!.length).toBe(64 * 1024);
    expect((await post(h, OWNER, `/sync/shares/${ids.shareId}/revoke`)).status).toBe(200);
    await expect(reader.read()).rejects.toThrow();
    expect((await phone(next)).status).toBe(404);
  });

  it("reports only a lower bound on visible files, including overflow after a phone opens the canvas", async () => {
    const { h } = await setup({
      resolvePhoneCapableAccountSession: resolveTestAccountSession,
      linkCurrentFileLimit: 2,
    });
    const { shareId } = await shared(h, {});
    const root = "/sync/account/received-canvases/" + shareId;
    const phone = (suffix = "", user = BEN) =>
      h(request(null, root + suffix, { headers: { authorization: "Bearer phone:" + user } }));
    const add = async (...names: string[]) => {
      await appendLog(
        h,
        OWNER,
        WS,
        names.map((name) => moment(CANVAS + "/" + name, "text")),
      );
    };
    await putBlob(h, OWNER, WS, "text");
    await add("a.txt", "b.txt", "canvas.dohc.json");
    const files = (await json(await phone())).files as { revision: string }[];
    expect(files).toHaveLength(2);
    const suffix = "/files/" + files[0]!.revision;
    await add("c.txt", "d.txt");
    for (const path of ["", suffix]) {
      const denied = await phone(path, "cara");
      expect(denied.status).toBe(404);
      expect(await json(denied)).not.toHaveProperty("previewLimit");
      const refusal = await phone(path);
      expect(refusal.status).toBe(413);
      expect(refusal.headers.get("cache-control")).toBe("private, no-store");
      expect(await json(refusal)).toEqual({
        ok: false,
        code: "payload_too_large",
        error: expect.any(String),
        previewLimit: { unit: "files", limit: 2, atLeast: 3 },
      });
    }
  });

  it("stops a preview at a change of phone session and refuses oversized text", async () => {
    let replaced = false;
    const { h } = await setup({
      resolvePhoneCapableAccountSession: async (request) => {
        const session = await resolveTestAccountSession(request);
        return replaced ? { ...session, sessionId: "new-session" } : session;
      },
    });
    const { shareId } = await shared(h, {});
    const root = "/sync/account/received-canvases/" + shareId;
    const phone = (suffix = "") =>
      h(request(null, root + suffix, { headers: { authorization: "Bearer phone:" + BEN } }));
    const small = "x".repeat(150000);
    const large = "y".repeat(512 * 1024 + 1);
    for (const text of [small, large]) await putBlob(h, OWNER, WS, text);
    await appendLog(h, OWNER, WS, [
      moment(CANVAS + "/a.txt", small),
      moment(CANVAS + "/b.txt", large),
    ]);
    const files = (await json(await phone())).files as { revision: string }[];
    const refusal = await phone("/files/" + files[1]!.revision);
    expect(refusal.status).toBe(413);
    expect(refusal.headers.get("cache-control")).toBe("private, no-store");
    expect(await json(refusal)).toEqual({
      ok: false,
      code: "payload_too_large",
      error: expect.any(String),
      previewLimit: { unit: "bytes", limit: 524288, actual: 524289 },
    });
    const reader = (await phone("/files/" + files[0]!.revision)).body!.getReader();
    expect((await reader.read()).done).toBe(false);
    replaced = true;
    await expect(reader.read()).rejects.toThrow();
  });

  it("leaves a revoked canvas and Room unclaimed", async () => {
    const { h, storage } = await setup({ resolveUserIdByEmail: () => null });
    const ids = await shared(h, {});
    expect((await post(h, OWNER, `/sync/shares/${ids.shareId}/revoke`)).status).toBe(200);
    expect(storage.claimPendingCanvasesForEmail(`${BEN}@dohc.test`, BEN)).toBe(0);
    for (const id of [ids.grantId, ids.roomGrantId])
      expect(storage.getShareGrant(id)).toMatchObject({ principalUserId: null, status: "revoked" });
  });

  it("does not claim a canvas with an unverified address or after changing phone sessions", async () => {
    let verified = false;
    let changed = false;
    const { h, storage } = await setup({
      resolveUserIdByEmail: () => null,
      lookupVerifiedUserEmail: (userId) => {
        if (userId === BEN && verified) changed = true;
        return verified ? `${userId}@dohc.test` : null;
      },
      resolvePhoneCapableAccountSession: async (request) => {
        const session = await resolveTestAccountSession(request);
        return changed ? { ...session, sessionId: "replacement" } : session;
      },
    });
    const ids = await shared(h, {});
    const list = () =>
      h(
        request(null, "/sync/account/received-canvases", {
          headers: { authorization: "Bearer phone:ben" },
        }),
      );
    expect((await json(await list())).canvases).toEqual([]);
    verified = true;
    expect((await list()).status).toBe(404);
    expect(storage.getShareGrant(ids.grantId)?.principalUserId).toBeNull();
    expect(storage.getShareGrant(ids.roomGrantId)?.principalUserId).toBeNull();
  });

  it("drops the phone index if access ends during its final session check", async () => {
    let checks = 0;
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const { h } = await setup({
      resolvePhoneCapableAccountSession: async (request) => {
        const session = await resolveTestAccountSession(request);
        if (session.clientKind === "phone" && ++checks === 2) {
          started.resolve();
          await finish.promise;
        }
        return session;
      },
    });
    const { shareId } = await shared(h, {});
    const pending = h(
      request(null, `/sync/account/received-canvases/${shareId}`, {
        headers: { authorization: "Bearer phone:ben" },
      }),
    );
    await started.promise;
    try {
      expect((await post(h, OWNER, `/sync/shares/${shareId}/revoke`)).status).toBe(200);
    } finally {
      finish.resolve();
    }
    expect((await pending).status).toBe(404);
  });

  async function sharedApp(resolveAccountSession = resolveTestAccountSession) {
    const { h, host, storage } = await setup({
      appPublicationLimits: limits,
      resolveAccountSession,
    });
    const { shareId, grantId } = await shared(h, { access: "edit", lists: [list([READ, EDIT])] });
    const reference = "A".repeat(43);
    const app = `/sync/shares/${shareId}/apps/${reference}`;
    const base = `/sync/${WS}/app-publications`;
    const target = { kind: "app", versionId: "main", objectId: "lib" };
    const source = await putBlob(h, OWNER, WS, "source");
    await appendLog(
      h,
      OWNER,
      WS,
      [moment("app/index.ts", "source", { objectId: "lib", originSeq: 0 })],
      { originId: "lib" },
    );
    const registered = await post(h, OWNER, `/sync/${WS}/log`, {
      originId: "lib",
      ops: [],
      workReferences: [{ reference, target, createdAtMs: 1 }],
    });
    expect(registered.status, await registered.clone().text()).toBe(200);
    const { candidate, bytes } = appBuild();
    const bundle = await putBlob(h, OWNER, WS, bytes);
    const publish = (extra: Record<string, unknown> = {}) =>
      post(h, OWNER, base, {
        audience: "canvas",
        reference,
        shareId,
        grantId,
        expectedGrantGeneration: 1,
        expectedCurrentPublicationId: null,
        candidate,
        ...extra,
      });
    const open = (as = BEN) => h(request(as, app));
    return {
      h,
      host,
      storage,
      open,
      app,
      base,
      publish,
      grantId,
      shareId,
      candidate,
      bundle,
      bytes,
      source,
    };
  }
  it("checks the publication limit when Undo would restore an app", async () => {
    const { h, storage, open, publish, shareId } = await sharedApp();
    storage.tx(() =>
      writeAccountPlan(storage, OWNER, {
        planName: "one",
        storageQuotaBytes: null,
        maxWorkspaces: null,
        maxPublications: 1,
        updatedAtMs: 1,
      }),
    );
    expect((await publish()).status).toBe(200);
    const { undoId } = (await json(await post(h, OWNER, `/sync/shares/${shareId}/revoke`)))
      .undo as { undoId: string };
    const cara = await shared(h, { recipientEmail: "cara@dohc.test" });
    expect((await publish({ grantId: cara.grantId, shareId: cara.shareId })).status).toBe(200);
    const undo = () => post(h, OWNER, `/sync/shares/${shareId}/undo`, { undoId });
    const denied = await undo();
    expect(denied.status, await denied.clone().text()).toBe(413);
    expect(readAccountUsage(storage, OWNER).publications).toBe(1);
    expect((await open()).status).toBe(404);
    expect((await post(h, OWNER, `/sync/shares/${cara.shareId}/revoke`)).status).toBe(200);
    expect((await undo()).status).toBe(200);
    expect((await open()).status).toBe(200);
  });
  it("invalidates both open and pending launches across list archive and restore", async () => {
    let hold = false;
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let reads = 0;
    const { h, host, open, publish, app, candidate } = await sharedApp(async (request) => {
      const session = await resolveTestAccountSession(request);
      if (hold && session.userId === BEN && ++reads === 2) {
        started.resolve();
        await finish.promise;
      }
      return session;
    });
    const capabilities = [
      resolveAppDatasetCapability({ kind: "dataset", ...list([READ, EDIT]) }, revision),
    ];
    expect((await publish({ candidate: { ...candidate, capabilities } })).status).toBe(200);
    const first = await json(await open());
    hold = true;
    const pending = open();
    await started.promise;
    try {
      host.archiveDataset(ownerAuth, scope);
      expect((await open()).status).toBe(404);
      host.restoreDataset(ownerAuth, scope);
    } finally {
      finish.resolve();
    }
    expect.soft((await pending).status).toBe(404);
    const edit = (rev: unknown) =>
      h(
        request(BEN, `${app}/invoke`, {
          ...jsonBody({
            authorityRevision: 1,
            operation: "edit",
            input: { id: "1", item: "book" },
            idempotencyKey: "edit-after-restore",
          }),
          headers: { "content-type": "application/json", "x-dohc-canvas-revision": String(rev) },
        }),
      );
    expect.soft((await edit(first.accessRevision)).status).toBe(404);
    expect((await edit((await json(await open())).accessRevision)).status).toBe(200);
  });
  it("refuses canvas app approval while a list is archived or inactive", async () => {
    const { host, storage, publish, candidate, open } = await sharedApp();
    const capabilities = [
      resolveAppDatasetCapability({ kind: "dataset", ...list([READ]) }, revision),
    ];
    const include = () => publish({ candidate: { ...candidate, capabilities } });
    host.archiveDataset(ownerAuth, scope);
    const archived = await include();
    expect.soft(archived.status, await archived.text()).toBe(409);
    host.restoreDataset(ownerAuth, scope);
    storage.tx(() =>
      storage.db
        .prepare("UPDATE dohc_dataset_journals SET active=0 WHERE workspace_id=? AND dataset_id=?")
        .run(WS, scope.datasetId),
    );
    const inactive = await include();
    expect.soft(inactive.status, await inactive.text()).toBe(409);
    storage.tx(() =>
      storage.db
        .prepare("UPDATE dohc_dataset_journals SET active=1 WHERE workspace_id=? AND dataset_id=?")
        .run(WS, scope.datasetId),
    );
    expect((await open()).status).toBe(404);
  });
  it("stops canvas apps when the owner changes list rules incompatibly", async () => {
    const { host, open, publish, candidate } = await sharedApp();
    const capabilities = [
      resolveAppDatasetCapability({ kind: "dataset", ...list([READ]) }, revision),
    ];
    const build = { ...candidate, capabilities };
    const first = await publish({ candidate: build });
    expect(first.status, await first.clone().text()).toBe(200);
    const { publicationId } = await json(first);
    expect((await open()).status).toBe(200);
    const nextSource = operationSource.replace("ORDER BY item", "ORDER BY item DESC");
    const next = describeDatasetRevision({
      definition,
      revision: 2,
      schemaSql,
      operationSource: nextSource,
    });
    const preview = await host.prepareMigration(ownerAuth, {
      workspaceId: WS,
      revision: next,
      schemaSql,
      operationSource: nextSource,
      expected: host.approvedArtifacts(ownerAuth, scope).cursor,
      migrationSql: "SELECT 1;",
    });
    await host.approveMigration(ownerAuth, {
      ...scope,
      candidateId: preview.candidateId,
      checkpointSha256: preview.checkpointSha256,
    });
    const unavailable = await open();
    expect.soft(unavailable.status, await unavailable.text()).toBe(404);
    const again = await publish({ candidate: build, expectedCurrentPublicationId: publicationId });
    expect(again.status, await again.text()).toBe(409);
  });
  it("invalidates old launches when the same app object is deleted and restored", async () => {
    const { h, open, publish, app, bundle } = await sharedApp();
    expect((await publish()).status).toBe(200);
    const first = await json(await open());
    await appendLog(
      h,
      OWNER,
      WS,
      [
        moment("app/index.ts", "", {
          objectId: "lib",
          originSeq: 1,
          operation: "delete",
          beforePath: "app/index.ts",
          beforeContent: "source",
          afterPath: null,
          afterContent: null,
        }),
      ],
      { originId: "lib" },
    );
    expect((await open()).status).toBe(404);
    await appendLog(
      h,
      OWNER,
      WS,
      [moment("app/index.ts", "source", { objectId: "lib", originSeq: 2 })],
      { originId: "lib" },
    );
    expect((await open()).status).toBe(200);
    const response = await h(
      request(BEN, `${app}/blobs/${bundle}?authorityRevision=1`, {
        headers: { "x-dohc-canvas-revision": String(first.accessRevision) },
      }),
    );
    expect(response.status).toBe(404);
  });
  it("lets an editor move an included list and app, only while each is open to them", async () => {
    const { h, host, storage, publish, shareId } = await sharedApp();
    const [appReference, listReference] = ["A".repeat(43), "L".repeat(43)];
    const target = {
      kind: "transactionalCollection",
      datasetId: definition.datasetId,
      tableId: definition.tables[0]!.tableId,
    };
    const at = (x: number) => ({ x, y: 0, width: 440, height: 320 });
    const layout = JSON.stringify({
      version: 1,
      id: CANVAS.slice(7),
      title: "Print fair",
      channelName: "Print fair",
      roomId: ROOM,
      cards: [
        { id: id(21), reference: appReference, z: 1, bounds: at(0) },
        { id: id(22), reference: listReference, z: 2, bounds: at(500) },
      ],
    });
    await putBlob(h, OWNER, WS, layout);
    await appendLog(
      h,
      OWNER,
      WS,
      [moment(`${CANVAS}/canvas.dohc.json`, layout, { objectId: "layout", originSeq: 0 })],
      {
        originId: "layout",
        workReferences: [{ reference: listReference, target, createdAtMs: 1 }],
      },
    );
    const move = async (card: string, from: number, to: number, server = h) =>
      (
        await post(server, BEN, `/sync/shares/${shareId}/canvas-moves`, {
          canvasId: CANVAS.slice(7),
          moves: [{ id: card, from: at(from), to: at(to) }],
        })
      ).status;
    expect(await move(id(21), 0, 10)).toBe(409);
    expect((await publish()).status).toBe(200);
    expect(await move(id(21), 0, 10)).toBe(200);
    expect(await move(id(22), 500, 510)).toBe(200);
    // A server that no longer serves apps, and an app whose list's file is gone.
    expect(await move(id(21), 10, 20, testHandler(storage, { datasetHost: host }))).toBe(409);
    const missing = vi.spyOn(host, "servedPublication").mockImplementation(() => {
      throw relayError("app_collection_missing");
    });
    expect(await move(id(21), 10, 20)).toBe(409);
    missing.mockRestore();
    host.archiveDataset(ownerAuth, scope);
    expect(await move(id(22), 510, 520)).toBe(409);
    // The app is still published to them, but its source is gone, so it doesn't open.
    await appendLog(
      h,
      OWNER,
      WS,
      [
        moment("app/index.ts", "", {
          objectId: "lib",
          originSeq: 1,
          operation: "delete",
          beforePath: "app/index.ts",
          beforeContent: "source",
          afterPath: null,
          afterContent: null,
        }),
      ],
      { originId: "lib" },
    );
    expect(await move(id(21), 10, 20)).toBe(409);
  });
  it("publishes only the chosen build to one recipient and ends old launches", async () => {
    const { h, open, base, app, publish, shareId, grantId, candidate, bundle, bytes, source } =
      await sharedApp();
    expect((await open()).status).toBe(404);
    expect((await publish({ candidate: { ...candidate, signIn: true } })).ok).toBe(false);
    expect((await publish({ expectedGrantGeneration: 2 })).status).toBe(409);
    const result = await publish();
    expect(result.status, await result.clone().text()).toBe(200);
    const { publicationId } = await json(result);
    expect(await json(await h(request(OWNER, `${base}?canvasGrantId=${grantId}`)))).toMatchObject({
      generation: 1,
      apps: [{ publicationId, authorityRevision: 1 }],
    });
    expect((await h(request(BEN, `${base}?canvasGrantId=${grantId}`))).status).toBe(404);
    expect((await h(request(BEN, app, { headers: { cookie: "test" } }))).status).toBe(404);
    const descriptor = await json(await open());
    expect(descriptor).toMatchObject({
      publicationId,
      authorityRevision: 1,
      files: candidate.files,
    });
    expect(JSON.stringify(descriptor)).not.toContain("app/index.ts");
    expect((await open("sue")).status).toBe(404);
    expect((await open(OWNER)).status).toBe(404);
    expect((await h(request(BEN, `${base}/${publicationId}/backend/descriptor`))).status).toBe(404);
    const download = (hash: string, rev = descriptor.accessRevision) =>
      h(
        request(BEN, `${app}/blobs/${hash}?authorityRevision=1`, {
          headers: { "x-dohc-canvas-revision": String(rev) },
        }),
      );
    expect(await (await download(bundle)).text()).toBe(bytes.toString());
    expect((await download(source)).status).toBe(404);
    const retune = await post(h, OWNER, `/sync/shares/${shareId}/grants/${grantId}/retune`, {
      workspaceId: WS,
      access: "view",
    });
    expect(retune.status).toBe(200);
    expect((await download(bundle)).status).toBe(404);
    const next = await json(await open());
    expect((await download(bundle, next.accessRevision)).status).toBe(200);
    const ended = await post(h, OWNER, `/sync/shares/${shareId}/revoke`);
    expect((await open()).status).toBe(404);
    const undo = (await json(ended)).undo as { undoId: string };
    expect(
      (await post(h, OWNER, `/sync/shares/${shareId}/undo`, { undoId: undo.undoId })).status,
    ).toBe(200);
    expect((await open()).status).toBe(200);
    expect((await download(bundle, next.accessRevision)).status).toBe(404);
    expect(
      (await post(h, OWNER, `${base}/${publicationId}/withdraw`, { expectedAuthorityRevision: 1 }))
        .status,
    ).toBe(200);
    expect((await open()).status).toBe(404);
    const again = await publish({ expectedGrantGeneration: 4 });
    expect(again.status, await again.clone().text()).toBe(200);
    expect((await json(again)).publicationId).not.toBe(publicationId);
    expect((await download(bundle)).status).toBe(404);
    expect((await post(h, OWNER, `/sync/shares/${shareId}/revoke`)).status).toBe(200);
    const fresh = await shared(h, {});
    expect((await h(request(BEN, app.replace(shareId, fresh.shareId)))).status).toBe(404);
  });
  it("drops a pending answer when the share ends during the session check", async () => {
    let lookups = 0;
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const { h, open, publish, shareId } = await sharedApp(async (request) => {
      const session = await resolveTestAccountSession(request);
      if (session.userId === BEN && ++lookups === 2) {
        started.resolve();
        await finish.promise;
      }
      return session;
    });
    expect((await publish()).status).toBe(200);
    const pending = open();
    await started.promise;
    try {
      expect((await post(h, OWNER, `/sync/shares/${shareId}/revoke`)).status).toBe(200);
    } finally {
      finish.resolve();
    }
    expect((await pending).status).toBe(404);
  });
  it("does not give a new object at the same path an existing approval", async () => {
    const { h, open, publish } = await sharedApp();
    expect((await publish()).status).toBe(200);
    expect((await open()).status).toBe(200);
    await appendLog(
      h,
      OWNER,
      WS,
      [
        moment("app/index.ts", "", {
          objectId: "lib",
          originSeq: 1,
          operation: "delete",
          beforePath: "app/index.ts",
          beforeContent: "source",
          afterPath: null,
          afterContent: null,
        }),
      ],
      { originId: "lib" },
    );
    expect((await open()).status).toBe(404);
    await putBlob(h, OWNER, WS, "replacement");
    await appendLog(
      h,
      OWNER,
      WS,
      [moment("app/index.ts", "replacement", { objectId: "other", originSeq: 2 })],
      { originId: "lib" },
    );
    expect((await open()).status).toBe(404);
  });
  it("checks the canvas grant on upload, attachment read and an in-flight upload during downgrade", async () => {
    const { h, open, app, publish, shareId, grantId, candidate } = await sharedApp();
    const capabilities = [
      resolveAppDatasetCapability({ kind: "dataset", ...list([READ, EDIT]) }, revision),
    ];
    expect((await publish({ candidate: { ...candidate, capabilities } })).status).toBe(200);
    const first = String((await json(await open())).accessRevision);
    const bytes = Buffer.from("%PDF-");
    const upload = (revision: string, key: string, body: BodyInit = bytes) =>
      h(
        request(BEN, `${app}/upload`, {
          method: "POST",
          duplex: "half",
          body,
          headers: {
            "x-dohc-canvas-revision": revision,
            "content-type": "application/octet-stream",
            "x-dohc-app-meta": encodeURIComponent(
              JSON.stringify({
                authorityRevision: 1,
                idempotencyKey: key,
                name: "ticket.pdf",
                byteLength: bytes.byteLength,
                contentType: "application/pdf",
              }),
            ),
          },
        } as RequestInit),
      );
    const postApp = (path: string, revision: string, body: object) =>
      h(
        request(BEN, `${app}/${path}`, {
          ...jsonBody({ authorityRevision: 1, ...body }),
          headers: { "x-dohc-canvas-revision": revision, "content-type": "application/json" },
        }),
      );
    const uploaded = await upload(first, "first");
    expect(uploaded.status, await uploaded.clone().text()).toBe(200);
    const { fileId } = (await json(uploaded)).file as { fileId: string };
    const attached = await postApp("invoke", first, {
      operation: "edit",
      idempotencyKey: "attach",
      input: { fileId, id: "1", item: "book" },
    });
    expect(attached.status, await attached.clone().text()).toBe(200);
    const read = (revision: string) =>
      postApp("file", revision, { fileId, operation: "read", input: { fileId } });
    expect(await (await read(first)).text()).toBe("%PDF-");
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const pending = upload(
      first,
      "second",
      new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            started.resolve();
            await release.promise;
            controller.enqueue(bytes);
            controller.close();
          },
        },
        { highWaterMark: 0 },
      ),
    );
    await started.promise;
    try {
      const retuned = await post(h, OWNER, `/sync/shares/${shareId}/grants/${grantId}/retune`, {
        workspaceId: WS,
        access: "view",
      });
      expect(retuned.status).toBe(200);
    } finally {
      release.resolve();
    }
    expect((await pending).status).toBe(404);
    expect((await read(first)).status).toBe(404);
    const current = String((await json(await open())).accessRevision);
    expect((await upload(current, "third")).status).toBe(404);
    expect(await (await read(current)).text()).toBe("%PDF-");
  });

  it("intersects canvas app actions with the recipient's grant, level and approved versions", async () => {
    const { h, host, open, app, publish, shareId, grantId, candidate } = await sharedApp();
    const build = (...ids: string[]) => ({
      ...candidate,
      capabilities: [resolveAppDatasetCapability({ kind: "dataset", ...list(ids) }, revision)],
    });
    const full = build(READ, EDIT, SUBMIT);
    const result = await publish({ candidate: full });
    expect(result.status, await result.clone().text()).toBe(200);
    const { publicationId } = await json(result);
    const first = await json(await open());
    const invoke = (operation: string, rev = first.accessRevision) =>
      h(
        request(BEN, `${app}/invoke`, {
          ...jsonBody({
            authorityRevision: 1,
            operation,
            input: operation === "read" ? {} : { id: "1", item: "book" },
            idempotencyKey: `test-${operation}`,
          }),
          headers: { "content-type": "application/json", "x-dohc-canvas-revision": String(rev) },
        }),
      );
    const read = await invoke("read");
    expect(read.status, await read.clone().text()).toBe(200);
    expect((await invoke("edit")).status).toBe(200);
    expect((await invoke("submit")).ok).toBe(false);
    const retune = await post(h, OWNER, `/sync/shares/${shareId}/grants/${grantId}/retune`, {
      workspaceId: WS,
      access: "comment",
    });
    expect(retune.status).toBe(200);
    expect((await invoke("read")).status).toBe(404);
    const current = await json(await open());
    expect((await invoke("read", current.accessRevision)).status).toBe(200);
    expect((await invoke("edit", current.accessRevision)).ok).toBe(false);
    const update = await publish({
      expectedGrantGeneration: 2,
      expectedCurrentPublicationId: publicationId,
      candidate: build(READ),
    });
    expect(update.status, await update.clone().text()).toBe(200);
    const newer = await json(update);
    expect((await invoke("read", current.accessRevision)).status).toBe(404);
    expect(
      (
        await publish({
          expectedGrantGeneration: 2,
          expectedCurrentPublicationId: newer.publicationId,
          candidate: full,
        })
      ).status,
    ).toBe(409);
    expect((await json(await open())).publicationId).toBe(newer.publicationId);
    host.removeDataGrant(ownerAuth, {
      ...scope,
      principalKey: datasetPrincipalKey(WS, grantId, BEN),
    });
    expect((await open()).status).toBe(404);
  });
  it("gives one person its folder, its Room and the included list, and moves them together", async () => {
    const f = await setup();
    const ids = await shared(f.h, { access: "edit", lists: [list([READ, EDIT])] });
    expect(await reach(f, ids)).toEqual({
      canvas: "edit",
      room: "read-write",
      operations: ["read", "edit"],
    });
    const received = await json(await f.h(request(BEN, `/sync/shares/${ids.shareId}`)));
    expect(received.subjectName).toBe("Print fair");

    // A lower level moves the Room with it, and the list runs only its reads.
    const retune = (access: string) =>
      post(f.h, OWNER, `/sync/shares/${ids.shareId}/grants/${ids.grantId}/retune`, {
        workspaceId: WS,
        access,
      });
    expect((await retune("view")).status).toBe(200);
    expect(await reach(f, ids)).toEqual({
      canvas: "view",
      room: "read-only",
      operations: ["read"],
    });
    expect((await retune("comment")).status).toBe(200);
    expect(await reach(f, ids)).toEqual({
      canvas: "comment",
      room: "read-write",
      operations: ["read"],
    });
    // Back at Edit, the list's write operations the owner chose work again.
    expect((await retune("edit")).status).toBe(200);
    expect(await reach(f, ids)).toEqual({
      canvas: "edit",
      room: "read-write",
      operations: ["read", "edit"],
    });

    // Ending it ends all three; Undo brings all three back.
    const ended = await post(f.h, OWNER, `/sync/shares/${ids.shareId}/revoke`);
    expect(ended.status, await ended.clone().text()).toBe(200);
    expect(await reach(f, ids)).toEqual({ canvas: null, room: null, operations: null });
    const undo = (await json(ended)).undo as { undoId: string };
    const undone = await post(f.h, OWNER, `/sync/shares/${ids.shareId}/undo`, {
      undoId: undo.undoId,
    });
    expect(undone.status, await undone.clone().text()).toBe(200);
    expect(await reach(f, ids)).toEqual({
      canvas: "edit",
      room: "read-write",
      operations: ["read", "edit"],
    });

    // Leaving takes Ben off the canvas, its Room and its list, and off his list of shares.
    const left = await post(f.h, BEN, `/sync/shares/${ids.shareId}/leave`, { ended: false });
    expect(left.status, await left.clone().text()).toBe(200);
    expect(await reach(f, ids)).toEqual({ canvas: null, room: null, operations: null });
    const listed = await json(await f.h(request(BEN, "/sync/shares")));
    expect(JSON.stringify(listed)).not.toContain(ids.shareId);
    expect(JSON.stringify(listed)).not.toContain(ids.roomShareId);
  });

  it("gives a browser link to its files at Edit only", async () => {
    const f = await setup({
      relayExchangeKey: RELAY_EXCHANGE_KEY,
      namedBrowserSessionLimits: {
        maxSessions: 8,
        retentionMs: 60_000,
        maxPendingRequests: 4,
        maxRequestBytes: 8192,
        maxResponseBytes: 16384,
        timeoutMs: 1000,
      },
    });
    for (const access of ["view", "comment"]) {
      const reply = await json(await share(f.h, { access, lists: [] }));
      expect(reply, access).not.toHaveProperty("browserInvitationUrl");
      await post(f.h, OWNER, `/sync/shares/${reply.shareId as string}/revoke`);
    }
    const reply = await json(await share(f.h, { access: "edit", lists: [] }));
    expect(reply.browserInvitationUrl).toBe(
      `${SHARE_WEB_ORIGIN}/s/edit/${encodeURIComponent(reply.grantId as string)}`,
    );
  });

  it("gives a copy opened from a share link no list, until the owner names the person", async () => {
    const f = await setup();
    const ids = await shared(f.h, { access: "edit", lists: [list([READ, EDIT])] });
    // A link to the same canvas, and the grant Cara got by opening it in dohc.
    const grant = f.storage.db.prepare(
      `INSERT INTO sync_relay_share_grants(grant_id,share_id,principal_kind,principal_user_id,principal_email,access,generation,status,created_at_ms,revoked_at_ms,parent_grant_id)
        VALUES(?,?,?,?,NULL,'edit',1,'active',?,NULL,?)`,
    );
    grant.run("link-grant", ids.shareId, "link", null, 1, null);
    grant.run("cara-grant", ids.shareId, "user", "cara", 2, "link-grant");
    const cara = { kind: "named", workspaceId: WS, userId: "cara", grantId: "cara-grant" } as const;
    const grantList = () =>
      f.host.setDataGrant(ownerAuth, {
        ...scope,
        grantId: "cara-grant",
        grant: {
          revision: 1,
          revisionSha256: revision.revisionSha256,
          operationIds: [READ, EDIT],
          discover: true,
        },
      });
    const received = async () =>
      (await json(await f.h(request("cara", `/sync/shares/${ids.shareId}`)))).fromLink;
    const described = () =>
      f.h(request("cara", `/sync/shares/${ids.shareId}/datasets/${definition.datasetId}`));
    expect(grantList).toThrow();
    expect(await received()).toBe(true);
    expect((await json(await f.h(request(BEN, `/sync/shares/${ids.shareId}`)))).fromLink).toBe(
      false,
    );
    // A list granted to it before links were refused here still reaches nothing.
    const parent = f.storage.db.prepare(
      "UPDATE sync_relay_share_grants SET parent_grant_id=? WHERE grant_id='cara-grant'",
    );
    parent.run(null);
    grantList();
    parent.run("link-grant");
    expect(() => f.host.describe(cara, scope)).toThrow();
    expect((await described()).status).toBe(404);

    // Once the owner names Cara, the list the owner granted her reaches her.
    const promoted = await post(
      f.h,
      OWNER,
      `/sync/shares/${ids.shareId}/grants/cara-grant/promote`,
      { workspaceId: WS, expectedParentGrantId: "link-grant", expectedParentGeneration: 1 },
    );
    expect(promoted.status, await promoted.clone().text()).toBe(200);
    expect(await received()).toBe(false);
    grantList();
    expect(f.host.describe(cara, scope).operations.map((op) => op.name)).toEqual(["read", "edit"]);
    expect((await described()).status).toBe(200);
  });

  describe("when the person the owner named also opens the canvas's link", () => {
    // Ben, named at `named`, opens a link at `linked` in dohc afterwards. The
    // relay refuses a link on a canvas share today, so the rows go in by hand:
    // this holds the rule for the day it doesn't. `linkHandoff.test.ts` covers
    // file shares through the real routes.
    async function both(named: string, linked: string) {
      const f = await setup();
      const ids = await shared(f.h, {
        access: named,
        lists: [list(named === "edit" ? [READ, EDIT] : [READ])],
      });
      // Ben's account claims the invitation.
      expect((await f.h(request(BEN, `/sync/shares/${ids.shareId}`))).status).toBe(200);
      const grant = f.storage.db.prepare(
        `INSERT INTO sync_relay_share_grants(grant_id,share_id,principal_kind,principal_user_id,principal_email,access,generation,status,created_at_ms,revoked_at_ms,parent_grant_id)
          VALUES(?,?,?,?,NULL,?,1,'active',?,NULL,?)`,
      );
      // Newer than the invitation, so it would win a tie on level.
      const later = Number.MAX_SAFE_INTEGER - 1;
      grant.run("link-grant", ids.shareId, "link", null, linked, later, null);
      grant.run("ben-link-grant", ids.shareId, "user", BEN, linked, later, "link-grant");
      const received = async () => json(await f.h(request(BEN, `/sync/shares/${ids.shareId}`)));
      const described = async () =>
        (await f.h(request(BEN, `/sync/shares/${ids.shareId}/datasets/${definition.datasetId}`)))
          .status;
      const allows = (action: "read" | "propose" | "live-edit") => {
        const result = authorizeShareAction({
          storage: f.storage,
          actorUserId: BEN,
          shareId: ids.shareId,
          action,
        });
        return result.ok ? result.grant.grantId : result.reason;
      };
      return { f, ids, received, described, allows };
    }

    it("keeps the lists and Personal apps his name gives him", async () => {
      const { f, ids, received, described, allows } = await both("edit", "edit");
      const detail = await received();
      // `fromLink: false` is what lets his desktop build Personal apps on the canvas.
      expect(detail.fromLink).toBe(false);
      expect(detail.grantId).toBe(ids.grantId);
      expect(detail.access).toBe("edit");
      expect(await described()).toBe(200);
      expect(allows("read")).toBe(ids.grantId);
      expect(allows("propose")).toBe(ids.grantId);
      expect(allows("live-edit")).toBe(ids.grantId);
      const listed = (await json(await f.h(request(BEN, "/sync/shares?received=true")))) as {
        received: Array<Record<string, unknown>>;
      };
      expect(listed.received.find((row) => row.shareId === ids.shareId)).toMatchObject({
        grantId: ids.grantId,
        fromLink: false,
      });
    });
  });

  it("tells its recipient which share is its Room, and nothing about the owner's home", async () => {
    const f = await setup();
    const ids = await shared(f.h, {});
    const canvas = await json(await f.h(request(BEN, `/sync/shares/${ids.shareId}`)));
    expect(canvas.roomShareId).toBe(ids.roomShareId);
    expect(canvas).not.toHaveProperty("workspaceId");
    const room = await json(await f.h(request(BEN, `/sync/shares/${ids.roomShareId}`)));
    expect(room).not.toHaveProperty("roomShareId");
    expect(room).not.toHaveProperty("workspaceId");
    const listed = (await json(await f.h(request(BEN, "/sync/shares?received=true")))) as {
      received: Array<Record<string, unknown>>;
    };
    expect(listed.received.find((row) => row.shareId === ids.shareId)?.roomShareId).toBe(
      ids.roomShareId,
    );
    expect(JSON.stringify(listed)).not.toContain(WS);
  });

  it("ends by its grant too, and Undo of that brings the Room back", async () => {
    const f = await setup();
    const ids = await shared(f.h, { access: "view" });
    const ended = await post(
      f.h,
      OWNER,
      `/sync/shares/${ids.shareId}/grants/${ids.grantId}/revoke`,
      {
        workspaceId: WS,
      },
    );
    expect(ended.status, await ended.clone().text()).toBe(200);
    expect(await reach(f, ids)).toEqual({ canvas: null, room: null, operations: null });
    const { undoId } = (await json(ended)).undo as { undoId: string };
    expect((await post(f.h, OWNER, `/sync/shares/${ids.shareId}/undo`, { undoId })).status).toBe(
      200,
    );
    expect(await reach(f, ids)).toEqual({
      canvas: "view",
      room: "read-only",
      operations: ["read"],
    });
  });

  it("keeps the Room tied to the canvas share on the share's own routes", async () => {
    const f = await setup();
    const ids = await shared(f.h, {});
    const roomEnd = await post(f.h, OWNER, `/sync/shares/${ids.roomShareId}/revoke`);
    expect(roomEnd.status).toBe(409);
    expect((await json(roomEnd)).error).toBe(
      "This Room comes with a canvas share. Change the canvas share.",
    );
    const roomGrantEnd = await post(
      f.h,
      OWNER,
      `/sync/shares/${ids.roomShareId}/grants/${ids.roomGrantId}/revoke`,
      { workspaceId: WS },
    );
    expect(roomGrantEnd.status).toBe(409);
    const roomRetune = await post(
      f.h,
      OWNER,
      `/sync/shares/${ids.roomShareId}/grants/${ids.roomGrantId}/retune`,
      { workspaceId: WS, access: "read-only" },
    );
    expect(roomRetune.status).toBe(400);
    const roomLeave = await post(f.h, BEN, `/sync/shares/${ids.roomShareId}/leave`, {
      ended: false,
    });
    expect(roomLeave.status).toBe(404);
    // A link would share the canvas with people the Room and lists were never for.
    expect(
      (await post(f.h, OWNER, `/sync/${WS}/shares/${ids.shareId}/links`, { access: "view" }))
        .status,
    ).toBe(404);
    expect(await reach(f, ids)).toEqual({
      canvas: "comment",
      room: "read-write",
      operations: ["read"],
    });
  });

  it("is the owner's alone to make or change", async () => {
    const f = await setup();
    await claimWorkspace(f.h, "mallory", "mallory-home");
    expect((await share(f.h, {}, "mallory")).status).toBe(404);
    expect((await share(f.h, {}, BEN)).status).toBe(404);
    const ids = await shared(f.h, {});
    for (const as of [BEN, "mallory"]) {
      const retune = await post(
        f.h,
        as,
        `/sync/shares/${ids.shareId}/grants/${ids.grantId}/retune`,
        { workspaceId: WS, access: "edit" },
      );
      expect(retune.status).toBe(404);
      expect((await post(f.h, as, `/sync/shares/${ids.shareId}/revoke`)).status).toBe(404);
    }
    expect(await reach(f, ids)).toEqual({
      canvas: "comment",
      room: "read-write",
      operations: ["read"],
    });
  });

  it("waits for an invited person's account, then gives them the list too", async () => {
    const f = await setup({ resolveUserIdByEmail: () => null });
    const ids = await shared(f.h, {});
    const pending = f.storage.db
      .prepare("SELECT principal_key FROM dohc_dataset_data_grants")
      .all()
      .map((row) => String(row.principal_key));
    expect(pending).toEqual([pendingCanvasDataKey(WS, ids.grantId)]);
    // Ben's first request claims the invite, with its list.
    expect(await reach(f, ids)).toEqual({
      canvas: "comment",
      room: "read-write",
      operations: ["read"],
    });
  });

  it.each([
    [
      "a direct message",
      { channelWireId: "dm-wire" },
      400,
      "A direct message has no folder to share.",
    ],
    [
      "a Room the relay hasn't received",
      { channelWireId: "unsynced-wire" },
      400,
      "The relay has not received this group yet. Try again after it syncs.",
    ],
    [
      "another canvas's Room",
      { channelWireId: "other-room" },
      400,
      "This Room belongs to another canvas.",
    ],
    [
      "a list that isn't the owner's",
      { lists: [list([READ], { datasetId: id(99) })] },
      404,
      "Only lists you own in this home can come with a canvas.",
    ],
    [
      "write operations at Comment",
      { access: "comment", lists: [list([READ, EDIT])] },
      400,
      "At View or Comment, a list can only be read. Share the canvas at Edit to let them change it.",
    ],
    [
      "write operations at View",
      { access: "view", lists: [list([SUBMIT])] },
      400,
      "At View or Comment, a list can only be read. Share the canvas at Edit to let them change it.",
    ],
    [
      "a folder that isn't a canvas",
      { canvasFolder: "notes" },
      400,
      "canvasFolder must name a canvas folder, canvas-<id>.",
    ],
    [
      "both an account and an email",
      { recipientUserId: BEN },
      400,
      "Name the person by exactly one of recipientUserId or recipientEmail.",
    ],
    [
      "no one",
      { recipientEmail: undefined },
      400,
      "Name the person by exactly one of recipientUserId or recipientEmail.",
    ],
    [
      "the owner's own account",
      { recipientEmail: undefined, recipientUserId: OWNER },
      400,
      "a share needs a recipient other than yourself",
    ],
    [
      "an operation id that isn't one",
      { lists: [list(["nope"])] },
      400,
      "Each list names at least one operation by its id, each once.",
    ],
    [
      "a list with no operations",
      { lists: [list([])] },
      400,
      "Each list names at least one operation by its id, each once.",
    ],
    [
      "an operation named twice",
      { lists: [list([READ, READ])] },
      400,
      "Each list names at least one operation by its id, each once.",
    ],
    [
      "an operation the list doesn't have",
      { lists: [list([id(98)])] },
      400,
      "A list has no such operation. Choose from its current operations.",
    ],
    [
      "an owner-only operation",
      { access: "edit", lists: [list([TALLY])] },
      400,
      "Only the list's owner runs an owner-only operation.",
    ],
    [
      "a webhook's operation",
      { access: "edit", lists: [list([HOOK])] },
      400,
      "An incoming webhook operation runs only from its webhook.",
    ],
  ])("refuses %s, and shares nothing", async (_name, body, status, error) => {
    const f = await setup();
    const response = await share(f.h, body);
    expect(response.status, await response.clone().text()).toBe(status);
    expect((await json(response)).error).toBe(error);
    expect(shareCount(f.storage)).toBe(0);
    expect(dataGrantCount(f.storage)).toBe(0);
  });

  it("lands all of it or none of it", async () => {
    const f = await setup();
    // A list whose rules changed since the owner chose its operations: no share, no list grant.
    const changed = await share(f.h, { lists: [list([READ], { revisionSha256: "0".repeat(64) })] });
    expect(changed.status, await changed.clone().text()).toBe(409);
    expect(shareCount(f.storage)).toBe(0);
    expect(dataGrantCount(f.storage)).toBe(0);
    // An operation the newer rules dropped is that same conflict, not a bad request.
    const dropped = await share(f.h, {
      lists: [list([id(98)], { revisionSha256: "0".repeat(64) })],
    });
    expect(dropped.status, await dropped.clone().text()).toBe(409);
    expect((await json(dropped)).error).toBe(
      "The Collection's rules changed after you chose this access. Choose it again.",
    );
    // Share rows that can't land take the list grant written before them back out.
    await shared(f.h, {});
    const taken = testHandler(f.storage, { datasetHost: f.host, newShareId: () => "share-0" });
    expect((await share(taken, { recipientEmail: "cara@dohc.test" })).status).toBe(500);
    expect(shareCount(f.storage)).toBe(2);
    expect(dataGrantCount(f.storage)).toBe(1);
  });

  it("lets only the owner change its list grants, even when an Admin receives it", async () => {
    const f = await setup();
    expect(
      f.storage.members.invite({
        workspaceId: WS,
        actorUserId: OWNER,
        workspaceName: "Shop",
        email: `${BEN}@dohc.test`,
        recipientUserId: BEN,
        newMemberId: () => "member-ben",
        newGrantId: () => "grant-member-ben",
        newShareId: () => "share-member-ben",
        nowMs: 1,
      }),
    ).toMatchObject({ ok: true });
    expect(
      f.storage.members.setRole({
        workspaceId: WS,
        actorUserId: OWNER,
        memberId: "member-ben",
        role: "admin",
      }),
    ).toMatchObject({ ok: true });
    const ids = await shared(f.h, { access: "edit", lists: [list([READ])] });
    const grantRoute = `/sync/${WS}/datasets/${definition.datasetId}/grants`;
    const widen = {
      grantId: ids.grantId,
      grant: {
        operationIds: [READ, EDIT],
        discover: true,
        revision: 1,
        revisionSha256: revision.revisionSha256,
      },
    };
    expect((await post(f.h, BEN, grantRoute, widen)).status).toBe(404);
    const removal = { grant: null, principalKey: datasetPrincipalKey(WS, ids.grantId, BEN) };
    expect((await post(f.h, BEN, grantRoute, removal)).status).toBe(404);
    expect((await reach(f, ids)).operations).toEqual(["read"]);
    const owned = await post(f.h, OWNER, grantRoute, widen);
    expect(owned.status, await owned.clone().text()).toBe(200);
    expect((await reach(f, ids)).operations).toEqual(["read", "edit"]);
  });

  it.each([
    [
      "an account",
      { recipientEmail: undefined, recipientUserId: BEN },
      { recipientEmail: undefined, recipientUserId: BEN },
      {},
    ],
    ["an email", {}, {}, {}],
    ["an account, then its email", { recipientEmail: undefined, recipientUserId: BEN }, {}, {}],
    ["an invited email", {}, {}, { resolveUserIdByEmail: () => null }],
  ])("shares a canvas with %s only once", async (_name, first, second, overrides) => {
    const f = await setup(overrides);
    await shared(f.h, first);
    const again = await share(f.h, { access: "view", ...second });
    expect(again.status, await again.clone().text()).toBe(409);
    expect((await json(again)).error).toBe(
      "This canvas is already shared with this person. Change its level instead.",
    );
    expect(shareCount(f.storage)).toBe(2);
    expect(dataGrantCount(f.storage)).toBe(1);
  });

  it("leaves one live share when an invited person is also shared with by account", async () => {
    const f = await setup({ resolveUserIdByEmail: () => null });
    const invited = await shared(f.h, {});
    const direct = await shared(f.h, {
      recipientEmail: undefined,
      recipientUserId: BEN,
      access: "view",
    });
    // Ben's first request claims the invite, which ends it in favor of the share he has.
    expect(await reach(f, direct)).toEqual({
      canvas: "view",
      room: "read-only",
      operations: ["read"],
    });
    expect(await reach(f, invited)).toEqual({ canvas: null, room: null, operations: null });
  });

  it("won't Undo an invite into a second share once its email has an account", async () => {
    let signedUp = false;
    const f = await setup({ resolveUserIdByEmail: () => (signedUp ? BEN : null) });
    const invited = await shared(f.h, {});
    const ended = await post(f.h, OWNER, `/sync/shares/${invited.shareId}/revoke`);
    const { undoId } = (await json(ended)).undo as { undoId: string };
    signedUp = true;
    const direct = await shared(f.h, { access: "view" });
    const undone = await post(f.h, OWNER, `/sync/shares/${invited.shareId}/undo`, { undoId });
    expect(undone.status, await undone.clone().text()).toBe(409);
    expect((await json(undone)).error).toBe(
      "This canvas is already shared with this person. Change its level instead.",
    );
    expect(await reach(f, invited)).toEqual({ canvas: null, room: null, operations: null });
    expect(await reach(f, direct)).toEqual({
      canvas: "view",
      room: "read-only",
      operations: ["read"],
    });
  });

  it("won't Undo an account's share while an invite to its email waits", async () => {
    const f = await setup({ resolveUserIdByEmail: () => null });
    const direct = await shared(f.h, { recipientEmail: undefined, recipientUserId: BEN });
    const ended = await post(f.h, OWNER, `/sync/shares/${direct.shareId}/revoke`);
    const { undoId } = (await json(ended)).undo as { undoId: string };
    await shared(f.h, { access: "view" });
    const undone = await post(f.h, OWNER, `/sync/shares/${direct.shareId}/undo`, { undoId });
    expect(undone.status, await undone.clone().text()).toBe(409);
  });

  it("won't Undo into a second live share of the canvas", async () => {
    const f = await setup();
    const first = await shared(f.h, {});
    const ended = await post(f.h, OWNER, `/sync/shares/${first.shareId}/revoke`);
    const { undoId } = (await json(ended)).undo as { undoId: string };
    const second = await shared(f.h, { access: "view" });
    const undone = await post(f.h, OWNER, `/sync/shares/${first.shareId}/undo`, { undoId });
    expect(undone.status).toBe(409);
    expect((await json(undone)).error).toBe(
      "This canvas is already shared with this person. Change its level instead.",
    );
    expect(await reach(f, first)).toEqual({ canvas: null, room: null, operations: null });
    expect(await reach(f, second)).toEqual({
      canvas: "view",
      room: "read-only",
      operations: ["read"],
    });
  });

  it("takes an ended Room off Ben's list only with its canvas share, so Undo brings both", async () => {
    const f = await setup();
    const ids = await shared(f.h, {});
    const ended = await post(f.h, OWNER, `/sync/shares/${ids.shareId}/revoke`);
    const { undoId } = (await json(ended)).undo as { undoId: string };
    const dismiss = (shareId: string) =>
      post(f.h, BEN, `/sync/shares/${shareId}/leave`, { ended: true });
    // Ben's list shows the ended canvas share once, without a row of its own for the Room.
    const removed = async () =>
      Promise.all(
        ["/sync/shares", "/sync/shares?received=true"].map(async (path) => {
          const rows = (await json(await f.h(request(BEN, path)))).removed as { shareId: string }[];
          return rows.map((row) => row.shareId);
        }),
      );
    expect(await removed()).toEqual([[ids.shareId], [ids.shareId]]);
    expect((await dismiss(ids.roomShareId)).status).toBe(404);
    expect((await dismiss(ids.shareId)).status).toBe(200);
    expect(await removed()).toEqual([[], []]);
    expect((await post(f.h, OWNER, `/sync/shares/${ids.shareId}/undo`, { undoId })).status).toBe(
      200,
    );
    expect(await reach(f, ids)).toEqual({
      canvas: "comment",
      room: "read-write",
      operations: ["read"],
    });
  });

  it("wakes the Room's readers whenever the canvas share changes", async () => {
    const activity = new DiscussionActivityHub();
    const woke: string[] = [];
    const wake = activity.wake.bind(activity);
    activity.wake = (shareId) => {
      woke.push(shareId);
      wake(shareId);
    };
    const f = await setup({ discussionActivity: activity });
    const ids = await shared(f.h, {});
    const roomRevision = () =>
      Number(
        f.storage.db
          .prepare("SELECT discussion_revision AS r FROM sync_relay_shares WHERE share_id = ?")
          .get(ids.roomShareId)!.r,
      );
    const step = async (run: () => Promise<Response>) => {
      woke.length = 0;
      const response = await run();
      expect(response.status, await response.clone().text()).toBe(200);
      expect(woke).toContain(ids.roomShareId);
      return response;
    };
    const before = roomRevision();
    await step(() =>
      post(f.h, OWNER, `/sync/shares/${ids.shareId}/grants/${ids.grantId}/retune`, {
        workspaceId: WS,
        access: "view",
      }),
    );
    // Room readers and composers see the new level without waiting for another message.
    expect(roomRevision()).toBeGreaterThan(before);
    const ended = await step(() => post(f.h, OWNER, `/sync/shares/${ids.shareId}/revoke`));
    const { undoId } = (await json(ended)).undo as { undoId: string };
    await step(() => post(f.h, OWNER, `/sync/shares/${ids.shareId}/undo`, { undoId }));
    await step(() => post(f.h, BEN, `/sync/shares/${ids.shareId}/leave`, { ended: false }));
  });
});
