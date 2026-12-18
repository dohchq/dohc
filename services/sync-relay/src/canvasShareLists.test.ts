import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SyncRelayHandler } from "./server";
import type { SyncRelayStorage } from "./storage";
import { authorizeNamedLiveEditShareGrant } from "./shareAuthorization";
import { effectiveShareSelector, fileSideOf, pathLevel } from "./shareFilter";
import {
  appendLog,
  claimWorkspace,
  closeTestStorage,
  closeTestStorages,
  createShare,
  inspectDatabase,
  json,
  jsonBody,
  linkRequest,
  linkSecret,
  moment,
  putBlob,
  reopenTestStorage,
  request,
  resetOpSeq,
  sha256,
  storagePath,
  testHandler,
  testStorage,
} from "./testing";

// A share of a canvas folder leaves out every list folder inside it: a folder
// that holds, or once held, a Data Collection's dataset.json or a Document
// Collection's collection.yaml. Lists reach a recipient only as Collection
// operation grants (ADR 0023). The canvas's own pages still sync both ways,
// and its layout changes only on the owner's side.

afterEach(closeTestStorages);
beforeEach(resetOpSeq);

const OWNER = "owner";
const RECIPIENT = "recipient";
const WORKSPACE = "workspace-canvas";
const CANVAS = "canvas-11111111-2222-4333-8444-555555555555";
const LAYOUT = `${CANVAS}/canvas.dohc.json`;
const PAGE = `${CANVAS}/plan.md`;

// Every list file's content. None may reach a recipient.
const LIST_FILES: Array<[path: string, content: string, objectId: string]> = [
  [`${CANVAS}/stock/schema.sql`, "CREATE TABLE stock(id TEXT);", "object-schema"],
  [`${CANVAS}/stock/dataset.json`, '{"name":"Stock"}', "object-dataset"],
  [`${CANVAS}/notes/collection.yaml`, "name: Notes\n", "object-notes"],
  [`${CANVAS}/notes/a.md`, "note a", "object-note-a"],
  [`${CANVAS}/old/dataset.json`, '{"name":"Old"}', "object-old"],
];

type ServedOp = { relaySeq: number; opKind: string; payload: Record<string, unknown> };

async function seedCanvas(): Promise<{ storage: SyncRelayStorage; h: SyncRelayHandler }> {
  const storage = await testStorage();
  const h = testHandler(storage);
  await claimWorkspace(h, OWNER, WORKSPACE);
  for (const content of ['{"widgets":[]}', "plan one", "plan two", ...LIST_FILES.map((f) => f[1])])
    await putBlob(h, OWNER, WORKSPACE, content);
  await appendLog(h, OWNER, WORKSPACE, [
    moment(LAYOUT, '{"widgets":[]}', { objectId: "object-layout" }),
    moment(PAGE, "plan one", { objectId: "object-plan" }),
    moment(PAGE, "plan two", {
      objectId: "object-plan",
      beforePath: PAGE,
      beforeContent: "plan one",
    }),
    ...LIST_FILES.map(([path, content, objectId]) => moment(path, content, { objectId })),
    // A list moved out of the canvas: its earlier files stay out as history.
    moment("library/old/dataset.json", '{"name":"Old"}', {
      objectId: "object-old",
      operation: "rename",
      beforePath: `${CANVAS}/old/dataset.json`,
      beforeContent: '{"name":"Old"}',
    }),
  ]);
  return { storage, h };
}

function servedPaths(ops: readonly ServedOp[]): string[] {
  return ops
    .filter((op) => op.opKind === "moment.append")
    .flatMap((op) => [op.payload.path, op.payload.payloadBeforePath, op.payload.payloadAfterPath])
    .filter((path): path is string => typeof path === "string");
}

async function readLog(h: SyncRelayHandler, shareId: string) {
  const response = await h(request(RECIPIENT, `/sync/shares/${shareId}/log?since=0&limit=500`));
  expect(response.status, await response.clone().text()).toBe(200);
  const body = await json(response);
  return { ops: body.ops as ServedOp[], text: JSON.stringify(body) };
}

async function blobStatus(h: SyncRelayHandler, shareId: string, content: string) {
  return (await h(request(RECIPIENT, `/sync/shares/${shareId}/blobs/${sha256(content)}`))).status;
}

