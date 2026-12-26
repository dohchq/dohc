import { randomUUID } from "node:crypto";
import { print, type Layout } from "@dohc/workspace-contracts/canvas";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SyncRelayHandler } from "./server";
import type { SyncRelayStorage } from "./storage";
import type { StorageContext } from "./storage/context";
import { recordMomentLayouts } from "./storage/layoutRevisions";
import { enrolledPathCoverage } from "./storage/serviceHostEnrollment";
import {
  discoverServiceHostDocuments,
  serviceHostEnrollmentRefusals,
  serviceHostSharePaths,
} from "./serviceHostEnrollmentRoutes";
import { isCanvasLayoutPath } from "./canvasPaths";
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

describe("recipient canvas layouts", () => {
  it("keeps a layout private when renamed after saving a version", async () => {
    const { h, storage } = await seedCanvas();
    const versionId = "version-1";
    const backup = CANVAS + "/backup.json";
    const objectId = "fork-layout";
    await appendLog(h, OWNER, WORKSPACE, [
      logOp("version.create", {
        versionId,
        name: "Copy",
        kind: "named",
        createdAtMs: 1,
        forkSnapshots: [
          {
            path: LAYOUT,
            objectId,
            blobSha256: sha256(original),
            updatedAtMs: 1,
            latestMomentId: "m1",
            metadata: {},
          },
        ],
      }),
      moment(backup, original, {
        operation: "rename",
        objectId,
        versionId,
        beforePath: LAYOUT,
        beforeContent: original,
      }),
    ]);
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
      moment(moved, edited.raw, {
        operation: "delete",
        objectId: "object-layout",
        beforePath: moved,
        beforeContent: edited.raw,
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
      const saves = ops.map((op) => op.payload).filter((op) => op.operation !== "delete");
      expect.soft(saves.slice(-2)).toMatchObject([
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

  it("keeps a page a page when the server refused to put it in the layout's place", async () => {
    const { h } = await seedCanvas();
    const recipient = { recipientUserId: RECIPIENT, paths: [CANVAS] };
    const id = await createShare(h, OWNER, WORKSPACE, { ...recipient, access: "edit" });
    const page = { objectId: "object-plan", beforeContent: "plan two" };
    await putBlob(h, OWNER, WORKSPACE, "plan three");
    await appendLog(h, OWNER, WORKSPACE, [
      moment(LAYOUT, "plan two", { ...page, operation: "rename", beforePath: PAGE }),
      // That computer goes on from its own move.
      moment(LAYOUT, "plan three", { ...page, beforePath: LAYOUT }),
    ]);
    const { ops } = await readLog(h, id);
    const saved = ops.filter(({ payload }) => payload.path === PAGE).at(-1)!;
    expect(saved.payload.payloadAfterBlobSha256).toBe(sha256("plan two"));
    for (const content of ["plan one", "plan two"])
      expect(await blobStatus(h, id, content)).toBe(200);
    expect(await blobStatus(h, id, original)).toBe(404);
  });

  it("keeps a JSON file itself when the server refused to put it in the layout's place", async () => {
    const { h } = await seedCanvas();
    const recipient = { recipientUserId: RECIPIENT, paths: [CANVAS] };
    const id = await createShare(h, OWNER, WORKSPACE, { ...recipient, access: "edit" });
    const [path, json] = [`${CANVAS}/settings.json`, '{"theme":"dark"}'];
    const file = { objectId: "object-settings" };
    await putBlob(h, OWNER, WORKSPACE, json);
    await appendLog(h, OWNER, WORKSPACE, [
      moment(path, json, file),
      moment(LAYOUT, json, {
        ...file,
        operation: "rename",
        beforePath: path,
        beforeContent: json,
      }),
    ]);
    const { ops } = await readLog(h, id);
    const saved = ops.filter(({ payload }) => payload.path === path).at(-1)!;
    expect(saved.payload.payloadAfterBlobSha256).toBe(sha256(json));
    expect(await blobStatus(h, id, json)).toBe(200);
  });

  const privateLayout = example("Private");
  const revisions = [
    { content: "a film", text: "a small film", shared: "a small film" },
    { content: "a layout", text: privateLayout.raw, shared: privateLayout.clean },
    {
      content: "a layout with extra spaces",
      text: privateLayout.raw.replaceAll('":', `"${" ".repeat(8)}:`),
      shared: privateLayout.clean,
    },
  ];

  it.each(
    ["at once", "once the place is free"].flatMap((follows) =>
      revisions.map((revision) => ({ follows, ...revision })),
    ),
  )(
    "keeps $content after a refused move to the layout's place: $follows",
    async ({ follows: how, text: content, shared }) => {
      const storage = await testStorage({ largeFiles: true });
      const { db } = storage as StorageContext;
      const handler = testHandler(storage);
      // Every computer here takes large files.
      const h = (incoming: Request) => {
        incoming.headers.set("x-dohc-file-parts", "1");
        return handler(incoming);
      };
      await claimWorkspace(h, OWNER, WORKSPACE);
      for (const text of [original, content]) await putBlob(h, OWNER, WORKSPACE, text);
      const id = await createShare(h, OWNER, WORKSPACE, {
        recipientUserId: RECIPIENT,
        paths: ["films"],
      });
      const film = {
        objectId: "object-film",
        operation: "rename" as const,
        beforeContent: content,
      };
      const follows = (momentId: string) => ({ payload: { beforeLatestMomentId: momentId } });
      await appendLog(h, OWNER, WORKSPACE, [
        moment(LAYOUT, original, { objectId: "object-layout" }),
        moment("films/a.mov", content, { objectId: "object-film", momentId: "made" }),
      ]);
      db.prepare("INSERT INTO sync_relay_large_file_objects VALUES (?,?)").run(
        WORKSPACE,
        "object-film",
      );
      await appendLog(h, OWNER, WORKSPACE, [
        moment(LAYOUT, content, {
          ...film,
          ...follows("made"),
          momentId: "refused",
          beforePath: "films/a.mov",
        }),
        ...(how === "once the place is free"
          ? [
              moment(LAYOUT, original, {
                objectId: "object-layout",
                operation: "delete",
                beforePath: LAYOUT,
                beforeContent: original,
                afterPath: null,
                afterContent: null,
              }),
              moment("films/a.mov", content, {
                ...film,
                ...follows("made"),
                operation: "delete",
                beforePath: "films/a.mov",
                afterPath: null,
                afterContent: null,
              }),
            ]
          : []),
        moment("films/b.mov", content, { ...film, ...follows("refused"), beforePath: LAYOUT }),
      ]);
      const { ops } = await readLog(h, id);
      expect(
        ops.findLast(({ payload }) => (payload as { operation?: string }).operation !== "delete")!
          .payload,
      ).toMatchObject({
        path: "films/b.mov",
        payloadAfterBlobSha256: sha256(shared),
      });
      expect(await blobStatus(h, id, content)).toBe(shared === content ? 200 : 404);
    },
  );

  it.each(
    [false, true].flatMap((onceLarge) =>
      [false, true].flatMap((firstSeenOnRename) =>
        revisions.map((revision) => ({ onceLarge, firstSeenOnRename, ...revision })),
      ),
    ),
  )(
    "keeps $content private and readable that was in the layout's place, once large: $onceLarge, first seen on rename: $firstSeenOnRename",
    async ({ onceLarge, firstSeenOnRename, text }) => {
      const storage = await testStorage({ largeFiles: true });
      const { db } = storage as StorageContext;
      const handler = testHandler(storage);
      const h = (incoming: Request) => {
        incoming.headers.set("x-dohc-file-parts", "1");
        return handler(incoming);
      };
      await claimWorkspace(h, OWNER, WORKSPACE);
      await putBlob(h, OWNER, WORKSPACE, text);
      if (onceLarge)
        db.prepare("INSERT INTO sync_relay_large_file_objects VALUES (?,?)").run(
          WORKSPACE,
          "object-film",
        );
      const id = await createShare(h, OWNER, WORKSPACE, {
        recipientUserId: RECIPIENT,
        paths: [CANVAS],
        access: "edit",
      });
      const film = { objectId: "object-film" };
      await appendLog(h, OWNER, WORKSPACE, [
        ...(firstSeenOnRename ? [] : [moment(LAYOUT, text, { ...film, momentId: "made" })]),
        moment(`${CANVAS}/old.json`, text, {
          ...film,
          operation: "rename",
          beforePath: LAYOUT,
          beforeContent: text,
          payload: { beforeLatestMomentId: "made" },
        }),
      ]);
      const log = await readLog(h, id);
      expect(log.ops).toHaveLength(firstSeenOnRename ? 1 : 2);
      expect(log.text).not.toContain(sha256(text));
      expect(await blobStatus(h, id, text)).toBe(404);
      for (const { payload } of log.ops) {
        const named = (payload as { payloadAfterBlobSha256: string }).payloadAfterBlobSha256;
        expect((await h(request(RECIPIENT, `/sync/shares/${id}/blobs/${named}`))).status).toBe(200);
      }
    },
  );

  it("keeps a page a page that only refused changes put in the layout's place", async () => {
    const { h } = await seedCanvas();
    const recipient = { recipientUserId: RECIPIENT, paths: [CANVAS] };
    const id = await createShare(h, OWNER, WORKSPACE, { ...recipient, access: "edit" });
    for (const text of ["a page", "a page, edited", "edited again"])
      await putBlob(h, OWNER, WORKSPACE, text);
    const page = { objectId: "object-new" };
    const first = moment(PAGE, "a page", page);
    const saved = (from: string, to: string) =>
      moment(LAYOUT, to, { ...page, beforePath: LAYOUT, beforeContent: from });
    await appendLog(h, OWNER, WORKSPACE, [
      first,
      moment(LAYOUT, "a page", {
        ...page,
        operation: "rename",
        beforePath: PAGE,
        beforeContent: "a page",
      }),
      saved("a page", "a page, edited"),
      saved("a page, edited", "edited again"),
      // The name is free now, and that computer sends its page again, as another one.
      moment(PAGE, "plan two", {
        objectId: "object-plan",
        operation: "delete",
        beforePath: PAGE,
        beforeContent: "plan two",
      }),
    ]);
    await appendLog(h, OWNER, WORKSPACE, [{ ...first, originSeq: 0 }], { originId: "origin-b" });
    const { ops } = await readLog(h, id);
    expect(ops.at(-1)!.payload.payloadAfterBlobSha256).toBe(sha256("a page"));
    expect(await blobStatus(h, id, "a page")).toBe(200);
  });

  // Its owner made it a private canvas's layout while the server refused both moves.
  it.each(["main", "draft"])(
    "keeps a layout private that was an ordinary file in %s",
    async (at) => {
      const { h, storage } = await seedCanvas();
      const recipient = { recipientUserId: RECIPIENT, paths: [CANVAS] };
      const id = await createShare(h, OWNER, WORKSPACE, { ...recipient, access: "edit" });
      const { raw, clean } = example("Private");
      const taken = "canvas-22222222-2222-4333-8444-555555555555/canvas.dohc.json";
      for (const text of ["a note", raw]) await putBlob(h, OWNER, WORKSPACE, text);
      const file = { objectId: "object-x" };
      const refusals = () =>
        (storage as StorageContext).db.prepare("SELECT * FROM sync_relay_refused_changes").all()
          .length;
      await appendLog(h, OWNER, WORKSPACE, [
        moment(taken, original, { objectId: "object-taken" }),
        moment("notes/x.md", "a note", { ...file, versionId: at }),
        moment(taken, raw, {
          ...file,
          operation: "rename",
          beforePath: "notes/x.md",
          beforeContent: "a note",
        }),
        moment("notes/taken.md", "a note", { objectId: "object-in-the-way" }),
        moment("notes/taken.md", raw, {
          ...file,
          operation: "rename",
          beforePath: taken,
          beforeContent: raw,
        }),
      ]);
      expect(refusals()).toBe(2);
      await appendLog(h, OWNER, WORKSPACE, [moment(`${CANVAS}/other.md`, raw, file)]);
      expect(refusals()).toBe(2);
      const { ops, text } = await readLog(h, id);
      expect(ops.at(-1)!.payload).toMatchObject({
        path: `${CANVAS}/other.md`,
        payloadAfterBlobSha256: sha256(clean),
      });
      expect(text).not.toContain(sha256(raw));
      expect(await blobStatus(h, id, raw)).toBe(404);
    },
  );

  it("takes a text it can't read in a layout's place for a layout, and a page's for a page", async () => {
    const { h, storage } = await seedCanvas();
    const { db } = storage as StorageContext;
    await appendLog(h, OWNER, WORKSPACE, [moment(LAYOUT, "plan two", { objectId: "object-late" })]);
    const relaySeq = storage.shareLogHead(WORKSPACE);
    expect(storage.refusedChange(relaySeq)).toBe(true);
    const marked = (blobSha256: string) => {
      const after = { path: LAYOUT, blobSha256, objectId: "object-late" };
      recordMomentLayouts(db, WORKSPACE, after, { payloadJson: "{}", relaySeq });
      return db
        .prepare("SELECT 1 FROM sync_relay_layout_revisions WHERE object_id = 'object-late'")
        .all().length;
    };
    expect(marked(sha256("plan two"))).toBe(0);
    expect(marked(sha256("not here yet"))).toBe(1);
  });

  it("keeps a layout private that a refused change moved on from where it was made", async () => {
    const { h } = await seedCanvas();
    const recipient = { recipientUserId: RECIPIENT, paths: [CANVAS] };
    const id = await createShare(h, OWNER, WORKSPACE, { ...recipient, access: "edit" });
    const [made, saved] = [example("Made"), example("Saved")];
    for (const { raw } of [made, saved]) await putBlob(h, OWNER, WORKSPACE, raw);
    const other = { objectId: "object-other" };
    await appendLog(h, OWNER, WORKSPACE, [
      moment(LAYOUT, made.raw, other),
      moment(LAYOUT, saved.raw, { ...other, beforePath: LAYOUT, beforeContent: made.raw }),
      moment(PAGE, saved.raw, {
        ...other,
        operation: "rename",
        beforePath: LAYOUT,
        beforeContent: saved.raw,
      }),
      moment(`${CANVAS}/free.md`, saved.raw, {
        ...other,
        operation: "rename",
        beforePath: `${CANVAS}/gone.md`,
        beforeContent: saved.raw,
      }),
    ]);
    const { ops, text } = await readLog(h, id);
    expect(ops.at(-1)!.payload.payloadAfterBlobSha256).toBe(sha256(saved.clean));
    expect(text).not.toContain(sha256(saved.raw));
    expect(await blobStatus(h, id, saved.raw)).toBe(404);
  });

  it("keeps a layout private that the server first heard of in a change it refused", async () => {
    const { h } = await seedCanvas();
    const id = await createShare(h, OWNER, WORKSPACE, {
      recipientUserId: RECIPIENT,
      paths: [CANVAS],
      access: "edit",
    });
    const { raw, clean } = example("Elsewhere");
    await putBlob(h, OWNER, WORKSPACE, raw);
    const other = { objectId: "object-other", operation: "rename", beforeContent: raw } as const;
    const layout = "canvas-22222222-2222-4333-8444-555555555555/canvas.dohc.json";
    await appendLog(h, OWNER, WORKSPACE, [
      moment(PAGE, raw, { ...other, beforePath: layout }),
      moment(`${CANVAS}/other.md`, raw, { ...other, beforePath: PAGE.replace(".md", " 2.md") }),
    ]);
    const { ops, text } = await readLog(h, id);
    expect(text).not.toContain(sha256(raw));
    expect(ops.at(-1)!.payload.payloadAfterBlobSha256).toBe(sha256(clean));
    expect(await blobStatus(h, id, raw)).toBe(404);
  });

  it.each(["refused", "taken"])(
    "keeps a layout private that is cut off after one name, its first move %s",
    async (first) => {
      const { h } = await seedCanvas();
      const id = await createShare(h, OWNER, WORKSPACE, {
        recipientUserId: RECIPIENT,
        paths: [CANVAS],
        access: "edit",
      });
      const { raw } = example("Whole");
      const cut = '\n{"search":"only mine"';
      for (const text of [raw, cut]) await putBlob(h, OWNER, WORKSPACE, text);
      const layout = "canvas-22222222-2222-4333-8444-555555555555/canvas.dohc.json";
      const [from, to] = [`${CANVAS}/other.md`, `${CANVAS}/last.md`];
      const other = { objectId: "object-other" };
      await appendLog(h, OWNER, WORKSPACE, [
        ...(first === "refused"
          ? [
              moment(layout, original, { objectId: "object-taken" }),
              moment(layout, cut, other),
              moment(from, cut, {
                ...other,
                operation: "rename",
                beforePath: layout,
                beforeContent: cut,
              }),
            ]
          : [
              moment(layout, raw, other),
              moment(from, cut, {
                ...other,
                operation: "rename",
                beforePath: layout,
                beforeContent: raw,
              }),
            ]),
        moment(to, raw, { ...other, operation: "rename", beforePath: from, beforeContent: cut }),
      ]);
      const { text } = await readLog(h, id);
      expect(text).toContain("last.md");
      for (const content of [cut, raw]) {
        expect.soft(text).not.toContain(sha256(content));
        expect.soft(await blobStatus(h, id, content)).toBe(404);
      }
    },
  );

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
  it.each(["view", "edit"])(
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
