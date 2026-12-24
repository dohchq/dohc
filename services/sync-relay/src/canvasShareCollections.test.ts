import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DiscussionActivityHub } from "./discussionActivity";
import { createNamedRecipientDocuments } from "./namedRecipientDocuments";
import type { SyncRelayHandler } from "./server";
import type { StorageContext } from "./storage/context";
import { collectionHasAnyActiveShareGrant } from "./storage/incomingWebhooks";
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
  sha256,
  testHandler,
  testStorage,
} from "./testing";

// A canvas share can include Document Collections: folders whose records are
// Markdown files. The recipient reaches the records directly inside each one
// and its definition, and nothing else in or beside the folder. A record that
// leaves, and a list that is moved, deleted or replaced, is out of reach.

afterEach(closeTestStorages);
beforeEach(resetOpSeq);

const OWNER = "owner";
const BEN = "ben";
const WS = "workspace-canvas";
const CANVAS = "canvas-11111111-2222-4333-8444-555555555555";
const ROOM = "room-wire";

type File = [path: string, content: string, objectId: string];
const DEFINITION: File = ["Tasks/collection.yaml", "name: Tasks\n", "tasks"];
const RECORDS: File[] = [
  ["Tasks/a.md", "record a", "a"],
  ["Tasks/b.md", "record b", "b"],
];
// Files in and beside the list that no recipient may reach.
const PRIVATE: File[] = [
  ["Tasks/automations.yaml", "automations: []\n", "automations"],
  ["Tasks/notes.txt", "loose notes", "notes"],
  ["Tasks/assets/photo.md", "asset text", "asset"],
  ["Tasks/Sub/collection.yaml", "name: Sub\n", "sub"],
  ["Tasks/Sub/s.md", "nested record", "sub-record"],
  ["Tasks.md", "page beside the list", "beside"],
  ["TasksOther/x.md", "other folder", "other"],
  ["Private/p.md", "private page", "private"],
];

type Op = { relaySeq: number; opKind: string; payload: Record<string, unknown> };
type Ids = { shareId: string; grantId: string; roomShareId: string };

async function setup(
  files: File[] = [DEFINITION, ...RECORDS, ...PRIVATE],
  options: Parameters<typeof testHandler>[1] = {},
) {
  const storage = (await testStorage()) as StorageContext;
  const h = testHandler(storage, options);
  await claimWorkspace(h, OWNER, WS);
  await appendLog(h, OWNER, WS, [
    ((op) => logOp(op.opKind, op.payload))(chatChannelCreate(ROOM, { folderPath: CANVAS })),
  ]);
  await add(h, [[`${CANVAS}/plan.md`, "the plan", "plan"], ...files]);
  return { storage, h };
}

async function add(h: SyncRelayHandler, files: File[]) {
  for (const [, content] of files) await putBlob(h, OWNER, WS, content);
  await appendLog(
    h,
    OWNER,
    WS,
    files.map(([path, content, objectId]) => moment(path, content, { objectId })),
  );
}

async function edit(h: SyncRelayHandler, [path, before, objectId]: File, content: string) {
  await putBlob(h, OWNER, WS, content);
  await appendLog(h, OWNER, WS, [
    moment(path, content, { objectId, beforePath: path, beforeContent: before }),
  ]);
}

async function move(h: SyncRelayHandler, [before, content, objectId]: File, after: string) {
  await appendLog(h, OWNER, WS, [
    moment(after, content, {
      objectId,
      operation: "rename",
      beforePath: before,
      beforeContent: content,
    }),
  ]);
}

async function remove(h: SyncRelayHandler, [path, content, objectId]: File) {
  await appendLog(h, OWNER, WS, [
    logOp("moment.append", {
      momentId: `delete-${objectId}-${path}`,
      objectId,
      versionId: "main",
      operation: "delete",
      recordedAtMs: 5000,
      path,
      payloadBeforePath: path,
      payloadBeforeBlobSha256: sha256(content),
      payloadAfterPath: null,
      payloadAfterBlobSha256: null,
    }),
  ]);
}

const create = (h: SyncRelayHandler, body: Record<string, unknown>) =>
  h(
    request(
      OWNER,
      `/sync/${WS}/canvas-shares`,
      jsonBody({
        canvasFolder: CANVAS,
        channelWireId: ROOM,
        recipientEmail: `${BEN}@dohc.test`,
        subjectName: "Print fair",
        access: "view",
        lists: [],
        collections: ["Tasks"],
        ...body,
      }),
    ),
  );

async function shared(h: SyncRelayHandler, access: string, body: Record<string, unknown> = {}) {
  const response = await create(h, { access, ...body });
  expect(response.status, await response.clone().text()).toBe(200);
  return (await json(response)) as Ids;
}

