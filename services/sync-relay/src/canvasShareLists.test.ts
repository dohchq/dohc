import { randomUUID } from "node:crypto";
import { print, type Layout } from "@dohc/workspace-contracts/canvas";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SyncRelayHandler } from "./server";
import type { SyncRelayStorage } from "./storage";
import type { StorageContext } from "./storage/context";
import { enrolledPathCoverage } from "./storage/serviceHostEnrollment";
import {
  discoverServiceHostDocuments,
  serviceHostEnrollmentRefusals,
  serviceHostSharePaths,
} from "./serviceHostEnrollmentRoutes";
import { isCanvasLayoutPath } from "./canvasPaths";
import { createNamedRecipientDocuments } from "./namedRecipientDocuments";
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
  logOp,
  moment,
  putBlob,
  RELAY_EXCHANGE_KEY,
  reopenTestStorage,
  request,
  resetOpSeq,
  resolveTestActor,
  sha256,
  SHARE_WEB_ORIGIN,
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
const bounds = { x: 0, y: 0, width: 440, height: 320 };
const card = {
  id: "11111111-2222-4333-8444-555555555555",
  reference: "r".repeat(43),
  bounds,
  z: 0,
};
function example(title: string) {
  const layout: Layout = {
    id: CANVAS.slice(7),
    title,
    version: 1,
    roomId: "room",
    channelName: "Shop",
    cards: [
      {
        ...card,
        view: { kind: "board", field: card.id, sort: { fieldId: card.id, direction: "asc" } },
      },
    ],
  };
  const clean = print(layout);
  const view = {
    kind: "board" as const,
    field: card.id,
    sort: { fieldId: card.id, direction: "asc" as const },
    search: "private name",
    filters: [{ fieldId: card.id, value: "private address" }],
  };
  const raw = print({
    ...layout,
    cards: [
      { ...card, view },
      {
        ...card,
        id: "22222222-2222-4333-8444-555555555555",
        reference: "browser",
        browser: {
          url: "https://example.org/receipt",
          title: "private receipt",
          profile: "incognito",
        },
      },
      { ...card, id: "33333333-2222-4333-8444-555555555555", reference: "future", data: "private" },
    ],
  });
  return { raw, clean };
}
const { raw: original } = example("Shop");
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

