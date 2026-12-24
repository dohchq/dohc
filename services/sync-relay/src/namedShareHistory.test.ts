import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { SyncRelayHandler } from "./server";
import type { SyncRelayStorage } from "./storage";
import {
  appendLog,
  claimWorkspace,
  closeTestStorages,
  createShare,
  json,
  logOp,
  moment,
  putBlob,
  request,
  resetOpSeq,
  seedDependentGrant,
  seedLinkGrant,
  sha256,
  testHandler,
  testStorage,
} from "./testing";

// A named recipient with View or Comment reads current files only, as a View
// or Comment link does. Edit keeps the retained history.

afterEach(closeTestStorages);
beforeEach(resetOpSeq);

const GRANTER = "granter";
const WORKSPACE = "workspace-a";

type ServedOp = { relaySeq: number; opKind: string; payload: Record<string, unknown> };

// Every content version the owner replaced or removed before any share existed.
const REPLACED = ["first draft", "old name body", "gone body"];

async function seedHistory(): Promise<{ storage: SyncRelayStorage; h: SyncRelayHandler }> {
  const storage = await testStorage();
  const h = testHandler(storage);
  await claimWorkspace(h, GRANTER, WORKSPACE);
  for (const body of [...REPLACED, "second draft", "moved body"])
    await putBlob(h, GRANTER, WORKSPACE, body);
  await appendLog(h, GRANTER, WORKSPACE, [
    moment("docs/plan.md", "first draft", { objectId: "object-plan" }),
    moment("docs/plan.md", "second draft", {
      objectId: "object-plan",
      beforeContent: "first draft",
      beforePath: "docs/plan.md",
    }),
    moment("docs/old-name.md", "old name body", { objectId: "object-moved" }),
    moment("docs/moved.md", "old name body", {
      objectId: "object-moved",
      operation: "rename",
      beforeContent: "old name body",
      beforePath: "docs/old-name.md",
    }),
    moment("docs/moved.md", "moved body", {
      objectId: "object-moved",
      beforeContent: "old name body",
      beforePath: "docs/moved.md",
    }),
    moment("docs/gone.md", "gone body", { objectId: "object-gone" }),
    moment("docs/gone.md", "gone body", {
      objectId: "object-gone",
      operation: "delete",
      beforeContent: "gone body",
      beforePath: "docs/gone.md",
      // The engine records a delete with the deleted content as its after-hash.
      afterPath: "docs/gone.md",
    }),
  ]);
  return { storage, h };
}

async function readLog(h: SyncRelayHandler, user: string, shareId: string, since = 0) {
  const response = await h(request(user, `/sync/shares/${shareId}/log?since=${since}`));
  expect(response.status, await response.clone().text()).toBe(200);
  const page = await json(response);
  return { ops: page.ops as ServedOp[], nextCursor: page.nextCursor as number, body: page };
}

async function blobStatus(
  h: SyncRelayHandler,
  user: string,
  shareId: string,
  body: string | Uint8Array,
) {
  const response = await h(request(user, `/sync/shares/${shareId}/blobs/${sha256(body)}`));
  return { status: response.status, text: await response.text() };
}

// The recipient's file replay (`replay_share_view_op` in
// crates/dohc-engine-sync/src/relay.rs): a write or rename places its after
// content at its after path, a rename also removes its before path, and a
// delete removes its path. Applied in order to a path→content-hash map.
function replay(files: Map<string, string>, ops: readonly ServedOp[]): Map<string, string> {
  for (const { opKind, payload } of ops) {
    if (opKind !== "moment.append") continue;
    const afterPath = (payload.payloadAfterPath ?? payload.path) as string;
    if (payload.operation === "delete") files.delete(payload.path as string);
    if (payload.operation === "rename") files.delete(payload.payloadBeforePath as string);
    if (payload.operation === "write" || payload.operation === "rename")
      files.set(afterPath, payload.payloadAfterBlobSha256 as string);
  }
  return files;
}