async function log(h: SyncRelayHandler, { shareId }: Ids, since = 0, as = BEN, limit = 500) {
  const response = await h(
    request(as, `/sync/shares/${shareId}/log?since=${since}&limit=${limit}`),
  );
  expect(response.status, await response.clone().text()).toBe(200);
  const body = await json(response);
  return {
    moments: (body.ops as Op[]).filter((op) => op.opKind === "moment.append"),
    cursor: Number(body.nextCursor),
    comments: (body.ops as Op[]).filter((op) => op.opKind.startsWith("chat.")),
    text: JSON.stringify(body),
  };
}

const blob = async (h: SyncRelayHandler, { shareId }: Ids, content: string, as = BEN) =>
  (await h(request(as, `/sync/shares/${shareId}/blobs/${sha256(content)}`))).status;

/** What a copy that applies these ops holds, as the engine's share replay does. */
function apply(copy: Map<string, string>, moments: readonly Op[]) {
  for (const { payload } of moments) {
    const before = payload.payloadBeforePath as string | undefined;
    const after = (payload.payloadAfterPath ?? payload.path) as string;
    if (payload.operation === "delete") copy.delete(payload.path as string);
    else {
      if (payload.operation === "rename" && before) copy.delete(before);
      copy.set(after, String(payload.payloadAfterBlobSha256));
    }
  }
  return copy;
}
const files = (...held: File[]) =>
  Object.fromEntries(held.map(([path, content]) => [path, sha256(content)]));
const PLAN: File = [`${CANVAS}/plan.md`, "the plan", "plan"];

async function propose(
  h: SyncRelayHandler,
  { shareId }: Ids,
  change: { base?: File; afterPath: string | null },
) {
  const after = `proposed for ${change.afterPath}`;
  if (change.afterPath)
    await h(
      request(BEN, `/sync/shares/${shareId}/blobs/${sha256(after)}`, {
        method: "PUT",
        body: new TextEncoder().encode(after),
      }),
    );
  const response = await h(
    request(
      BEN,
      `/sync/shares/${shareId}/proposals`,
      jsonBody({
        submitId: `submit-${change.base?.[0] ?? "new"}-${change.afterPath}`,
        ops: [
          {
            basedOnPath: change.base?.[0] ?? null,
            basedOnBlobSha256: change.base ? sha256(change.base[1]) : null,
            operation: change.afterPath ? "write" : "delete",
            afterPath: change.afterPath,
            afterBlobSha256: change.afterPath ? sha256(after) : null,
            afterContentKind: change.afterPath ? "text" : null,
            afterByteLength: change.afterPath ? after.length : null,
            recordedAtMs: 9000,
          },
        ],
      }),
    ),
  );
  return response.status;
}