function editHandler(storage: SyncRelayStorage) {
  return testHandler(storage, {
    relayExchangeKey: RELAY_EXCHANGE_KEY,
    publicEditRelease: { version: 1 },
    namedBrowserSessionLimits: {
      maxSessions: 8,
      retentionMs: 60_000,
      maxPendingRequests: 4,
      maxRequestBytes: 8192,
      maxResponseBytes: 16384,
      timeoutMs: 1000,
    },
  });
}
async function seedCanvas(
  layout = original,
): Promise<{ storage: SyncRelayStorage; h: SyncRelayHandler }> {
  const storage = await testStorage();
  const h = testHandler(storage);
  await claimWorkspace(h, OWNER, WORKSPACE);
  for (const content of [layout, "plan one", "plan two", ...LIST_FILES.map((f) => f[1])])
    await putBlob(h, OWNER, WORKSPACE, content);
  await appendLog(h, OWNER, WORKSPACE, [
    moment(LAYOUT, layout, { objectId: "object-layout" }),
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

// A link on a share of the canvas, exchanged for its capability token.
async function canvasLink(
  h: SyncRelayHandler,
  access = "view",
  versionId?: string,
): Promise<string> {
  const share = await json(
    await h(
      request(
        OWNER,
        `/sync/${WORKSPACE}/shares`,
        jsonBody({
          recipientUserId: `link-seed-${randomUUID()}`,
          paths: [CANVAS],
          access,
          versionId,
        }),
      ),
    ),
  );
  const link = await json(
    await h(
      request(
        OWNER,
        `/sync/${WORKSPACE}/shares/${String(share.shareId)}/links`,
        jsonBody({ access }),
      ),
    ),
  );
  const exchange = await json(
    await h(
      request(null, "/sync/link-exchange", {
        ...jsonBody({ secret: linkSecret(link.url) }),
        headers: {
          "content-type": "application/json",
          "x-dohc-relay-exchange-key": RELAY_EXCHANGE_KEY,
        },
      }),
    ),
  );
  return String(exchange.capabilityToken);
}

async function changeSearch(h: SyncRelayHandler) {
  const edits = Array.from({ length: 65 }, (_, i) =>
    original.replace("private name", "private " + i),
  );
  for (const bytes of edits) await putBlob(h, OWNER, WORKSPACE, bytes);
  await appendLog(
    h,
    OWNER,
    WORKSPACE,
    edits.map((bytes, i) =>
      moment(LAYOUT, bytes, {
        objectId: "object-layout",
        beforePath: LAYOUT,
        beforeContent: edits[i - 1] ?? original,
      }),
    ),
  );
  return edits;
}

describe("recipient canvas layouts", () => {
  it.each(["before saving", "after saving", "before resaving"])(
    "keeps a layout private when renamed %s a version",
    async (timing) => {
      const { h, storage } = await seedCanvas();
      const versionId = "version-1";
      const backup = CANVAS + "/backup.json";
      const before = timing !== "after saving";
      const objectId = before ? "object-layout" : "fork-layout";
      const rename = () =>
        moment(backup, original, {
          operation: "rename",
          objectId,
          versionId: before ? "main" : versionId,
          beforePath: LAYOUT,
          beforeContent: original,
        });
      const fork = () =>
        logOp("version.create", {
          versionId,
          name: "Copy",
          kind: "named",
          createdAtMs: 1,
          forkSnapshots: [
            {
              path: before ? backup : LAYOUT,
              objectId,
              blobSha256: sha256(original),
              updatedAtMs: 1,
              latestMomentId: "m1",
              metadata: {},
            },
          ],
        });
      await appendLog(h, OWNER, WORKSPACE, before ? [rename(), fork()] : [fork(), rename()]);
      if (timing === "before resaving") {
        await appendLog(h, OWNER, WORKSPACE, [
          moment(backup, original, {
            operation: "delete",
            versionId,
            objectId,
            beforePath: backup,
            beforeContent: original,
            afterPath: null,
            afterContent: null,
          }),
          fork(),
        ]);
      }
      const id = await createShare(h, OWNER, WORKSPACE, {
        recipientUserId: RECIPIENT,
        paths: [CANVAS],
        access: "edit",
        versionId,
      });
      const token = await canvasLink(h, "view", versionId);
      const linked = (route: string) => h(linkRequest(token, "/sync/link" + route));
      const { clean } = example("Shop");
      const log = await readLog(h, id);
      expect(log.text).toContain(sha256(clean));
      expect(log.text).not.toContain(sha256(original));
      expect(await blobStatus(h, id, original)).toBe(404);
      expect(await blobStatus(h, id, clean)).toBe(200);
      expect(await (await linked("/current")).text()).toContain(sha256(clean));
      expect((await linked("/blobs/" + sha256(original))).status).toBe(404);
      expect((await linked("/blobs/" + sha256(clean))).status).toBe(200);
      // Upgrade an existing relay with the same share and saved version.
      const path = storagePath(storage);
      closeTestStorage(storage);
      const db = inspectDatabase(path);
      db.exec(
        "DROP TABLE sync_relay_layout_revisions; DELETE FROM sync_relay_migrations WHERE migration_id LIKE 'canvas-layout-revisions-v%'",
      );
      db.close();
      const fresh = testHandler(reopenTestStorage(path));
      expect((await readLog(fresh, id)).text).not.toContain(sha256(original));
      expect(await blobStatus(fresh, id, original)).toBe(404);
      expect(await blobStatus(fresh, id, clean)).toBe(200);
    },
  );
  it("keeps a replacement file independent from the renamed layout it replaces", async () => {
    const { h } = await seedCanvas();
    const backup = CANVAS + "/backup.json";
    await appendLog(h, OWNER, WORKSPACE, [
      moment(backup, original, {
        operation: "rename",
        objectId: "object-layout",
        beforePath: LAYOUT,
        beforeContent: original,
      }),
      moment(backup, original, {
        operation: "delete",
        objectId: "object-layout",
        beforePath: backup,
        beforeContent: original,
        afterPath: null,
        afterContent: null,
      }),
      moment(backup, original, { objectId: "new-file" }),
    ]);
    const id = await createShare(h, OWNER, WORKSPACE, {
      recipientUserId: RECIPIENT,
      paths: [CANVAS],
      access: "edit",
    });
    const { ops } = await readLog(h, id);
    expect.soft(ops.at(-1)?.payload.payloadAfterBlobSha256).toBe(sha256(original));
    expect.soft(await blobStatus(h, id, original)).toBe(200);
    expect(await blobStatus(h, id, example("Shop").clean)).toBe(200);
  });
  it("serves earlier layouts even when 65 newer ordinary files have the same contents", async () => {
    const { storage } = await seedCanvas();
    const h = editHandler(storage);
    const newer = example("New").raw;
    await putBlob(h, OWNER, WORKSPACE, newer);
    await appendLog(h, OWNER, WORKSPACE, [
      moment(LAYOUT, newer, {
        objectId: "object-layout",
        beforePath: LAYOUT,
        beforeContent: original,
      }),
      ...Array.from({ length: 65 }, (_, i) =>
        moment(CANVAS + "/copy" + i + ".json", original, { objectId: "copy" + i }),
      ),
    ]);
    const id = await createShare(h, OWNER, WORKSPACE, {
      recipientUserId: RECIPIENT,
      paths: [CANVAS],
      access: "edit",
    });
    const clean = example("Shop").clean;
    expect((await readLog(h, id)).text).toContain(sha256(clean));
    expect.soft(await blobStatus(h, id, clean), "named").toBe(200);
    const token = await canvasLink(h, "edit");
    expect
      .soft((await h(linkRequest(token, "/sync/link/blobs/" + sha256(clean)))).status, "link")
      .toBe(200);
  });

  it("keeps Edit history available after private changes in another version", async () => {
    const { h } = await seedCanvas();
    const versionId = "version-1";
    const newer = example("new title").raw;
    await putBlob(h, OWNER, WORKSPACE, newer);
    await appendLog(h, OWNER, WORKSPACE, [
      logOp("version.create", {
        versionId,
        name: "Copy",
        kind: "named",
        createdAtMs: 1,
        forkSnapshots: [
          {
            path: LAYOUT,
            objectId: "object-layout",
            blobSha256: sha256(original),
            updatedAtMs: 1,
            latestMomentId: "m1",
            metadata: {},
          },
        ],
      }),
      moment(LAYOUT, newer, {
        versionId,
        objectId: "object-layout",
        beforePath: LAYOUT,
        beforeContent: original,
      }),
    ]);
    const versionShare = await createShare(h, OWNER, WORKSPACE, {
      recipientUserId: RECIPIENT,
      paths: [LAYOUT],
      access: "edit",
      versionId,
    });
    const { clean } = example("Shop");
    expect((await readLog(h, versionShare)).text).toContain(sha256(clean));
    expect(await blobStatus(h, versionShare, clean)).toBe(200);
    await changeSearch(h);
    const id = await createShare(h, OWNER, WORKSPACE, {
      recipientUserId: RECIPIENT,
      paths: [CANVAS],
      access: "edit",
    });
    expect((await readLog(h, id)).text).toContain(sha256(clean));
    expect((await readLog(h, versionShare)).text).toContain(sha256(clean));
    expect(await blobStatus(h, versionShare, clean)).toBe(200);
  });
  it("keeps a renamed layout private and its prior arrangement readable", async () => {
    const { storage } = await seedCanvas();
    const h = editHandler(storage);
    const id = await createShare(h, OWNER, WORKSPACE, {
      recipientUserId: RECIPIENT,
      paths: [CANVAS],
      access: "edit",
    });
    await appendLog(h, OWNER, WORKSPACE, [
      moment(CANVAS + "/backup.json", original, {
        operation: "rename",
        objectId: "object-layout",
        beforePath: LAYOUT,
        beforeContent: original,
      }),
    ]);
    const result = await readLog(h, id);
    const token = await canvasLink(h, "edit");
    const clean = example("Shop").clean;
    const linked = (route: string) => h(linkRequest(token, "/sync/link" + route));
    expect.soft(await (await linked("/log?since=0&limit=500")).text()).toContain(sha256(clean));
    expect.soft(await blobStatus(h, id, clean), "trimmed history by name").toBe(200);
    expect
      .soft((await linked("/blobs/" + sha256(clean))).status, "trimmed history by link")
      .toBe(200);
    expect.soft(result.text).not.toContain(sha256(original));
    expect((await linked("/blobs/" + sha256(original))).status).toBe(404);
    const current = await (await linked("/current")).text();
    expect(current).toContain(sha256(clean));
    expect(current).not.toContain(sha256(original));
    expect(await blobStatus(h, id, original)).toBe(404);
  });

  it("keeps a moved layout a layout through later edits, until it becomes another file", async () => {
    const { storage } = await seedCanvas();
    const h = editHandler(storage);
    const id = await createShare(h, OWNER, WORKSPACE, {
      recipientUserId: RECIPIENT,
      paths: [CANVAS],
      access: "edit",
    });
    const token = await canvasLink(h, "edit");
    const linked = (route: string) => h(linkRequest(token, "/sync/link" + route));
    const moved = CANVAS + "/old.md";
    let current = original;
    const save = async (content: string) => {
      await putBlob(h, OWNER, WORKSPACE, content);
      await appendLog(h, OWNER, WORKSPACE, [
        moment(moved, content, {
          objectId: "object-layout",
          beforePath: moved,
          beforeContent: current,
        }),
      ]);
      current = content;
    };
    // Every way a person with the Share can meet these bytes, and the owner's own read.
    const reads = async (content: string) => {
      const hash = sha256(content);
      return {
        named: await blobStatus(h, id, content),
        link: (await linked("/blobs/" + hash)).status,
        namedLog: (await readLog(h, id)).text.includes(hash),
        linkLog: (await (await linked("/log?since=0&limit=500")).text()).includes(hash),
        linkCurrent: (await (await linked("/current")).text()).includes(hash),
        owner: (await h(request(OWNER, `/sync/${WORKSPACE}/blobs/${hash}`))).status,
      };
    };
    const withheld = {
      named: 404,
      link: 404,
      namedLog: false,
      linkLog: false,
      linkCurrent: false,
      owner: 200,
    };
    const served = {
      named: 200,
      link: 200,
      namedLog: true,
      linkLog: true,
      linkCurrent: true,
      owner: 200,
    };
    const livePages = () =>
      serviceHostSharePaths(storage, {
        workspaceId: WORKSPACE,
        ownerUserId: OWNER,
        shareId: id,
      });
    await appendLog(h, OWNER, WORKSPACE, [
      moment(moved, original, {
        operation: "rename",
        objectId: "object-layout",
        beforePath: LAYOUT,
        beforeContent: original,
      }),
    ]);

    const edited = example("Edited");
    await save(edited.raw);
    expect.soft(await reads(edited.raw), "edited").toEqual(withheld);
    expect.soft(await reads(edited.clean), "edited, trimmed").toMatchObject({
      named: 200,
      link: 200,
      namedLog: true,
      linkLog: true,
      linkCurrent: true,
    });
    expect.soft(livePages(), "edited").toEqual([PAGE]);

    const broken = edited.raw.slice(0, -40);
    await save(broken);
    expect.soft(await reads(broken), "broken").toEqual(withheld);
    expect.soft(await blobStatus(h, id, "{}\n"), "broken, trimmed").toBe(200);
    expect.soft(livePages(), "broken").toEqual([PAGE]);

    const note = "# The old shop\n\nWe closed it in May.\n";
    await save(note);
    expect.soft(await reads(note), "rewritten").toEqual(served);
    // It is shared as a file. A live page would still carry its earlier text.
    expect.soft(livePages(), "rewritten").toEqual([PAGE]);
    // Its earlier revisions are still a layout's.
    for (const earlier of [original, edited.raw, broken])
      expect(await reads(earlier), "history").toEqual(withheld);
  });

  it("names the earlier side of a change by the layout it was, its own or a replaced file's", async () => {
    const { h, storage } = await seedCanvas();
    const id = await createShare(h, OWNER, WORKSPACE, {
      recipientUserId: RECIPIENT,
      paths: [CANVAS],
      access: "edit",
    });
    const moved = CANVAS + "/old.md";
    // The relay has two of these texts only as what a later save started from.
    const between = example("Between");
    const edited = example("Edited");
    const last = example("Last");
    const note = "# The old shop\n";
    const other = example("Other");
    const otherEdited = example("Other, edited");
    const layouts = [between, edited, last, other, otherEdited];
    for (const content of [...layouts.map(({ raw }) => raw), note])
      await putBlob(h, OWNER, WORKSPACE, content);
    await appendLog(h, OWNER, WORKSPACE, [
      // The relay first hears of this layout as it leaves its canvas.
      moment(CANVAS + "/other.md", other.raw, {
        operation: "rename",
        objectId: "object-other",
        beforePath: "canvas-22222222-2222-4333-8444-555555555555/canvas.dohc.json",
        beforeContent: other.raw,
      }),
      moment(CANVAS + "/other.md", otherEdited.raw, {
        objectId: "object-other",
        beforePath: CANVAS + "/other.md",
        beforeContent: other.raw,
      }),
      moment(moved, original, {
        operation: "rename",
        objectId: "object-layout",
        beforePath: LAYOUT,
        beforeContent: original,
      }),
      moment(moved, edited.raw, {
        objectId: "object-layout",
        beforePath: moved,
        beforeContent: between.raw,
      }),
      // Another file takes its place, and says what it replaced.
      moment(moved, note, {
        objectId: "object-note",
        beforePath: moved,
        beforeContent: last.raw,
        payload: { beforeObjectId: "object-layout" },
      }),
    ]);
    const check = async (handler: SyncRelayHandler) => {
      const { ops, text } = await readLog(handler, id);
      expect.soft(ops.slice(-2).map((op) => op.payload)).toMatchObject([
        {
          payloadBeforeBlobSha256: sha256(between.clean),
          payloadAfterBlobSha256: sha256(edited.clean),
        },
        { payloadBeforeBlobSha256: sha256(last.clean), payloadAfterBlobSha256: sha256(note) },
      ]);
      for (const { raw } of layouts) {
        expect.soft(text).not.toContain(sha256(raw));
        expect.soft(await blobStatus(handler, id, raw)).toBe(404);
      }
    };
    await check(h);
    // A relay that already recorded layouts by their path alone.
    const path = storagePath(storage);
    closeTestStorage(storage);
    const db = inspectDatabase(path);
    db.exec(`DELETE FROM sync_relay_layout_revisions WHERE blob_sha256<>'${sha256(original)}';
      DELETE FROM sync_relay_migrations WHERE migration_id='canvas-layout-revisions-v2'`);
    db.close();
    await check(testHandler(reopenTestStorage(path)));
  });

  it("shares a copy of a layout and a file that only looks like one as they are", async () => {
    const { h } = await seedCanvas();
    const id = await createShare(h, OWNER, WORKSPACE, {
      recipientUserId: RECIPIENT,
      paths: [CANVAS],
      access: "edit",
    });
    const { raw } = example("Edited");
    const lookalike = '{"cards":[],"roomId":null,"channelName":"Deck"}\n';
    for (const content of [raw, lookalike]) await putBlob(h, OWNER, WORKSPACE, content);
    await appendLog(h, OWNER, WORKSPACE, [
      moment(CANVAS + "/copy.json", original, { objectId: "object-copy" }),
      moment(CANVAS + "/copy.json", raw, {
        objectId: "object-copy",
        beforePath: CANVAS + "/copy.json",
        beforeContent: original,
      }),
      moment(CANVAS + "/deck.json", lookalike, { objectId: "object-deck" }),
    ]);
    for (const content of [original, raw, lookalike])
      expect(await blobStatus(h, id, content)).toBe(200);
  });

  it("keeps a moved and edited layout a layout in a version, and after a relay starts with it", async () => {
    const { h, storage } = await seedCanvas();
    const versionId = "version-1";
    const moved = CANVAS + "/backup.json";
    const edited = example("Edited").raw;
    const again = example("Edited again").raw;
    for (const content of [edited, again]) await putBlob(h, OWNER, WORKSPACE, content);
    await appendLog(h, OWNER, WORKSPACE, [
      moment(moved, original, {
        operation: "rename",
        objectId: "object-layout",
        beforePath: LAYOUT,
        beforeContent: original,
      }),
      moment(moved, edited, {
        objectId: "object-layout",
        beforePath: moved,
        beforeContent: original,
      }),
      logOp("version.create", {
        versionId,
        name: "Copy",
        kind: "named",
        createdAtMs: 1,
        forkSnapshots: [
          {
            path: moved,
            objectId: "object-layout",
            blobSha256: sha256(edited),
            updatedAtMs: 1,
            latestMomentId: "m1",
            metadata: {},
          },
        ],
      }),
      moment(moved, again, {
        versionId,
        objectId: "object-layout",
        beforePath: moved,
        beforeContent: edited,
      }),
    ]);
    const share = (versionId?: string) =>
      createShare(h, OWNER, WORKSPACE, {
        recipientUserId: RECIPIENT,
        paths: [CANVAS],
        access: "edit",
        versionId,
      });
    const [main, version] = [await share(), await share(versionId)];
    const check = async (handler: SyncRelayHandler) => {
      expect.soft(await blobStatus(handler, main, edited), "main").toBe(404);
      for (const content of [edited, again])
        expect.soft(await blobStatus(handler, version, content), "version").toBe(404);
      expect.soft((await readLog(handler, version)).text).not.toContain(sha256(again));
      expect(await blobStatus(handler, version, example("Edited again").clean)).toBe(200);
    };
    await check(h);
    // A relay that already recorded layouts by their path alone.
    const path = storagePath(storage);
    closeTestStorage(storage);
    const db = inspectDatabase(path);
    db.exec(`DELETE FROM sync_relay_layout_revisions WHERE blob_sha256<>'${sha256(original)}';
      DELETE FROM sync_relay_migrations WHERE migration_id='canvas-layout-revisions-v2'`);
    db.close();
    await check(testHandler(reopenTestStorage(path)));
  });

  it("serves an earlier arrangement of a recreated layout through its Edit link", async () => {
    const { storage } = await seedCanvas();
    const h = editHandler(storage);
    const token = await canvasLink(h, "edit");
    const clean = example("Shop").clean;
    const linked = (route: string) => h(linkRequest(token, "/sync/link" + route));
    const log = async () => await (await linked("/log?since=0&limit=500")).text();
    expect(await log()).toContain(sha256(clean));
    const updated = example("Updated").raw;
    await putBlob(h, OWNER, WORKSPACE, updated);
    const edits = await changeSearch(h);
    expect(await log()).toContain(sha256(clean));
    await appendLog(h, OWNER, WORKSPACE, [
      moment(LAYOUT, edits.at(-1)!, {
        objectId: "object-layout",
        operation: "delete",
        beforePath: LAYOUT,
        beforeContent: edits.at(-1)!,
        afterPath: null,
        afterContent: null,
      }),
      moment(LAYOUT, original, { objectId: "replacement" }),
      moment(LAYOUT, updated, {
        objectId: "replacement",
        beforePath: LAYOUT,
        beforeContent: original,
      }),
    ]);
    expect(await log()).toContain(sha256(clean));
    expect((await linked("/blobs/" + sha256(clean))).status, "restored arrangement").toBe(200);
  });

  it("leaves the owner's own browser reads and history unchanged", async () => {
    const { storage, h } = await seedCanvas();
    const latest = example("New").raw;
    await putBlob(h, OWNER, WORKSPACE, latest);
    await appendLog(h, OWNER, WORKSPACE, [
      moment(LAYOUT, latest, {
        objectId: "object-layout",
        beforePath: LAYOUT,
        beforeContent: original,
      }),
    ]);
    const browser = testHandler(storage, {
      relayExchangeKey: RELAY_EXCHANGE_KEY,
      resolveActor: (req, workspaceId) =>
        req.headers.get("cookie") === "session=owner"
          ? { workspaceId, userId: OWNER }
          : resolveTestActor(req, workspaceId),
    });
    const get = (route: string) =>
      browser(
        new Request("http://relay.test/sync/link" + route, {
          headers: {
            authorization: "DohcOwner " + WORKSPACE,
            cookie: "session=owner",
            origin: SHARE_WEB_ORIGIN,
            "x-dohc-relay-exchange-key": RELAY_EXCHANGE_KEY,
            "x-dohc-relay-client-ip": "203.0.113.7",
          },
        }),
      );
    expect(await (await get("/current")).text()).toContain(sha256(latest));
    expect(await (await get("/log?since=0&limit=500")).text()).toContain(sha256(original));
    for (const file of [latest, original])
      expect(await (await get("/blobs/" + sha256(file))).text()).toBe(file);
  });
  it("serves a restored layout after many changes to only its private search", async () => {
    const { h } = await seedCanvas();
    const id = await createShare(h, OWNER, WORKSPACE, {
      recipientUserId: RECIPIENT,
      paths: [CANVAS],
      access: "view",
    });
    const { clean } = example("Shop");
    expect((await readLog(h, id)).text).toContain(sha256(clean));
    const edits = await changeSearch(h);
    await appendLog(h, OWNER, WORKSPACE, [
      moment(LAYOUT, original, {
        objectId: "object-layout",
        beforePath: LAYOUT,
        beforeContent: edits.at(-1)!,
      }),
    ]);
    expect((await readLog(h, id)).text).toContain(sha256(clean));
    expect(await blobStatus(h, id, clean)).toBe(200);
    expect(await blobStatus(h, id, original)).toBe(404);
  });
  it("reads a layout again after an older server saved that it couldn't", async () => {
    const { raw, clean } = example("Shop");
    const newer = JSON.stringify({ ...JSON.parse(raw), grid: "private grid" });
    const { storage, h } = await seedCanvas(newer);
    const id = await createShare(h, OWNER, WORKSPACE, {
      recipientUserId: RECIPIENT,
      paths: [LAYOUT],
      access: "view",
    });
    expect((await readLog(h, id)).text).toContain(sha256(clean));
    const path = storagePath(storage);
    closeTestStorage(storage);
    const unreadable = "{}\n";
    const db = inspectDatabase(path);
    const saved = db
      .prepare(
        "UPDATE sync_relay_shared_layouts_v1 SET projected=?, byte_length=3 WHERE original=?",
      )
      .run(sha256(unreadable), sha256(newer));
    db.close();
    expect(Number(saved.changes)).toBe(1);

    const upgraded = testHandler(reopenTestStorage(path));
    for (let read = 0; read < 2; read++) {
      const { text } = await readLog(upgraded, id);
      expect(text).toContain(sha256(clean));
      expect(text).not.toContain(sha256(unreadable));
      expect(await blobStatus(upgraded, id, clean)).toBe(200);
    }

    // One that still can't be read stays that way.
    const broken = '{"browser":"private"';
    await putBlob(upgraded, OWNER, WORKSPACE, broken);
    await appendLog(upgraded, OWNER, WORKSPACE, [
      moment(LAYOUT, broken, {
        objectId: "object-layout",
        beforePath: LAYOUT,
        beforeContent: newer,
      }),
    ]);
    for (let read = 0; read < 2; read++) {
      expect((await readLog(upgraded, id)).text).toContain(sha256(unreadable));
      expect(await blobStatus(upgraded, id, unreadable)).toBe(200);
    }
  });
  it("rechecks the source after restart and keeps identical ordinary files independent", async () => {
    const { storage, h } = await seedCanvas();
    const id = await createShare(h, OWNER, WORKSPACE, {
      recipientUserId: RECIPIENT,
      paths: [LAYOUT],
      access: "view",
    });
    const { clean } = example("Shop");
    expect((await readLog(h, id)).text).toContain(sha256(clean));
    const page = await createShare(h, OWNER, WORKSPACE, {
      recipientUserId: RECIPIENT,
      paths: [PAGE],
      access: "view",
    });
    const path = storagePath(storage);
    closeTestStorage(storage);
    const fresh = testHandler(reopenTestStorage(path));
    expect(await blobStatus(fresh, id, clean)).toBe(200);
    expect(await blobStatus(fresh, page, clean)).toBe(404);
    await appendLog(fresh, OWNER, WORKSPACE, [
      moment(PAGE, original, {
        objectId: "object-plan",
        beforePath: PAGE,
        beforeContent: "plan two",
      }),
    ]);
    expect(await blobStatus(fresh, page, original)).toBe(200);
    expect(await blobStatus(fresh, id, original)).toBe(404);
    const invalid = '{"browser":"private"';
    await putBlob(fresh, OWNER, WORKSPACE, invalid);
    await appendLog(fresh, OWNER, WORKSPACE, [
      moment(LAYOUT, invalid, {
        objectId: "object-layout",
        beforePath: LAYOUT,
        beforeContent: original,
      }),
    ]);
    expect(await blobStatus(fresh, id, clean)).toBe(404);
    expect((await readLog(fresh, id)).text).not.toContain(sha256(invalid));
    expect(await blobStatus(fresh, id, invalid)).toBe(404);
  });

  it("trims a version snapshot even when shared directly by file", async () => {
    const { h } = await seedCanvas();
    const versionId = "version-1";
    await appendLog(h, OWNER, WORKSPACE, [
      logOp("version.create", {
        versionId,
        name: "Copy",
        kind: "named",
        createdAtMs: 1,
        forkSnapshots: [
          {
            path: LAYOUT,
            objectId: "object-layout",
            blobSha256: sha256(original),
            updatedAtMs: 1,
            latestMomentId: "m1",
            metadata: {},
          },
        ],
      }),
    ]);
    const id = await createShare(h, OWNER, WORKSPACE, {
      recipientUserId: RECIPIENT,
      paths: [LAYOUT],
      access: "view",
      versionId,
    });
    const { clean } = example("Shop");
    const log = await readLog(h, id);
    expect(log.text).toContain(sha256(clean));
    expect(log.text).not.toContain(sha256(original));
    expect(await blobStatus(h, id, clean)).toBe(200);
    expect(await blobStatus(h, id, original)).toBe(404);
  });
  it.each(["view", "comment", "edit"])(
    "serves the same cleaned layout by name and link at %s",
    async (access) => {
      const initial = example("Before"),
        latest = example("Shop");
      const { storage } = await seedCanvas(initial.raw);
      const h = editHandler(storage);
      await putBlob(h, OWNER, WORKSPACE, latest.raw);
      await appendLog(h, OWNER, WORKSPACE, [
        moment(LAYOUT, latest.raw, {
          objectId: "object-layout",
          beforePath: LAYOUT,
          beforeContent: initial.raw,
        }),
      ]);
      const shareId = await createShare(h, OWNER, WORKSPACE, {
        recipientUserId: "ben",
        paths: [CANVAS],
        access,
      });
      const capability = await canvasLink(h, access);
      const named = (route: string) => h(request("ben", "/sync/shares/" + shareId + route));
      const linked = (route: string) => h(linkRequest(capability, "/sync/link" + route));
      const log = "/log?since=0&limit=500";
      for (const response of [
        await named(log),
        await linked("/current"),
        await linked(log + "&current=true"),
        ...(access === "edit" ? [await linked(log)] : []),
      ]) {
        const text = await response.text();
        expect(response.status, text).toBe(200);
        expect(text).toContain(sha256(latest.clean));
        expect(text).not.toContain(sha256(latest.raw));
        expect(text).not.toContain(sha256(initial.raw));
      }
      for (const get of [named, linked]) {
        for (const bytes of [initial.raw, latest.raw])
          expect((await get("/blobs/" + sha256(bytes))).status).toBe(404);
        const current = await get("/blobs/" + sha256(latest.clean));
        expect(await current.text()).toBe(latest.clean);
        const previous = await get("/blobs/" + sha256(initial.clean));
        expect(previous.status).toBe(access === "edit" ? 200 : 404);
        if (access === "edit") expect(await previous.text()).toBe(initial.clean);
      }
      for (const bytes of [initial.raw, latest.raw])
        expect(Buffer.from(storage.getBlob(WORKSPACE, sha256(bytes))!).toString()).toBe(bytes);
    },
  );
});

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
      ["layout", { basedOnPath: LAYOUT, basedOn: original, afterPath: LAYOUT }],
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
    const capability = await canvasLink(h);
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

  it("let a link read a page whose bytes many hidden records share", async () => {
    const { h } = await seedCanvas();
    // Blank records sort ahead of the blank page that shares their bytes.
    await putBlob(h, OWNER, WORKSPACE, "name: Drafts\n");
    await putBlob(h, OWNER, WORKSPACE, "blank");
    await appendLog(h, OWNER, WORKSPACE, [
      moment(`${CANVAS}/drafts/collection.yaml`, "name: Drafts\n"),
      ...Array.from({ length: 16 }, (_, i) =>
        moment(`${CANVAS}/drafts/r${String(i).padStart(2, "0")}.md`, "blank"),
      ),
      moment(`${CANVAS}/zz.md`, "blank"),
    ]);
    const capability = await canvasLink(h);
    const read = await h(linkRequest(capability, `/sync/link/blobs/${sha256("blank")}`));
    expect(read.status, await read.clone().text()).toBe(200);
    expect(await read.text()).toBe("blank");
  });

  it("let Edit holders read a page's earlier bytes that many newer hidden records share", async () => {
    const { storage } = await seedCanvas();
    const h = editHandler(storage);
    const shareId = await createShare(h, OWNER, WORKSPACE, {
      recipientUserId: RECIPIENT,
      paths: [CANVAS],
      access: "edit",
    });
    const link = await json(
      await h(
        request(OWNER, `/sync/${WORKSPACE}/shares/${shareId}/links`, jsonBody({ access: "edit" })),
      ),
    );
    const exchange = await json(
      await h(
        request(null, "/sync/link-exchange", {
          ...jsonBody({ secret: linkSecret(link.url) }),
          headers: {
            "content-type": "application/json",
            "x-dohc-relay-exchange-key": RELAY_EXCHANGE_KEY,
          },
        }),
      ),
    );
    const capability = String(exchange.capabilityToken);
    // A page that was blank, then more records than one lookup holds, all blank.
    for (const content of ["blank", "brief", "name: Drafts\n"])
      await putBlob(h, OWNER, WORKSPACE, content);
    await appendLog(h, OWNER, WORKSPACE, [
      moment(`${CANVAS}/brief.md`, "blank", { objectId: "object-brief" }),
      moment(`${CANVAS}/brief.md`, "brief", {
        objectId: "object-brief",
        beforePath: `${CANVAS}/brief.md`,
        beforeContent: "blank",
      }),
      moment(`${CANVAS}/drafts/collection.yaml`, "name: Drafts\n"),
      ...Array.from({ length: 64 }, (_, i) =>
        moment(`${CANVAS}/drafts/r${String(i).padStart(2, "0")}.md`, "blank"),
      ),
    ]);

    const named = await h(request(RECIPIENT, `/sync/shares/${shareId}/blobs/${sha256("blank")}`));
    expect(named.status, await named.clone().text()).toBe(200);
    expect(await named.text()).toBe("blank");
    const linked = await h(linkRequest(capability, `/sync/link/blobs/${sha256("blank")}`));
    expect(linked.status, await linked.clone().text()).toBe(200);
    expect(await linked.text()).toBe("blank");
  });

  it("leave a canvas's own pages for live hosting, however many records a list holds", async () => {
    const { storage, h } = await seedCanvas();
    const records = Array.from({ length: 64 }, (_, i) => `record ${i}`);
    for (const content of ["name: Journal\n", ...records])
      await putBlob(h, OWNER, WORKSPACE, content);
    await appendLog(h, OWNER, WORKSPACE, [
      moment(`${CANVAS}/journal/collection.yaml`, "name: Journal\n"),
      ...records.map((content, i) => moment(`${CANVAS}/journal/r${i}.md`, content)),
    ]);
    const shareId = await createShare(h, OWNER, WORKSPACE, {
      recipientUserId: RECIPIENT,
      paths: [CANVAS],
      access: "edit",
    });
    expect(
      serviceHostSharePaths(storage, { workspaceId: WORKSPACE, ownerUserId: OWNER, shareId }),
    ).toEqual([PAGE]);
    const share = storage.getShare(shareId)!;
    const covers = enrolledPathCoverage(storage as unknown as StorageContext, {
      share_id: shareId,
      workspace_id: WORKSPACE,
      granter_user_id: OWNER,
      selector_json: share.selectorJson,
      created_at_ms: share.createdAtMs,
    });
    expect(covers(PAGE)).toBe(true);
    expect(covers(`${CANVAS}/notes/a.md`)).toBe(false);
    expect(covers(`${CANVAS}/journal/r0.md`)).toBe(false);
    storage.claimWorkspaceIdentity({
      workspaceId: WORKSPACE,
      replicationEpoch: "epoch",
      streamIdentity: "stream",
    });
    expect(() =>
      storage.checkServiceHostDocuments({
        workspaceId: WORKSPACE,
        ownerUserId: OWNER,
        shareId,
        paths: [`${CANVAS}/journal/r0.md`],
      }),
    ).toThrow(/covering this path/);
  });

  it("refuse a recipient's new list in a shared canvas, directly or proposed", async () => {
    const { h } = await seedCanvas();
    const shareId = await createShare(h, OWNER, WORKSPACE, {
      recipientUserId: RECIPIENT,
      paths: [CANVAS],
      access: "edit",
    });
    const schema = "name: Tasks\nfields:\n  Title:\n    type: text\n";
    await h(
      request(RECIPIENT, `/sync/shares/${shareId}/blobs/${sha256(schema)}`, {
        method: "PUT",
        body: new TextEncoder().encode(schema),
      }),
    );
    const direct = await h(
      request(
        RECIPIENT,
        `/sync/shares/${shareId}/collection-writes`,
        jsonBody({
          submitId: "new-list",
          changes: [
            {
              basedOnPath: null,
              basedOnBlobSha256: null,
              operation: "write",
              afterPath: `${CANVAS}/tasks/collection.yaml`,
              afterBlobSha256: sha256(schema),
              afterContentKind: "text",
              afterByteLength: new TextEncoder().encode(schema).byteLength,
              recordedAtMs: 1,
            },
          ],
        }),
      ),
    );
    expect(direct.status, await direct.clone().text()).toBe(403);
    for (const marker of ["collection.yaml", "dataset.json", "Dataset.JSON"]) {
      const proposed = await propose(h, shareId, `new-${marker}`, {
        basedOnPath: null,
        basedOn: null,
        afterPath: `${CANVAS}/tasks/${marker}`,
      });
      expect(proposed.status, `${marker}: ${await proposed.clone().text()}`).toBe(403);
    }
    // A page beside them is still the recipient's to add.
    const page = await propose(h, shareId, "new-page", {
      basedOnPath: null,
      basedOn: null,
      afterPath: `${CANVAS}/tasks.md`,
    });
    expect(page.status, await page.clone().text()).toBe(200);
  });

  it("match a list folder and the canvas layout however a disk would spell them", () => {
    const files = fileSideOf(
      effectiveShareSelector(
        () => [`${CANVAS}/Straße`],
        { paths: [CANVAS], versionId: null },
        "edit",
      )!,
    )!;
    expect(pathLevel(files, `${CANVAS}/STRASSE/a.md`)).toBeNull();
    expect(pathLevel(files, `${CANVAS}/strasse/a.md`)).toBeNull();
    expect(pathLevel(files, `${CANVAS}/street/a.md`)).toBe("edit");
    expect(isCanvasLayoutPath(CANVAS + "./canvas.dohc.json")).toBe(true);
    for (const name of ["Canvas.Dohc.Json", "canvas.dohc.json.", "ｃａｎｖａｓ.dohc.json"])
      expect(isCanvasLayoutPath(`${CANVAS}/${name}`), name).toBe(true);
    expect(isCanvasLayoutPath(`${CANVAS}/canvas.json`)).toBe(false);
  });

  it("count only the files a share shows toward its file limits", async () => {
    const { storage, h } = await seedCanvas();
    await putBlob(h, OWNER, WORKSPACE, "name: Log\n");
    await putBlob(h, OWNER, WORKSPACE, "blank");
    await appendLog(h, OWNER, WORKSPACE, [moment(`${CANVAS}/log/collection.yaml`, "name: Log\n")]);
    const records = Array.from({ length: 4_999 }, (_, i) =>
      moment(`${CANVAS}/log/r${String(i).padStart(4, "0")}.md`, "blank"),
    );
    for (let at = 0; at < records.length; at += 500)
      await appendLog(h, OWNER, WORKSPACE, records.slice(at, at + 500));
    const shareId = await createShare(h, OWNER, WORKSPACE, {
      recipientUserId: RECIPIENT,
      paths: [CANVAS],
      access: "edit",
    });
    // Live hosting holds up to 5,000 files; the list's records leave room for the page.
    expect(
      serviceHostSharePaths(storage, { workspaceId: WORKSPACE, ownerUserId: OWNER, shareId }),
    ).toEqual([PAGE]);
    // A recipient's page list in the browser holds as many files as the share shows.
    const [grant] = storage.listActiveShareGrantsForRecipient(shareId, RECIPIENT);
    const documents = createNamedRecipientDocuments({
      storage,
      resolveActor: async (_request, workspaceId) => ({ userId: RECIPIENT, workspaceId }),
      publicOrigin: SHARE_WEB_ORIGIN,
      exchangeKey: RELAY_EXCHANGE_KEY,
      limits: {
        maxSessions: 8,
        retentionMs: 30_000,
        maxPendingRequests: 4,
        maxRequestBytes: 16_384,
        maxResponseBytes: 16_384,
        timeoutMs: 5_000,
      },
      maxFiles: 2,
    });
    const listed = await documents(
      new Request(`${SHARE_WEB_ORIGIN}/sync/live/named-documents`, {
        method: "POST",
        headers: {
          origin: SHARE_WEB_ORIGIN,
          "content-type": "application/json",
          "x-dohc-relay-exchange-key": RELAY_EXCHANGE_KEY,
          cookie: "session=recipient",
        },
        body: JSON.stringify({ grantId: grant!.grantId }),
      }),
    );
    expect(listed.status, await listed.clone().text()).toBe(200);
    expect(JSON.stringify(await listed.json())).toContain(PAGE);
  }, 120_000);
});

it("hosts a canvas's pages for live editing and never its layout", async () => {
  const storage = await testStorage();
  const h = testHandler(storage);
  await claimWorkspace(h, OWNER, WORKSPACE);
  const stream = { replicationEpoch: "epoch", streamIdentity: "stream" };
  storage.claimWorkspaceIdentity({ workspaceId: WORKSPACE, ...stream });
  for (const content of [original, "plan one"]) await putBlob(h, OWNER, WORKSPACE, content);
  const text = (content: string) => ({
    payload: {
      payloadAfterContentKind: "text",
      payloadAfterByteLength: Buffer.byteLength(content),
    },
  });
  const moved = `${CANVAS}/old.md`;
  await appendLog(
    h,
    OWNER,
    WORKSPACE,
    [
      moment(LAYOUT, original, { objectId: "object-layout", ...text(original) }),
      moment(PAGE, "plan one", { objectId: "object-plan", ...text("plan one") }),
      moment(moved, original, {
        operation: "rename",
        objectId: "object-layout",
        beforePath: LAYOUT,
        beforeContent: original,
        ...text(original),
      }),
    ],
    stream,
  );
  const shareId = await createShare(h, OWNER, WORKSPACE, {
    recipientUserId: RECIPIENT,
    paths: [CANVAS],
    access: "edit",
  });
  // Asked for by its path, a layout is refused as any file that is not a current page.
  expect(() =>
    storage.ensureOwnedLiveDocument({
      intent: "share",
      workspaceId: WORKSPACE,
      ownerUserId: OWNER,
      shareId,
      path: moved,
      nowMs: Date.now(),
      guard: storage.captureStanding(),
    }),
  ).toThrow("Service host enrollment requires a current main document.");
  // It does not hold back the share's pages.
  expect(serviceHostEnrollmentRefusals(storage, WORKSPACE, OWNER).refusals).toEqual([]);
  discoverServiceHostDocuments(storage);
  expect(storage.listServiceHostEnrollments().map((page) => page.path)).toEqual([PAGE]);
});