async function propose(
  h: SyncRelayHandler,
  shareId: string,
  submitId: string,
  change: { basedOnPath: string | null; basedOn: string | null; afterPath: string },
): Promise<Response> {
  const after = `${submitId} body`;
  await h(
    request(RECIPIENT, `/sync/shares/${shareId}/blobs/${sha256(after)}`, {
      method: "PUT",
      body: new TextEncoder().encode(after),
    }),
  );
  return await h(
    request(
      RECIPIENT,
      `/sync/shares/${shareId}/proposals`,
      jsonBody({
        submitId,
        ops: [
          {
            basedOnPath: change.basedOnPath,
            basedOnBlobSha256: change.basedOn === null ? null : sha256(change.basedOn),
            operation: "write",
            afterPath: change.afterPath,
            afterBlobSha256: sha256(after),
            afterContentKind: "text",
            afterByteLength: after.length,
            recordedAtMs: 9000,
          },
        ],
      }),
    ),
  );
}

describe("lists inside a shared canvas", () => {
  it("stay out of an Edit recipient's log, blobs and live editing, current or moved out", async () => {
    const { storage, h } = await seedCanvas();
    const shareId = await createShare(h, OWNER, WORKSPACE, {
      recipientUserId: RECIPIENT,
      paths: [CANVAS],
      access: "edit",
    });

    const log = await readLog(h, shareId);
    const paths = servedPaths(log.ops);
    expect(new Set(paths)).toEqual(new Set([LAYOUT, PAGE]));
    for (const [path, content] of LIST_FILES) {
      expect(log.text).not.toContain(path);
      expect(log.text).not.toContain(sha256(content));
      expect(await blobStatus(h, shareId, content), path).toBe(404);
    }
    // The canvas's own page keeps its history at Edit.
    expect(await blobStatus(h, shareId, "plan one")).toBe(200);
    expect(await blobStatus(h, shareId, "plan two")).toBe(200);

    const [grant] = storage.listActiveShareGrantsForRecipient(shareId, RECIPIENT);
    const live = authorizeNamedLiveEditShareGrant({
      storage,
      actorUserId: RECIPIENT,
      grantId: grant!.grantId,
    });
    expect(live.ok).toBe(true);
    const files = live.ok ? fileSideOf(live.effectiveSelector)! : null;
    expect(pathLevel(files!, PAGE)).toBe("edit");
    for (const path of [`${CANVAS}/notes/a.md`, `${CANVAS}/stock/new.md`, `${CANVAS}/old/a.md`])
      expect(pathLevel(files!, path), path).toBeNull();
  });

  it("refuse a recipient's proposal into them, and so does the canvas layout, while a page syncs both ways", async () => {
    const { h } = await seedCanvas();
    const shareId = await createShare(h, OWNER, WORKSPACE, {
      recipientUserId: RECIPIENT,
      paths: [CANVAS],
      access: "edit",
    });

    for (const [submitId, change] of [
      ["new-record", { basedOnPath: null, basedOn: null, afterPath: `${CANVAS}/notes/b.md` }],
      [
        "edit-record",
        {
          basedOnPath: `${CANVAS}/notes/a.md`,
          basedOn: "note a",
          afterPath: `${CANVAS}/notes/a.md`,
        },
      ],
      [
        "rules",
        {
          basedOnPath: `${CANVAS}/stock/schema.sql`,
          basedOn: "CREATE TABLE stock(id TEXT);",
          afterPath: `${CANVAS}/stock/schema.sql`,
        },
      ],
      ["moved-out", { basedOnPath: null, basedOn: null, afterPath: `${CANVAS}/old/dataset.json` }],
      ["layout", { basedOnPath: LAYOUT, basedOn: '{"widgets":[]}', afterPath: LAYOUT }],
      ["layout-into", { basedOnPath: PAGE, basedOn: "plan two", afterPath: LAYOUT }],
    ] as const) {
      const refused = await propose(h, shareId, submitId, change);
      expect(refused.status, `${submitId}: ${await refused.clone().text()}`).toBe(403);
    }

    const accepted = await propose(h, shareId, "page", {
      basedOnPath: PAGE,
      basedOn: "plan two",
      afterPath: PAGE,
    });
    expect(accepted.status, await accepted.clone().text()).toBe(200);
    const proposalId = String((await json(accepted)).proposalId);
    const settled = await h(
      request(OWNER, `/sync/${WORKSPACE}/proposals/${proposalId}/accept`, { method: "POST" }),
    );
    expect(settled.status, await settled.clone().text()).toBe(200);
    const owner = await json(await h(request(OWNER, `/sync/${WORKSPACE}/log?since=0&limit=500`)));
    expect(owner.ops).toContainEqual(
      expect.objectContaining({
        originId: expect.stringContaining(`share:${shareId}:`),
        payload: expect.objectContaining({
          payloadAfterPath: PAGE,
          payloadAfterBlobSha256: sha256("page body"),
        }),
      }),
    );
  });

  it("stay out of a link's listing and current feed, and a page moved into one departs", async () => {
    const { h } = await seedCanvas();
    const share = await json(
      await h(
        request(
          OWNER,
          `/sync/${WORKSPACE}/shares`,
          jsonBody({ recipientUserId: RECIPIENT, paths: [CANVAS], access: "view" }),
        ),
      ),
    );
    const link = await json(
      await h(
        request(
          OWNER,
          `/sync/${WORKSPACE}/shares/${String(share.shareId)}/links`,
          jsonBody({ access: "view" }),
        ),
      ),
    );
    const exchange = await json(
      await h(
        request(null, "/sync/link-exchange", {
          ...jsonBody({ secret: linkSecret(link.url) }),
          headers: {
            "content-type": "application/json",
            "x-dohc-relay-exchange-key": "link-read-preflight-relay-key-at-least-32",
          },
        }),
      ),
    );
    const capability = String(exchange.capabilityToken);
    const feed = async (since: unknown) => {
      const response = await h(
        linkRequest(capability, `/sync/link/log?current=true&since=${String(since)}&limit=500`),
      );
      expect(response.status, await response.clone().text()).toBe(200);
      return await json(response);
    };

    const current = await json(await h(linkRequest(capability, "/sync/link/current")));
    const listed = (current.files as Array<{ path: string }>).map((file) => file.path).sort();
    expect(listed).toEqual([LAYOUT, PAGE].sort());
    const first = await feed(0);
    for (const [path, content] of LIST_FILES) {
      for (const served of [current, first]) {
        expect(JSON.stringify(served)).not.toContain(sha256(content));
        expect(JSON.stringify(served)).not.toContain(path);
      }
      expect((await h(linkRequest(capability, `/sync/link/blobs/${sha256(content)}`))).status).toBe(
        404,
      );
    }

    // A page moved into a list folder, and a file renamed into one from outside the canvas.
    await putBlob(h, OWNER, WORKSPACE, "outside");
    await appendLog(h, OWNER, WORKSPACE, [
      moment(`${CANVAS}/notes/plan.md`, "plan two", {
        objectId: "object-plan",
        operation: "rename",
        beforePath: PAGE,
        beforeContent: "plan two",
      }),
      moment("elsewhere/x.md", "outside", { objectId: "object-outside" }),
      moment(`${CANVAS}/stock/x.md`, "outside", {
        objectId: "object-outside",
        operation: "rename",
        beforePath: "elsewhere/x.md",
        beforeContent: "outside",
      }),
    ]);
    const next = await feed(first.nextCursor);
    expect((next.ops as ServedOp[]).map((op) => [op.opKind, op.payload.file])).toEqual([
      ["file.current", null],
    ]);
    expect(JSON.stringify(next)).not.toContain(sha256("outside"));
    const after = await json(await h(linkRequest(capability, "/sync/link/current")));
    expect((after.files as Array<{ path: string }>).map((file) => file.path)).toEqual([LAYOUT]);
  });

  it("are recorded from main's moments when a relay first starts with them", async () => {
    const { storage } = await seedCanvas();
    expect(storage.canvasListFolders(WORKSPACE).sort()).toEqual(
      [`${CANVAS}/notes`, `${CANVAS}/old`, `${CANVAS}/stock`].sort(),
    );
    // A relay from before: no folders and no migration mark.
    const path = storagePath(storage);
    closeTestStorage(storage);
    const db = inspectDatabase(path);
    db.exec(`DELETE FROM sync_relay_canvas_list_folders;
      DELETE FROM sync_relay_migrations WHERE migration_id = 'canvas-list-folders-v1';`);
    db.close();
    expect(reopenTestStorage(path).canvasListFolders(WORKSPACE).sort()).toEqual(
      [`${CANVAS}/notes`, `${CANVAS}/old`, `${CANVAS}/stock`].sort(),
    );
  });

  it("stay out of a Group's folder too, and stay covered only where an owner-side check asks", () => {
    const group = {
      kind: "group" as const,
      channelWireId: "room",
      paths: [CANVAS],
      versionId: null,
    };
    const files = fileSideOf(
      effectiveShareSelector(() => [`${CANVAS}/stock`], group, "read-write")!,
    )!;
    expect(pathLevel(files, PAGE)).toBe("edit");
    expect(pathLevel(files, `${CANVAS}/stock/schema.sql`)).toBeNull();
    const covered = fileSideOf(effectiveShareSelector("covered", group, "read-write")!)!;
    expect(pathLevel(covered, `${CANVAS}/stock/schema.sql`)).toBe("edit");
  });
});