describe("named recipient History by access level", () => {
  for (const access of ["view"] as const) {
    it(`gives a ${access} recipient current files only, through the log and the blob door`, async () => {
      const { h } = await seedHistory();
      const shareId = await createShare(h, GRANTER, WORKSPACE, {
        recipientEmail: "reader@dohc.test",
        paths: ["docs"],
        access,
      });

      const first = await readLog(h, "reader", shareId);
      const served = JSON.stringify(first.body);
      for (const body of REPLACED) expect(served).not.toContain(sha256(body));
      expect([...replay(new Map(), first.ops)]).toEqual(
        expect.arrayContaining([
          ["docs/plan.md", sha256("second draft")],
          ["docs/moved.md", sha256("moved body")],
        ]),
      );
      expect(replay(new Map(), first.ops).size).toBe(2);
      for (const body of REPLACED) {
        const blob = await blobStatus(h, "reader", shareId, body);
        expect(blob.status).toBe(404);
        expect(blob.text).not.toContain(body);
      }
      expect(await blobStatus(h, "reader", shareId, "second draft")).toEqual({
        status: 200,
        text: "second draft",
      });

      // Following later changes keeps working; what they replace becomes unreadable.
      await putBlob(h, GRANTER, WORKSPACE, "third draft");
      await appendLog(h, GRANTER, WORKSPACE, [
        moment("docs/plan.md", "third draft", {
          objectId: "object-plan",
          beforeContent: "second draft",
          beforePath: "docs/plan.md",
        }),
        moment("docs/renamed.md", "moved body", {
          objectId: "object-moved",
          operation: "rename",
          beforeContent: "moved body",
          beforePath: "docs/moved.md",
        }),
      ]);
      const later = await readLog(h, "reader", shareId, first.nextCursor);
      expect(JSON.stringify(later.body)).not.toContain(sha256("second draft"));
      expect(replay(replay(new Map(), first.ops), later.ops)).toEqual(
        new Map([
          ["docs/plan.md", sha256("third draft")],
          ["docs/renamed.md", sha256("moved body")],
        ]),
      );
      // A recipient that never read the first page reaches the same files.
      expect(replay(new Map(), (await readLog(h, "reader", shareId)).ops)).toEqual(
        new Map([
          ["docs/plan.md", sha256("third draft")],
          ["docs/renamed.md", sha256("moved body")],
        ]),
      );
      expect((await blobStatus(h, "reader", shareId, "second draft")).status).toBe(404);
      expect((await blobStatus(h, "reader", shareId, "third draft")).status).toBe(200);
    });
  }

  // A live note keeps the text its edits deleted. Below Edit no named door
  // serves its document updates: the log filter refuses `ydoc.update`, and
  // every named live-document route requires Edit.
  for (const access of ["view"] as const) {
    it(`gives a ${access} recipient none of a live note's document updates`, async () => {
      const { h } = await seedHistory();
      const doc = new Y.Doc({ gc: false });
      doc.getText("body").insert(0, "the old budget");
      doc.getText("body").delete(0, "the old budget".length);
      doc.getText("body").insert(0, "second draft");
      const update = Y.encodeStateAsUpdate(doc);
      // The update still holds the deleted text.
      expect(Buffer.from(update).toString("utf8")).toContain("old budget");
      const updateSha = await putBlob(h, GRANTER, WORKSPACE, update);
      await appendLog(h, GRANTER, WORKSPACE, [
        logOp("ydoc.update", {
          versionId: "main",
          objectId: "object-plan",
          path: "docs/plan.md",
          contentKind: "plaintext",
          updateBlobSha256: updateSha,
          isBaseState: true,
        }),
      ]);
      const shareId = await createShare(h, GRANTER, WORKSPACE, {
        recipientEmail: "reader@dohc.test",
        paths: ["docs"],
        access,
      });
      const { ops, body } = await readLog(h, "reader", shareId);
      expect(ops.map((op) => op.opKind)).not.toContain("ydoc.update");
      expect(JSON.stringify(body)).not.toContain(updateSha);
      expect((await blobStatus(h, "reader", shareId, update)).status).toBe(404);
    });
  }

  it("serves a current file to a view recipient however many other files once held its bytes", async () => {
    const { h } = await seedHistory();
    await putBlob(h, GRANTER, WORKSPACE, "template");
    const ops = [moment("docs/kept.md", "template", { objectId: "object-kept" })];
    // More objects than the blob route's candidate limit, each newer than the
    // kept file, that held the same bytes and then changed.
    for (let index = 0; index < 65; index += 1) {
      await putBlob(h, GRANTER, WORKSPACE, `filled ${index}`);
      ops.push(
        moment(`docs/note-${index}.md`, "template", { objectId: `object-note-${index}` }),
        moment(`docs/note-${index}.md`, `filled ${index}`, {
          objectId: `object-note-${index}`,
          beforeContent: "template",
          beforePath: `docs/note-${index}.md`,
        }),
      );
    }
    await appendLog(h, GRANTER, WORKSPACE, ops);
    const shareId = await createShare(h, GRANTER, WORKSPACE, {
      recipientEmail: "reader@dohc.test",
      paths: ["docs"],
      access: "view",
    });
    expect(await blobStatus(h, "reader", shareId, "template")).toEqual({
      status: 200,
      text: "template",
    });
  });

  it("gives an edit recipient the retained history, including what came before the share", async () => {
    const { h } = await seedHistory();
    const shareId = await createShare(h, GRANTER, WORKSPACE, {
      recipientEmail: "editor@dohc.test",
      paths: ["docs"],
      access: "edit",
    });
    const served = JSON.stringify((await readLog(h, "editor", shareId)).body);
    for (const body of REPLACED) expect(served).toContain(sha256(body));
    expect(await blobStatus(h, "editor", shareId, "first draft")).toEqual({
      status: 200,
      text: "first draft",
    });
  });

  it("follows the grant's current level when it is lowered or a person is shared again at Edit", async () => {
    const { storage, h } = await seedHistory();
    const shareId = await createShare(h, GRANTER, WORKSPACE, {
      recipientEmail: "someone-else@dohc.test",
      paths: ["docs"],
      access: "edit",
    });
    // A person who converted an Edit link holds an Edit grant that follows the
    // link when the owner narrows it.
    seedLinkGrant(storage, {
      grantId: "grant-link",
      shareId,
      secretHash: "link-secret-hash",
      access: "edit",
    });
    expect(
      seedDependentGrant(storage, {
        shareId,
        parentGrantId: "grant-link",
        grantId: "grant-converted",
        principalUserId: "converted",
        createdAtMs: 2_002,
      }),
    ).toMatchObject({ ok: true });
    expect((await blobStatus(h, "converted", shareId, "first draft")).status).toBe(200);

    expect(
      storage.retuneShareGrant({
        shareId,
        grantId: "grant-link",
        access: "view",
        changedAtMs: 2_003,
        expectedDependentGrantIds: ["grant-converted"],
        guard: () => undefined,
      }),
    ).toMatchObject({ ok: true });
    expect(storage.getShareGrant("grant-converted")).toMatchObject({ access: "view" });
    expect((await blobStatus(h, "converted", shareId, "first draft")).status).toBe(404);
    const lowered = JSON.stringify((await readLog(h, "converted", shareId)).body);
    for (const body of REPLACED) expect(lowered).not.toContain(sha256(body));

    // Raising a named person to Edit is a new share at Edit; it reads history.
    const raised = await createShare(h, GRANTER, WORKSPACE, {
      recipientEmail: "converted@dohc.test",
      paths: ["docs"],
      access: "edit",
    });
    expect((await blobStatus(h, "converted", raised, "first draft")).status).toBe(200);
    expect((await blobStatus(h, "converted", shareId, "first draft")).status).toBe(404);
  });
});