describe("a Document Collection in a canvas share", () => {
  for (const access of ["view", "comment", "edit"])
    it(`gives the records and the definition at ${access}, and nothing beside them`, async () => {
      const { h } = await setup();
      const ids = await shared(h, access);
      const read = await log(h, ids);
      expect(Object.fromEntries(apply(new Map(), read.moments))).toEqual(
        files(PLAN, DEFINITION, ...RECORDS),
      );
      for (const [, content] of [PLAN, DEFINITION, ...RECORDS])
        expect(await blob(h, ids, content), content).toBe(200);
      for (const [path, content] of PRIVATE) {
        expect(read.text, path).not.toContain(`"${path}"`);
        expect(read.text, path).not.toContain(sha256(content));
        expect(await blob(h, ids, content), path).toBe(404);
      }
    });

  it("tells the owner how many records each list brought", async () => {
    const { h } = await setup();
    expect((await json(await create(h, {}))).collections).toEqual([
      { path: "Tasks", records: RECORDS.length },
    ]);
  });

  it("refuses folders that aren't a list the owner can include", async () => {
    const { h } = await setup();
    await add(h, [[`${CANVAS}/collection.yaml`, "name: Canvas\n", "canvas-list"]]);
    for (const collections of [
      ["Private"],
      ["Missing"],
      [""],
      ["."],
      ["../Tasks"],
      ["Tasks/"],
      ["shared-with-me/Tasks"],
      [CANVAS],
      ["Tasks", "Tasks"],
      "Tasks",
      [{ path: "Tasks" }],
    ])
      expect((await create(h, { collections })).status, JSON.stringify(collections)).toBe(400);
  });

  it("lets only Edit change records, and nobody the definition or other files", async () => {
    const { h } = await setup();
    for (const access of ["view", "comment"]) {
      const ids = await shared(h, access, { recipientEmail: `${BEN}@dohc.test` });
      expect(await propose(h, ids, { base: RECORDS[0], afterPath: "Tasks/a.md" })).not.toBe(200);
      await h(request(OWNER, `/sync/shares/${ids.shareId}/revoke`, { method: "POST" }));
    }
    const ids = await shared(h, "edit");
    expect(await propose(h, ids, { base: RECORDS[0], afterPath: "Tasks/a.md" })).toBe(200);
    expect(await propose(h, ids, { base: RECORDS[0], afterPath: "Tasks/renamed.md" })).toBe(200);
    expect(await propose(h, ids, { afterPath: "Tasks/new.md" })).toBe(200);
    expect(await propose(h, ids, { base: RECORDS[1], afterPath: null })).toBe(200);
    for (const change of [
      { base: DEFINITION, afterPath: "Tasks/collection.yaml" },
      { base: DEFINITION, afterPath: null },
      { base: PRIVATE[0], afterPath: "Tasks/automations.yaml" },
      { afterPath: "Tasks/automations.yaml" },
      { afterPath: "Tasks/new.txt" },
      { afterPath: "Tasks/deeper/new.md" },
      { afterPath: "Private/new.md" },
      { base: RECORDS[0], afterPath: "Private/a.md" },
    ])
      expect(await propose(h, ids, change), JSON.stringify(change)).not.toBe(200);
  });

  it("keeps earlier versions of records for Edit, and the definition's from everyone", async () => {
    const { h } = await setup();
    await edit(h, RECORDS[0]!, "record a, second");
    await edit(h, DEFINITION, "name: Tasks\nicon: check\n");
    const edits = await shared(h, "edit");
    expect(await blob(h, edits, "record a")).toBe(200);
    expect(await blob(h, edits, DEFINITION[1])).toBe(404);
    await h(request(OWNER, `/sync/shares/${edits.shareId}/revoke`, { method: "POST" }));
    const views = await shared(h, "view");
    expect(await blob(h, views, "record a, second")).toBe(200);
    expect(await blob(h, views, "record a")).toBe(404);
    expect(await blob(h, views, DEFINITION[1])).toBe(404);
  });

  it("brings a record added or moved in, and serves its earlier versions only from the list", async () => {
    const { h } = await setup();
    const ids = await shared(h, "edit");
    const first = await log(h, ids);
    const copy = apply(new Map(), first.moments);
    await add(h, [["Tasks/c.md", "record c", "c"]]);
    await edit(h, ["Private/p.md", "private page", "private"], "ready to share");
    await move(h, ["Private/p.md", "ready to share", "private"], "Tasks/p.md");
    const next = await log(h, ids, first.cursor);
    expect(Object.fromEntries(apply(copy, next.moments))).toEqual(
      files(
        PLAN,
        DEFINITION,
        ...RECORDS,
        ["Tasks/c.md", "record c", "c"],
        ["Tasks/p.md", "ready to share", "private"],
      ),
    );
    expect(next.text).not.toContain("Private/p.md");
    expect(await blob(h, ids, "ready to share")).toBe(200);
    expect(await blob(h, ids, "private page")).toBe(404);
  });

  for (const access of ["view", "edit"])
    for (const [how, leave] of [
      ["moved out", (h: SyncRelayHandler) => move(h, RECORDS[0]!, "Private/a.md")],
      ["deleted", (h: SyncRelayHandler) => remove(h, RECORDS[0]!)],
      [
        "renamed and then moved out",
        async (h: SyncRelayHandler) => {
          await move(h, RECORDS[0]!, "Tasks/renamed.md");
          await move(h, ["Tasks/renamed.md", "record a", "a"], "Private/renamed.md");
        },
      ],
      [
        "changed and then moved into a subfolder",
        async (h: SyncRelayHandler) => {
          await edit(h, RECORDS[0]!, "secret later text");
          await move(h, ["Tasks/a.md", "secret later text", "a"], "Tasks/Sub/a.md");
        },
      ],
    ] as const)
      it(`takes back a record ${how} at ${access}`, async () => {
        const { h } = await setup();
        const ids = await shared(h, access);
        const first = await log(h, ids);
        const copy = apply(new Map(), first.moments);
        expect(copy.has("Tasks/a.md")).toBe(true);
        await leave(h);
        const next = await log(h, ids, first.cursor);
        expect(Object.fromEntries(apply(copy, next.moments))).toEqual(
          files(PLAN, DEFINITION, RECORDS[1]!),
        );
        // Neither the later pull nor a new copy hears what the record held or where it went.
        for (const text of [next.text, (await log(h, ids)).text]) {
          expect(text).not.toContain(sha256("record a"));
          expect(text).not.toContain(sha256("secret later text"));
          expect(text).not.toContain("Private/");
          expect(text).not.toContain("Tasks/Sub");
        }
        for (const content of ["record a", "secret later text"])
          expect(await blob(h, ids, content), content).toBe(404);
        expect(await propose(h, ids, { base: RECORDS[0], afterPath: "Tasks/a.md" })).not.toBe(200);
      });

  it("follows a name that another record takes, and a record that comes back", async () => {
    const { h } = await setup();
    const ids = await shared(h, "edit");
    const first = await log(h, ids);
    const copy = apply(new Map(), first.moments);
    await move(h, RECORDS[0]!, "Private/a.md");
    await add(h, [["Tasks/a.md", "a new record", "a2"]]);
    await move(h, RECORDS[1]!, "Private/b.md");
    await move(h, ["Private/b.md", "record b", "b"], "Tasks/back.md");
    const next = await log(h, ids, first.cursor);
    expect(Object.fromEntries(apply(copy, next.moments))).toEqual(
      files(
        PLAN,
        DEFINITION,
        ["Tasks/a.md", "a new record", "a2"],
        ["Tasks/back.md", "record b", "b"],
      ),
    );
    expect(await blob(h, ids, "record a")).toBe(404);
  });

  it("keeps a record that only passed through an ended list and the canvas out of reach", async () => {
    const { h } = await setup();
    const ids = await shared(h, "edit");
    await move(h, DEFINITION, "Archive/collection.yaml");
    const { cursor } = await log(h, ids);
    const steps = ["Private/p.md", "Tasks/p.md", `${CANVAS}/p.md`, "Private/back.md"];
    for (let step = 1; step < steps.length; step += 1)
      await move(h, [steps[step - 1]!, "private page", "private"], steps[step]!);
    expect((await log(h, ids, cursor)).text).not.toContain(sha256("private page"));
    expect(await blob(h, ids, "private page")).toBe(404);
  });

  it("never names a record that left before the share", async () => {
    const { h } = await setup();
    await move(h, RECORDS[0]!, "Private/a.md");
    await remove(h, RECORDS[1]!);
    const { text } = await log(h, await shared(h, "edit"));
    expect(text).not.toContain("Tasks/a.md");
    expect(text).not.toContain("Tasks/b.md");
  });

  for (const access of ["view", "edit"])
    it(`knows a record that left and came back before the share only from its return, at ${access}`, async () => {
      const secret: File = ["Tasks/secret.md", "private then", "returned"];
      const { h } = await setup([DEFINITION, secret]);
      await move(h, secret, "Private/x.md");
      await edit(h, ["Private/x.md", secret[1], secret[2]], "ready to share");
      const back: File = ["Tasks/public.md", "ready to share", secret[2]];
      await move(h, ["Private/x.md", back[1], back[2]], back[0]);
      const ids = await shared(h, access);
      const { moments, text } = await log(h, ids);
      expect(Object.fromEntries(apply(new Map(), moments))).toEqual(files(PLAN, DEFINITION, back));
      for (const hidden of ["Tasks/secret.md", "Private/", sha256(secret[1])])
        expect(text, hidden).not.toContain(hidden);
      expect(await blob(h, ids, secret[1])).toBe(404);
      expect(await blob(h, ids, back[1])).toBe(200);
    });

  it("keeps the list shared when another computer logs its own file at the same path", async () => {
    const { h } = await setup();
    const ids = await shared(h, "edit");
    // The definition is already there, so the server keeps it and this one waits as a conflict.
    await add(h, [["Tasks/collection.yaml", "name: Other\n", "other-definition"]]);
    expect(await blob(h, ids, "record a")).toBe(200);
    expect((await log(h, ids)).text).not.toContain(sha256("name: Other\n"));
    const inventory = await json(await h(request(OWNER, "/sync/shares")));
    expect(JSON.stringify(inventory)).not.toContain("endedCollections");
    await move(h, DEFINITION, "Archive/collection.yaml");
    expect(await blob(h, ids, "record a")).toBe(404);
  });

  it("ends the list for good once another file takes the definition's place, even if the first one returns", async () => {
    const { h } = await setup();
    const ids = await shared(h, "edit");
    const [path, text] = DEFINITION;
    const other: File = [path, text, "other-definition"];
    await add(h, [other]);
    expect(await blob(h, ids, "record a")).toBe(200);
    await edit(h, other, "name: Other\n");
    expect(await blob(h, ids, "record a")).toBe(404);
    await edit(h, [path, "name: Other\n", other[2]], text);
    await edit(h, DEFINITION, "name: Tasks again\n");
    expect(await blob(h, ids, "record a")).toBe(404);
    expect(await blob(h, ids, "name: Tasks again\n")).toBe(404);
  });

  for (const access of ["view", "edit"])
    it(`takes the definition back from a copy once another file replaces it, at ${access}`, async () => {
      const { h } = await setup();
      const ids = await shared(h, access);
      const { cursor } = await log(h, ids);
      const other: File = [DEFINITION[0], DEFINITION[1], "other-definition"];
      await add(h, [other]);
      expect((await log(h, ids, cursor)).moments).toEqual([]);
      await edit(h, other, "name: Salaries\n");
      await edit(h, [other[0], "name: Salaries\n", other[2]], "name: Pay\n");
      const next = await log(h, ids, cursor);
      expect(next.moments.map(({ payload }) => [payload.operation, payload.path])).toEqual([
        ["delete", DEFINITION[0]],
      ]);
      const { text } = await log(h, ids);
      for (const hidden of ["other-definition", sha256("name: Salaries\n"), sha256("name: Pay\n")])
        expect(text).not.toContain(hidden);
    });

  it("tells a copy waiting for changes that the list ended", async () => {
    const activity = new DiscussionActivityHub();
    const { h } = await setup(undefined, { discussionActivity: activity });
    const ids = await shared(h, "edit");
    const { cursor } = await log(h, ids);
    const held = h(request(BEN, `/sync/shares/${ids.shareId}/log?since=${cursor}&hold=30000`));
    await vi.waitFor(() => expect(activity.stats().waiters).toBe(1));
    await move(h, DEFINITION, "Archive/collection.yaml");
    const answer = await held;
    expect(answer.status, await answer.clone().text()).toBe(200);
    expect(
      ((await json(answer)).ops as Op[]).map(({ payload }) => [payload.operation, payload.path]),
    ).toEqual([["delete", "Tasks/collection.yaml"]]);
  });

  it("lists the canvas's own files alone on the invitation page", async () => {
    const { storage, h } = await setup();
    const { grantId } = await shared(h, "edit");
    // Nor does a file kept in parts, which no share carries.
    const film = `${PLAN[0].slice(0, PLAN[0].lastIndexOf("/"))}/film.md`;
    await add(h, [[film, "in parts", "film"]]);
    vi.spyOn(storage.largeFiles, "holds").mockImplementation(
      (_, digest) => digest === sha256("in parts"),
    );
    const origin = "https://share.dohc.test";
    const key = "k".repeat(32);
    const documents = createNamedRecipientDocuments({
      storage,
      resolveActor: async (_request, workspaceId) => ({ userId: BEN, workspaceId }),
      publicOrigin: origin,
      exchangeKey: key,
      limits: {
        maxSessions: 8,
        retentionMs: 30_000,
        maxPendingRequests: 4,
        maxRequestBytes: 16_384,
        maxResponseBytes: 16_384,
        timeoutMs: 5_000,
      },
      // The list's records leave room for the page.
      maxFiles: 1,
    });
    const listed = await documents(
      new Request(`${origin}/sync/live/named-documents`, {
        method: "POST",
        headers: {
          origin,
          "content-type": "application/json",
          "x-dohc-relay-exchange-key": key,
          cookie: "session=recipient",
        },
        body: JSON.stringify({ grantId }),
      }),
    );
    expect(listed.status, await listed.clone().text()).toBe(200);
    expect((await json(listed)).files).toEqual([{ objectId: "plan", path: PLAN[0] }]);
  });

  for (const [how, end] of [
    ["deleted", (h: SyncRelayHandler) => remove(h, DEFINITION)],
    ["moved", (h: SyncRelayHandler) => move(h, DEFINITION, "Archive/collection.yaml")],
  ] as const)
    it(`ends for good once the list is ${how}, even if another takes its place`, async () => {
      const { h } = await setup();
      const ids = await shared(h, "edit");
      const { cursor } = await log(h, ids);
      await end(h);
      await add(h, [
        ["Tasks/collection.yaml", "name: Salaries\n", "salaries"],
        ["Tasks/pay.md", "salary record", "pay"],
      ]);
      const next = await log(h, ids, cursor);
      expect(next.moments.map(({ payload }) => [payload.operation, payload.path])).toEqual([
        ["delete", "Tasks/collection.yaml"],
      ]);
      for (const content of ["name: Salaries\n", "salary record", "record a", DEFINITION[1]])
        expect(await blob(h, ids, content), content).toBe(404);
      // The first list coming back doesn't open the folder again: the copy missed changes.
      await remove(h, ["Tasks/collection.yaml", "name: Salaries\n", "salaries"]);
      await add(h, [DEFINITION]);
      expect(await blob(h, ids, "record a")).toBe(404);
      expect(await blob(h, ids, "the plan")).toBe(200);
    });

  it("reaches a list inside the canvas folder, earlier versions included, and no other list there", async () => {
    const inside: File[] = [
      [`${CANVAS}/Log/collection.yaml`, "name: Log\n", "log"],
      [`${CANVAS}/Log/one.md`, "log one", "one"],
      [`${CANVAS}/Hidden/collection.yaml`, "name: Hidden\n", "hidden"],
      [`${CANVAS}/Hidden/h.md`, "hidden record", "hidden-record"],
    ];
    const { h } = await setup(inside);
    await edit(h, inside[1]!, "log one, second");
    const ids = await shared(h, "edit", { collections: [`${CANVAS}/Log`] });
    const read = await log(h, ids);
    expect(Object.fromEntries(apply(new Map(), read.moments))).toEqual(
      files(PLAN, inside[0]!, [`${CANVAS}/Log/one.md`, "log one, second", "one"]),
    );
    expect(await blob(h, ids, "log one")).toBe(200);
    expect(await blob(h, ids, "hidden record")).toBe(404);
    expect(read.text).not.toContain("Hidden");
  });

  it("states the lists by folder, and nothing an owner's home uses to track them", async () => {
    const { h, storage } = await setup();
    const ids = await shared(h, "view");
    const response = await h(request(BEN, `/sync/shares/${ids.shareId}`));
    const body = await json(response);
    expect(body.selector).toMatchObject({ paths: [CANVAS], collections: ["Tasks"] });
    expect(JSON.stringify(body)).not.toContain("objectId");
    // A relay that doesn't know `collections` reads only `paths`: the canvas alone.
    const stored = JSON.parse(
      String(
        storage.db
          .prepare("SELECT selector_json FROM sync_relay_shares WHERE share_id = ?")
          .get(ids.shareId)!.selector_json,
      ),
    );
    expect(stored.paths).toEqual([CANVAS]);
  });

  it("keeps one live share of a canvas for each person, whichever lists it has", async () => {
    const { h } = await setup();
    await shared(h, "view");
    expect((await create(h, { collections: [] })).status).toBe(409);
  });

  it("gives a copy opened from a share link no list files, until the owner names the person", async () => {
    const { h, storage } = await setup();
    const ids = await shared(h, "edit");
    const grant = storage.db.prepare(
      `INSERT INTO sync_relay_share_grants(grant_id,share_id,principal_kind,principal_user_id,principal_email,access,generation,status,created_at_ms,revoked_at_ms,parent_grant_id)
        VALUES(?,?,?,?,NULL,'edit',1,'active',?,NULL,?)`,
    );
    grant.run("link-grant", ids.shareId, "link", null, 1, null);
    grant.run("cara-grant", ids.shareId, "user", "cara", 2, "link-grant");
    const reach = async () => {
      const { text } = await log(h, ids, 0, "cara");
      return {
        lists: text.includes("Tasks/"),
        record: await blob(h, ids, "record a", "cara"),
        definition: await blob(h, ids, DEFINITION[1], "cara"),
        canvas: await blob(h, ids, "the plan", "cara"),
      };
    };
    expect(await reach()).toEqual({ lists: false, record: 404, definition: 404, canvas: 200 });
    const promoted = await h(
      request(
        OWNER,
        `/sync/shares/${ids.shareId}/grants/cara-grant/promote`,
        jsonBody({
          workspaceId: WS,
          expectedParentGrantId: "link-grant",
          expectedParentGeneration: 1,
        }),
      ),
    );
    expect(promoted.status, await promoted.clone().text()).toBe(200);
    expect(await reach()).toEqual({ lists: true, record: 200, definition: 200, canvas: 200 });
  });

  it("keeps the list files for the person it names, after they open its link too", async () => {
    const { h, storage } = await setup();
    const ids = await shared(h, "view");
    const reach = async () => {
      const { text } = await log(h, ids);
      return {
        lists: text.includes("Tasks/"),
        record: await blob(h, ids, "record a"),
        definition: await blob(h, ids, DEFINITION[1]),
        canvas: await blob(h, ids, "the plan"),
      };
    };
    expect(await reach()).toEqual({ lists: true, record: 200, definition: 200, canvas: 200 });
    // Ben opens an Edit link to the same canvas in dohc, after the owner named him at View.
    // By hand, because the relay refuses a link on a canvas share today.
    const grant = storage.db.prepare(
      `INSERT INTO sync_relay_share_grants(grant_id,share_id,principal_kind,principal_user_id,principal_email,access,generation,status,created_at_ms,revoked_at_ms,parent_grant_id)
        VALUES(?,?,?,?,NULL,'edit',1,'active',?,NULL,?)`,
    );
    const later = Number.MAX_SAFE_INTEGER - 1;
    grant.run("link-grant", ids.shareId, "link", null, later, null);
    grant.run("ben-link-grant", ids.shareId, "user", BEN, later, "link-grant");
    expect(await reach()).toEqual({ lists: true, record: 200, definition: 200, canvas: 200 });
    // At View, as the owner named him: no change to a record, nor to the canvas.
    expect(await propose(h, ids, { base: RECORDS[0], afterPath: RECORDS[0][0] })).toBe(403);
    expect(await propose(h, ids, { base: PLAN, afterPath: PLAN[0] })).toBe(403);
  });

  it("takes back a record that leaves while a new copy is still reading, under each name it had", async () => {
    const { h } = await setup([DEFINITION, ...RECORDS]);
    await move(h, RECORDS[0]!, "Tasks/renamed.md");
    const ids = await shared(h, "edit");
    // This page ends after the record's first name, before its rename.
    const first = await log(h, ids, 0, BEN, 3);
    const copy = apply(new Map(), first.moments);
    expect([...copy.keys()]).toEqual([PLAN[0], DEFINITION[0], "Tasks/a.md"]);
    await move(h, ["Tasks/renamed.md", "record a", "a"], "Private/a.md");
    const rest = await log(h, ids, first.cursor);
    expect(Object.fromEntries(apply(copy, rest.moments))).toEqual(
      files(PLAN, DEFINITION, RECORDS[1]!),
    );
  });

  it("finds an earlier version however many records with the same text have left", async () => {
    const left = Array.from({ length: 70 }, (_, n): File => [
      `Tasks/left-${n}.md`,
      "same text",
      `left-${n}`,
    ]);
    const { h } = await setup([DEFINITION, ["Tasks/kept.md", "same text", "kept"], ...left]);
    await edit(h, ["Tasks/kept.md", "same text", "kept"], "changed");
    const ids = await shared(h, "edit");
    for (const file of left) await move(h, file, file[0].replace("Tasks/", "Private/"));
    expect(await blob(h, ids, "same text")).toBe(200);
  });

  it("says nothing about the folder after the list ends", async () => {
    const { h } = await setup();
    const ids = await shared(h, "edit");
    const { cursor } = await log(h, ids);
    await move(h, DEFINITION, "Archive/collection.yaml");
    await move(h, RECORDS[0]!, "Tasks/private name.md");
    await move(h, ["Tasks/private name.md", "record a", "a"], "Private/a.md");
    await add(h, [["Tasks/later.md", "later", "later"]]);
    await move(h, ["Tasks/later.md", "later", "later"], "Private/later.md");
    const next = await log(h, ids, cursor);
    expect(next.text).not.toContain("private name");
    expect(next.text).not.toContain("later");
    for (const [user, listing] of [
      [OWNER, "/sync/shares"],
      [BEN, "/sync/shares?received=true"],
    ] as const)
      expect(JSON.stringify(await json(await h(request(user, listing)))), user).toContain(
        '"endedCollections":["Tasks"]',
      );
  });

  it("includes a list with no records yet, and takes new records straight in at Edit", async () => {
    const { h } = await setup([DEFINITION, ...PRIVATE]);
    const ids = await shared(h, "edit");
    const write = async (path: string) => {
      const content = `---\nid: rec_aaaaaaaaaaaaaaaaaaaaaaaaaa\n---\n${path}\n`;
      await h(
        request(BEN, `/sync/shares/${ids.shareId}/blobs/${sha256(content)}`, {
          method: "PUT",
          body: new TextEncoder().encode(content),
        }),
      );
      const response = await h(
        request(
          BEN,
          `/sync/shares/${ids.shareId}/collection-writes`,
          jsonBody({
            submitId: `write-${path}`,
            changes: [
              {
                basedOnPath: null,
                basedOnBlobSha256: null,
                operation: "write",
                afterPath: path,
                afterBlobSha256: sha256(content),
                afterContentKind: "text",
                afterByteLength: new TextEncoder().encode(content).byteLength,
                recordedAtMs: 9000,
              },
            ],
          }),
        ),
      );
      return response.status;
    };
    expect(await write("Tasks/new.md")).toBe(200);
    expect((await log(h, ids)).text).toContain("Tasks/new.md");
    for (const path of ["Tasks/Sub/new.md", "Tasks/New list/collection.yaml", "Private/new.md"])
      expect(await write(path), path).not.toBe(200);
  });

  it("counts as sharing the list for webhooks that send to it, and to no other list", async () => {
    const { h, storage } = await setup();
    const reached = (path: string) => collectionHasAnyActiveShareGrant(storage, WS, OWNER, path);
    expect(reached("Tasks")).toBe(false);
    // An invite reaches nobody until its account claims it.
    const ids = await shared(h, "view");
    await log(h, ids);
    expect(reached("Tasks")).toBe(true);
    expect(reached("Tasks/Sub")).toBe(false);
    expect(reached("TasksOther")).toBe(false);
  });
});