describe("a file moved across the edge of a named share", () => {
  const rename = (from: string, to: string, objectId: string, before: string, after = before) =>
    moment(to, after, {
      objectId,
      operation: "rename",
      beforePath: from,
      beforeContent: before,
    });

  async function sharedDocs(access: "view" | "edit") {
    const storage = await testStorage();
    const h = testHandler(storage);
    await claimWorkspace(h, GRANTER, WORKSPACE);
    for (const body of ["arriving", "leaving", "staying"])
      await putBlob(h, GRANTER, WORKSPACE, body);
    await appendLog(h, GRANTER, WORKSPACE, [
      moment("private/a.md", "arriving", { objectId: "object-a" }),
      moment("docs/b.md", "leaving", { objectId: "object-b" }),
      moment("docs/c.md", "staying", { objectId: "object-c" }),
    ]);
    const shareId = await createShare(h, GRANTER, WORKSPACE, {
      recipientEmail: "reader@dohc.test",
      paths: ["docs"],
      access,
    });
    return { h, shareId };
  }

  it.each(["view", "edit"] as const)(
    "gives a %s recipient the half of the move they can see",
    async (access) => {
      const { h, shareId } = await sharedDocs(access);
      const first = await readLog(h, "reader", shareId);
      const copy = replay(new Map(), first.ops);
      expect([...copy.keys()].sort()).toEqual(["docs/b.md", "docs/c.md"]);

      await appendLog(h, GRANTER, WORKSPACE, [
        rename("private/a.md", "docs/a.md", "object-a", "arriving"),
        rename("docs/b.md", "private/b.md", "object-b", "leaving"),
      ]);
      const moved = await readLog(h, "reader", shareId, first.nextCursor);
      const expected = new Map([
        ["docs/a.md", sha256("arriving")],
        ["docs/c.md", sha256("staying")],
      ]);
      expect(moved.ops.map((op) => op.payload.operation)).toEqual(["write", "delete"]);
      expect(replay(copy, moved.ops)).toEqual(expected);
      expect(await blobStatus(h, "reader", shareId, "arriving")).toEqual({
        status: 200,
        text: "arriving",
      });

      // A copy opened after the move reaches the same files.
      const whole = await readLog(h, "reader", shareId);
      expect(replay(new Map(), whole.ops)).toEqual(expected);
      for (const { body } of [moved, whole]) expect(JSON.stringify(body)).not.toContain("private");

      // Later changes to the file that arrived follow it. The other's don't.
      for (const body of ["arrived, edited", "left, edited"])
        await putBlob(h, GRANTER, WORKSPACE, body);
      await appendLog(h, GRANTER, WORKSPACE, [
        moment("docs/a.md", "arrived, edited", {
          objectId: "object-a",
          beforePath: "docs/a.md",
          beforeContent: "arriving",
        }),
        moment("private/b.md", "left, edited", {
          objectId: "object-b",
          beforePath: "private/b.md",
          beforeContent: "leaving",
        }),
      ]);
      const later = await readLog(h, "reader", shareId, moved.nextCursor);
      expect(replay(copy, later.ops).get("docs/a.md")).toBe(sha256("arrived, edited"));
      expect(JSON.stringify(later.body)).not.toContain(sha256("left, edited"));
      expect((await blobStatus(h, "reader", shareId, "left, edited")).status).toBe(404);
      expect((await blobStatus(h, "reader", shareId, "arriving")).status).toBe(404);
    },
  );

  it.each(["view", "edit"] as const)(
    "keeps what a file held before it arrived from a %s recipient",
    async (access) => {
      const { h, shareId } = await sharedDocs(access);
      await putBlob(h, GRANTER, WORKSPACE, "changed as it moved");
      await appendLog(h, GRANTER, WORKSPACE, [
        rename("private/a.md", "docs/a.md", "object-a", "arriving", "changed as it moved"),
      ]);
      const { ops, body } = await readLog(h, "reader", shareId);
      expect(replay(new Map(), ops).get("docs/a.md")).toBe(sha256("changed as it moved"));
      expect(JSON.stringify(body)).not.toContain(sha256("arriving"));
      expect((await blobStatus(h, "reader", shareId, "changed as it moved")).status).toBe(200);
      expect((await blobStatus(h, "reader", shareId, "arriving")).status).toBe(404);
    },
  );

  it.each(["view", "edit"] as const)(
    "keeps what a file became as it left from a %s recipient",
    async (access) => {
      const { h, shareId } = await sharedDocs(access);
      await putBlob(h, GRANTER, WORKSPACE, "changed as it left");
      await appendLog(h, GRANTER, WORKSPACE, [
        rename("docs/b.md", "private/b.md", "object-b", "leaving", "changed as it left"),
      ]);
      const { ops, body } = await readLog(h, "reader", shareId);
      expect(replay(new Map(), ops).has("docs/b.md")).toBe(false);
      expect(JSON.stringify(body)).not.toContain(sha256("changed as it left"));
      expect((await blobStatus(h, "reader", shareId, "changed as it left")).status).toBe(404);
    },
  );

  it.each(["view", "edit"] as const)(
    "tells a %s recipient nothing of a move the server refused",
    async (access) => {
      const { h, shareId } = await sharedDocs(access);
      const first = await readLog(h, "reader", shareId);
      const copy = replay(new Map(), first.ops);
      await putBlob(h, GRANTER, WORKSPACE, "leaving, edited");
      await appendLog(h, GRANTER, WORKSPACE, [
        moment("docs/b.md", "leaving, edited", {
          objectId: "object-b",
          beforePath: "docs/b.md",
          beforeContent: "leaving",
        }),
        // Another device moved the text it still had.
        rename("docs/b.md", "private/b.md", "object-b", "leaving"),
        // A file is already at each of these names.
        rename("docs/c.md", "private/a.md", "object-c", "staying"),
        rename("private/a.md", "docs/c.md", "object-a", "arriving"),
      ]);
      const expected = new Map([
        ["docs/b.md", sha256("leaving, edited")],
        ["docs/c.md", sha256("staying")],
      ]);
      const next = await readLog(h, "reader", shareId, first.nextCursor);
      expect(replay(copy, next.ops)).toEqual(expected);
      const whole = await readLog(h, "reader", shareId);
      expect(replay(new Map(), whole.ops)).toEqual(expected);
      expect(JSON.stringify(whole.body)).not.toContain(sha256("arriving"));
      expect((await blobStatus(h, "reader", shareId, "arriving")).status).toBe(404);
      expect((await blobStatus(h, "reader", shareId, "leaving, edited")).status).toBe(200);
    },
  );

  it.each(["view", "edit"] as const)(
    "follows a %s recipient's file through several moves",
    async (access) => {
      const { h, shareId } = await sharedDocs(access);
      await appendLog(h, GRANTER, WORKSPACE, [
        rename("private/a.md", "docs/a.md", "object-a", "arriving"),
        rename("docs/a.md", "docs/kept.md", "object-a", "arriving"),
        rename("docs/b.md", "private/b.md", "object-b", "leaving"),
        rename("private/b.md", "docs/back.md", "object-b", "leaving"),
        // Another file takes the name that was left.
        rename("docs/c.md", "docs/b.md", "object-c", "staying"),
      ]);
      const { ops, body } = await readLog(h, "reader", shareId);
      expect(replay(new Map(), ops)).toEqual(
        new Map([
          ["docs/kept.md", sha256("arriving")],
          ["docs/back.md", sha256("leaving")],
          ["docs/b.md", sha256("staying")],
        ]),
      );
      expect(JSON.stringify(body)).not.toContain("private");
      for (const content of ["arriving", "leaving", "staying"])
        expect((await blobStatus(h, "reader", shareId, content)).status, content).toBe(200);
    },
  );

  // An Edit reader's copy downloads every version the log names, and stops at one it can't.
  const back = () => rename("private/b.md", "docs/back.md", "object-b", "leaving");
  it.each([
    ["left again", () => [back(), rename("docs/back.md", "private/b.md", "object-b", "leaving")]],
    [
      "was edited and deleted",
      () => [
        back(),
        moment("docs/back.md", "staying", {
          objectId: "object-b",
          beforePath: "docs/back.md",
          beforeContent: "leaving",
        }),
        moment("docs/back.md", "staying", {
          objectId: "object-b",
          operation: "delete",
          beforePath: "docs/back.md",
          beforeContent: "staying",
          afterPath: "docs/back.md",
        }),
      ],
    ],
    ["could not return", () => [rename("private/b.md", "docs/c.md", "object-b", "leaving")]],
  ])("serves an edit recipient every version the log names after a file %s", async (_, then) => {
    const { h, shareId } = await sharedDocs("edit");
    // Sent one at a time, so each takes its place in order.
    for (const op of [rename("docs/b.md", "private/b.md", "object-b", "leaving"), ...then()])
      await appendLog(h, GRANTER, WORKSPACE, [op]);
    const { ops } = await readLog(h, "reader", shareId);
    const named = ops
      .filter(({ payload }) => payload.operation !== "delete")
      .map(({ payload }) => payload.payloadAfterBlobSha256 as string);
    expect(named).toContain(sha256("leaving"));
    for (const hash of named) {
      const response = await h(request("reader", `/sync/shares/${shareId}/blobs/${hash}`));
      expect(response.status).toBe(200);
    }
  });

  it("keeps a refused arrival from an edit recipient once another file has its name", async () => {
    const { h, shareId } = await sharedDocs("edit");
    await putBlob(h, GRANTER, WORKSPACE, "arriving, edited");
    await appendLog(h, GRANTER, WORKSPACE, [
      moment("private/a.md", "arriving, edited", {
        objectId: "object-a",
        beforePath: "private/a.md",
        beforeContent: "arriving",
      }),
      // Another device moved the text it still had.
      rename("private/a.md", "docs/a.md", "object-a", "arriving"),
      moment("docs/a.md", "staying", { objectId: "object-later" }),
    ]);
    const { ops, body } = await readLog(h, "reader", shareId);
    expect(replay(new Map(), ops).get("docs/a.md")).toBe(sha256("staying"));
    expect(JSON.stringify(body)).not.toContain(sha256("arriving"));
    expect((await blobStatus(h, "reader", shareId, "arriving")).status).toBe(404);
  });

  it("serves only the shared form of a canvas layout that moved in as another file", async () => {
    const { h, shareId } = await sharedDocs("edit");
    const layout = "canvas-11111111-2222-4333-8444-555555555555/canvas.dohc.json";
    const raw = JSON.stringify({ cards: [{ browser: { url: "https://example.org/receipt" } }] });
    await putBlob(h, GRANTER, WORKSPACE, raw);
    await appendLog(h, GRANTER, WORKSPACE, [
      moment(layout, raw, { objectId: "object-layout" }),
      rename(layout, "docs/backup.json", "object-layout", raw),
    ]);
    const { ops, body } = await readLog(h, "reader", shareId);
    expect(replay(new Map(), ops).has("docs/backup.json")).toBe(true);
    expect(JSON.stringify(body)).not.toContain(sha256(raw));
    expect((await blobStatus(h, "reader", shareId, raw)).status).toBe(404);
  });
});