describe("comments on a shared list's records", () => {
  const thread = (threadId: string, linked: Record<string, unknown>) =>
    logOp("chat.thread.create", {
      threadId,
      title: `About ${threadId}`,
      createdAtMs: 100,
      linkedAtMs: 101,
      ...linked,
    });
  const message = (threadId: string) =>
    logOp("chat.message.append", {
      messageId: `m-${threadId}`,
      threadId,
      authorKind: "human",
      authorDisplayName: "Owner",
      authorUserId: OWNER,
      body: `body of ${threadId}`,
      createdAtMs: 200,
    });
  const comment = async (h: SyncRelayHandler, ids: Ids, threadId: string, path: string) =>
    (
      await h(
        request(
          BEN,
          `/sync/shares/${ids.shareId}/log`,
          jsonBody({
            originId: `origin-${threadId}`,
            ops: [
              {
                originSeq: 0,
                opKind: "chat.thread.create",
                payload: { threadId, title: "Hi", createdAtMs: 1, linkedAtMs: 1, linkedPath: path },
                recordedAtMs: 1,
              },
            ],
          }),
        ),
      )
    ).status;

  it("brings a record's comments, and never the definition's, an outside file's or a bare path's", async () => {
    const { h } = await setup();
    await appendLog(h, OWNER, WS, [
      thread("on-a", { linkedObjectId: "a" }),
      message("on-a"),
      thread("on-definition", { linkedObjectId: "tasks" }),
      message("on-definition"),
      thread("on-private", { linkedObjectId: "private" }),
      message("on-private"),
      thread("on-path", { linkedPath: "Tasks/b.md" }),
      message("on-path"),
    ]);
    const ids = await shared(h, "view");
    const { text } = await log(h, ids);
    expect(text).toContain("body of on-a");
    for (const hidden of ["on-definition", "on-private", "on-path"])
      expect(text, hidden).not.toContain(hidden);
  });

  it("stops with the record that leaves, though another version still holds it in the list", async () => {
    const { h } = await setup();
    await appendLog(h, OWNER, WS, [thread("on-a", { linkedObjectId: "a" }), message("on-a")]);
    const ids = await shared(h, "comment");
    await move(h, RECORDS[0]!, "Private/a.md");
    await appendLog(h, OWNER, WS, [
      moment("Tasks/a.md", "record a", { objectId: "a", versionId: "side" }),
    ]);
    expect((await log(h, ids)).comments).toEqual([]);
  });

  it("keeps a record and its comments when the server doesn't take a move of it", async () => {
    const { h } = await setup();
    await appendLog(h, OWNER, WS, [thread("on-a", { linkedObjectId: "a" }), message("on-a")]);
    const ids = await shared(h, "comment");
    await edit(h, RECORDS[0]!, "saved meanwhile");
    // Made from the record as it was before that save.
    await move(h, RECORDS[0]!, "Private/a.md");
    expect((await log(h, ids)).comments).toHaveLength(2);
    expect(await blob(h, ids, "saved meanwhile")).toBe(200);
    expect(await comment(h, ids, "ben-a", "Tasks/a.md")).toBe(200);
  });

  it("takes comments on records from Comment up, and on nothing else in the folder", async () => {
    const { h } = await setup();
    const views = await shared(h, "view");
    expect(await comment(h, views, "view-a", "Tasks/a.md")).not.toBe(200);
    await h(request(OWNER, `/sync/shares/${views.shareId}/revoke`, { method: "POST" }));
    const ids = await shared(h, "comment");
    expect(await comment(h, ids, "ben-a", "Tasks/a.md")).toBe(200);
    for (const path of ["Tasks/collection.yaml", "Tasks/automations.yaml", "Private/p.md"])
      expect(await comment(h, ids, `ben-${path}`, path), path).not.toBe(200);
    expect((await log(h, ids)).comments.map((op) => op.payload.threadId)).toEqual(["ben-a"]);
  });
});
